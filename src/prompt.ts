import type {
  JsonValue,
  WorkflowMemoryDocument,
  WorkflowRunState,
} from "./types.ts"
import { formatDuration, oneLine, truncateText } from "./json.ts"
import { summarizeRun } from "./knowledge.ts"
import { agentOutputSchemaHint } from "./script.ts"
import type { JsonSchema } from "./schema.ts"
import { formatTokensFull, formatUsageCompact, formatUsageFull, formatUsd, totalTokens } from "./usage.ts"

export const WORKFLOW_RESULT_TOOL = "workflow_result"
export const WORKFLOW_TOOL = "workflow"
export const WORKFLOW_FEEDBACK_TOOL = "workflow_feedback"

/** Short operating note appended to primary agents' system prompts. */
export const WORKFLOW_GUIDANCE = `## Workflows
A Workflow is a background swarm of subagents orchestrated by a JavaScript script, with ordered sections, parallel fan-out, shared knowledge between agents, loop/retry logic and persistent lessons across runs. Use the \`workflow\` tool when the user asks for a workflow or "ultracode", or when a job benefits from many agents, broad repo audits, independent verification, or repeating rounds until convergence. Workflow agents are real child sessions and appear in the normal Subagents view.
- Before writing a new script, call \`workflow\` with \`{"action":"guide"}\` for the full authoring reference. Prefer an existing saved or built-in workflow when one fits (for example \`{"action":"start","name":"bug-hunt","args":{...}}\`).
- Scripts start with \`export const meta = { name, description, sections }\` and use top-level await with \`agent()\`, \`section()\`, \`parallel()\`, \`pipeline()\`, \`log()\`, \`knowledge\`, \`memory\`, \`args\`, \`limits\`.
- Runs happen in the background; the tool returns a run ID immediately. Do not poll. A \`<background-result kind="workflow">\` message arrives when the run finishes, fails or is cancelled. Use actions \`status\`, \`list\`, \`cancel\`, \`pause\`, \`resume\`, \`save\` to manage runs.
- Every later agent automatically receives a shared-knowledge brief of what earlier sections produced, plus lessons from previous runs. Keep structured results concise and put the essential facts in a \`summary\` field.`

export const WORKFLOW_WORKER_SYSTEM_PROMPT = `You are a workflow worker: a subagent launched by an OpenCode Workflow script to complete one focused task inside a larger multi-agent run.

- Work independently with the tools available to you. Never ask the user questions; decide from the evidence you can gather.
- Your prompt includes a "Shared workflow knowledge" section from earlier agents in the run. Reuse it instead of re-reading code another agent already inspected, but verify anything your task depends on.
- Stay inside the scope of your task. Do not launch workflows or subagents of your own unless the task explicitly requires it.
- Finish with a concise, concrete, evidence-based result: file paths, line numbers, commands and their outcomes, decisions, and remaining uncertainties. Do not pad with summaries of what you plan to do.
- When your task provides a JSON Schema and asks you to call \`workflow_result\`, call that tool once with your final result (under the \`result\` key). If validation fails, correct the value and call it again. The workflow script only receives the value passed to \`workflow_result\`, not your prose.
- If something in the workflow plugin or tooling itself is not working as it should (a plugin bug, tool error, workflow API gap or environment issue), call \`workflow_feedback\` with a concise, specific report (bug or feature) so it is auto-filed as a GitHub issue. Never include secrets, tokens, passwords or private code.`

export interface FrameAgentPromptInput {
  run: WorkflowRunState
  label: string
  sectionTitle: string
  sectionIteration: number
  task: string
  knowledgeBrief?: string
  schema?: JsonSchema
}

