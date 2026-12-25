import { randomBytes } from "node:crypto"
import { format as formatUtil } from "node:util"
import type {
  JournalEntry,
  JsonValue,
  KnowledgeEntry,
  RunStatus,
  WorkflowAgentState,
  WorkflowCostUsage,
  WorkflowFeedbackRecord,
  WorkflowMemoryDocument,
  WorkflowRunSnapshot,
  WorkflowRunState,
  WorkflowSectionState,
  WorkflowTokenUsage,
} from "./types.ts"
import type { JsonSchema } from "./schema.ts"
import type { WorkflowPluginOptions } from "./options.ts"
import type { WorkflowMemorySession, WorkflowMemoryStore } from "./memory.ts"
import {
  WorkflowAgentError,
  WorkflowCancelledError,
  WorkflowError,
  errorMessage,
} from "./errors.ts"
import { cloneJson, oneLine, sha256, stableStringify, toJsonValue, truncateText } from "./json.ts"
import { buildKnowledgeBrief, knowledgeValuePreview, summarizeValue } from "./knowledge.ts"
import {
  compileWorkflowScript,
  MAX_PARALLEL_ITEMS,
  parseAgentCallOptions,
  ensureJsonSerializableResult,
  type AgentCallOptions,
  type CompiledWorkflow,
  type WorkflowGlobals,
} from "./script.ts"
import { buildReflectionPrompt, frameAgentPrompt, REFLECTION_SCHEMA } from "./prompt.ts"
import {
  addTokenUsage,
  cloneTokenUsage,
  emptyTokenUsage,
  hasCostUsage,
  normalizeCostUsage,
  sameCostUsage,
} from "./usage.ts"

export interface RunStore {
  get(key: string): Promise<unknown | undefined>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string }): Promise<{ entries: ReadonlyArray<{ key: string; value: unknown }> }>
}

export interface AgentRunRequest {
  runID: string
  workflowName: string
  parentSessionID: string
  sectionTitle: string
  sectionIteration: number
  label: string
  agent: string
  model?: string
  prompt: string
  schema?: JsonSchema
  timeoutMs: number
  retries: number
  signal: AbortSignal
  onSessionCreated?: (sessionID: string) => void
  /** Live token/cost updates reported by OpenCode while the agent runs (and finally on settle). */
  onUsage?: (usage: WorkflowCostUsage) => void
}

export interface AgentRunResult {
  childSessionID: string
  text: string
  value?: JsonValue
  attempts: number
  /** Final cumulative tokens/cost for the agent's child session. */
  usage?: WorkflowCostUsage
}

/** The engine's view of the OpenCode session system. Tests provide a fake implementation. */
export interface AgentGateway {
  run(request: AgentRunRequest): Promise<AgentRunResult>
  cancel?(sessionID: string): Promise<void>
}

export interface RuntimeDeps {
  gateway: AgentGateway
  store: RunStore
  memory: WorkflowMemoryStore
  options: WorkflowPluginOptions
  onChanged?: (run: WorkflowRunState, kind: string) => void
  onNotify?: (run: WorkflowRunState) => void | Promise<void>
  log?: (message: string, extra?: unknown) => void
  now?: () => number
  generateId?: (prefix: string) => string
}

export interface StartRunInput {
  script: CompiledWorkflow
  sessionID: string
  directory: string
  args?: JsonValue
  scriptPath?: string
  agent?: string
  model?: string
}

type AbortKind = "cancel" | "timeout" | "shutdown" | "script_error"

interface LiveRun {
  abort: AbortController
  abortKind?: AbortKind
  abortReason?: string
  paused: boolean
  pauseWaiters: Set<() => void>
  semaphore: Semaphore
  seq: number
  currentSectionId?: string
  activeByTitle: Map<string, string>
  compiled?: CompiledWorkflow
  memorySession?: WorkflowMemorySession
  memorySnapshot?: WorkflowMemoryDocument
  /** Latest value for each knowledge key in this attempt (rebuilt during replay). */
  values: Map<string, JsonValue>
  pendingAgents: Set<Promise<unknown>>
  pendingWrites: Set<Promise<unknown>>
  startedAt: number
}

const INTERRUPTED_ERROR =
  "The OpenCode server stopped while this workflow was running. Resume the run to replay completed agents."

