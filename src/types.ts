/**
 * Shared data model for workflow runs, snapshots and memory.
 *
 * Everything in a `WorkflowRunSnapshot` is JSON-safe and is what the RPC layer
 * sends to the TUI and Desktop plugins. `WorkflowRunState` additionally keeps
 * the script source and replay journal for resuming a run.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }

export type RunStatus =
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"

export type SectionStatus = "running" | "completed" | "failed"

export type AgentStatus = "queued" | "running" | "completed" | "failed" | "skipped" | "cancelled"

export type KnowledgeKind = "agent-result" | "note" | "lesson"

export interface WorkflowLearningMeta {
  enabled: boolean
  reflect: boolean
  maxLessons: number
}

export interface WorkflowLimitsMeta {
  maxConcurrentAgents?: number
  maxAgents?: number
}

/** `meta` after validation and defaulting. `raw` preserves any extra literal fields. */
export interface NormalizedWorkflowMeta {
  name: string
  description: string
  /** Planned section titles in display order (empty when the script only calls `section()`). */
  sections: string[]
  tags: string[]
  version?: string
  learning: WorkflowLearningMeta
  limits: WorkflowLimitsMeta
  defaultAgent?: string
  defaultModel?: string
  raw: JsonObject
}

export interface WorkflowSectionState {
  id: string
  index: number
  title: string
  /** 1-based occurrence of this title in the run; loops produce round 2, 3, ... */
  iteration: number
  status: SectionStatus
  startedAt: number
  finishedAt?: number
  agentIds: string[]
  summary?: string
}

