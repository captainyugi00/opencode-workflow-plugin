import type { WorkflowRunSnapshot, WorkflowUpdateInfo } from "./types.ts"
import type { WorkflowService } from "./service.ts"
import type { WorkflowPluginOptions } from "./options.ts"
import { WorkflowError, errorMessage } from "./errors.ts"
import { UpdateError } from "./update/manager.ts"
import { formatDuration, oneLine, truncateText } from "./json.ts"
import { WORKFLOW_AUTHORING_GUIDE } from "./guide.ts"
import { WORKFLOW_RESULT_TOOL, WORKFLOW_TOOL } from "./prompt.ts"
import { formatUsageCompact, formatUsd, totalTokens, formatTokensFull } from "./usage.ts"

export interface ResultGateway {
  submitStructuredResult(
    sessionID: string,
    result: unknown,
  ): { ok: true } | { ok: false; errors: string[]; message: string }
}

export interface UpdateToolController {
  info(): WorkflowUpdateInfo
  check(options?: { force?: boolean }): Promise<WorkflowUpdateInfo>
  apply(): Promise<WorkflowUpdateInfo>
  dismiss(version?: string): Promise<WorkflowUpdateInfo>
}

export interface ToolDeps {
  service: WorkflowService
  options: WorkflowPluginOptions
  directory: string
  update?: UpdateToolController
}

export interface ToolTextResult {
  content: string
  metadata: Record<string, unknown>
}

interface WorkflowToolInput {
  action?: unknown
  mode?: unknown
  script?: unknown
  name?: unknown
  path?: unknown
  runID?: unknown
  args?: unknown
  agent?: unknown
  model?: unknown
  scope?: unknown
}

interface ToolCallContext {
  sessionID: string
  agent?: string
  signal?: AbortSignal
}

function stringField(input: Record<string, unknown>, field: string): string | undefined {
  const value = input[field]
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new WorkflowError(`\`${field}\` must be a string.`)
  return value
}

