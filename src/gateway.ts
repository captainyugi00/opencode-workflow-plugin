import type { JsonValue, WorkflowCostUsage } from "./types.ts"
import type { JsonSchema } from "./schema.ts"
import { validateJsonSchema } from "./schema.ts"
import { WorkflowAgentError, WorkflowCancelledError, errorMessage } from "./errors.ts"
import { cloneJson, truncateText, toJsonValue } from "./json.ts"
import type { AgentGateway, AgentRunRequest, AgentRunResult } from "./runtime.ts"
import { WORKFLOW_RESULT_TOOL } from "./prompt.ts"
import {
  addTokenUsage,
  emptyTokenUsage,
  hasCostUsage,
  normalizeCostUsage,
  normalizeTokenUsage,
  sameCostUsage,
} from "./usage.ts"

/** Key in a child session's metadata that marks it as a workflow agent. */
export const WORKFLOW_METADATA_KEY = "workflows"
/**
 * OpenCode's internal child-session marker (see `CodeModeAgents.sessionMarker` in core).
 * Marking workflow children as Code Mode "agent" children makes them finish quietly
 * instead of each sending a separate `<background-result kind="subagent">` message to
 * the parent session; the workflow runtime sends one consolidated report itself.
 */
const QUIET_CHILD_METADATA_KEY = "codemodeAgent"

export interface WorkflowChildMarker {
  runID: string
  workflow: string
  label: string
  sectionTitle: string
  sectionIteration: number
  structured: boolean
}

export interface GatewayModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface GatewayAgentInfo {
  id: string
  name?: string
  mode?: string
  model?: GatewayModelRef
}

export interface GatewayMessage {
  id?: string
  type?: string
  content?: unknown
  error?: { type?: string; message?: string }
  text?: string
  cost?: number
  tokens?: unknown
}

export interface GatewayEvent {
  type: string
  data?: {
    sessionID?: string
    error?: { type?: string; message?: string }
    reason?: string
    cost?: number
    tokens?: unknown
    source?: string
  }
}

/**
 * The subset of the OpenCode plugin context the gateway needs. Kept structural
 * so unit tests can supply a deterministic fake and the server plugin can pass
 * its real context after a narrow cast.
 */
export interface GatewayHost {
  session: {
    create(input: {
      parentID?: string | null
      title?: string | null
      agent?: string | null
      model?: GatewayModelRef | null
      metadata?: Record<string, unknown> | null
      permissions?: ReadonlyArray<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }> | null
    }): Promise<{ id: string; [key: string]: unknown }>
    get(input: { sessionID: string }): Promise<{
      id: string
      model?: GatewayModelRef
      metadata?: Record<string, unknown>
      cost?: number
      tokens?: unknown
    }>
    update?(input: { sessionID: string; metadata?: Record<string, unknown> }): Promise<unknown>
    prompt(input: {
      sessionID: string
      text: string
      metadata?: Record<string, unknown>
      delivery?: "steer" | "queue"
    }): Promise<unknown>
    wait(input: { sessionID: string }): Promise<unknown>
    context(input: { sessionID: string }): Promise<GatewayMessage[]>
    interrupt(input: { sessionID: string }): Promise<unknown>
  }
  event: {
    subscribe(options?: {
      types?: string[]
      signal?: AbortSignal
    }): AsyncIterable<GatewayEvent>
  }
  agent: {
    list(): Promise<GatewayAgentInfo[]>
  }
}

interface TerminalEvent {
  type: "succeeded" | "failed" | "interrupted"
  error?: { type?: string; message?: string }
  reason?: string
}

interface TerminalWaiter {
  promise: Promise<TerminalEvent>
  cancel: () => void
}

interface ActiveChild {
  sessionID: string
  runID: string
  workflowName: string
  sectionTitle: string
  sectionIteration: number
  agent: string
  model?: string
  structured: boolean
  schema?: JsonSchema
  label: string
  accepted?: JsonValue
  usage?: WorkflowCostUsage
  onUsage?: (usage: WorkflowCostUsage) => void
}

