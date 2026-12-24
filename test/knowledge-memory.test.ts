import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { WorkflowMemoryStore, normalizeLesson } from "../src/memory.ts"
import { buildKnowledgeBrief, summarizeValue } from "../src/knowledge.ts"
import type { WorkflowRunState } from "../src/types.ts"

test("summarizeValue prefers summary fields and collapses whitespace", () => {
  assert.equal(summarizeValue("  hello\n world  "), "hello world")
  assert.equal(summarizeValue({ summary: "Plan ready", verdict: "confirmed", extra: 1 }), "Plan ready verdict=confirmed")
  assert.equal(summarizeValue([1, 2, 3]), "[3 items] 1, 2, 3")
  assert.equal(summarizeValue(null), "null")
  assert.ok(summarizeValue("x".repeat(100), 10).length <= 10)
})

test("buildKnowledgeBrief includes lessons, recent runs, notes and prior section results", () => {
  const run = baseRun()
  run.sections = [
    { id: "s1", index: 0, title: "Audit", iteration: 1, status: "completed", startedAt: 1, agentIds: ["a1"] },
    { id: "s2", index: 1, title: "Verify", iteration: 2, status: "running", startedAt: 2, agentIds: ["a2"] },
  ]
  run.knowledge = [
    {
      id: "k1",
      kind: "agent-result",
      key: "auditor",
      section: "Audit",
      sectionIndex: 0,
      label: "auditor",
      agentId: "a1",
      summary: "Found 3 suspicious auth checks",
      value: { summary: "Found 3 suspicious auth checks" },
      createdAt: 1,
    },
    {
      id: "k2",
      kind: "note",
      key: "areas",
      section: "Audit",
      sectionIndex: 0,
      label: "areas",
      summary: "api, web",
      value: ["api", "web"],
      createdAt: 2,
    },
    {
      id: "k3",
      kind: "agent-result",
      key: "verifier",
      section: "Verify",
      sectionIndex: 1,
      label: "verifier",
      agentId: "a2",
      summary: "verified 2 of 3",
      value: { summary: "verified 2 of 3" },
      createdAt: 3,
    },
  ]
  const memory = {
    version: 1 as const,
    workflow: "flow",
    updatedAt: 1,
    entries: {
      "fixed-bugs": { value: ["old bug"], updatedAt: 1, runID: "wf_old" },
    },
    lessons: [
      { text: "Check middleware first", tags: [], createdAt: 1, runID: "wf_old" },
      { text: "Verify with a failing test", tags: [], createdAt: 2, runID: "wf_old" },
    ],
    runs: [
      { runID: "wf_old", status: "completed" as const, sections: 3, agents: 5, summary: "fixed auth bug" },
      { runID: run.id, status: "running" as const, sections: 0, agents: 0, summary: "current run is skipped" },
    ],
  }
  const brief = buildKnowledgeBrief(run, memory, { maxChars: 6000, maxLessonsInPrompt: 10 })
  assert.match(brief, /Workflow: flow — Test workflow/)
  assert.match(brief, /Arguments: \{"target":"repo"\}/)
  assert.match(brief, /Lessons from previous runs/)
  assert.match(brief, /Check middleware first/)
  assert.match(brief, /Recent runs of this workflow/)
  assert.match(brief, /completed: fixed auth bug/)
  assert.doesNotMatch(brief, /current run is skipped/)
  assert.match(brief, /Remembered facts/)
  assert.match(brief, /fixed-bugs: \[1 item\] old bug/)
  assert.match(brief, /### Audit/)
  assert.match(brief, /- \[auditor\] Found 3 suspicious auth checks/)
  assert.match(brief, /- \[note:areas\] api, web/)
  assert.match(brief, /### Verify \(round 2\)/)
  assert.match(brief, /- \[verifier\] verified 2 of 3/)
  assert.ok(brief.indexOf("### Audit") < brief.indexOf("### Verify (round 2)"), "sections are chronological")

  // Budget trimming keeps objective + recent results and collapses older sections.
  const tiny = buildKnowledgeBrief(run, memory, { maxChars: 900, maxLessonsInPrompt: 2 })
  assert.ok(tiny.length <= 1400, `brief should be trimmed, got ${tiny.length}`)
  assert.match(tiny, /## Shared workflow knowledge/)
  assert.match(tiny, /Workflow: flow/)
})

test("buildKnowledgeBrief handles the first agent and empty memory", () => {
  const run = baseRun()
  delete run.args
  const brief = buildKnowledgeBrief(run, undefined, { maxChars: 4000, maxLessonsInPrompt: 5 })
  assert.match(brief, /No earlier agents have completed yet/)
  assert.doesNotMatch(brief, /Lessons from previous runs/)
})

test("WorkflowMemoryStore persists entries, lessons and runs across instances", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wf-memory-test-"))
  try {
    const warnings: string[] = []
    const store = new WorkflowMemoryStore({ dir, maxLessons: 3, maxRuns: 2, onWarning: (msg) => warnings.push(msg) })
    const session = store.session("bug-hunt")
    await session.set("fixed-bugs", [{ id: 1 }])
    await session.learn("First lesson")
    await session.learn("  first   LESSON ") // duplicate, ignored
    await session.learn("Second lesson", ["scope"])
    await session.learn("Third lesson")
    await session.learn("Fourth lesson") // exceeds maxLessons=3
    await session.recordRun({ runID: "wf_1", status: "completed", sections: 2, agents: 3, summary: "one" })
    await session.recordRun({ runID: "wf_2", status: "failed", sections: 1, agents: 1, summary: "two", error: "boom" })
    await session.recordRun({ runID: "wf_3", status: "completed", sections: 2, agents: 4, summary: "three" })
    await store.flush()

    const file = path.join(dir, "bug-hunt.json")
    const raw = JSON.parse(await readFile(file, "utf8")) as { workflow: string; lessons: unknown[]; runs: unknown[] }
    assert.equal(raw.workflow, "bug-hunt")
    assert.equal(raw.lessons.length, 3)
    assert.equal(raw.runs.length, 2)
    assert.equal(warnings.length, 0)

    const reloaded = new WorkflowMemoryStore({ dir, maxLessons: 3 })
    const fresh = reloaded.session("bug-hunt")
    assert.deepEqual(await fresh.get("fixed-bugs"), [{ id: 1 }])
    assert.equal(await fresh.get("missing", "fallback"), "fallback")
    assert.deepEqual(await fresh.lessons(), ["Second lesson", "Third lesson", "Fourth lesson"])
    assert.deepEqual(await fresh.keys(), ["fixed-bugs"])
    assert.deepEqual(await fresh.all(), { "fixed-bugs": [{ id: 1 }] })
    assert.equal(await fresh.delete("fixed-bugs"), true)
    assert.equal(await fresh.delete("fixed-bugs"), false)
    await reloaded.flush()
    const persisted = JSON.parse(await readFile(file, "utf8")) as { entries: Record<string, unknown> }
    assert.deepEqual(persisted.entries, {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("WorkflowMemoryStore tolerates corrupt files and normalizes lessons", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wf-memory-corrupt-"))
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, "broken.json"), "{ not json", "utf8")
    const warnings: string[] = []
    const store = new WorkflowMemoryStore({ dir, onWarning: (msg) => warnings.push(msg) })
    const session = store.session("broken")
    assert.deepEqual(await session.lessons(), [])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /Could not read workflow memory/)
    assert.equal(normalizeLesson("  a\n b  "), "a b")
    assert.equal(normalizeLesson("x".repeat(900)).length, 600)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("memory entry writes are serialized and survive concurrent updates", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wf-memory-queue-"))
  try {
    const store = new WorkflowMemoryStore({ dir })
    const session = store.session("queue")
    await Promise.all(Array.from({ length: 12 }, (_, index) => session.set(`k${index}`, index)))
    await store.flush()
    const other = new WorkflowMemoryStore({ dir })
    const facts = await other.session("queue").all()
    assert.equal(Object.keys(facts).length, 12)
    assert.equal(facts.k11, 11)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function baseRun(): WorkflowRunState {
  return {
    id: "wf_current",
    name: "flow",
    description: "Test workflow",
    sessionID: "ses_parent",
    directory: "/repo",
    status: "running",
    createdAt: 1,
    args: { target: "repo" },
    meta: {
      name: "flow",
      description: "Test workflow",
      sections: ["Audit", "Verify"],
      tags: [],
      learning: { enabled: true, reflect: true, maxLessons: 30 },
      limits: {},
      raw: {},
    },
    script: "",
    scriptHash: "abc",
    defaultAgent: "workflow-worker",
    limits: { maxConcurrentAgents: 4, maxAgents: 20 },
    sections: [],
    agents: [],
    knowledge: [],
    logs: [],
    journal: {},
    usage: { agentCalls: 0, executedAgents: 0, replayedAgents: 0, failedAgents: 0, skippedAgents: 0 },
    learning: { reflected: false, lessonsAdded: 0 },
    attempt: 1,
    resumable: false,
  }
}
