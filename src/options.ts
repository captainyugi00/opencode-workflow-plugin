export interface WorkflowPluginOptions {
  /** Maximum number of workflow agents executing at once inside one run. */
  maxConcurrentAgents: number
  /** Maximum number of `agent()` calls a single run may issue. */
  maxAgentsPerRun: number
  /** Per-attempt timeout for one workflow agent, in milliseconds. */
  agentTimeoutMs: number
  /** Whole-run timeout, in milliseconds. */
  runTimeoutMs: number
  /** Run a retrospective agent after successful runs to extract reusable lessons. */
  autoReflect: boolean
  /** Add a short workflow usage note to primary agents' system prompts. */
  injectGuidance: boolean
  /** Maximum characters of shared knowledge injected into an agent prompt. */
  maxKnowledgeChars: number
  /** Maximum number of lessons retained per workflow in long-term memory. */
  maxLessons: number
  /** Maximum number of lessons injected into each agent prompt. */
  maxLessonsInPrompt: number
  /** Default subagent id used for workflow agents. */
  defaultAgent: string
  /** Default `providerID/modelID[#variant]` for workflow agents (defaults to the caller's model). */
  defaultModel?: string
  /** Subagent id used for the retrospective reflection step. */
  reflectionAgent?: string
  /** Extra attempts after a structured-output miss or agent error (0-3). */
  agentRetries: number
  /** Override the project workflows directory (absolute, or relative to the project directory). */
  workflowsDir?: string
  /** Override the global workflows directory (absolute path). */
  globalWorkflowsDir?: string
  /** Maximum file size of a workflow script in bytes. */
  maxScriptBytes: number
  /** Maximum number of persisted runs kept per location. */
  keepRuns: number
  /** Maximum characters of the final workflow result included in the background report. */
  maxReportChars: number
  /** Check GitHub releases automatically and self-update managed installs when idle. */
  autoUpdate: boolean
  /** Hours between automatic GitHub release checks (1-168). */
  updateCheckIntervalHours: number
  /** Let running workflow agents file feedback issues automatically via workflow_feedback. */
  feedbackEnabled: boolean
  /** GitHub repository ("owner/repo") that receives workflow_feedback issues. */
  feedbackRepo: string
  /** Maximum feedback submissions recorded per workflow run. */
  feedbackMaxPerRun: number
}

export const DEFAULT_OPTIONS: WorkflowPluginOptions = {
  maxConcurrentAgents: 8,
  maxAgentsPerRun: 250,
  agentTimeoutMs: 45 * 60_000,
  runTimeoutMs: 6 * 60 * 60_000,
  autoReflect: true,
  injectGuidance: true,
  maxKnowledgeChars: 12_000,
  maxLessons: 30,
  maxLessonsInPrompt: 12,
  defaultAgent: "workflow-worker",
  agentRetries: 1,
  maxScriptBytes: 256 * 1024,
  keepRuns: 100,
  maxReportChars: 24_000,
  autoUpdate: true,
  updateCheckIntervalHours: 6,
  feedbackEnabled: true,
  feedbackRepo: "captainyugi00/opencode-workflow-plugin",
  feedbackMaxPerRun: 5,
}

function positiveNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  if (value < min || value > max) return fallback
  return value
}

function positiveInteger(value: unknown, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const rounded = Math.floor(value)
  if (rounded < min) return fallback
  return Math.min(rounded, max)
}

function booleanOption(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function stringOption(value: unknown, fallback: string | undefined): string | undefined {
  if (typeof value !== "string") return fallback
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : fallback
}

function repoOption(value: unknown, fallback: string): string {
  const candidate = stringOption(value, undefined)
  if (!candidate || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(candidate)) return fallback
  return candidate
}

/** Read plugin options from `opencode.json(c)` / `ctx.options` with safe defaults and bounds. */
export function resolveOptions(raw: Readonly<Record<string, unknown>> | undefined): WorkflowPluginOptions {
  const input = raw ?? {}
  return {
    maxConcurrentAgents: positiveInteger(input.maxConcurrentAgents, DEFAULT_OPTIONS.maxConcurrentAgents, 1, 32),
    maxAgentsPerRun: positiveInteger(input.maxAgentsPerRun, DEFAULT_OPTIONS.maxAgentsPerRun, 1, 2000),
    agentTimeoutMs: positiveInteger(input.agentTimeoutMs, DEFAULT_OPTIONS.agentTimeoutMs, 1_000, 24 * 60 * 60_000),
    runTimeoutMs: positiveInteger(input.runTimeoutMs, DEFAULT_OPTIONS.runTimeoutMs, 10_000, 7 * 24 * 60 * 60_000),
    autoReflect: booleanOption(input.autoReflect, DEFAULT_OPTIONS.autoReflect),
    injectGuidance: booleanOption(input.injectGuidance, DEFAULT_OPTIONS.injectGuidance),
    maxKnowledgeChars: positiveInteger(input.maxKnowledgeChars, DEFAULT_OPTIONS.maxKnowledgeChars, 500, 200_000),
    maxLessons: positiveInteger(input.maxLessons, DEFAULT_OPTIONS.maxLessons, 1, 200),
    maxLessonsInPrompt: positiveInteger(input.maxLessonsInPrompt, DEFAULT_OPTIONS.maxLessonsInPrompt, 0, 50),
    defaultAgent: stringOption(input.defaultAgent, DEFAULT_OPTIONS.defaultAgent) ?? DEFAULT_OPTIONS.defaultAgent,
    defaultModel: stringOption(input.defaultModel, undefined),
    reflectionAgent: stringOption(input.reflectionAgent, undefined),
    agentRetries: positiveInteger(input.agentRetries, DEFAULT_OPTIONS.agentRetries, 0, 3),
    workflowsDir: stringOption(input.workflowsDir, undefined),
    globalWorkflowsDir: stringOption(input.globalWorkflowsDir, undefined),
    maxScriptBytes: positiveInteger(input.maxScriptBytes, DEFAULT_OPTIONS.maxScriptBytes, 1_024, 4 * 1024 * 1024),
    keepRuns: positiveInteger(input.keepRuns, DEFAULT_OPTIONS.keepRuns, 5, 1000),
    maxReportChars: positiveInteger(input.maxReportChars, DEFAULT_OPTIONS.maxReportChars, 1_000, 200_000),
    autoUpdate: booleanOption(input.autoUpdate, DEFAULT_OPTIONS.autoUpdate),
    updateCheckIntervalHours: positiveNumber(
      input.updateCheckIntervalHours,
      DEFAULT_OPTIONS.updateCheckIntervalHours,
      1,
      168,
    ),
    feedbackEnabled: booleanOption(input.feedbackEnabled, DEFAULT_OPTIONS.feedbackEnabled),
    feedbackRepo: repoOption(input.feedbackRepo, DEFAULT_OPTIONS.feedbackRepo),
    feedbackMaxPerRun: positiveInteger(input.feedbackMaxPerRun, DEFAULT_OPTIONS.feedbackMaxPerRun, 0, 20),
  }
}