function defaultGenerateId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`
}

function nowMs(): number {
  return Date.now()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(["completed", "failed", "cancelled", "interrupted"])

export function isTerminalStatus(status: RunStatus): boolean {
  return TERMINAL_STATUSES.has(status)
}

function emptyUsage() {
  return { agentCalls: 0, executedAgents: 0, replayedAgents: 0, failedAgents: 0, skippedAgents: 0 }
}

function emptyLearning() {
  return { reflected: false, lessonsAdded: 0 }
}

/** Apply normalized usage to an agent record. Returns true when the values changed. */
function applyAgentUsage(record: WorkflowAgentState, raw: WorkflowCostUsage): boolean {
  if (!hasCostUsage(raw)) return false
  const usage = normalizeCostUsage(raw.tokens, raw.cost)
  if (!hasCostUsage(usage)) return false
  if (
    sameCostUsage(
      { tokens: record.tokens, cost: record.cost },
      { tokens: usage.tokens, cost: usage.cost },
    )
  ) {
    return false
  }
  record.tokens = cloneTokenUsage(usage.tokens)
  record.cost = usage.cost
  return true
}

/** Recompute run-level token/cost totals from its agent records. */
function recomputeRunTokenUsage(run: WorkflowRunState): void {
  let tokens: WorkflowTokenUsage = emptyTokenUsage()
  let cost = 0
  let found = false
  for (const agent of run.agents) {
    if (!agent.tokens && agent.cost === undefined) continue
    found = true
    if (agent.tokens) tokens = addTokenUsage(tokens, agent.tokens)
    if (typeof agent.cost === "number" && Number.isFinite(agent.cost) && agent.cost > 0) cost += agent.cost
  }
  if (!found || (!Object.values(tokens).some((value) => value > 0) && cost === 0)) {
    delete run.tokens
    delete run.cost
    return
  }
  run.tokens = tokens
  run.cost = cost
}

function normalizeSectionTitle(raw: string): string {
  if (typeof raw !== "string") throw new WorkflowError("section title must be a string")
  const title = raw.replace(/\s+/g, " ").trim()
  if (title.length === 0) throw new WorkflowError("section title must not be empty")
  if (title.length > 80) throw new WorkflowError("section title must be at most 80 characters")
  return title
}

function deriveLabel(prompt: string, seq: number): string {
  const line = prompt
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0)
  if (!line) return `agent-${seq}`
  return truncateText(oneLine(line), 48)
}

function sectionSummary(run: WorkflowRunState, section: WorkflowSectionState, tail?: string): string {
  const agents = section.agentIds
    .map((id) => run.agents.find((agent) => agent.id === id))
    .filter((agent): agent is WorkflowAgentState => agent !== undefined)
  const completed = agents.filter((agent) => agent.status === "completed").length
  const failed = agents.filter((agent) => agent.status === "failed").length
  const cancelled = agents.filter((agent) => agent.status === "cancelled").length
  const parts: string[] = []
  if (agents.length === 0) parts.push("no agents")
  else {
    parts.push(`${agents.length} agent${agents.length === 1 ? "" : "s"}`)
    const details: string[] = []
    if (completed > 0) details.push(`${completed} completed`)
    if (failed > 0) details.push(`${failed} failed`)
    if (cancelled > 0) details.push(`${cancelled} cancelled`)
    if (details.length > 0) parts.push(details.join(", "))
  }
  if (tail) parts.push(tail)
  return parts.join(" · ")
}

export function toRunSnapshot(run: WorkflowRunState): WorkflowRunSnapshot {
  return {
    id: run.id,
    name: run.name,
    description: run.description,
    sessionID: run.sessionID,
    directory: run.directory,
    status: run.status,
    createdAt: run.createdAt,
    ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }),
    ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    ...(run.args === undefined ? {} : { args: cloneJson(run.args) }),
    plan: [...run.meta.sections],
    sections: run.sections.map((section) => ({ ...section, agentIds: [...section.agentIds] })),
    agents: run.agents.map((agent) => ({
      ...agent,
      ...(agent.tokens ? { tokens: { ...agent.tokens } } : {}),
    })),
    knowledge: run.knowledge.map((entry) => {
      const preview = knowledgeValuePreview(entry.value)
      const { value: _value, ...rest } = entry
      return preview === undefined ? rest : { ...rest, valuePreview: preview }
    }),
    logs: [...run.logs],
    ...(run.result === undefined ? {} : { result: cloneJson(run.result) }),
    ...(run.error === undefined ? {} : { error: run.error }),
    usage: { ...run.usage },
    ...(run.tokens ? { tokens: { ...run.tokens } } : {}),
    ...(run.cost === undefined ? {} : { cost: run.cost }),
    ...(run.feedbacks && run.feedbacks.length > 0
      ? {
          feedbacks: run.feedbacks.map((feedback) => ({
            ...feedback,
            labels: [...feedback.labels],
          })),
        }
      : {}),
    learning: { ...run.learning },
    limits: { ...run.limits },
    attempt: run.attempt,
    resumable: run.resumable,
    defaultAgent: run.defaultAgent,
    ...(run.defaultModel === undefined ? {} : { defaultModel: run.defaultModel }),
    scriptHash: run.scriptHash,
  }
}

class Semaphore {
  private readonly limit: number
  private active = 0
  private readonly queue: Array<{
    resolve: (release: () => void) => void
    reject: (error: unknown) => void
    signal: AbortSignal
    onAbort: () => void
  }> = []

  constructor(limit: number) {
    this.limit = limit
  }

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(new WorkflowCancelledError("Workflow cancelled"))
    if (this.active < this.limit) {
      this.active += 1
      return Promise.resolve(this.makeRelease())
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          const index = this.queue.indexOf(waiter)
          if (index >= 0) this.queue.splice(index, 1)
          reject(new WorkflowCancelledError("Workflow cancelled while waiting for an agent slot"))
        },
      }
      signal.addEventListener("abort", waiter.onAbort, { once: true })
      this.queue.push(waiter)
    })
  }

  private makeRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      this.drain()
    }
  }

  private drain(): void {
    while (this.active < this.limit && this.queue.length > 0) {
      const waiter = this.queue.shift()!
      waiter.signal.removeEventListener("abort", waiter.onAbort)
      if (waiter.signal.aborted) continue
      this.active += 1
      waiter.resolve(this.makeRelease())
    }
  }
}

function resolvePauseWaiters(live: LiveRun): void {
  const waiters = [...live.pauseWaiters]
  live.pauseWaiters.clear()
  for (const resolve of waiters) resolve()
}

function abortLive(live: LiveRun, kind: AbortKind, reason?: string): void {
  live.abortKind = kind
  live.abortReason = reason
  if (!live.abort.signal.aborted) live.abort.abort(new WorkflowCancelledError(reason ?? kind))
  resolvePauseWaiters(live)
}

/** Engine for running workflow scripts, tracking sections/knowledge and persisting runs. */
export class WorkflowRuntime {
  private readonly deps: RuntimeDeps
  private readonly runs = new Map<string, WorkflowRunState>()
  private readonly live = new Map<string, LiveRun>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly persistChains = new Map<string, Promise<void>>()
  private initialized = false
  private currentRevision = 0
  private readonly now: () => number
  private readonly generateId: (prefix: string) => string

  constructor(deps: RuntimeDeps) {
    this.deps = deps
    this.now = deps.now ?? nowMs
    this.generateId = deps.generateId ?? defaultGenerateId
  }

  get options(): WorkflowPluginOptions {
    return this.deps.options
  }

  private log(message: string, extra?: unknown): void {
    try {
      this.deps.log?.(message, extra)
    } catch {
      // logging must never break a run
    }
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  private storageKey(runID: string): string {
    return `run:${runID}`
  }

  private persistRun(run: WorkflowRunState): Promise<void> {
    const id = run.id
    const previous = this.persistChains.get(id) ?? Promise.resolve()
    const next = previous
      .catch(() => {})
      .then(async () => {
        try {
          const value = toJsonValue(run)
          await this.deps.store.set(this.storageKey(id), value)
        } catch (error) {
          this.log("failed to persist workflow run", { runID: id, error: errorMessage(error) })
        }
      })
    this.persistChains.set(id, next)
    return next
  }

  private schedulePersist(run: WorkflowRunState): void {
    void this.persistRun(run)
  }

  /** Wait for queued storage writes (used by tests and graceful shutdown). */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.persistChains.values()])
    await this.deps.memory.flush()
  }

  /** Monotonic change counter used as the snapshot version for UI caches. */
  get revision(): number {
    return this.currentRevision
  }

  private touch(run: WorkflowRunState, kind: string): void {
    this.currentRevision += 1
    this.schedulePersist(run)
    try {
      this.deps.onChanged?.(run, kind)
    } catch (error) {
      this.log("workflow change listener failed", { runID: run.id, error: errorMessage(error) })
    }
  }

  private emitOnly(run: WorkflowRunState, kind: string): void {
    this.currentRevision += 1
    try {
      this.deps.onChanged?.(run, kind)
    } catch (error) {
      this.log("workflow change listener failed", { runID: run.id, error: errorMessage(error) })
    }
  }

  /** Load persisted runs and mark anything left active by a previous server process as interrupted. */
  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    let entries: ReadonlyArray<{ key: string; value: unknown }> = []
    try {
      const scan = await this.deps.store.scan({ prefix: "run:" })
      entries = scan.entries ?? []
    } catch (error) {
      this.log("failed to load persisted workflow runs", { error: errorMessage(error) })
      return
    }
    const restored: WorkflowRunState[] = []
    for (const entry of entries) {
      const run = reviveRunState(entry.value)
      if (!run) {
        this.log("ignoring unreadable workflow run record", { key: entry.key })
        continue
      }
      if (run.status === "queued" || run.status === "running" || run.status === "paused") {
        run.status = "interrupted"
        run.error = INTERRUPTED_ERROR
        run.resumable = true
        run.finishedAt = run.finishedAt ?? this.now()
        for (const section of run.sections) {
          if (section.status === "running") {
            section.status = "failed"
            section.finishedAt = section.finishedAt ?? this.now()
            section.summary = sectionSummary(run, section, "interrupted")
          }
        }
        for (const agent of run.agents) {
          if (agent.status === "queued" || agent.status === "running") {
            agent.status = "cancelled"
            agent.finishedAt = agent.finishedAt ?? this.now()
            agent.error = agent.error ?? "interrupted by server restart"
          }
        }
        void this.persistRun(run)
      }
      restored.push(run)
    }
    restored.sort((left, right) => right.createdAt - left.createdAt)
    const kept = restored.slice(0, this.deps.options.keepRuns)
    for (const run of kept) this.runs.set(run.id, run)
    for (const dropped of restored.slice(kept.length)) {
      try {
        await this.deps.store.remove(this.storageKey(dropped.id))
      } catch (error) {
        this.log("failed to prune workflow run", { runID: dropped.id, error: errorMessage(error) })
      }
    }
  }

  private async pruneRuns(): Promise<void> {
    const all = [...this.runs.values()].sort((left, right) => right.createdAt - left.createdAt)
    let terminalKept = 0
    const remove: WorkflowRunState[] = []
    for (const run of all) {
      if (this.live.has(run.id)) continue
      terminalKept += 1
      if (terminalKept > this.deps.options.keepRuns) remove.push(run)
    }
    for (const run of remove) {
      this.runs.delete(run.id)
      this.waiters.delete(run.id)
      try {
        await this.deps.store.remove(this.storageKey(run.id))
      } catch (error) {
        this.log("failed to remove old workflow run", { runID: run.id, error: errorMessage(error) })
      }
    }
  }

  // -------------------------------------------------------------------------
  // Queries and controls
  // -------------------------------------------------------------------------

  get(runID: string): WorkflowRunState | undefined {
    return this.runs.get(runID)
  }

  require(runID: string): WorkflowRunState {
    const run = this.runs.get(runID)
    if (!run) throw new WorkflowError(`Workflow run not found: ${runID}`)
    return run
  }

  listRuns(sessionID?: string): WorkflowRunState[] {
    const runs = [...this.runs.values()].filter((run) => sessionID === undefined || run.sessionID === sessionID)
    runs.sort((left, right) => {
      const leftActive = !isTerminalStatus(left.status)
      const rightActive = !isTerminalStatus(right.status)
      if (leftActive !== rightActive) return leftActive ? -1 : 1
      return right.createdAt - left.createdAt
    })
    return runs
  }

  /** Attach a workflow_feedback report from a running agent and notify UI subscribers. */
  recordFeedback(runID: string, record: WorkflowFeedbackRecord): boolean {
    const run = this.runs.get(runID)
    if (!run) return false
    if (!run.feedbacks) run.feedbacks = []
    run.feedbacks.push({ ...record, labels: [...record.labels] })
    this.touch(run, "feedback.recorded")
    return true
  }

  snapshots(filter?: { sessionID?: string; runID?: string }): WorkflowRunSnapshot[] {
    if (filter?.runID !== undefined) {
      const run = this.runs.get(filter.runID)
      return run ? [toRunSnapshot(run)] : []
    }
    return this.listRuns(filter?.sessionID).map(toRunSnapshot)
  }

  isActive(runID: string): boolean {
    return this.live.has(runID)
  }

  waitForRun(runID: string, timeoutMs?: number): Promise<WorkflowRunState> {
    const run = this.runs.get(runID)
    if (!run) return Promise.reject(new WorkflowError(`Workflow run not found: ${runID}`))
    if (!this.live.has(runID) && !this.waiterIsPending(runID)) {
      // terminal, or never launched (should not happen for persisted runs)
      if (isTerminalStatus(run.status)) return Promise.resolve(run)
    }
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const waiter = () => {
        if (timer !== undefined) clearTimeout(timer)
        const current = this.runs.get(runID)
        if (current) resolve(current)
        else reject(new WorkflowError(`Workflow run not found: ${runID}`))
      }
      const set = this.waiters.get(runID) ?? new Set<() => void>()
      set.add(waiter)
      this.waiters.set(runID, set)
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          set.delete(waiter)
          reject(new WorkflowError(`Timed out waiting for workflow run ${runID}`))
        }, timeoutMs)
        if (typeof timer === "object" && timer !== null && "unref" in timer) {
          ;(timer as { unref?: () => void }).unref?.()
        }
      }
    })
  }

  private waiterIsPending(runID: string): boolean {
    return (this.waiters.get(runID)?.size ?? 0) > 0
  }

  private notifySettled(runID: string): void {
    const set = this.waiters.get(runID)
    if (!set) return
    this.waiters.delete(runID)
    for (const resolve of set) resolve()
  }

  private makeLive(run: WorkflowRunState, compiled?: CompiledWorkflow): LiveRun {
    return {
      abort: new AbortController(),
      paused: false,
      pauseWaiters: new Set(),
      semaphore: new Semaphore(run.limits.maxConcurrentAgents),
      seq: 0,
      activeByTitle: new Map(),
      values: new Map(),
      ...(compiled === undefined ? {} : { compiled }),
      pendingAgents: new Set(),
      pendingWrites: new Set(),
      startedAt: this.now(),
    }
  }

  async start(input: StartRunInput): Promise<WorkflowRunState> {
    if (!input.sessionID) throw new WorkflowError("Workflow start requires a sessionID")
    if (!input.directory) throw new WorkflowError("Workflow start requires a directory")
    const meta = input.script.meta
    const createdAt = this.now()
    const maxConcurrentAgents = Math.min(
      32,
      Math.max(
        1,
        Math.floor(meta.limits.maxConcurrentAgents ?? this.deps.options.maxConcurrentAgents),
      ),
    )
    const maxAgents = Math.min(
      2000,
      Math.max(1, Math.floor(meta.limits.maxAgents ?? this.deps.options.maxAgentsPerRun)),
    )
    const run: WorkflowRunState = {
      id: this.generateId("wf"),
      name: meta.name,
      description: meta.description,
      sessionID: input.sessionID,
      directory: input.directory,
      status: "running",
      createdAt,
      startedAt: createdAt,
      ...(input.args === undefined ? {} : { args: input.args }),
      meta,
      script: input.script.source,
      ...(input.scriptPath === undefined ? {} : { scriptPath: input.scriptPath }),
      scriptHash: input.script.scriptHash,
      defaultAgent: input.agent ?? meta.defaultAgent ?? this.deps.options.defaultAgent,
      ...(input.model ?? meta.defaultModel ?? this.deps.options.defaultModel
        ? { defaultModel: input.model ?? meta.defaultModel ?? this.deps.options.defaultModel }
        : {}),
      limits: { maxConcurrentAgents, maxAgents },
      sections: [],
      agents: [],
      knowledge: [],
      logs: [],
      journal: {},
      usage: emptyUsage(),
      learning: emptyLearning(),
      attempt: 1,
      resumable: false,
    }
    this.runs.set(run.id, run)
    const live = this.makeLive(run, input.script)
    this.live.set(run.id, live)
    await this.persistRun(run)
    this.touch(run, "run.started")
    void this.executeAttempt(run, live)
    return run
  }

  /** Pause a running workflow: no new agents start until resumed, in-flight agents finish. */
  async pause(runID: string): Promise<WorkflowRunState> {
    const run = this.require(runID)
    const live = this.live.get(runID)
    if (!live || live.abort.signal.aborted) throw new WorkflowError(`Workflow run is not running: ${runID}`)
    if (run.status !== "running") throw new WorkflowError(`Only a running workflow can be paused (status: ${run.status})`)
    live.paused = true
    run.status = "paused"
    this.touch(run, "run.paused")
    return run
  }

  /** Resume a paused run in place, or restart a failed/cancelled/interrupted run from its replay journal. */
  async resume(runID: string): Promise<WorkflowRunState> {
    const run = this.require(runID)
    if (run.status === "paused") {
      const live = this.live.get(runID)
      if (!live || live.abort.signal.aborted) throw new WorkflowError(`Paused run has no live execution: ${runID}`)
      live.paused = false
      run.status = "running"
      resolvePauseWaiters(live)
      this.touch(run, "run.resumed")
      return run
    }
    if (run.status === "completed") throw new WorkflowError(`Workflow run is already completed: ${runID}`)
    if (run.status === "queued" || run.status === "running") {
      throw new WorkflowError(`Workflow run is already active: ${runID}`)
    }
    if (this.live.has(runID)) {
      throw new WorkflowError(`Workflow run is still stopping; try resuming again shortly: ${runID}`)
    }
    if (!run.resumable) throw new WorkflowError(`Workflow run cannot be resumed: ${runID}`)

    // Compile first so a corrupted script fails before we flip the run state.
    const compiled = compileWorkflowScript(run.script, {
      ...(run.scriptPath === undefined ? {} : { filename: run.scriptPath }),
      maxBytes: this.deps.options.maxScriptBytes,
      defaultMaxLessons: this.deps.options.maxLessons,
    })

    const startedAt = this.now()
    run.attempt += 1
    run.status = "running"
    run.startedAt = startedAt
    run.finishedAt = undefined
    run.result = undefined
    run.error = undefined
    run.sections = []
    run.agents = []
    run.knowledge = []
    run.logs = []
    run.usage = emptyUsage()
    delete run.tokens
    delete run.cost
    run.learning = emptyLearning()
    run.resumable = false
    const live = this.makeLive(run, compiled)
    this.live.set(run.id, live)
    run.logs.push(`Resuming run (attempt ${run.attempt}); completed agent calls are replayed from the journal.`)
    this.touch(run, "run.resumed")
    void this.executeAttempt(run, live)
    return run
  }

  /** Cancel a running or paused workflow. Child agents are interrupted. */
  async cancel(runID: string): Promise<WorkflowRunState> {
    const run = this.require(runID)
    const live = this.live.get(runID)
    if (!live) {
      throw new WorkflowError(`Workflow run is not active (status: ${run.status}): ${runID}`)
    }
    if (isTerminalStatus(run.status) && run.status !== "cancelled") {
      throw new WorkflowError(`Workflow run is already ${run.status}: ${runID}`)
    }
    abortLive(live, "cancel", "Cancelled by user")
    // Reflect the request immediately for callers/UI; executeAttempt settles timestamps and cleanup.
    run.status = "cancelled"
    run.error = "Cancelled by user"
    this.touch(run, "run.cancelling")
    return run
  }

  /** Abort all live runs during plugin unload; they become resumable `interrupted` runs. */
  async stop(): Promise<void> {
    const liveRuns = [...this.live.entries()]
    for (const [runID, live] of liveRuns) {
      if (live.abort.signal.aborted && live.abortKind === "cancel") continue
      abortLive(live, "shutdown", "The OpenCode server stopped while this workflow was running.")
      const run = this.runs.get(runID)
      if (run && run.status === "cancelled") {
        // keep the user's cancellation if it was already in progress
      }
    }
    const promises: Promise<unknown>[] = []
    for (const runID of liveRuns.map(([runID]) => runID)) {
      promises.push(
        this.waitForRun(runID, 8_000).catch(() => undefined),
      )
    }
    await Promise.race([
      Promise.allSettled(promises),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 8_500)
        if (typeof timer.unref === "function") timer.unref()
      }),
    ])
    await this.flush()
  }

  // -------------------------------------------------------------------------
  // Script execution
  // -------------------------------------------------------------------------

  private async executeAttempt(run: WorkflowRunState, live: LiveRun): Promise<void> {
    const signal = live.abort.signal
    const timer = setTimeout(() => {
      abortLive(
        live,
        "timeout",
        `Workflow run timed out after ${Math.round(this.deps.options.runTimeoutMs / 60_000)} minute(s)`,
      )
    }, this.deps.options.runTimeoutMs)
    if (typeof timer.unref === "function") timer.unref()

    let failure: unknown
    let failed = false
    try {
      const compiled =
        live.compiled ??
        compileWorkflowScript(run.script, {
          ...(run.scriptPath === undefined ? {} : { filename: run.scriptPath }),
          maxBytes: this.deps.options.maxScriptBytes,
          defaultMaxLessons: this.deps.options.maxLessons,
        })
      live.compiled = compiled
      const memorySession = this.deps.memory.session(run.name)
      live.memorySession = memorySession
      live.memorySnapshot = await memorySession.snapshot()

      const globals = this.createGlobals(run, live)
      let raw: unknown
      try {
        raw = await compiled.invoke(globals)
      } catch (error) {
        // If the script threw while un-awaited agents keep running, stop them before finalizing.
        if (live.pendingAgents.size > 0 && !signal.aborted) {
          abortLive(live, "script_error", "Workflow script failed")
        }
        throw error
      }
      // Wait for any agent calls the script started but did not await, so they are not orphaned.
      if (live.pendingAgents.size > 0) {
        await Promise.allSettled([...live.pendingAgents])
      }
      if (live.pendingWrites.size > 0) await Promise.allSettled([...live.pendingWrites])
      if (signal.aborted) throw new WorkflowCancelledError(live.abortReason ?? "Workflow stopped")

      const result = ensureJsonSerializableResult(raw)
      this.closeCurrentSection(run, live, "completed")
      run.result = result
      await this.maybeReflect(run, live, result)
      if (signal.aborted) throw new WorkflowCancelledError(live.abortReason ?? "Workflow stopped")
      await this.finish(run, live, "completed")
    } catch (error) {
      failed = true
      failure = error
      if (live.pendingAgents.size > 0) {
        if (!signal.aborted) {
          abortLive(live, "script_error", "Workflow script failed")
        }
        await Promise.allSettled([...live.pendingAgents])
      }
      if (live.pendingWrites.size > 0) await Promise.allSettled([...live.pendingWrites])

      const kind = live.abortKind
      if (kind === "cancel") {
        run.error = live.abortReason ?? "Cancelled by user"
        await this.finish(run, live, "cancelled")
      } else if (kind === "timeout") {
        run.error = live.abortReason ?? "Workflow run timed out"
        await this.finish(run, live, "failed")
      } else if (kind === "shutdown") {
        run.error = "The OpenCode server stopped while this workflow was running."
        await this.finish(run, live, "interrupted", { notify: false })
      } else {
        run.error = describeError(failure ?? error)
        await this.finish(run, live, "failed")
      }
    } finally {
      clearTimeout(timer)
      this.live.delete(run.id)
      this.notifySettled(run.id)
      if (failed) this.log("workflow run did not complete", { runID: run.id, error: run.error })
    }
  }

  private async finish(
    run: WorkflowRunState,
    live: LiveRun,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    options: { notify?: boolean } = {},
  ): Promise<void> {
    const finishedAt = this.now()
    run.status = status
    run.finishedAt = finishedAt
    run.resumable = status !== "completed"
    if (status !== "completed") {
      const sectionStatus = "failed"
      this.closeCurrentSection(run, live, sectionStatus, status === "cancelled" ? "cancelled" : status)
      for (const agent of run.agents) {
        if (agent.status === "queued" || agent.status === "running") {
          agent.status = status === "cancelled" ? "cancelled" : "failed"
          agent.finishedAt = agent.finishedAt ?? finishedAt
          agent.error = agent.error ?? run.error
        }
      }
    }
    if (run.result !== undefined && status !== "completed") {
      // keep failed run result undefined for clarity
      run.result = undefined
    }

    // Persist memory of this run (used by future runs' knowledge briefs).
    if (live.memorySession && status !== "interrupted") {
      try {
        await live.memorySession.recordRun({
          runID: run.id,
          status,
          ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }),
          finishedAt,
          ...(run.startedAt === undefined ? {} : { durationMs: finishedAt - run.startedAt }),
          sections: run.sections.length,
          agents: run.agents.filter((agent) => !agent.replayed).length,
          summary:
            status === "completed"
              ? summarizeValue(run.result, 500)
              : run.error ?? (status === "cancelled" ? "Cancelled" : "Failed"),
          ...(run.error === undefined ? {} : { error: run.error }),
        })
      } catch (error) {
        this.log("failed to record workflow run in memory", { runID: run.id, error: errorMessage(error) })
      }
    }

    await this.persistRun(run)
    this.emitOnly(run, `run.${status}`)
    if (options.notify !== false) {
      try {
        await this.deps.onNotify?.(run)
      } catch (error) {
        this.log("workflow completion notification failed", { runID: run.id, error: errorMessage(error) })
      }
    }
    await this.pruneRuns()
    this.log("workflow run finished", {
      runID: run.id,
      name: run.name,
      status,
      sections: run.sections.length,
      agents: run.agents.length,
    })
  }

  // -------------------------------------------------------------------------
  // Sections and knowledge
  // -------------------------------------------------------------------------

  private findSection(run: WorkflowRunState, id: string | undefined): WorkflowSectionState | undefined {
    if (id === undefined) return undefined
    return run.sections.find((section) => section.id === id)
  }

  private currentSection(run: WorkflowRunState, live: LiveRun): WorkflowSectionState | undefined {
    return this.findSection(run, live.currentSectionId)
  }

  private openSection(run: WorkflowRunState, live: LiveRun, rawTitle: string, forceNew = false): WorkflowSectionState {
    const title = normalizeSectionTitle(rawTitle)
    if (!forceNew) {
      const current = this.currentSection(run, live)
      if (current && current.status === "running" && current.title === title) return current
      const activeID = live.activeByTitle.get(title)
      const active = this.findSection(run, activeID)
      if (active && active.status === "running") return active
    }
    const current = this.currentSection(run, live)
    if (current && current.status === "running") {
      this.closeSection(run, live, current, "completed")
    }
    const iteration = run.sections.filter((section) => section.title === title).length + 1
    const section: WorkflowSectionState = {
      id: this.generateId("sec"),
      index: run.sections.length,
      title,
      iteration,
      status: "running",
      startedAt: this.now(),
      agentIds: [],
    }
    run.sections.push(section)
    live.currentSectionId = section.id
    live.activeByTitle.set(title, section.id)
    this.touch(run, "section.started")
    return section
  }

  private closeSection(
    run: WorkflowRunState,
    live: LiveRun,
    section: WorkflowSectionState,
    status: "completed" | "failed",
    tail?: string,
  ): void {
    if (section.status !== "running") return
    section.status = status
    section.finishedAt = this.now()
    section.summary = sectionSummary(run, section, tail)
    if (live.activeByTitle.get(section.title) === section.id) live.activeByTitle.delete(section.title)
    if (live.currentSectionId === section.id) live.currentSectionId = undefined
    this.touch(run, `section.${status}`)
  }

  private closeCurrentSection(
    run: WorkflowRunState,
    live: LiveRun,
    status: "completed" | "failed",
    tail?: string,
  ): void {
    const current = this.currentSection(run, live)
    if (!current) {
      // A parallel branch may have left another running section behind.
      const running = [...run.sections].reverse().find((section) => section.status === "running")
      if (running) this.closeSection(run, live, running, status, tail)
      return
    }
    this.closeSection(run, live, current, status, tail)
  }

  private sectionForAgent(run: WorkflowRunState, live: LiveRun, explicit: string | undefined): WorkflowSectionState {
    if (explicit !== undefined) return this.openSection(run, live, explicit)
    const current = this.currentSection(run, live)
    if (current && current.status === "running") return current
    return this.openSection(run, live, "Main")
  }

  private addKnowledge(
    run: WorkflowRunState,
    live: LiveRun,
    entry: Omit<KnowledgeEntry, "id" | "createdAt">,
  ): KnowledgeEntry {
    const full: KnowledgeEntry = {
      ...entry,
      id: this.generateId("kne"),
      createdAt: this.now(),
    }
    run.knowledge.push(full)
    if (full.key !== undefined && full.value !== undefined) {
      live.values.set(full.key, full.value)
    }
    return full
  }

  // -------------------------------------------------------------------------
  // Agent call primitive
  // -------------------------------------------------------------------------

  private async runAgentCall(
    run: WorkflowRunState,
    live: LiveRun,
    prompt: string,
    rawOptions: unknown,
    internal: { journal?: boolean; ignoreAgentLimit?: boolean } = {},
  ): Promise<JsonValue> {
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      throw new WorkflowError("agent(prompt, options): prompt must be a non-empty string")
    }
    if (live.abort.signal.aborted) throw new WorkflowCancelledError(live.abortReason ?? "Workflow stopped")
    const options = parseAgentCallOptions(rawOptions)
    const section = this.sectionForAgent(run, live, options.section)
    const seq = ++live.seq
    const journalEnabled = internal.journal !== false
    const labelRaw = options.label ?? deriveLabel(prompt, seq)
    const label = truncateText(oneLine(labelRaw), 80) || `agent-${seq}`
    const agentName = options.agent ?? run.defaultAgent
    const model = options.model ?? run.defaultModel
    const structured = options.schema !== undefined
    const effectiveRetries = Math.min(3, Math.max(0, options.retries ?? this.deps.options.agentRetries))
    const effectiveTimeout = Math.min(
      24 * 60 * 60_000,
      Math.max(1_000, options.timeoutMs ?? this.deps.options.agentTimeoutMs),
    )

    if (!internal.ignoreAgentLimit && run.usage.agentCalls >= run.limits.maxAgents) {
      throw new WorkflowAgentError(
        `Workflow agent limit reached (${run.limits.maxAgents} agent calls). Raise limits.maxAgents or meta.limits.maxAgents if this is expected.`,
        { code: "agent_limit" },
      )
    }

    const recordIndex = run.agents.length
    const record: WorkflowAgentState = {
      id: this.generateId("agt"),
      index: recordIndex,
      seq,
      label,
      sectionId: section.id,
      sectionIndex: section.index,
      sectionTitle: section.title,
      sectionIteration: section.iteration,
      agent: agentName,
      ...(model === undefined ? {} : { model }),
      status: "queued",
      promptPreview: truncateText(oneLine(prompt), 300),
      structured,
      attempts: 0,
    }
    run.agents.push(record)
    section.agentIds.push(record.id)
    run.usage.agentCalls += 1

    const fingerprint = sha256(
      stableStringify({
        prompt,
        label,
        section: section.title,
        agent: agentName,
        model: model ?? null,
        schema: options.schema ?? null,
        retries: effectiveRetries,
        knowledge: options.knowledge,
        timeoutMs: effectiveTimeout,
      }),
    )

    // Journal replay: completed calls with the same fingerprint return immediately.
    if (journalEnabled) {
      const cached = run.journal[String(seq)]
      if (cached && cached.fingerprint === fingerprint) {
        const value = cloneJson(cached.result)
        record.status = "completed"
        record.replayed = true
        record.finishedAt = cached.recordedAt
        if (cached.childSessionID !== undefined) record.childSessionID = cached.childSessionID
        if (cached.tokens || cached.cost !== undefined) {
          applyAgentUsage(record, normalizeCostUsage(cached.tokens, cached.cost))
        }
        recomputeRunTokenUsage(run)
        record.resultPreview = summarizeValue(value, 600)
        run.usage.replayedAgents += 1
        this.addKnowledge(run, live, {
          kind: "agent-result",
          key: label,
          section: section.title,
          sectionIndex: section.index,
          label,
          agentId: record.id,
          summary: summarizeValue(value, 600),
          value,
        })
        this.touch(run, "agent.replayed")
        return value
      }
      if (cached && cached.fingerprint !== fingerprint) {
        this.dropJournalFrom(run, seq)
      } else if (!cached) {
        // A prior attempt may have journal entries past a failed call; they stay valid until a mismatch is seen.
      }
    }

    await this.waitWhilePaused(live)
    if (live.abort.signal.aborted) throw new WorkflowCancelledError(live.abortReason ?? "Workflow stopped")

    let release: (() => void) | undefined
    try {
      release = await live.semaphore.acquire(live.abort.signal)
    } catch (error) {
      record.status = "cancelled"
      record.finishedAt = this.now()
      record.error = "cancelled"
      this.touch(run, "agent.cancelled")
      throw error
    }

    try {
      if (live.abort.signal.aborted) throw new WorkflowCancelledError(live.abortReason ?? "Workflow stopped")
      let brief: string | undefined
      if (options.knowledge) {
        let memorySnapshot: WorkflowMemoryDocument | undefined = live.memorySnapshot
        if (live.memorySession) {
          try {
            memorySnapshot = await live.memorySession.snapshot()
          } catch {
            memorySnapshot = live.memorySnapshot
          }
        }
        brief = buildKnowledgeBrief(run, memorySnapshot, {
          maxChars: this.deps.options.maxKnowledgeChars,
          maxLessonsInPrompt: this.deps.options.maxLessonsInPrompt,
        })
      }
      const fullPrompt = frameAgentPrompt({
        run,
        label,
        sectionTitle: section.title,
        sectionIteration: section.iteration,
        task: prompt,
        ...(brief === undefined ? {} : { knowledgeBrief: brief }),
        ...(options.schema === undefined ? {} : { schema: options.schema }),
      })

      record.status = "running"
      record.startedAt = this.now()
      record.attempts = 1
      this.touch(run, "agent.started")

      const execution = this.deps.gateway.run({
        runID: run.id,
        workflowName: run.name,
        parentSessionID: run.sessionID,
        sectionTitle: section.title,
        sectionIteration: section.iteration,
        label,
        agent: agentName,
        ...(model === undefined ? {} : { model }),
        prompt: fullPrompt,
        ...(options.schema === undefined ? {} : { schema: options.schema }),
        timeoutMs: effectiveTimeout,
        retries: effectiveRetries,
        signal: live.abort.signal,
        onSessionCreated: (sessionID: string) => {
          record.childSessionID = sessionID
          this.emitOnly(run, "agent.session")
        },
        onUsage: (usage) => {
          if (!applyAgentUsage(record, usage)) return
          recomputeRunTokenUsage(run)
          this.emitOnly(run, "agent.usage")
        },
      })
      const tracked = execution.finally(() => {
        live.pendingAgents.delete(tracked)
      })
      tracked.catch(() => {})
      live.pendingAgents.add(tracked)
      const result = await tracked
      record.attempts = Math.max(1, result.attempts)
      record.status = "completed"
      record.finishedAt = this.now()
      record.childSessionID = result.childSessionID
      if (result.usage) applyAgentUsage(record, result.usage)
      recomputeRunTokenUsage(run)
      const value: JsonValue = structured
        ? (result.value === undefined ? null : (result.value as JsonValue))
        : result.text
      record.resultPreview = summarizeValue(value, 600)
      run.usage.executedAgents += 1
      if (journalEnabled) {
        const entry: JournalEntry = {
          seq,
          fingerprint,
          result: cloneJson(value),
          ...(structured ? {} : { text: result.text }),
          childSessionID: result.childSessionID,
          sectionTitle: section.title,
          label,
          agent: agentName,
          recordedAt: this.now(),
          ...(record.tokens ? { tokens: cloneTokenUsage(record.tokens) } : {}),
          ...(record.cost === undefined ? {} : { cost: record.cost }),
        }
        run.journal[String(seq)] = entry
      }
      const storedValue = cloneJson(value)
      this.addKnowledge(run, live, {
        kind: "agent-result",
        key: label,
        section: section.title,
        sectionIndex: section.index,
        label,
        agentId: record.id,
        summary: summarizeValue(storedValue, 600),
        value: storedValue,
      })
      this.touch(run, "agent.completed")
      return cloneJson(storedValue)
    } catch (error) {
      recomputeRunTokenUsage(run)
      if (live.abort.signal.aborted || error instanceof WorkflowCancelledError) {
        record.status = "cancelled"
        record.finishedAt = this.now()
        record.error = live.abortKind === "timeout" ? "timed out" : live.abortKind === "shutdown" ? "interrupted" : "cancelled"
        this.touch(run, "agent.cancelled")
        throw new WorkflowCancelledError(live.abortReason ?? "Workflow stopped")
      }
      record.status = "failed"
      record.finishedAt = this.now()
      record.error = errorMessage(error)
      run.usage.failedAgents += 1
      this.touch(run, "agent.failed")
      if (error instanceof WorkflowAgentError) throw error
      throw new WorkflowAgentError(record.error, { agentId: record.id, cause: error })
    } finally {
      release?.()
    }
  }

  private dropJournalFrom(run: WorkflowRunState, seq: number): void {
    for (const key of Object.keys(run.journal)) {
      const numeric = Number(key)
      if (Number.isFinite(numeric) && numeric >= seq) delete run.journal[key]
    }
  }

  private async waitWhilePaused(live: LiveRun): Promise<void> {
    while (live.paused && !live.abort.signal.aborted) {
      await new Promise<void>((resolve) => {
        live.pauseWaiters.add(resolve)
      })
    }
  }

  // -------------------------------------------------------------------------
  // Script globals
  // -------------------------------------------------------------------------

  private createGlobals(run: WorkflowRunState, live: LiveRun): WorkflowGlobals {
    const self = this
    const log = (...args: unknown[]) => self.scriptLog(run, ...args)
    const section = (title: string, options?: { new?: boolean }) => {
      if (live.abort.signal.aborted) throw new WorkflowCancelledError(live.abortReason ?? "Workflow stopped")
      const opened = self.openSection(run, live, title, options?.new === true)
      return {
        index: opened.index,
        title: opened.title,
        iteration: opened.iteration,
      }
    }
    const agent = (prompt: string, options?: AgentCallOptions) => self.runAgentCall(run, live, prompt, options)

    const parallel = async (itemsOrTasks: unknown, mapper?: unknown): Promise<unknown[]> => {
      if (!Array.isArray(itemsOrTasks)) throw new WorkflowError("parallel() expects an array of tasks or items")
      let tasks: unknown[]
      if (typeof mapper === "function") {
        tasks = itemsOrTasks.map((item, index) => () => (mapper as (item: unknown, index: number) => unknown)(item, index))
      } else {
        tasks = itemsOrTasks
      }
      if (tasks.length > MAX_PARALLEL_ITEMS) {
        throw new WorkflowError(`parallel() supports at most ${MAX_PARALLEL_ITEMS} items (received ${tasks.length})`)
      }
      return Promise.all(
        tasks.map(async (task) => {
          try {
            const value = typeof task === "function" ? await (task as () => unknown)() : await task
            return value === undefined ? null : value
          } catch (error) {
            if (error instanceof WorkflowAgentError) return null
            throw error
          }
        }),
      )
    }

    const pipeline = async (items: unknown, ...stages: unknown[]): Promise<unknown[]> => {
      if (!Array.isArray(items)) throw new WorkflowError("pipeline() expects an array of items")
      if (items.length > MAX_PARALLEL_ITEMS) {
        throw new WorkflowError(`pipeline() supports at most ${MAX_PARALLEL_ITEMS} items (received ${items.length})`)
      }
      if (stages.length === 0) throw new WorkflowError("pipeline() requires at least one stage function")
      for (const stage of stages) {
        if (typeof stage !== "function") throw new WorkflowError("pipeline() stages must be functions")
      }
      return Promise.all(
        items.map(async (item, index) => {
          let value: unknown = item
          for (let stageIndex = 0; stageIndex < stages.length; stageIndex += 1) {
            const stage = stages[stageIndex] as (value: unknown, item: unknown, index: number) => unknown
            try {
              value = await stage(value, item, index)
            } catch (error) {
              if (error instanceof WorkflowAgentError) return null
              throw error
            }
            if (value === null || value === undefined) return null
          }
          return value ?? null
        }),
      )
    }

    const knowledge = {
      remember(key: string, value: unknown, options?: { section?: string; durable?: boolean }) {
        if (typeof key !== "string" || key.trim() === "") {
          throw new WorkflowError("knowledge.remember(key, value): key must be a non-empty string")
        }
        const cleanKey = key.trim()
        const json = toJsonValue(value, `knowledge[${JSON.stringify(cleanKey)}]`)
        let section: WorkflowSectionState | undefined
        if (options?.section !== undefined) {
          section = self.openSection(run, live, options.section)
        } else {
          section = self.currentSection(run, live) ?? self.openSection(run, live, "Main")
        }
        self.addKnowledge(run, live, {
          kind: "note",
          key: cleanKey,
          section: section.title,
          sectionIndex: section.index,
          label: cleanKey,
          summary: summarizeValue(json, 600),
          value: json,
          ...(options?.durable === true ? { durable: true } : {}),
        })
        if (options?.durable === true) {
          const memory = live.memorySession
          if (memory) {
            const write = memory.set(cleanKey, json).catch((error) => {
              self.log("failed to persist durable knowledge", { runID: run.id, key: cleanKey, error: errorMessage(error) })
            })
            live.pendingWrites.add(write)
            void write.finally(() => live.pendingWrites.delete(write))
          }
        }
        self.touch(run, "knowledge.note")
      },
      recall<T = JsonValue>(key: string): T | undefined {
        const value = live.values.get(key)
        return value === undefined ? undefined : (cloneJson(value) as unknown as T)
      },
      keys(): string[] {
        return [...live.values.keys()]
      },
      entries() {
        return run.knowledge
          .filter((entry) => entry.kind !== "lesson")
          .map((entry) => ({
            ...(entry.key === undefined ? {} : { key: entry.key }),
            kind: entry.kind,
            ...(entry.section === undefined ? {} : { section: entry.section }),
            ...(entry.label === undefined ? {} : { label: entry.label }),
            summary: entry.summary,
          }))
      },
    }

    const memory = {
      async get<T = JsonValue>(key: string, fallback?: T): Promise<T | undefined> {
        const session = live.memorySession
        if (!session) return fallback
        const value = await session.get(key, fallback)
        return value === undefined ? fallback : value
      },
      set(key: string, value: unknown): Promise<void> {
        const session = live.memorySession
        if (!session) return Promise.reject(new WorkflowError("Workflow memory is unavailable"))
        return session.set(key, value)
      },
      delete(key: string): Promise<boolean> {
        const session = live.memorySession
        if (!session) return Promise.resolve(false)
        return session.delete(key)
      },
      async keys(): Promise<string[]> {
        const session = live.memorySession
        return session ? session.keys() : []
      },
      async all(): Promise<Record<string, JsonValue>> {
        const session = live.memorySession
        return session ? session.all() : {}
      },
      async learn(lesson: string, tags?: string[]): Promise<void> {
        const session = live.memorySession
        if (!session) return
        await session.learn(lesson, Array.isArray(tags) ? tags : [], run.id)
        live.memorySnapshot = await session.snapshot()
      },
      async lessons(): Promise<string[]> {
        const session = live.memorySession
        return session ? session.lessons() : []
      },
    }

    const publicMeta = Object.freeze({
      name: run.meta.name,
      description: run.meta.description,
      sections: Object.freeze([...run.meta.sections]),
      tags: Object.freeze([...run.meta.tags]),
      ...(run.meta.version === undefined ? {} : { version: run.meta.version }),
      learning: Object.freeze({ ...run.meta.learning }),
      limits: Object.freeze({ ...run.meta.limits }),
      ...(run.meta.defaultAgent === undefined ? {} : { defaultAgent: run.meta.defaultAgent }),
      ...(run.meta.defaultModel === undefined ? {} : { defaultModel: run.meta.defaultModel }),
    })

    return {
      agent,
      parallel: parallel as WorkflowGlobals["parallel"],
      pipeline: pipeline as WorkflowGlobals["pipeline"],
      section,
      phase: section,
      log,
      args: run.args === undefined ? undefined : cloneJson(run.args),
      knowledge,
      memory: {
        get: memory.get,
        set: memory.set,
        delete: memory.delete,
        keys: memory.keys,
        all: memory.all,
        learn: memory.learn,
        lessons: memory.lessons,
      },
      meta: publicMeta,
      limits: Object.freeze({ ...run.limits }),
      console: {
        log,
        info: log,
        warn: log,
        error: log,
      },
    }
  }

  private scriptLog(run: WorkflowRunState, ...args: unknown[]): void {
    let text: string
    try {
      text = formatUtil(...args)
    } catch {
      text = args.map((value) => String(value)).join(" ")
    }
    text = truncateText(text, 2000)
    run.logs.push(text)
    if (run.logs.length > 200) run.logs.splice(0, run.logs.length - 200)
    this.emitOnly(run, "log")
  }

  // -------------------------------------------------------------------------
  // Reflection: extract reusable lessons after a completed run
  // -------------------------------------------------------------------------

  private shouldReflect(run: WorkflowRunState): boolean {
    if (!this.deps.options.autoReflect) return false
    if (!run.meta.learning.enabled || !run.meta.learning.reflect) return false
    return run.agents.some((agent) => agent.status === "completed")
  }

  private async maybeReflect(run: WorkflowRunState, live: LiveRun, result: JsonValue): Promise<void> {
    if (!this.shouldReflect(run)) return
    const memory = live.memorySession
    if (!memory) return
    const section = this.openSection(run, live, "Retrospective", true)
    try {
      const memorySnapshot = await memory.snapshot()
      const prompt = buildReflectionPrompt({
        run,
        memory: memorySnapshot,
        result,
        maxLessons: run.meta.learning.maxLessons,
      })
      const agentName = this.deps.options.reflectionAgent ?? run.defaultAgent
      const value = await this.runAgentCall(
        run,
        live,
        prompt,
        {
          label: "retrospective",
          section: "Retrospective",
          schema: REFLECTION_SCHEMA,
          agent: agentName,
          knowledge: false,
        },
        { journal: false, ignoreAgentLimit: true },
      )
      const rawLessons =
        isRecord(value) && Array.isArray(value.lessons)
          ? value.lessons.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
          : []
      const added = await memory.mergeLessons(
        rawLessons.map((text) => ({ text })),
        run.id,
      )
      run.learning = { reflected: true, lessonsAdded: added }
      const sectionRun = run.sections.find((entry) => entry.id === section.id)
      if (sectionRun) {
        this.closeSection(run, live, sectionRun, "completed", added > 0 ? `${added} new lesson(s)` : "no new lessons")
      }
      if (added > 0) {
        this.addKnowledge(run, live, {
          kind: "lesson",
          label: "lessons",
          section: section.title,
          sectionIndex: section.index,
          summary: `${added} new lesson(s) saved to workflow memory`,
          value: rawLessons.slice(0, 10),
        })
      }
      this.touch(run, "learning.updated")
    } catch (error) {
      if (live.abort.signal.aborted || error instanceof WorkflowCancelledError) throw error
      const message = errorMessage(error)
      run.learning = { reflected: false, lessonsAdded: 0, error: message }
      const sectionRun = run.sections.find((entry) => entry.id === section.id)
      if (sectionRun) this.closeSection(run, live, sectionRun, "failed", `reflection failed: ${message}`)
      this.log("workflow reflection failed", { runID: run.id, error: message })
      this.touch(run, "learning.failed")
    }
  }
}

function reviveRunState(value: unknown): WorkflowRunState | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== "string" || typeof value.name !== "string" || typeof value.sessionID !== "string") {
    return undefined
  }
  const base = value as unknown as Partial<WorkflowRunState>
  if (!Array.isArray(base.sections) || !Array.isArray(base.agents) || !Array.isArray(base.knowledge)) return undefined
  if (base.feedbacks !== undefined && !Array.isArray(base.feedbacks)) base.feedbacks = undefined
  if (!Array.isArray(base.logs)) base.logs = []
  if (!isRecord(base.journal)) base.journal = {}
  if (!isRecord(base.usage)) base.usage = emptyUsage()
  if (!isRecord(base.learning)) base.learning = emptyLearning()
  if (typeof base.script !== "string" || typeof base.scriptHash !== "string") return undefined
  if (!isRecord(base.meta)) return undefined
  const meta = base.meta as unknown as WorkflowRunState["meta"]
  if (!isRecord(meta.learning)) meta.learning = { enabled: true, reflect: true, maxLessons: 30 }
  if (!isRecord(meta.limits)) meta.limits = {}
  if (!Array.isArray(meta.sections)) meta.sections = []
  if (!Array.isArray(meta.tags)) meta.tags = []
  if (!isRecord(meta.raw)) meta.raw = {}
  if (!isRecord(base.limits)) base.limits = { maxConcurrentAgents: 8, maxAgents: 250 }
  base.directory = typeof base.directory === "string" ? base.directory : ""
  base.description = typeof base.description === "string" ? base.description : ""
  base.defaultAgent = typeof base.defaultAgent === "string" ? base.defaultAgent : "workflow-worker"
  base.attempt = typeof base.attempt === "number" ? base.attempt : 1
  base.resumable = typeof base.resumable === "boolean" ? base.resumable : false
  base.createdAt = typeof base.createdAt === "number" ? base.createdAt : Date.now()
  base.status = typeof base.status === "string" ? (base.status as RunStatus) : "interrupted"
  return base as WorkflowRunState
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const stack = error.stack?.split("\n").slice(0, 6).join("\n")
    return stack && stack.length > 0 ? `${error.message}\n${stack}` : error.message
  }
  return String(error)
}
