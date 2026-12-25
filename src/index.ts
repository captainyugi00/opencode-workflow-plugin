import { Plugin } from "@opencode/plugin"
import { resolveOptions } from "./options.ts"
import { WorkflowMemoryStore } from "./memory.ts"
import { WorkflowCatalog } from "./catalog.ts"
import { resolveGlobalWorkflowsDir, resolveMemoryDir, resolveProjectWorkflowsDir } from "./paths.ts"
import { OpenCodeGateway, type GatewayAgentInfo, type GatewayEvent, type GatewayHost, type GatewayMessage } from "./gateway.ts"
import { WorkflowRuntime, type RunStore } from "./runtime.ts"
import { WorkflowService } from "./service.ts"
import { WorkflowsRpc } from "./rpc.ts"
import { buildWorkflowResultTool, buildWorkflowTool } from "./tools.ts"
import {
  formatBackgroundResult,
  WORKFLOW_FEEDBACK_TOOL,
  WORKFLOW_GUIDANCE,
  WORKFLOW_RESULT_TOOL,
  WORKFLOW_WORKER_SYSTEM_PROMPT,
} from "./prompt.ts"
import { WorkflowError, errorMessage } from "./errors.ts"
import { PLUGIN_ROOT, PLUGIN_VERSION } from "./version.ts"
import { resolveManagedPluginDir, resolveUpdateStateDir } from "./paths.ts"
import { UPDATE_REPO, UpdateError, UpdateManager } from "./update/manager.ts"
import { buildWorkflowFeedbackTool, FeedbackFiler } from "./feedback.ts"
import type { WorkflowUpdateInfo } from "./types.ts"

function createRunStore(storage: {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: ReadonlyArray<{ key: string; value: unknown }>
    next?: string
  }>
}): RunStore {
  return {
    async get(key) {
      return await storage.get(key)
    },
    async set(key, value) {
      await storage.set(key, value)
    },
    async remove(key) {
      await storage.remove(key)
    },
    async scan(options) {
      const entries: Array<{ key: string; value: unknown }> = []
      let after: string | undefined
      for (let page = 0; page < 100; page += 1) {
        const result = await storage.scan({
          prefix: options.prefix,
          limit: 500,
          ...(after === undefined ? {} : { after }),
        })
        entries.push(...result.entries.map((entry) => ({ key: entry.key, value: entry.value })))
        if (!result.next) break
        after = result.next
      }
      return { entries }
    },
  }
}