export interface WorkflowTokenUsage {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface WorkflowCostUsage {
  tokens: WorkflowTokenUsage
  /** USD cost reported by OpenCode for the session (includes provider discounts/reported charges). */
  cost: number
}

export interface WorkflowAgentState {
  id: string
  index: number
  /** Monotonic sequence number of this `agent()` call within an execution attempt. */
  seq: number
  label: string
  sectionId: string
  sectionIndex: number
  sectionTitle: string
  sectionIteration: number
  agent: string
  model?: string
  status: AgentStatus
  /** True when the result came from the replay journal instead of a new subagent. */
  replayed?: boolean
  childSessionID?: string
  promptPreview: string
  structured: boolean
  attempts: number
  startedAt?: number
  finishedAt?: number
  resultPreview?: string
  error?: string
  /** Cumulative token usage reported by OpenCode for this agent's child session. */
  tokens?: WorkflowTokenUsage
  /** Cumulative USD cost reported by OpenCode for this agent's child session. */
  cost?: number
}

export interface KnowledgeEntry {
  id: string
  kind: KnowledgeKind
  /** Lookup key: the label for agent results, or the explicit key for notes. */
  key?: string
  section?: string
  sectionIndex?: number
  label?: string
  agentId?: string
  summary: string
  value?: JsonValue
  createdAt: number
  /** Notes marked durable are also written to long-term workflow memory. */
  durable?: boolean
}

export interface JournalEntry {
  seq: number
  fingerprint: string
  /** Script-visible return value: text for unstructured agents, validated value for structured ones. */
  result: JsonValue
  /** Final assistant text, when the agent ran unstructured. */
  text?: string
  childSessionID?: string
  sectionTitle: string
  label: string
  agent: string
  recordedAt: number
  /** Token usage of the original call, reused when the call is replayed. */
  tokens?: WorkflowTokenUsage
  cost?: number
}

export type WorkflowFeedbackKind = "bug" | "feature"

export type WorkflowFeedbackStatus = "filed" | "deduped" | "failed"

/** A report submitted by a running workflow agent and filed as a GitHub issue. */
export interface WorkflowFeedbackRecord {
  id: string
  kind: WorkflowFeedbackKind
  summary: string
  details: string
  expected?: string
  reproduction?: string
  evidence?: string
  area?: string
  severity?: "low" | "medium" | "high"
  fingerprint: string
  status: WorkflowFeedbackStatus
  title: string
  labels: string[]
  issueNumber?: number
  issueUrl?: string
  error?: string
  runID: string
  workflowName: string
  sectionTitle: string
  sectionIteration: number
  agentLabel: string
  agentType: string
  model?: string
  childSessionID?: string
  createdAt: number
}

export interface RunUsage {
  agentCalls: number
  executedAgents: number
  replayedAgents: number
  failedAgents: number
  skippedAgents: number
}

export interface RunLearningState {
  reflected: boolean
  lessonsAdded: number
  error?: string
}

/** Full persisted run record (stored under `run:<id>` in plugin storage). */
export interface WorkflowRunState {
  id: string
  name: string
  description: string
  sessionID: string
  directory: string
  status: RunStatus
  createdAt: number
  startedAt?: number
  finishedAt?: number
  args?: JsonValue
  meta: NormalizedWorkflowMeta
  script: string
  scriptPath?: string
  scriptHash: string
  defaultAgent: string
  defaultModel?: string
  limits: {
    maxConcurrentAgents: number
    maxAgents: number
  }
  sections: WorkflowSectionState[]
  agents: WorkflowAgentState[]
  knowledge: KnowledgeEntry[]
  logs: string[]
  journal: Record<string, JournalEntry>
  result?: JsonValue
  error?: string
  usage: RunUsage
  /** Aggregated token usage across all agents (including replayed/retrospective calls). */
  tokens?: WorkflowTokenUsage
  /** Aggregated USD cost across all agents (including replayed/retrospective calls). */
  cost?: number
  /** Feedback reports submitted by agents during this run. */
  feedbacks?: WorkflowFeedbackRecord[]
  learning: RunLearningState
  /** Number of execution attempts, starting at 1. Resuming increments it. */
  attempt: number
  /** Whether the last failure/cancellation/interruption can be resumed from the journal. */
  resumable: boolean
}

export interface KnowledgeEntrySnapshot extends Omit<KnowledgeEntry, "value"> {
  /** Short preview of the value; full values stay in the run journal for replay. */
  valuePreview?: string
}

export interface WorkflowRunSnapshot {
  id: string
  name: string
  description: string
  sessionID: string
  directory: string
  status: RunStatus
  createdAt: number
  startedAt?: number
  finishedAt?: number
  args?: JsonValue
  plan: string[]
  sections: WorkflowSectionState[]
  agents: WorkflowAgentState[]
  knowledge: KnowledgeEntrySnapshot[]
  logs: string[]
  result?: JsonValue
  error?: string
  usage: RunUsage
  tokens?: WorkflowTokenUsage
  cost?: number
  feedbacks?: WorkflowFeedbackRecord[]
  learning: RunLearningState
  limits: {
    maxConcurrentAgents: number
    maxAgents: number
  }
  attempt: number
  resumable: boolean
  defaultAgent: string
  defaultModel?: string
  scriptHash: string
}

export interface WorkflowSnapshotResponse {
  version: number
  generatedAt: number
  runs: WorkflowRunSnapshot[]
}

export type UpdateInstallMode = "managed" | "checkout" | "external"

export type UpdateStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "applying"
  | "installed"
  | "error"

export interface WorkflowUpdateJustUpdated {
  from: string
  to: string
  at: number
}

/** Update state surfaced to the TUI, Desktop GUI and workflow tool. */
export interface WorkflowUpdateInfo {
  current: string
  latest?: string
  latestTag?: string
  available: boolean
  status: UpdateStatus
  mode: UpdateInstallMode
  managed: boolean
  canApply: boolean
  autoUpdate: boolean
  intervalHours: number
  busy: boolean
  dismissed: boolean
  dismissedVersion?: string
  checkedAt?: number
  publishedAt?: string
  releaseUrl?: string
  releaseNotes?: string
  installedAt?: number
  error?: string
  justUpdated?: WorkflowUpdateJustUpdated
  repoUrl: string
}

export interface WorkflowPluginInfo {
  name: string
  version: string
  repoUrl: string
}

export type WorkflowControlAction = "cancel" | "pause" | "resume"

export interface WorkflowChangedEvent {
  runID?: string
  sessionID?: string
  kind: string
  version?: string
  status?: string
}

/** Persisted per-workflow long-term memory, stored in `.opencode/workflows/memory/<name>.json`. */
export interface MemoryEntry {
  value: JsonValue
  updatedAt: number
  runID?: string
}

export interface MemoryLesson {
  text: string
  tags: string[]
  runID?: string
  createdAt: number
}

export interface MemoryRunRecord {
  runID: string
  status: RunStatus
  startedAt?: number
  finishedAt?: number
  durationMs?: number
  sections: number
  agents: number
  summary: string
  error?: string
}

export interface WorkflowMemoryDocument {
  version: 1
  workflow: string
  updatedAt: number
  entries: Record<string, MemoryEntry>
  lessons: MemoryLesson[]
  runs: MemoryRunRecord[]
}

export interface SavedWorkflowInfo {
  name: string
  description: string
  sections: string[]
  source: "project" | "global" | "builtin"
  path?: string
}
