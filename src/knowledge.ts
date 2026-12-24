import type {
  JsonValue,
  KnowledgeEntry,
  WorkflowMemoryDocument,
  WorkflowRunState,
  WorkflowSectionState,
} from "./types.ts"
import { isPlainObject, oneLine, truncateText } from "./json.ts"

/**
 * Produce a compact one-line summary of an agent result, used for UI previews
 * and shared-knowledge briefs. Structured results that carry a `summary` field
 * summarize to that field; everything else is compact JSON.
 */
export function summarizeValue(value: unknown, maxChars = 600): string {
  if (value === undefined) return ""
  if (value === null) return "null"
  if (typeof value === "string") {
    const compact = oneLine(value)
    return compact.length === 0 ? "(empty)" : truncateText(compact, maxChars)
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (Array.isArray(value)) {
    const preview = Array.isArray(value)
      ? value
          .slice(0, 3)
          .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
          .join(", ")
      : ""
    const prefix = `[${value.length} item${value.length === 1 ? "" : "s"}]`
    return truncateText(preview ? `${prefix} ${preview}` : prefix, maxChars)
  }
  if (isPlainObject(value)) {
    const summary = value.summary
    if (typeof summary === "string" && summary.trim().length > 0) {
      const highlights: string[] = [oneLine(summary)]
      for (const key of ["verdict", "status", "fixed", "verified", "integrated", "count", "severity"] as const) {
        const entry = value[key]
        if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
          highlights.push(`${key}=${entry}`)
        }
      }
      return truncateText(highlights.join(" "), maxChars)
    }
    try {
      return truncateText(oneLine(JSON.stringify(value)), maxChars)
    } catch {
      return truncateText(String(value), maxChars)
    }
  }
  return truncateText(oneLine(String(value)), maxChars)
}

function entryLine(entry: KnowledgeEntry, maxSummary: number): string {
  const tag = entry.kind === "note" ? `note:${entry.key ?? "?"}` : entry.label ?? entry.key ?? "agent"
  return `- [${tag}] ${summarizeValue(entry.summary, maxSummary)}`
}

interface SectionGroup {
  section: WorkflowSectionState
  entries: KnowledgeEntry[]
}

function groupBySection(run: WorkflowRunState): { groups: SectionGroup[]; loose: KnowledgeEntry[] } {
  const bySection = new Map<string, KnowledgeEntry[]>()
  const loose: KnowledgeEntry[] = []
  for (const entry of run.knowledge) {
    if (entry.kind === "lesson") continue
    if (entry.sectionIndex === undefined) {
      loose.push(entry)
      continue
    }
    const list = bySection.get(String(entry.sectionIndex)) ?? []
    list.push(entry)
    bySection.set(String(entry.sectionIndex), list)
  }
  const groups: SectionGroup[] = []
  for (const section of run.sections) {
    const entries = bySection.get(String(section.index))
    if (entries && entries.length > 0) groups.push({ section, entries })
  }
  // Notes added before any section ran, or with an unknown section index.
  if (loose.length > 0) {
    groups.unshift({
      section: { id: "loose", index: -1, title: "Notes", iteration: 1, status: "completed", startedAt: 0, agentIds: [] },
      entries: loose,
    })
  }
  return { groups, loose }
}

function sectionHeading(section: WorkflowSectionState): string {
  if (section.index < 0) return "### Notes"
  return `### ${section.title}${section.iteration > 1 ? ` (round ${section.iteration})` : ""}`
}

export interface KnowledgeBriefOptions {
  maxChars: number
  maxLessonsInPrompt: number
}

/**
 * Build the shared-knowledge block appended to each workflow agent prompt.
 *
 * Prior runs' lessons come first (so agents benefit from earlier runs), then
 * the results of agents that already finished in this run, grouped by section.
 * When the budget is tight, the newest sections win and older ones collapse to
 * a section index. This is what lets later agents build on earlier work instead
 * of re-reading the codebase.
 */