function describeSnapshotStatus(run: WorkflowRunSnapshot): string {
  const lines: string[] = []
  lines.push(`runID: ${run.id}`)
  lines.push(`workflow: ${run.name} — ${run.description}`)
  lines.push(`status: ${run.status}`)
  if (run.startedAt !== undefined) {
    const end = run.finishedAt ?? Date.now()
    lines.push(`duration: ${formatDuration(end - run.startedAt)}`)
  }
  lines.push(`attempt: ${run.attempt}${run.resumable ? " · resumable" : ""}`)
  lines.push(
    `usage: ${run.agents.length} agent(s) (${run.usage.executedAgents} executed, ${run.usage.replayedAgents} replayed, ${run.usage.failedAgents} failed)`,
  )
  if ((run.tokens && totalTokens(run.tokens) > 0) || (run.cost ?? 0) > 0) {
    const parts: string[] = []
    if (run.tokens && totalTokens(run.tokens) > 0) parts.push(`${formatTokensFull(totalTokens(run.tokens))} tokens`)
    if ((run.cost ?? 0) > 0) parts.push(formatUsd(run.cost ?? 0))
    lines.push(`tokens & cost: ${parts.join(" · ")}`)
  }
  if (run.learning.reflected) lines.push(`learning: reflected, ${run.learning.lessonsAdded} new lesson(s) saved`)
  else if (run.learning.error) lines.push(`learning: reflection failed (${run.learning.error})`)

  lines.push("")
  lines.push("## Sections")
  if (run.sections.length === 0) {
    const planned = run.plan.length > 0 ? ` Planned: ${run.plan.join(" → ")}.` : ""
    lines.push(`(no section started yet).${planned}`)
  } else {
    for (const section of run.sections) {
      lines.push(
        `- #${section.index + 1} ${section.title}${section.iteration > 1 ? ` (round ${section.iteration})` : ""} [${section.status}]${section.summary ? ` — ${section.summary}` : ""}`,
      )
    }
  }
  if (run.plan.length > 0 && run.sections.length > 0) {
    lines.push(`Planned sections: ${run.plan.join(" → ")}`)
  }

  lines.push("")
  lines.push("## Agents")
  if (run.agents.length === 0) lines.push("(none started yet)")
  else {
    const agents = run.agents.length > 40 ? run.agents.slice(-40) : run.agents
    if (run.agents.length > agents.length) lines.push(`(showing the last ${agents.length} of ${run.agents.length})`)
    for (const agent of agents) {
      const state = agent.status === "running" && agent.startedAt !== undefined ? `${agent.status} ${formatDuration(Date.now() - agent.startedAt)}` : agent.status
      const agentUsage = formatUsageCompact({ tokens: agent.tokens, cost: agent.cost })
      const result = agent.error ? `error: ${truncateText(oneLine(agent.error), 220)}` : agent.resultPreview ? truncateText(oneLine(agent.resultPreview), 260) : ""
      lines.push(
        `- [${agent.sectionTitle}${agent.sectionIteration > 1 ? ` #${agent.sectionIteration}` : ""}] ${agent.label} (${agent.agent}${agent.replayed ? ", replayed" : ""}) — ${state}${agentUsage ? ` · ${agentUsage}` : ""}${result ? `: ${result}` : ""}${agent.childSessionID ? ` · session ${agent.childSessionID}` : ""}`,
      )
    }
  }

  if (run.knowledge.length > 0) {
    lines.push("")
    lines.push(`## Shared knowledge (${run.knowledge.length} entries)`)
    for (const entry of run.knowledge.slice(-15)) {
      const label = entry.kind === "note" ? `note:${entry.key ?? "?"}` : entry.label ?? entry.key ?? entry.kind
      lines.push(`- [${entry.section ?? "?"} / ${label}] ${truncateText(entry.summary, 240)}`)
    }
    if (run.knowledge.length > 15) lines.push(`- … ${run.knowledge.length - 15} earlier entries omitted`)
  }

  if (run.error) {
    lines.push("")
    lines.push("## Error")
    lines.push(truncateText(run.error, 3000))
  }
  if (run.feedbacks && run.feedbacks.length > 0) {
    lines.push("")
    lines.push(`## Feedback (${run.feedbacks.length})`)
    for (const feedback of run.feedbacks) {
      const status =
        feedback.status === "filed"
          ? `filed as #${feedback.issueNumber ?? "?"}${feedback.issueUrl ? ` (${feedback.issueUrl})` : ""}`
          : feedback.status === "deduped"
            ? `matched existing issue #${feedback.issueNumber ?? "?"}${feedback.issueUrl ? ` (${feedback.issueUrl})` : ""}`
            : `not filed: ${truncateText(oneLine(feedback.error ?? "unknown error"), 220)}`
      lines.push(`- [${feedback.kind}] ${truncateText(oneLine(feedback.summary), 160)} — ${status}`)
    }
  }
  if (run.result !== undefined) {
    lines.push("")
    lines.push("## Result")
    const text = typeof run.result === "string" ? run.result : JSON.stringify(run.result, null, 2)
    lines.push(truncateText(text, 12000))
  }
  if (run.logs.length > 0) {
    lines.push("")
    lines.push(`## Log (last ${Math.min(10, run.logs.length)})`)
    for (const entry of run.logs.slice(-10)) lines.push(`- ${truncateText(oneLine(entry), 300)}`)
  }
  return lines.join("\n")
}

function describeUpdateStatus(info: WorkflowUpdateInfo): string {
  const lines: string[] = []
  lines.push(
    `Workflows v${info.current} — ${info.mode === "managed" ? "managed install" : `${info.mode} copy`}${info.managed ? " (self-update enabled)" : " (read-only for update installs)"}; autoUpdate ${info.autoUpdate ? "on" : "off"}.`,
  )
  if (info.justUpdated) lines.push(`Just updated from v${info.justUpdated.from} to v${info.justUpdated.to}.`)
  if (info.latest) {
    if (info.available && !info.dismissed) lines.push(`Update available: v${info.latest}`)
    else if (info.available && info.dismissed) lines.push(`Update v${info.latest} is available (dismissed).`)
    else if (info.status === "installed") lines.push(`v${info.latest} is installed and will be active after reload.`)
    else lines.push(`Up to date; latest release is v${info.latest}.`)
  } else if (info.status === "disabled") {
    lines.push("Automatic update checks are disabled (autoUpdate: false).")
  } else if (info.checkedAt) {
    lines.push("No newer GitHub release found.")
  } else {
    lines.push("No update check has run yet.")
  }
  lines.push(`Status: ${info.status}${info.busy ? " (workflow active)" : ""}`)
  if (info.checkedAt) lines.push(`Last checked: ${new Date(info.checkedAt).toISOString()}`)
  if (info.releaseUrl) lines.push(`Release: ${info.releaseUrl}`)
  if (info.releaseNotes) lines.push(`Notes:\n${info.releaseNotes}`)
  if (info.error) lines.push(`Error: ${info.error}`)
  if (info.available && !info.managed) {
    lines.push("Install the managed copy (see the README install section) to enable automatic updates.")
  }
  return lines.join("\n")
}

