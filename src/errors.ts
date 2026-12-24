/**
 * Error types shared by the workflow engine, script sandbox and OpenCode gateway.
 *
 * Keeping these as small named classes lets callers distinguish:
 * - a workflow script that is invalid (`WorkflowScriptError`)
 * - a workflow agent that failed (`WorkflowAgentError`) — converted to `null`
 *   inside `parallel()` / `pipeline()` just like Claude Code workflows
 * - a cancelled run or agent (`WorkflowCancelledError`) — never swallowed
 */

export class WorkflowError extends Error {
  override name = "WorkflowError"
}

export class WorkflowScriptError extends WorkflowError {
  override name = "WorkflowScriptError"
}

export class WorkflowAgentError extends Error {
  override name = "WorkflowAgentError"
  readonly code: string
  readonly agentId?: string

  constructor(message: string, options: { code?: string; agentId?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.code = options.code ?? "agent_failed"
    this.agentId = options.agentId
  }
}

export class WorkflowCancelledError extends Error {
  override name = "WorkflowCancelledError"
  readonly reason: string

  constructor(reason = "Workflow cancelled") {
    super(reason)
    this.reason = reason
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}