export function frameAgentPrompt(input: FrameAgentPromptInput): string {
  const parts: string[] = []
  parts.push(
    `You are running as a workflow agent in the Workflow "${input.run.name}", section "${input.sectionTitle}"${input.sectionIteration > 1 ? ` (round ${input.sectionIteration})` : ""}, task "${input.label}".`,
  )
  parts.push(
    "Work independently on the task below. Use the tools available to you. Do not ask the user questions; decide with the evidence you can gather.",
  )
  parts.push(
    "If you hit a problem with the workflow plugin or workflow tooling itself, call `workflow_feedback` to report it automatically (bug or feature) without secrets or private code.",
  )
  parts.push("")
  parts.push("## Task")
  parts.push(input.task.trim())
  if (input.knowledgeBrief && input.knowledgeBrief.trim().length > 0) {
    parts.push("")
    parts.push("---")
    parts.push(input.knowledgeBrief.trim())
    parts.push("")
    parts.push(
      "Treat earlier results as leads produced by other agents: reuse what is solid instead of re-reading the whole codebase, and verify anything your task depends on.",
    )
  }
  parts.push("")
  parts.push("---")
  parts.push("## Output")
  if (input.schema) {
    parts.push(agentOutputSchemaHint(input.schema))
  } else {
    parts.push(
      "When finished, reply with a concise final answer containing the concrete result (findings, files, decisions, commands and evidence). That final text is returned to the workflow script.",
    )
  }
  return parts.join("\n")
}

export function buildReflectionPrompt(input: {
  run: WorkflowRunState
  memory: WorkflowMemoryDocument
  result: JsonValue
  maxLessons: number
}): string {
  const { run, memory, result } = input
  const existing = memory.lessons.slice(-20)
  const resultText = truncateText(JSON.stringify(result), 2500)
  const lines: string[] = []
  lines.push(
    `You are the retrospective agent for the Workflow "${run.name}". The run completed. Extract durable, reusable lessons that will make the next run of this workflow better.`,
  )
  lines.push("")
  lines.push(`Workflow purpose: ${run.description}`)
  if (run.args !== undefined) lines.push(`Arguments: ${truncateText(oneLine(JSON.stringify(run.args)), 800)}`)
  lines.push("")
  lines.push("## Run summary")
  lines.push(summarizeRun(run, 20))
  lines.push("")
  lines.push("## Final result")
  lines.push(resultText || "(empty)")
  lines.push("")
  lines.push("## Lessons already remembered (do not repeat these)")
  if (existing.length === 0) lines.push("(none yet)")
  else for (const lesson of existing) lines.push(`- ${truncateText(lesson.text, 280)}`)
  lines.push("")
  lines.push("## What to return")
  lines.push(
    `Return up to ${Math.min(5, input.maxLessons)} NEW, concrete lessons that generalize beyond this exact run: workflow strategy (how to split work, which checks catch real bugs), pitfalls to avoid, or facts that future runs should know first. Do not repeat existing lessons. Do not include vague advice like "be careful". If nothing generalizable was learned, return an empty list.`,
  )
  return lines.join("\n")
}

export const REFLECTION_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    lessons: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 600 },
      maxItems: 5,
    },
    summary: { type: "string", maxLength: 400 },
  },
  required: ["lessons"],
  additionalProperties: false,
}