function summarizeRunList(runs: WorkflowRunSnapshot[]): string {
  if (runs.length === 0) return "No workflow runs are recorded for this session."
  return runs
    .map((run) => {
      const active = run.sections.find((section) => section.status === "running")
      const extra = active ? ` · now: ${active.title}${active.iteration > 1 ? ` #${active.iteration}` : ""}` : ""
      return `- ${run.id} · ${run.name} · ${run.status}${extra} · ${run.agents.length} agent(s) · ${run.sections.length} section(s)`
    })
    .join("\n")
}

export function buildWorkflowTool(deps: ToolDeps) {
  const { service, directory } = deps
  return {
    name: WORKFLOW_TOOL,
    description: [
      "Run and manage Workflows: background swarms of subagents orchestrated by a JavaScript script with ordered sections, parallel fan-out, shared knowledge passed from earlier agents to later ones, loops and persistent self-improvement.",
      "Use a workflow for large or repeatable multi-agent jobs (repo-wide audits, adversarial verification, find->verify->fix->verify->integrate loops, research fan-out) or when the user asks for a workflow / ultracode.",
      "",
      "Actions:",
      '- "start": run a workflow. Provide exactly one of `script` (inline JS source), `name` (saved or built-in workflow, e.g. "bug-hunt"), or `path` (script file). Optional `args` (JSON), `agent` (subagent id) and `model`. Returns immediately with a runID; the run continues in the background and a <background-result kind="workflow"> message arrives when it finishes.',
      '- "guide": read the full workflow script authoring reference. Call this before writing a new script.',
      '- "status": pass `runID` for full state, or omit it to list runs for this session.',
      '- "list": list runs for this session.',
      '- "cancel" / "pause" / "resume": control a run by `runID`. Resume replays completed agent calls from the journal; it also works on failed/cancelled/interrupted runs.',
      '- "save": save `script` (or a finished `runID`) as a reusable workflow in .opencode/workflows (scope "project", default) or ~/.config/opencode/workflows (scope "global").',
      '- "memory": read the persistent lessons/facts saved for workflow `name`.',
      '- "update": inspect, check or install plugin updates from GitHub releases. Optional `mode`: "status" (default), "check", "apply" or "dismiss". Managed installs update automatically when idle; other copies can check but not self-install.',
      "",
      "Scripts start with `export const meta = { name, description, sections? }` followed by plain JS with top-level await: agent(prompt, { label, section?, schema?, agent?, model?, retries?, knowledge? }), section(title), parallel(items, fn)/parallel(tasks), pipeline(items, ...stages), log(), knowledge, memory, args. Workflow agents are real child sessions and appear in the Subagents view. Later agents automatically receive a shared-knowledge brief of earlier results, plus lessons learned from previous runs.",
    ].join("\n"),
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          enum: ["start", "status", "list", "cancel", "pause", "resume", "save", "guide", "memory", "update"],
          description: "Operation to perform.",
        },
        mode: {
          type: "string",
          enum: ["status", "check", "apply", "dismiss"],
          description: 'Update operation for action "update" (default "status").',
        },
        script: {
          type: "string",
          description: "Workflow script source (for action start, or save).",
        },
        name: {
          type: "string",
          description: "Saved or bundled workflow name (start, memory) or name to save as (save).",
        },
        path: {
          type: "string",
          description: "Path to a workflow script file, absolute or relative to the project directory (start).",
        },
        runID: {
          type: "string",
          description: "Workflow run id (status, cancel, pause, resume, save).",
        },
        args: {
          description: "JSON arguments passed to the workflow script as the `args` global (start).",
        },
        agent: {
          type: "string",
          description: "Default subagent id for agents in this run (start). Defaults to workflow-worker.",
        },
        model: {
          type: "string",
          description: "Default model in providerID/modelID[#variant] form for this run (start).",
        },
        scope: {
          type: "string",
          enum: ["project", "global"],
          description: "Where to save the workflow (save). Defaults to project.",
        },
      },
      required: ["action"],
    },
    options: { codemode: false },
    async execute(rawInput: WorkflowToolInput, context: ToolCallContext): Promise<ToolTextResult> {
      if (typeof rawInput !== "object" || rawInput === null) throw new WorkflowError("Invalid workflow tool input.")
      const input = rawInput as Record<string, unknown>
      const action = stringField(input, "action")
      if (!action) throw new WorkflowError("`action` is required.")
      const sessionID = context.sessionID

      switch (action) {
        case "guide": {
          return {
            content: WORKFLOW_AUTHORING_GUIDE,
            metadata: { action, length: WORKFLOW_AUTHORING_GUIDE.length },
          }
        }
        case "start": {
          const script = stringField(input, "script")
          const name = stringField(input, "name")
          const scriptPath = stringField(input, "path")
          const agent = stringField(input, "agent")
          const model = stringField(input, "model")
          const run = await service.start({
            sessionID,
            directory,
            ...(script === undefined ? {} : { script }),
            ...(name === undefined ? {} : { name }),
            ...(scriptPath === undefined ? {} : { path: scriptPath }),
            ...(input.args === undefined ? {} : { args: input.args }),
            ...(agent === undefined ? {} : { agent }),
            ...(model === undefined ? {} : { model }),
          })
          const lines = [
            `Workflow "${run.name}" started in the background.`,
            `runID: ${run.id}`,
            `status: ${run.status}`,
            run.plan.length > 0 ? `planned sections: ${run.plan.join(" → ")}` : undefined,
            "",
            "Workflow agents run as real child sessions under this session and appear in the Subagents view; later agents automatically receive shared knowledge from earlier sections.",
            `A <background-result kind="workflow" runID="${run.id}"> message will arrive when the run completes, fails or is cancelled. Do not poll it or duplicate its work; continue with non-overlapping work or end your response.`,
            'Use workflow({action:"status", runID:"' + run.id + '"}) only if the user asks for progress.',
          ].filter((line): line is string => line !== undefined)
          return {
            content: lines.join("\n"),
            metadata: { action, runID: run.id, workflow: run.name, status: run.status, sessionID },
          }
        }
        case "status": {
          const runID = stringField(input, "runID")
          if (runID !== undefined) {
            const run = service.runtime.get(runID)
            if (!run || run.sessionID !== sessionID) {
              throw new WorkflowError(`Workflow run not found for this session: ${runID}`)
            }
            const snapshot = service.runtime.snapshots({ runID })[0]!
            return {
              content: describeSnapshotStatus(snapshot),
              metadata: { action, runID, status: snapshot.status, workflow: snapshot.name },
            }
          }
          const response = service.snapshot({ sessionID })
          return {
            content: summarizeRunList(response.runs),
            metadata: { action, count: response.runs.length },
          }
        }
        case "list": {
          const response = service.snapshot({ sessionID })
          return {
            content: summarizeRunList(response.runs),
            metadata: { action, count: response.runs.length },
          }
        }
        case "cancel":
        case "pause":
        case "resume": {
          const runID = stringField(input, "runID")
          if (!runID) throw new WorkflowError(`\`runID\` is required for action "${action}".`)
          const existing = service.runtime.get(runID)
          if (!existing || existing.sessionID !== sessionID) {
            throw new WorkflowError(`Workflow run not found for this session: ${runID}`)
          }
          const snapshot = await service.control(runID, action)
          return {
            content: `Workflow run ${runID} (${snapshot.name}) is now ${snapshot.status}.`,
            metadata: { action, runID, status: snapshot.status, workflow: snapshot.name },
          }
        }
        case "save": {
          const script = stringField(input, "script")
          const runID = stringField(input, "runID")
          const name = stringField(input, "name")
          const scopeRaw = stringField(input, "scope")
          if (scopeRaw !== undefined && scopeRaw !== "project" && scopeRaw !== "global") {
            throw new WorkflowError('`scope` must be "project" or "global".')
          }
          const saved = await service.save({
            ...(script === undefined ? {} : { script }),
            ...(runID === undefined ? {} : { runID }),
            ...(name === undefined ? {} : { name }),
            ...(scopeRaw === undefined ? {} : { scope: scopeRaw }),
          })
          return {
            content: `Saved workflow "${saved.info.name}" (${saved.info.source}) to ${saved.path}.\nIt can now be started with workflow({action:"start", name:"${saved.info.name}"}) or /workflow ${saved.info.name}.`,
            metadata: { action, workflow: saved.info.name, path: saved.path, scope: saved.info.source },
          }
        }
        case "memory": {
          const name = stringField(input, "name")
          if (!name) throw new WorkflowError('`name` is required for action "memory".')
          const doc = await service.memoryFor(name)
          const summary = {
            name,
            lessons: doc.lessons.map((lesson) => lesson.text),
            facts: Object.fromEntries(Object.entries(doc.entries).map(([key, entry]) => [key, entry.value])),
            recentRuns: doc.runs,
            updatedAt: doc.updatedAt,
          }
          return {
            content: truncateText(JSON.stringify(summary, null, 2), 14000),
            metadata: { action, name, lessons: doc.lessons.length, facts: Object.keys(doc.entries).length },
          }
        }
        case "update": {
          if (!deps.update) throw new WorkflowError("Update management is not available in this configuration.")
          const mode = stringField(input, "mode") ?? "status"
          if (mode !== "status" && mode !== "check" && mode !== "apply" && mode !== "dismiss") {
            throw new WorkflowError('`mode` must be "status", "check", "apply" or "dismiss".')
          }
          try {
            const info =
              mode === "check"
                ? await deps.update.check({ force: true })
                : mode === "apply"
                  ? await deps.update.apply()
                  : mode === "dismiss"
                    ? await deps.update.dismiss()
                    : deps.update.info()
            return {
              content: describeUpdateStatus(info),
              metadata: {
                action,
                mode,
                current: info.current,
                ...(info.latest === undefined ? {} : { latest: info.latest }),
                available: info.available,
                status: info.status,
                installMode: info.mode,
                managed: info.managed,
              },
            }
          } catch (error) {
            if (error instanceof UpdateError) throw new WorkflowError(error.message)
            throw error
          }
        }
        default:
          throw new WorkflowError(`Unknown workflow action "${action}".`)
      }
    },
  }
}

export function buildWorkflowResultTool(gateway: ResultGateway) {
  return {
    name: WORKFLOW_RESULT_TOOL,
    description:
      "Submit the validated structured result of a workflow agent. Only available to workflow agents launched with a JSON Schema; its input schema is defined by the workflow script. Call it once when done, with the result under the `result` key.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        result: { description: "The structured result matching the schema from your task prompt." },
      },
      required: ["result"],
    },
    options: { codemode: false },
    async execute(rawInput: unknown, context: ToolCallContext): Promise<ToolTextResult> {
      if (typeof rawInput !== "object" || rawInput === null || !("result" in rawInput)) {
        throw new WorkflowError('Call workflow_result with {"result": ...}.')
      }
      const input = rawInput as { result: unknown }
      const outcome = gateway.submitStructuredResult(context.sessionID, input.result)
      if (!outcome.ok) {
        throw new Error(outcome.message)
      }
      return {
        content:
          "Result accepted and validated against the workflow schema. Finish your turn now with a brief confirmation; do not repeat the full result.",
        metadata: { accepted: true },
      }
    },
  }
}

export function formatToolError(error: unknown): string {
  return error instanceof Error ? errorMessage(error) : errorMessage(error)
}