export interface ActiveWorkflowAgent {
  sessionID: string
  runID: string
  workflowName: string
  sectionTitle: string
  sectionIteration: number
  label: string
  agent: string
  model?: string
  structured: boolean
}

export interface ParsedToolPart {
  name: string
  status: string
  input?: Record<string, unknown>
  content?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseModelRef(input: string): GatewayModelRef {
  const hash = input.indexOf("#")
  const ref = hash === -1 ? input : input.slice(0, hash)
  const variant = hash === -1 ? undefined : input.slice(hash + 1)
  const slash = ref.indexOf("/")
  if (slash <= 0 || slash === ref.length - 1) {
    throw new WorkflowAgentError(`Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`)
  }
  const providerID = ref.slice(0, slash)
  const id = ref.slice(slash + 1)
  return variant ? { providerID, id, variant } : { providerID, id }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (typeof timer.unref === "function") timer.unref()
  })
}

function isAssistantMessage(message: GatewayMessage): boolean {
  return message.type === "assistant"
}

function assistantText(message: GatewayMessage): string {
  if (!Array.isArray(message.content)) return typeof message.text === "string" ? message.text : ""
  const parts: string[] = []
  for (const part of message.content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") parts.push(part.text)
  }
  return parts.join("\n").trim()
}

/** Return assistant messages that came after `baselineID` (or all when no baseline). */
export function assistantMessagesAfter(messages: readonly GatewayMessage[], baselineID: string | undefined): GatewayMessage[] {
  const assistants = messages.filter(isAssistantMessage)
  if (baselineID === undefined) return assistants
  const index = assistants.findIndex((message) => message.id === baselineID)
  if (index === -1) return assistants
  return assistants.slice(index + 1)
}

function lastAssistantId(messages: readonly GatewayMessage[]): string | undefined {
  const assistants = messages.filter(isAssistantMessage)
  return assistants.at(-1)?.id
}

/** Sum step usage from assistant messages (fallback when session.get does not expose session totals). */
function usageFromMessages(messages: readonly GatewayMessage[]): WorkflowCostUsage | undefined {
  let found = false
  let tokens = emptyTokenUsage()
  let cost = 0
  for (const message of messages) {
    if (!isAssistantMessage(message)) continue
    if (message.tokens === undefined && message.cost === undefined) continue
    found = true
    tokens = addTokenUsage(tokens, normalizeTokenUsage(message.tokens))
    if (typeof message.cost === "number" && Number.isFinite(message.cost) && message.cost > 0) cost += message.cost
  }
  if (!found) return undefined
  const usage: WorkflowCostUsage = { tokens, cost }
  return hasCostUsage(usage) ? usage : undefined
}

function toolParts(message: GatewayMessage): ParsedToolPart[] {
  if (!Array.isArray(message.content)) return []
  const output: ParsedToolPart[] = []
  for (const part of message.content) {
    if (!isRecord(part) || part.type !== "tool" || typeof part.name !== "string") continue
    const state = isRecord(part.state) ? part.state : {}
    const status = typeof state.status === "string" ? state.status : "unknown"
    const input = isRecord(state.input) ? state.input : undefined
    output.push({ name: part.name, status, ...(input === undefined ? {} : { input }), content: state.content })
  }
  return output
}

function errorTextFromContent(content: unknown): string | undefined {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const texts = content
      .filter((part): part is { type?: string; text?: string } => isRecord(part) && part.type === "text")
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
    if (texts.length > 0) return texts.join("\n")
  }
  return undefined
}

function modelFromSource(source: { providerID?: unknown; id?: unknown; variant?: unknown } | undefined): GatewayModelRef | undefined {
  if (!source || typeof source.providerID !== "string" || typeof source.id !== "string") return undefined
  return typeof source.variant === "string"
    ? { providerID: source.providerID, id: source.id, variant: source.variant }
    : { providerID: source.providerID, id: source.id }
}

function buildChildTitle(request: Pick<AgentRunRequest, "workflowName" | "sectionTitle" | "sectionIteration" | "label">): string {
  const section = `${request.sectionTitle}${request.sectionIteration > 1 ? ` #${request.sectionIteration}` : ""}`
  return truncateText(`[${request.workflowName}] ${section} - ${request.label}`, 120)
}

