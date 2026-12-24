import test from "node:test"
import assert from "node:assert/strict"
import { copyFile, mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
// The package is ESM, while gui/*.js are Desktop Psychoscript CommonJS files.
// Copy the helper to a temporary .cjs file so Node tests can require it.
const tempDir = await mkdtemp(path.join(os.tmpdir(), "wf-gui-format-"))
const formatSource = fileURLToPath(new URL("../gui/format.js", import.meta.url))
const formatCopy = path.join(tempDir, "format.cjs")
await copyFile(formatSource, formatCopy)
const fmt = require(formatCopy) as {
  formatDuration: (ms: number) => string
  truncate: (text: string, max: number) => string
  isActive: (run: { status: string }) => boolean
  statusVariant: (status: string) => string
  agentVariant: (status: string) => string
  statusToken: (status: string) => string
  runDuration: (run: Record<string, unknown>, now: number) => string
  isResumable: (status: string) => boolean
  activeSection: (run: Record<string, unknown>) => { title: string; iteration: number } | undefined
  sectionProgress: (run: Record<string, unknown>) => string
  pillLabel: (run: Record<string, unknown>, activeCount: number) => string
  pillTone: (run: { status: string }, now: number) => string
  showRunInPill: (run: { status: string; finishedAt?: number }, now: number) => boolean
  resultText: (run: { result?: unknown }, max: number) => string
  normalizeSnapshot: (value: unknown) => { version: number; runs: Array<{ id: string; sections: unknown[] }> }
}

test.after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

test("gui format helpers format durations and truncate text", () => {
  assert.equal(fmt.formatDuration(500), "500ms")
  assert.equal(fmt.formatDuration(1500), "1.5s")
  assert.equal(fmt.formatDuration(12_000), "12s")
  assert.equal(fmt.formatDuration(125_000), "2m 5s")
  assert.equal(fmt.formatDuration(3_720_000), "1h 2m")
  assert.equal(fmt.truncate("  hello\n world  ", 20), "hello world")
  assert.equal(fmt.truncate("abcdefghij", 5), "abcd…")
})

test("gui format helpers classify statuses and pills", () => {
  assert.equal(fmt.statusVariant("running"), "success")
  assert.equal(fmt.statusVariant("paused"), "warning")
  assert.equal(fmt.statusVariant("failed"), "danger")
  assert.equal(fmt.statusVariant("cancelled"), "neutral")
  assert.equal(fmt.statusToken("completed"), "status-success")
  assert.equal(fmt.statusToken("interrupted"), "status-warning")
  assert.equal(fmt.isActive({ status: "running" }), true)
  assert.equal(fmt.isActive({ status: "paused" }), true)
  assert.equal(fmt.isActive({ status: "completed" }), false)
  assert.equal(fmt.isResumable("failed"), true)
  assert.equal(fmt.isResumable("completed"), false)

  const runningRun = {
    status: "running",
    name: "bug-hunt",
    startedAt: 1_000,
    sections: [
      { title: "Audit", iteration: 1, status: "completed" },
      { title: "Find bugs", iteration: 2, status: "running" },
    ],
    agents: [],
    learning: {},
  }
  assert.deepEqual(fmt.activeSection(runningRun), { title: "Find bugs", iteration: 2, status: "running" })
  assert.equal(fmt.sectionProgress(runningRun), "1/2 sections")
  assert.equal(fmt.pillLabel(runningRun, 1), "bug-hunt · running · Find bugs #2")
  assert.equal(fmt.pillLabel(runningRun, 2), "2 workflows · bug-hunt · running · Find bugs #2")
  assert.equal(fmt.pillTone(runningRun, 5_000), "success")
  assert.equal(fmt.pillTone({ status: "paused" }, 5_000), "warning")
  assert.equal(fmt.runDuration(runningRun, 5_000), "4.0s")
  assert.equal(fmt.runDuration({ startedAt: 1_000, finishedAt: 3_000 }, 9_000), "2.0s")

  const completeRun = {
    status: "completed",
    name: "audit",
    finishedAt: 10_000,
    learning: { lessonsAdded: 2 },
  }
  assert.equal(fmt.pillLabel(completeRun, 0), "audit · completed · +2 lessons")
  assert.equal(fmt.showRunInPill(completeRun, 10_000 + 60_000), true)
  assert.equal(fmt.showRunInPill(completeRun, 10_000 + 16 * 60_000), false)
  assert.equal(fmt.showRunInPill({ status: "failed", finishedAt: 10_000 }, 10_000 + 60_000), true)
})

test("gui format normalizes snapshots and extracts results", () => {
  const snapshot = fmt.normalizeSnapshot({
    version: 7,
    generatedAt: 123,
    runs: [
      { id: "wf_1", status: "running" },
      { id: "wf_2", status: "completed", sections: [{ id: "s1" }], agents: [{ id: "a1" }], knowledge: [], logs: ["one"] },
      { bogus: true },
    ],
  })
  assert.equal(snapshot.version, 7)
  assert.equal(snapshot.runs.length, 2)
  assert.deepEqual(snapshot.runs[0]!.sections, [])
  assert.equal(snapshot.runs[1]!.sections.length, 1)
  assert.equal(fmt.resultText({ result: { answer: "PONG" } }, 200), '{ "answer": "PONG" }')
  assert.equal(fmt.resultText({}, 200), "")
  assert.throws(() => fmt.normalizeSnapshot(null), /snapshot is empty/)
})