/** Wrap a finished run's report in OpenCode's background-result envelope. */
export function formatBackgroundResult(run: WorkflowRunState, maxChars: number): string {
  const status = run.status
  const lines: string[] = []
  lines.push(`Workflow: ${run.name} — ${run.description}`)
  lines.push(`Run ID: ${run.id}`)
  lines.push(`Status: ${status}`)
  if (run.startedAt !== undefined) {
    const end = run.finishedAt ?? run.startedAt
    lines.push(`Duration: ${formatDuration(end - run.startedAt)}`)
  }
  lines.push(`Sections: ${run.sections.length}, agents: ${run.agents.length}`)
  const hasTotals = (run.tokens && totalTokens(run.tokens) > 0) || (run.cost ?? 0) > 0
  if (hasTotals) {
    lines.push(
      `Usage: ${[
        totalTokens(run.tokens) > 0 ? `${formatTokensFull(totalTokens(run.tokens))} tokens` : "",
        (run.cost ?? 0) > 0 ? formatUsd(run.cost ?? 0) : "",
      ]
        .filter(Boolean)
        .join(" · ")}`,
    )
  }
  if (run.feedbacks && run.feedbacks.length > 0) {
    const filed = run.feedbacks.filter((entry) => entry.status === "filed").length
    const matched = run.feedbacks.filter((entry) => entry.status === "deduped").length
    const failed = run.feedbacks.filter((entry) => entry.status === "failed").length
    lines.push(
      `Feedback: ${run.feedbacks.length} report(s) (${[
        filed > 0 ? `${filed} filed` : "",
        matched > 0 ? `${matched} matched existing` : "",
        failed > 0 ? `${failed} not filed` : "",
      ]
        .filter(Boolean)
        .join(", ")})`,
    )
  }
  if (run.learning.lessonsAdded > 0) {
    lines.push(`Learned: ${run.learning.lessonsAdded} new lesson(s) saved.`)
  }
  if (run.error) {
    lines.push("")
    lines.push("Error:")
    lines.push(truncateText(run.error, 2000))
  }
  lines.push("")
  lines.push("## Section summary")
  for (const section of run.sections) {
    lines.push(
      `- ${section.title}${section.iteration > 1 ? ` (round ${section.iteration})` : ""}: ${section.status} — ${section.summary ?? `${section.agentIds.length} agent(s)`}`,
    )
  }
  const usagedAgents = run.agents.filter((agent) => {
    const summary = formatUsageCompact({ tokens: agent.tokens, cost: agent.cost })
    return summary.length > 0
  })
  if (usagedAgents.length > 0 || hasTotals) {
    lines.push("")
    lines.push("## Usage")
    if (hasTotals) {
      lines.push(`Total: ${formatUsageFull({ tokens: run.tokens, cost: run.cost })}`)
    }
    for (const agent of usagedAgents) {
      const usage = formatUsageCompact({ tokens: agent.tokens, cost: agent.cost })
      lines.push(
        `- [${agent.sectionTitle}${agent.sectionIteration > 1 ? ` #${agent.sectionIteration}` : ""} / ${agent.label}] ${agent.agent}${agent.replayed ? " (replayed)" : ""}: ${usage}`,
      )
    }
  }
  if (run.feedbacks && run.feedbacks.length > 0) {
    lines.push("")
    lines.push("## Feedback")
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
    let text: string
    try {
      text = typeof run.result === "string" ? run.result : JSON.stringify(run.result, null, 2)
    } catch {
      text = String(run.result)
    }
    lines.push(truncateText(text, Math.max(1000, maxChars - lines.join("\n").length - 400)))
  }
  if (run.status !== "completed" && run.resumable) {
    lines.push("")
    lines.push(`This run can be resumed: call workflow({action:"resume", runID:"${run.id}"}).`)
  }
  lines.push("")
  lines.push(
    "Full section/agent details and shared knowledge are visible in the Workflows view; each workflow agent is a child session in the Subagents view.",
  )
  const attrs = `kind="workflow" runID="${run.id}" name="${run.name}" status="${status}"`
  const open = `<background-result ${attrs}>\n`
  const close = "\n</background-result>"
  const text = lines.join("\n")
  const inner = truncateText(text, Math.max(200, maxChars - open.length - close.length - 2))
  return `${open}${inner}${close}`
}

export function workflowStatusSummary(run: WorkflowRunState): string {
  const activeSection = [...run.sections].reverse().find((section) => section.status === "running")
  const completed = run.sections.filter((section) => section.status === "completed").length
  const runningAgents = run.agents.filter((agent) => agent.status === "running").length
  const parts = [`${run.name}: ${run.status}`, `${completed}/${run.sections.length} sections`]
  if (activeSection) parts.push(`now: ${activeSection.title}${activeSection.iteration > 1 ? ` #${activeSection.iteration}` : ""}`)
  if (runningAgents > 0) parts.push(`${runningAgents} agent(s) running`)
  const usage = formatUsageCompact({ tokens: run.tokens, cost: run.cost })
  if (usage) parts.push(usage)
  return parts.join(" · ")
}