function schemaMismatchMessage(errors: string[]): string {
  return errors.length > 0 ? errors.slice(0, 8).join("; ") : "value does not match the required schema"
}

/**
 * OpenCode-backed agent gateway. Each workflow agent is a real child session
 * under the workflow caller's session, so it appears in the built-in Subagents
 * view of both the TUI and Desktop apps. Structured agents submit results via
 * the `workflow_result` tool, validated against their JSON Schema.
 */
export class OpenCodeGateway implements AgentGateway {
  private readonly host: GatewayHost
  private readonly waiters = new Map<string, Set<(event: TerminalEvent) => void>>()
  private readonly active = new Map<string, ActiveChild>()
  private readonly structuredSessions = new Set<string>()
  private loop: AbortController | undefined
  private loopPromise: Promise<void> | undefined

  constructor(host: GatewayHost) {
    this.host = host
  }

  /** Start listening for terminal session events. Call once during plugin setup. */
  start(): void {
    if (this.loop) return
    this.loop = new AbortController()
    this.loopPromise = this.listen(this.loop.signal)
  }

  async stop(): Promise<void> {
    this.loop?.abort()
    try {
      await this.loopPromise
    } catch {
      // aborted
    }
    this.loop = undefined
    this.loopPromise = undefined
    for (const child of this.active.values()) {
      await this.interruptQuietly(child.sessionID)
    }
    this.active.clear()
    this.structuredSessions.clear()
    this.waiters.clear()
  }

  private async listen(signal: AbortSignal): Promise<void> {
    const types = [
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.usage.updated",
    ]
    try {
      for await (const event of this.host.event.subscribe({ types, signal })) {
        if (signal.aborted) break
        const sessionID = event.data?.sessionID
        if (!sessionID) continue
        if (event.type === "session.usage.updated") {
          if (event.data?.cost !== undefined || event.data?.tokens !== undefined) {
            this.dispatchUsage(sessionID, normalizeCostUsage(event.data.tokens, event.data.cost))
          }
          continue
        }
        let terminal: TerminalEvent | undefined
        if (event.type === "session.execution.succeeded") terminal = { type: "succeeded" }
        else if (event.type === "session.execution.failed") {
          terminal = {
            type: "failed",
            ...(event.data?.error ? { error: event.data.error } : {}),
          }
        } else if (event.type === "session.execution.interrupted") {
          terminal = { type: "interrupted", ...(event.data?.reason ? { reason: event.data.reason } : {}) }
        }
        if (terminal) this.dispatchTerminal(sessionID, terminal)
      }
    } catch (error) {
      if (!signal.aborted) {
        console.error("[workflows] session event listener stopped:", errorMessage(error))
      }
    }
  }

  private dispatchUsage(sessionID: string, usage: WorkflowCostUsage): void {
    const active = this.active.get(sessionID)
    if (!active || !hasCostUsage(usage)) return
    if (sameCostUsage(active.usage, usage)) return
    active.usage = usage
    try {
      active.onUsage?.(usage)
    } catch {
      // usage callbacks must never break the gateway
    }
  }

  /** Read session usage totals (or sum message usage) and optionally publish them. */
  private async captureUsage(
    sessionID: string,
    options: {
      messages?: readonly GatewayMessage[]
      active?: ActiveChild
      notify?: boolean
      force?: boolean
    } = {},
  ): Promise<WorkflowCostUsage | undefined> {
    let usage: WorkflowCostUsage | undefined
    try {
      const info = await this.host.session.get({ sessionID })
      if (info && (info.tokens !== undefined || typeof info.cost === "number")) {
        const normalized = normalizeCostUsage(info.tokens, info.cost)
        if (hasCostUsage(normalized)) usage = normalized
      }
    } catch {
      // fall through to transcript-based usage
    }
    if (!usage) {
      let messages = options.messages
      if (!messages) {
        try {
          messages = await this.host.session.context({ sessionID })
        } catch {
          messages = undefined
        }
      }
      if (messages) usage = usageFromMessages(messages)
    }
    const active = options.active
    if (usage && active) {
      const changed = !sameCostUsage(active.usage, usage)
      if (changed || options.force === true) {
        active.usage = usage
        if (options.notify !== false) {
          try {
            active.onUsage?.(usage)
          } catch {
            // ignore callback failures
          }
        }
      }
    }
    return usage
  }