export function buildKnowledgeBrief(
  run: WorkflowRunState,
  memory: WorkflowMemoryDocument | undefined,
  options: KnowledgeBriefOptions,
): string {
  const maxChars = Math.max(500, options.maxChars)
  const lines: string[] = []
  lines.push("## Shared workflow knowledge")
  lines.push(`Workflow: ${run.name} — ${run.description}`)
  if (run.args !== undefined) {
    lines.push(`Arguments: ${truncateText(oneLine(JSON.stringify(run.args)), 1200)}`)
  }

  // --- Prior-run learning (long-term memory) --------------------------------
  const learningLines: string[] = []
  const priorLessons = memory?.lessons ?? []
  if (priorLessons.length > 0 && options.maxLessonsInPrompt > 0) {
    learningLines.push("### Lessons from previous runs (advice — verify against the current repository)")
    for (const lesson of priorLessons.slice(-options.maxLessonsInPrompt)) {
      learningLines.push(`- ${truncateText(lesson.text, 320)}`)
    }
  }
  const priorRuns = (memory?.runs ?? []).filter((entry) => entry.runID !== run.id).slice(-3)
  if (priorRuns.length > 0) {
    learningLines.push("### Recent runs of this workflow")
    for (const entry of priorRuns) {
      const detail = entry.summary || entry.error || ""
      learningLines.push(`- ${entry.status}${detail ? `: ${truncateText(detail, 220)}` : ""}`)
    }
  }
  const memoryEntries = Object.entries(memory?.entries ?? {})
  if (memoryEntries.length > 0) {
    learningLines.push("### Remembered facts")
    for (const [key, entry] of memoryEntries.slice(-10)) {
      learningLines.push(`- ${truncateText(key, 80)}: ${summarizeValue(entry.value, 180)}`)
    }
  }

  const headerText = lines.join("\n")
  const learningText = learningLines.length > 0 ? ["", ...learningLines].join("\n") : ""
  const learningBudget = Math.min(Math.floor(maxChars * 0.4), 4200)
  const trimmedLearning =
    learningText.length > learningBudget
      ? `${truncateText(learningText, learningBudget)}\n- … more prior-run memory omitted`
      : learningText

  // --- Work completed so far in this run ------------------------------------
  const { groups, loose } = groupBySection(run)
  const workBudget = Math.max(0, maxChars - headerText.length - trimmedLearning.length - 200)

  if (groups.length === 0) {
    const parts = [headerText]
    if (trimmedLearning.trim().length > 0) parts.push("", trimmedLearning.trim())
    parts.push("", "### Work completed so far", "No earlier agents have completed yet.")
    return parts.join("\n")
  }

  // Never let a section's agent results (loose entries) drop out: they represent current work.
  const orderedGroups = [...groups]
  if (loose.length > 0 && !orderedGroups.some((group) => group.section.index === -1)) {
    orderedGroups.unshift({
      section: { id: "loose", index: -1, title: "Notes", iteration: 1, status: "completed", startedAt: 0, agentIds: [] },
      entries: loose,
    })
  }

  const renderGroup = (group: SectionGroup, maxSummary: number) => {
    const body = group.entries.map((entry) => entryLine(entry, maxSummary))
    return `${sectionHeading(group.section)}\n${body.join("\n")}`
  }
  const compose = (workText: string): string => {
    const parts = [headerText]
    if (trimmedLearning.trim().length > 0) parts.push("", trimmedLearning.trim())
    parts.push("", "### Work completed so far", workText)
    return parts.join("\n")
  }

  // Try progressively shorter summaries before dropping whole sections.
  for (const maxSummary of [520, 300, 160]) {
    const blocks = orderedGroups.map((group) => renderGroup(group, maxSummary))
    const full = blocks.join("\n")
    if (full.length <= workBudget) return compose(full)
  }

  // Budget is tight: include the newest sections first, then collapse old ones into an index.
  const chosen: string[] = []
  let remaining = workBudget - 200
  const omitted: string[] = []
  for (let index = orderedGroups.length - 1; index >= 0; index -= 1) {
    const block = renderGroup(orderedGroups[index]!, 160)
    if (block.length + 2 <= remaining) {
      chosen.unshift(block)
      remaining -= block.length + 2
    } else {
      omitted.unshift(orderedGroups[index]!.section.title)
    }
  }
  const output: string[] = ["### Work completed so far"]
  if (omitted.length > 0) {
    output.push(`Earlier sections (details omitted due to knowledge budget): ${omitted.join(", ")}`)
  }
  if (chosen.length > 0) output.push(chosen.join("\n"))
  output.push("(Knowledge brief was truncated. Ask the workflow script to pass specific details if you need them.)")
  const parts = [headerText]
  if (trimmedLearning.trim().length > 0) parts.push("", trimmedLearning.trim())
  parts.push("", output.join("\n"))
  return parts.join("\n")
}

/** Summarize a run into a few lines for background reports and reflection. */
export function summarizeRun(run: WorkflowRunState, maxAgents = 12): string {
  const lines: string[] = []
  const completedSections = new Map<string, number>()
  for (const section of run.sections) completedSections.set(section.title, (completedSections.get(section.title) ?? 0) + 1)
  lines.push(
    `sections: ${run.sections.length} (${[...completedSections.entries()].map(([title, count]) => `${title}${count > 1 ? ` x${count}` : ""}`).join(", ") || "none"})`,
  )
  const executed = run.agents.filter((agent) => !agent.replayed)
  const replayed = run.agents.filter((agent) => agent.replayed)
  lines.push(
    `agents: ${run.agents.length} (executed ${executed.length}, replayed ${replayed.length}, failed ${run.usage.failedAgents})`,
  )
  for (const agent of run.agents.slice(-maxAgents)) {
    const result = agent.error ? `error: ${agent.error}` : agent.resultPreview ?? "(no result)"
    lines.push(`- [${agent.sectionTitle}${agent.sectionIteration > 1 ? ` #${agent.sectionIteration}` : ""} / ${agent.label}] ${agent.status}: ${truncateText(oneLine(result), 260)}`)
  }
  if (run.agents.length > maxAgents) lines.push(`- … ${run.agents.length - maxAgents} earlier agent(s) omitted`)
  if (run.learning.lessonsAdded > 0) lines.push(`learned: ${run.learning.lessonsAdded} new lesson(s) saved to workflow memory`)
  return lines.join("\n")
}

export function knowledgeValuePreview(value: JsonValue | undefined): string | undefined {
  if (value === undefined) return undefined
  return summarizeValue(value, 240)
}