export default Plugin.define({
  id: "opencode.workflows",
  async setup(ctx) {
    const options = resolveOptions(ctx.options as Readonly<Record<string, unknown>> | undefined)
    const directory = ctx.location.directory
    const log = (message: string, extra?: unknown) => {
      if (extra === undefined) console.log(`[workflows] ${message}`)
      else console.log(`[workflows] ${message}`, extra)
    }

    const memory = new WorkflowMemoryStore({
      dir: resolveMemoryDir(directory),
      maxLessons: options.maxLessons,
      onWarning: (message) => console.warn(`[workflows] ${message}`),
    })

    const catalog = new WorkflowCatalog({
      projectDirectory: directory,
      projectWorkflowsDir: resolveProjectWorkflowsDir(directory, options),
      globalWorkflowsDir: resolveGlobalWorkflowsDir(options),
      maxScriptBytes: options.maxScriptBytes,
      defaultMaxLessons: options.maxLessons,
    })

    // Structural adapter over the plugin context so the gateway stays unit-testable.
    const host: GatewayHost = {
      session: {
        create: (input) => ctx.session.create(input as never) as Promise<{ id: string }>,
        get: (input) =>
          ctx.session.get(input) as Promise<{
            id: string
            model?: { providerID: string; id: string; variant?: string }
            metadata?: Record<string, unknown>
            cost?: number
            tokens?: unknown
          }>,
        update: (input) => ctx.session.update(input as never),
        prompt: (input) => ctx.session.prompt(input as never),
        wait: (input) => ctx.session.wait(input),
        context: (input) => ctx.session.context(input) as unknown as Promise<GatewayMessage[]>,
        interrupt: (input) => ctx.session.interrupt(input),
      },
      event: {
        subscribe: (subscribeOptions) => {
          const subscribe = ctx.event.subscribe as unknown as (options?: {
            types?: string[]
            signal?: AbortSignal
          }) => AsyncIterable<GatewayEvent>
          return subscribe(subscribeOptions)
        },
      },
      agent: {
        list: async () => {
          const listed = (await ctx.agent.list()) as unknown
          if (Array.isArray(listed)) return listed as GatewayAgentInfo[]
          if (listed && typeof listed === "object" && Array.isArray((listed as { data?: unknown }).data)) {
            return (listed as { data: GatewayAgentInfo[] }).data
          }
          return []
        },
      },
    }

    const gateway = new OpenCodeGateway(host)
    gateway.start()

    let service: WorkflowService | undefined
    let updater: UpdateManager | undefined
    let emitWorkflowChanged: ((run: { id: string; sessionID: string }, kind: string) => void) | undefined
    let emitWorkflowUpdateChanged: ((info: WorkflowUpdateInfo) => void) | undefined
    let disposeRpc: (() => Promise<void>) | undefined

    const runtime = new WorkflowRuntime({
      gateway,
      store: createRunStore(ctx.storage as never),
      memory,
      options,
      log,
      onChanged: (run, kind) => {
        emitWorkflowChanged?.(run, kind)
        updater?.onActivity()
      },
      onNotify: async (run) => {
        const text = formatBackgroundResult(run, options.maxReportChars)
        try {
          await ctx.session.synthetic({
            sessionID: run.sessionID,
            text,
            description: `Workflow ${run.name} ${run.status}`,
            metadata: {
              source: "workflow",
              workflowRunID: run.id,
              workflowName: run.name,
              status: run.status,
            },
          })
        } catch (error) {
          log("failed to deliver workflow completion report", {
            runID: run.id,
            sessionID: run.sessionID,
            error: errorMessage(error),
          })
        }
      },
    })

    service = new WorkflowService({ runtime, catalog, memory, options })

    const updateManager = new UpdateManager({
      currentVersion: PLUGIN_VERSION,
      pluginRoot: PLUGIN_ROOT,
      managedDir: resolveManagedPluginDir(),
      stateDir: resolveUpdateStateDir(),
      repo: UPDATE_REPO,
      autoUpdate: options.autoUpdate,
      intervalMs: options.updateCheckIntervalHours * 3_600_000,
      isBusy: () =>
        runtime
          .snapshots()
          .some((run) => run.status === "running" || run.status === "paused" || run.status === "queued"),
      onChanged: (info) => emitWorkflowUpdateChanged?.(info),
      onLog: (message, extra) => log(message, extra),
    })
    updater = updateManager
    await updateManager.init()

    const rpcRegistration = await ctx.rpc.register(WorkflowsRpc, {
      snapshot: async (input) => {
        const filter = (input ?? {}) as { sessionID?: string; runID?: string }
        const response = service!.snapshot({
          ...(typeof filter.sessionID === "string" ? { sessionID: filter.sessionID } : {}),
          ...(typeof filter.runID === "string" ? { runID: filter.runID } : {}),
        })
        return {
          ...response,
          plugin: {
            name: "opencode-workflow-plugin",
            version: PLUGIN_VERSION,
            repoUrl: `https://github.com/${UPDATE_REPO}`,
          },
          update: updateManager.info(),
        }
      },
      control: async (input, context) => {
        const { runID, action } = input as { runID: string; action: "cancel" | "pause" | "resume" }
        const existing = runtime.get(runID)
        if (!existing) return context.error("not_found", `Workflow run not found: ${runID}`, { runID })
        try {
          const run = await service!.control(runID, action)
          return { ok: true, run }
        } catch (error) {
          if (error instanceof WorkflowError) {
            return context.error("conflict", error.message, { runID, status: existing.status })
          }
          throw error
        }
      },
      memory: async (input) => {
        const { name } = input as { name: string }
        const document = await service!.memoryFor(name)
        return { name, document }
      },
      saved: async () => {
        return { workflows: await catalog.list() }
      },
      update: async (input, context) => {
        const { action, version } = (input ?? {}) as { action?: "status" | "check" | "apply" | "dismiss"; version?: string }
        try {
          if (action === "check") return { ok: true, update: await updateManager.check({ force: true }) }
          if (action === "apply") return { ok: true, update: await updateManager.apply() }
          if (action === "dismiss") return { ok: true, update: await updateManager.dismiss(version) }
          return { ok: true, update: updateManager.info() }
        } catch (error) {
          if (error instanceof UpdateError) {
            const code = error.code === "disabled" ? "unavailable" : error.code
            return context.error(code, error.message, { message: error.message })
          }
          throw error
        }
      },
    })
    disposeRpc = () => rpcRegistration.dispose()
    emitWorkflowChanged = (run, kind) => {
      void rpcRegistration.events
        .emit("changed", { runID: run.id, sessionID: run.sessionID, kind })
        .catch((error: unknown) => log("failed to emit workflow change event", { error: errorMessage(error) }))
    }
    emitWorkflowUpdateChanged = (info) => {
      void rpcRegistration.events
        .emit("changed", {
          kind: "update",
          status: info.status,
          ...(info.latest ? { version: info.latest } : {}),
        })
        .catch((error: unknown) => log("failed to emit update change event", { error: errorMessage(error) }))
    }

    await runtime.init()

    // Register the default workflow worker subagent. It is a normal subagent, so
    // workflow child sessions show up in the Subagents view with this label.
    await ctx.agent.transform((editor) => {
      editor.update("workflow-worker", (agent) => {
        agent.name = "Workflow Worker" as typeof agent.name
        agent.description = "Runs one focused task inside a Workflow swarm, with shared knowledge from earlier agents"
        agent.mode = "subagent"
        agent.system = WORKFLOW_WORKER_SYSTEM_PROMPT
        agent.color = "#7c8cff"
        agent.permissions = [
          ...agent.permissions,
          { action: "workflow", resource: "*", effect: "deny" as const },
        ]
      })
    })

    const workflowTool = buildWorkflowTool({ service, options, directory, update: updateManager })
    const resultTool = buildWorkflowResultTool(gateway)
    const feedbackFiler = new FeedbackFiler({
      repo: options.feedbackRepo,
      enabled: options.feedbackEnabled,
      log: (message, extra) => log(message, extra),
    })
    const surface =
      process.env.OPENCODE_CLIENT === "desktop"
        ? "Desktop app"
        : process.env.OPENCODE_TERMINAL
          ? "TUI"
          : "Server"
    const opencodeVersion = typeof ctx.app?.version === "string" && ctx.app.version ? ctx.app.version : undefined
    const feedbackTool = buildWorkflowFeedbackTool({
      activeAgent: (sessionID) => gateway.activeAgent(sessionID),
      getRun: (runID) => runtime.get(runID),
      recordFeedback: (runID, record) => runtime.recordFeedback(runID, record),
      filer: feedbackFiler,
      options,
      ...(opencodeVersion === undefined ? {} : { opencodeVersion }),
      surface,
    })
    await ctx.tool.transform((editor) => {
      editor.add(workflowTool as never)
      editor.add(resultTool as never)
      editor.add(feedbackTool as never)
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "workflow",
        description: "Run a saved or bundled workflow in the background: /workflow <name> [json args]",
        execute: async ({ sessionID, prompt }) => {
          const text = prompt.text.trim()
          if (!text) {
            const saved = await catalog.list()
            const names = saved.map((entry) => `${entry.name} (${entry.source})`).join(", ") || "(none)"
            throw new Error(`Usage: /workflow <name> [json args]\nAvailable workflows: ${names}`)
          }
          const split = text.search(/\s/)
          const name = split === -1 ? text : text.slice(0, split)
          const rest = split === -1 ? "" : text.slice(split).trim()
          let args: unknown
          if (rest.length > 0) {
            try {
              args = JSON.parse(rest)
            } catch (error) {
              throw new Error(`Invalid JSON arguments for /workflow: ${errorMessage(error)}`)
            }
          }
          const run = await service!.start({
            sessionID,
            directory,
            name,
            ...(args === undefined ? {} : { args }),
          })
          try {
            await ctx.session.synthetic({
              sessionID,
              text: `Workflow "${run.name}" started in the background (runID: ${run.id}). Its agents appear in the Subagents view; a completion report will arrive here when it finishes.`,
              description: `Workflow ${run.name} started`,
              metadata: { source: "workflow", workflowRunID: run.id, workflowName: run.name, status: run.status, kind: "started" },
              resume: false,
            })
          } catch (error) {
            log("failed to record workflow start notice", { error: errorMessage(error) })
          }
        },
      })
    })

    // Primary agents receive a short note about workflows; workflow agents see the
    // `workflow_result` tool only while they are running with a schema.
    const listed = (await ctx.agent.list()) as unknown
    const agents: Array<{ id: string; mode?: string }> = Array.isArray(listed)
      ? (listed as Array<{ id: string; mode?: string }>)
      : listed && typeof listed === "object" && Array.isArray((listed as { data?: unknown }).data)
        ? (listed as { data: Array<{ id: string; mode?: string }> }).data
        : []
    const primaryAgents = new Set(agents.filter((agent) => agent.mode !== "subagent").map((agent) => agent.id))
    await ctx.session.hook("context", (event) => {
      if (WORKFLOW_RESULT_TOOL in event.tools && !gateway.isStructuredSession(event.sessionID)) {
        delete event.tools[WORKFLOW_RESULT_TOOL]
      }
      if (
        WORKFLOW_FEEDBACK_TOOL in event.tools &&
        (!options.feedbackEnabled || gateway.activeAgent(event.sessionID) === undefined)
      ) {
        delete event.tools[WORKFLOW_FEEDBACK_TOOL]
      }
      if (options.injectGuidance && primaryAgents.has(event.agent)) {
        event.system.push({ type: "text", text: WORKFLOW_GUIDANCE })
      }
    })

    updateManager.start()

    return async () => {
      emitWorkflowUpdateChanged = undefined
      try {
        await updateManager.stop()
      } catch (error) {
        log("failed to stop update manager cleanly", { error: errorMessage(error) })
      }
      updater = undefined
      try {
        await runtime.stop()
      } catch (error) {
        log("failed to stop workflow runtime cleanly", { error: errorMessage(error) })
      }
      try {
        await gateway.stop()
      } catch (error) {
        log("failed to stop workflow gateway cleanly", { error: errorMessage(error) })
      }
      try {
        await disposeRpc?.()
      } catch {
        // already disposed
      }
      try {
        await memory.flush()
      } catch {
        // best effort
      }
    }
  },
})