  private dispatchTerminal(sessionID: string, event: TerminalEvent): void {
    const set = this.waiters.get(sessionID)
    if (!set) return
    const handlers = [...set]
    set.clear()
    for (const handler of handlers) {
      try {
        handler(event)
      } catch {
        // A waiter must never break the event loop.
      }
    }
  }

  private createTerminalWaiter(sessionID: string): TerminalWaiter {
    let handler: ((event: TerminalEvent) => void) | undefined
    let settled = false
    const promise = new Promise<TerminalEvent>((resolve) => {
      handler = (event) => {
        if (settled) return
        settled = true
        resolve(event)
      }
      const set = this.waiters.get(sessionID) ?? new Set<(event: TerminalEvent) => void>()
      set.add(handler)
      this.waiters.set(sessionID, set)
    })
    return {
      promise,
      cancel: () => {
        settled = true
        if (!handler) return
        const set = this.waiters.get(sessionID)
        if (set) {
          set.delete(handler)
          if (set.size === 0) this.waiters.delete(sessionID)
        }
      },
    }
  }

  /** True while the session is an active structured workflow agent (used to scope the result tool). */
  isStructuredSession(sessionID: string): boolean {
    return this.structuredSessions.has(sessionID)
  }

  /** Details of an active workflow child session (used to scope and contextualize workflow_feedback). */
  activeAgent(sessionID: string): ActiveWorkflowAgent | undefined {
    const child = this.active.get(sessionID)
    if (!child) return undefined
    return {
      sessionID,
      runID: child.runID,
      workflowName: child.workflowName,
      sectionTitle: child.sectionTitle,
      sectionIteration: child.sectionIteration,
      label: child.label,
      agent: child.agent,
      ...(child.model === undefined ? {} : { model: child.model }),
      structured: child.structured,
    }
  }

  /** Inspect a child session's workflow metadata marker, if any. */
  markerFor(metadata: Readonly<Record<string, unknown>> | undefined): WorkflowChildMarker | undefined {
    const raw = metadata?.[WORKFLOW_METADATA_KEY]
    if (!isRecord(raw)) return undefined
    if (
      typeof raw.runID !== "string" ||
      typeof raw.workflow !== "string" ||
      typeof raw.label !== "string" ||
      typeof raw.sectionTitle !== "string"
    ) {
      return undefined
    }
    return {
      runID: raw.runID,
      workflow: raw.workflow,
      label: raw.label,
      sectionTitle: raw.sectionTitle,
      sectionIteration: typeof raw.sectionIteration === "number" ? raw.sectionIteration : 1,
      structured: raw.structured === true,
    }
  }

  /**
   * Called by the `workflow_result` tool. Validates against the active agent's
   * schema and stores the accepted value for the gateway's wait loop.
   */
  submitStructuredResult(
    sessionID: string,
    result: unknown,
  ): { ok: true } | { ok: false; errors: string[]; message: string } {
    const child = this.active.get(sessionID)
    if (!child || !child.structured || !child.schema) {
      return {
        ok: false,
        errors: ["not a structured workflow agent"],
        message: "workflow_result only works inside a running workflow agent that was given a schema.",
      }
    }
    const value = toJsonValue(result, "result")
    const validation = validateJsonSchema(child.schema, value)
    if (!validation.valid) {
      const message = `The result does not match the required schema: ${schemaMismatchMessage(validation.errors)}`
      return { ok: false, errors: validation.errors, message }
    }
    child.accepted = value
    return { ok: true }
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    const signal = request.signal
    if (signal.aborted) throw new WorkflowCancelledError("Workflow cancelled")

    // Validate the requested agent before creating a child session.
    let agents: GatewayAgentInfo[]
    try {
      agents = await this.host.agent.list()
    } catch (error) {
      throw new WorkflowAgentError(`Could not list agents: ${errorMessage(error)}`)
    }
    const agent = agents.find((entry) => entry.id === request.agent)
    if (!agent) {
      const available = agents
        .filter((entry) => entry.mode !== "primary")
        .map((entry) => entry.id)
        .slice(0, 20)
      throw new WorkflowAgentError(
        `Unknown workflow agent "${request.agent}". Available subagent ids: ${available.join(", ") || "(none)"}.`,
      )
    }
    if (agent.mode === "primary") {
      throw new WorkflowAgentError(`Agent "${request.agent}" is a primary agent and cannot run as a subagent.`)
    }
    if (signal.aborted) throw new WorkflowCancelledError("Workflow cancelled")

    let parent: { model?: GatewayModelRef } | undefined
    try {
      parent = await this.host.session.get({ sessionID: request.parentSessionID })
    } catch (error) {
      throw new WorkflowAgentError(`Parent session not found: ${request.parentSessionID} (${errorMessage(error)})`)
    }
    let requestedModel: GatewayModelRef | undefined
    if (request.model) {
      try {
        requestedModel = parseModelRef(request.model)
      } catch (error) {
        throw error instanceof WorkflowAgentError ? error : new WorkflowAgentError(errorMessage(error))
      }
    }
    const model = requestedModel ?? modelFromSource(agent.model) ?? modelFromSource(parent?.model)
    if (signal.aborted) throw new WorkflowCancelledError("Workflow cancelled")

    const marker: WorkflowChildMarker = {
      runID: request.runID,
      workflow: request.workflowName,
      label: request.label,
      sectionTitle: request.sectionTitle,
      sectionIteration: request.sectionIteration,
      structured: request.schema !== undefined,
    }
    let child: { id: string }
    try {
      child = await this.host.session.create({
        parentID: request.parentSessionID,
        title: buildChildTitle(request),
        agent: request.agent,
        ...(model === undefined ? {} : { model }),
        metadata: { [WORKFLOW_METADATA_KEY]: marker },
      })
    } catch (error) {
      throw new WorkflowAgentError(`Could not create workflow agent session: ${errorMessage(error)}`)
    }
    const sessionID = child.id
    if (this.host.session.update) {
      try {
        await this.host.session.update({
          sessionID,
          metadata: {
            [WORKFLOW_METADATA_KEY]: marker,
            [QUIET_CHILD_METADATA_KEY]: { childID: sessionID, structured: false, kind: "agent" },
          },
        })
      } catch (error) {
        // Without the quiet marker each child would also report itself to the parent as a
        // subagent; the workflow still works, the parent just sees extra notices.
        console.error("[workflows] could not mark workflow child session quiet:", errorMessage(error))
      }
    }
    request.onSessionCreated?.(sessionID)

    const active: ActiveChild = {
      sessionID,
      runID: request.runID,
      workflowName: request.workflowName,
      sectionTitle: request.sectionTitle,
      sectionIteration: request.sectionIteration,
      agent: request.agent,
      ...(request.model === undefined ? {} : { model: request.model }),
      structured: request.schema !== undefined,
      ...(request.schema === undefined ? {} : { schema: request.schema }),
      label: request.label,
      ...(request.onUsage ? { onUsage: request.onUsage } : {}),
    }
    this.active.set(sessionID, active)
    if (active.structured) this.structuredSessions.add(sessionID)

    const maxAttempts = 1 + Math.max(0, Math.min(3, request.retries))
    try {
      let lastSchemaError: string | undefined
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (signal.aborted) throw new WorkflowCancelledError("Workflow cancelled")
        let before: GatewayMessage[]
        try {
          before = await this.host.session.context({ sessionID })
        } catch (error) {
          throw new WorkflowAgentError(`Could not read workflow agent session: ${errorMessage(error)}`)
        }
        const baseline = lastAssistantId(before)
        active.accepted = undefined

        const promptText =
          attempt === 1
            ? request.prompt
            : structuredReminder(request, lastSchemaError, attempt, maxAttempts)

        const waiter = this.createTerminalWaiter(sessionID)
        try {
          try {
            await this.host.session.prompt({ sessionID, text: promptText })
          } catch (error) {
            if (signal.aborted) throw new WorkflowCancelledError("Workflow cancelled")
            throw new WorkflowAgentError(`Could not prompt workflow agent: ${errorMessage(error)}`)
          }
          await this.waitSettled(sessionID, waiter, baseline, request.timeoutMs, signal, async () => {
            await this.captureUsage(sessionID, { active, notify: true })
          })
        } catch (error) {
          if (error instanceof WorkflowCancelledError || signal.aborted) {
            await this.interruptQuietly(sessionID)
            throw new WorkflowCancelledError("Workflow cancelled")
          }
          if (error instanceof WorkflowAgentError && error.code === "timeout") {
            await this.interruptQuietly(sessionID)
          }
          throw error
        } finally {
          waiter.cancel()
        }

        let messages: GatewayMessage[]
        try {
          await this.host.session.wait({ sessionID }).catch(() => undefined)
          messages = await this.host.session.context({ sessionID })
        } catch (error) {
          throw new WorkflowAgentError(`Could not read workflow agent result: ${errorMessage(error)}`)
        }
        const newAssistants = assistantMessagesAfter(messages, baseline)
        const last = newAssistants.at(-1)
        if (last?.error) {
          throw new WorkflowAgentError(
            `Workflow agent "${request.label}" failed: ${last.error.message ?? last.error.type ?? "unknown error"}`,
            { code: last.error.type ?? "agent_failed" },
          )
        }
        const text = last ? assistantText(last) : ""

        if (!active.structured || !request.schema) {
          const usage = (await this.captureUsage(sessionID, { active, messages, notify: true })) ?? active.usage
          return { childSessionID: sessionID, text, attempts: attempt, ...(usage ? { usage } : {}) }
        }

        let accepted: JsonValue | undefined = active.accepted
        if (accepted === undefined) {
          // Recovery path: scan persisted transcript for a completed workflow_result call.
          const recovered = this.findStructuredResult(newAssistants, request.schema)
          if (recovered !== undefined) accepted = recovered
        }
        if (accepted !== undefined) {
          const usage = (await this.captureUsage(sessionID, { active, messages, notify: true })) ?? active.usage
          return {
            childSessionID: sessionID,
            text,
            value: cloneJson(accepted),
            attempts: attempt,
            ...(usage ? { usage } : {}),
          }
        }

        // Find the most recent validation error from a rejected workflow_result call, if any.
        const hint = this.findLastToolError(newAssistants)
        lastSchemaError = hint ?? `workflow_result was not called with a value matching the schema (attempt ${attempt})`
        if (attempt === maxAttempts) {
          throw new WorkflowAgentError(
            `Workflow agent "${request.label}" did not return a valid structured result after ${maxAttempts} attempt(s): ${lastSchemaError}`,
            { code: "schema_missing" },
          )
        }
      }
      throw new WorkflowAgentError(`Workflow agent "${request.label}" did not return a valid result.`)
    } finally {
      try {
        await this.captureUsage(sessionID, { active, notify: true })
      } catch {
        // usage capture must never mask the agent outcome
      }
      this.active.delete(sessionID)
      this.structuredSessions.delete(sessionID)
    }
  }

  private findStructuredResult(messages: readonly GatewayMessage[], schema: JsonSchema): JsonValue | undefined {
    let found: JsonValue | undefined
    for (const message of messages) {
      for (const part of toolParts(message)) {
        if (part.name !== WORKFLOW_RESULT_TOOL || part.status !== "completed") continue
        const raw = part.input?.result
        if (raw === undefined) continue
        const validation = validateJsonSchema(schema, raw)
        if (validation.valid) {
          try {
            found = toJsonValue(raw)
          } catch {
            // ignore non-JSON value
          }
        }
      }
    }
    return found
  }

  private findLastToolError(messages: readonly GatewayMessage[]): string | undefined {
    let found: string | undefined
    for (const message of messages) {
      for (const part of toolParts(message)) {
        if (part.name !== WORKFLOW_RESULT_TOOL || part.status !== "error") continue
        const text = errorTextFromContent(part.content)
        if (text) found = text
      }
    }
    return found
  }

  private async waitSettled(
    sessionID: string,
    waiter: TerminalWaiter,
    baseline: string | undefined,
    timeoutMs: number,
    signal: AbortSignal,
    onPoll?: () => Promise<void> | void,
  ): Promise<void> {
    if (signal.aborted) throw new WorkflowCancelledError("Workflow cancelled")
    await new Promise<void>((resolve, reject) => {
      let done = false
      let polling = false
      let pollTimer: ReturnType<typeof setInterval> | undefined
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined

      const cleanup = () => {
        if (pollTimer !== undefined) clearInterval(pollTimer)
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        signal.removeEventListener("abort", onAbort)
      }
      const finish = () => {
        if (done) return
        done = true
        cleanup()
        resolve()
      }
      const fail = (error: unknown) => {
        if (done) return
        done = true
        cleanup()
        reject(error)
      }
      const onAbort = () => fail(new WorkflowCancelledError("Workflow cancelled"))
      signal.addEventListener("abort", onAbort, { once: true })

      timeoutTimer = setTimeout(() => {
        fail(
          new WorkflowAgentError(
            `Workflow agent timed out after ${Math.round(timeoutMs / 1000)}s without finishing.`,
            { code: "timeout" },
          ),
        )
      }, timeoutMs)
      if (typeof timeoutTimer.unref === "function") timeoutTimer.unref()

      // Terminal events are authoritative; polling is a safety net if an event is lost.
      pollTimer = setInterval(() => {
        if (done || polling) return
        polling = true
        void (async () => {
          try {
            await onPoll?.()
            const idle = await Promise.race([
              this.host.session.wait({ sessionID }).then(() => true),
              delay(300).then(() => false),
            ])
            if (!idle || done) return
            const messages = await this.host.session.context({ sessionID }).catch(() => [])
            if (assistantMessagesAfter(messages, baseline).length > 0) finish()
          } catch {
            // ignore polling errors; the event stream or timeout will settle
          } finally {
            polling = false
          }
        })()
      }, 1_250)
      if (typeof pollTimer.unref === "function") pollTimer.unref()

      waiter.promise.then(
        (event) => {
          if (event.type === "failed") {
            const message = event.error?.message ?? event.error?.type ?? "workflow agent execution failed"
            fail(new WorkflowAgentError(message, { code: event.error?.type ?? "agent_failed" }))
            return
          }
          if (event.type === "interrupted") {
            if (signal.aborted) fail(new WorkflowCancelledError("Workflow cancelled"))
            else fail(new WorkflowAgentError(`Workflow agent was interrupted (${event.reason ?? "unknown reason"}).`, { code: "interrupted" }))
            return
          }
          finish()
        },
        (error) => fail(error),
      )
    })
  }

  private async interruptQuietly(sessionID: string): Promise<void> {
    try {
      await this.host.session.interrupt({ sessionID })
    } catch {
      // session may have already gone idle
    }
    try {
      await Promise.race([this.host.session.wait({ sessionID }), delay(2_500)])
    } catch {
      // ignore
    }
  }
}

function structuredReminder(
  request: AgentRunRequest,
  lastError: string | undefined,
  attempt: number,
  maxAttempts: number,
): string {
  const schemaText = request.schema ? JSON.stringify(request.schema) : "{}"
  const lines = [
    `Your previous reply did not return a valid structured result for "${request.label}" (attempt ${attempt} of ${maxAttempts}).`,
  ]
  if (lastError) lines.push(`Last problem: ${lastError}`)
  lines.push(`Call the \`${WORKFLOW_RESULT_TOOL}\` tool once with your result under the \`result\` key.`)
  lines.push("Its input schema for `result` is:")
  lines.push(schemaText)
  lines.push("The result is the only output the workflow script receives. Fix the value and call the tool now.")
  return lines.join("\n")
}
