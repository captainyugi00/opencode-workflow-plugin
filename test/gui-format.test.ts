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
  progressTone: (status: string) => string
  runDuration: (run: Record<string, unknown>, now: number) => string
  isResumable: (status: string) => boolean
  activeSection: (run: Record<string, unknown>) => { title: string; iteration: number } | undefined
  sectionProgress: (run: Record<string, unknown>) => string
  pillLabel: (run: Record<string, unknown>, activeCount: number) => string
  pillTone: (run: { status: string }, now: number) => string
  showRunInPill: (run: { status: string; finishedAt?: number }, now: number) => boolean
  resultText: (run: { result?: unknown }, max: number) => string
  normalizeTokenUsage: (value: unknown) => Record<string, number> | undefined
  tokenTotal: (tokens: any) => number
  formatCompactTokens: (count: number) => string
  formatTokensFull: (count: number) => string
  formatUsd: (cost: number) => string
  formatDateTime: (ms: number) => string
  groupDigits: (value: number) => string
  formatUsageCompact: (usage: any) => string
  formatUsageBreakdown: (tokens: any) => string
  runUsageLabel: (run: any) => string
  agentUsageLabel: (agent: any) => string
  runUsageDetail: (run: any) => string
  normalizeFeedback: (value: unknown) => any
  feedbackSummary: (run: any) => string
  feedbackStatusLabel: (feedback: any) => string
  feedbackStatusTone: (feedback: any) => string
  normalizePlugin: (value: unknown) => { name: string; version: string; repoUrl: string } | null
  normalizeUpdate: (value: unknown) => Record<string, any> | null
  showUpdateBanner: (update: Record<string, any> | null | undefined) => boolean
  updateBannerTitle: (update: Record<string, any>) => string
  updateBannerBody: (update: Record<string, any>) => string
  updateBannerTone: (update: Record<string, any>) => string
  updateActionLabel: (update: Record<string, any>) => string
  canInstallUpdate: (update: Record<string, any> | null | undefined) => boolean
  updateFooter: (update: Record<string, any> | null | undefined) => string
  updateFooterDetail: (update: Record<string, any> | null | undefined) => string
  updatePillLabel: (update: Record<string, any> | null | undefined) => string
  showUpdateInPill: (update: Record<string, any> | null | undefined) => boolean
  normalizeSnapshot: (value: unknown) => {
    version: number
    runs: Array<{ id: string; sections: unknown[]; tokens?: any; cost?: number; agents?: any[]; feedbacks?: any[] }>
    plugin?: unknown
    update?: any
  }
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
  assert.equal(fmt.progressTone("running"), "success")
  assert.equal(fmt.progressTone("failed"), "danger")
  assert.equal(fmt.progressTone("cancelled"), "neutral")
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
  assert.equal(snapshot.plugin, null)
  assert.equal(snapshot.update, null)
  assert.throws(() => fmt.normalizeSnapshot(null), /snapshot is empty/)

  const withUpdate = fmt.normalizeSnapshot({
    version: 1,
    runs: [],
    plugin: { name: "opencode-workflow-plugin", version: "0.2.0", repoUrl: "https://github.com/x/y" },
    update: { current: "0.2.0", latest: "0.3.0", available: true, status: "available", mode: "managed" },
  })
  assert.equal(withUpdate.plugin && (withUpdate.plugin as { version: string }).version, "0.2.0")
  assert.equal(withUpdate.update.latest, "0.3.0")
  assert.equal(withUpdate.update.managed, false)
})

test("gui format helpers format token usage and prices like OpenCode", () => {
  assert.equal(fmt.formatCompactTokens(842), "842")
  assert.equal(fmt.formatCompactTokens(18_400), "18.4k")
  assert.equal(fmt.formatCompactTokens(843_000), "843k")
  assert.equal(fmt.formatCompactTokens(1_500_000), "1.5M")
  assert.equal(fmt.formatTokensFull(2300), "2,300")
  assert.equal(fmt.formatTokensFull(1234567), "1,234,567")
  assert.equal(fmt.groupDigits(1000), "1,000")
  assert.equal(fmt.formatUsd(0.03), "$0.03")
  assert.equal(fmt.formatUsd(0.0024), "$0.0024")
  assert.equal(fmt.formatUsd(1.5), "$1.50")
  assert.equal(fmt.formatUsd(1234.5), "$1,234.50")
  assert.equal(fmt.formatUsd(1234567.891), "$1,234,567.89")
  assert.match(fmt.formatDateTime(Date.UTC(2026, 0, 2, 3, 4, 5)), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.equal(
    fmt.formatUsageCompact({
      tokens: { input: 1000, output: 200, reasoning: 50, cacheRead: 100, cacheWrite: 50 },
      cost: 0.02,
    }),
    "1.4k tokens · $0.02",
  )
  assert.equal(fmt.formatUsageCompact({ tokens: { input: 0 } }), "")
  const normalized = fmt.normalizeTokenUsage({ input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } })
  assert.deepEqual(normalized, { input: 10, output: 5, reasoning: 2, cacheRead: 3, cacheWrite: 1 })
  assert.equal(fmt.tokenTotal(normalized), 21)
  assert.equal(
    fmt.formatUsageBreakdown({ input: 1000, output: 200, reasoning: 50, cacheRead: 100, cacheWrite: 50 }),
    "in 1,000 · out 200 · reasoning 50 · cache read 100 · cache write 50",
  )
  const snapshot = fmt.normalizeSnapshot({
    version: 1,
    runs: [
      {
        id: "wf_1",
        status: "running",
        tokens: { input: 100, cache: { read: 20 } },
        cost: 0.012,
        agents: [{ id: "a1", status: "completed", tokens: { input: 50, output: 10 }, cost: 0.004 }],
      },
    ],
  })
  const run = snapshot.runs[0]!
  assert.deepEqual(run.tokens, { input: 100, output: 0, reasoning: 0, cacheRead: 20, cacheWrite: 0 })
  assert.equal(run.cost, 0.012)
  assert.equal(fmt.runUsageLabel(run), "120 tokens · $0.01")
  assert.equal(fmt.agentUsageLabel(run.agents?.[0]), "60 tokens · $0.0040")
  assert.match(fmt.runUsageDetail(run), /120 tokens \(in 100 · out 0 · reasoning 0 · cache read 20 · cache write 0\) · \$0\.01/)
})

test("gui format normalizes agent feedback and summarizes statuses", () => {
  const filed = fmt.normalizeFeedback({
    id: "fb_1",
    kind: "bug",
    summary: "  Crash on long titles  ",
    details: "details",
    status: "filed",
    issueNumber: 42,
    issueUrl: "https://github.com/captainyugi00/opencode-workflow-plugin/issues/42",
    labels: ["bug", "workflow-feedback"],
  })
  assert.equal(filed.id, "fb_1")
  assert.equal(filed.summary, "Crash on long titles")
  assert.deepEqual(filed.labels, ["bug", "workflow-feedback"])
  assert.equal(
    fmt.feedbackStatusLabel(filed),
    "Filed as issue #42 — https://github.com/captainyugi00/opencode-workflow-plugin/issues/42",
  )
  assert.equal(fmt.feedbackStatusTone(filed), "success")
  const deduped = fmt.normalizeFeedback({ id: "fb_2", kind: "feature", summary: "Idea", status: "deduped", issueNumber: 9, issueUrl: "https://example.test/9" })
  assert.equal(deduped.kind, "feature")
  assert.equal(fmt.feedbackStatusLabel(deduped), "Matched existing issue #9 — https://example.test/9")
  assert.equal(fmt.feedbackStatusTone(deduped), "info")
  const failed = fmt.normalizeFeedback({ id: "fb_3", kind: "bug", summary: "Broken", status: "failed", error: "HTTP 403" })
  assert.equal(fmt.feedbackStatusLabel(failed), "Not filed automatically: HTTP 403")
  assert.equal(fmt.feedbackStatusTone(failed), "danger")
  assert.equal(fmt.feedbackSummary({ feedbacks: [filed] }), "1 feedback")
  assert.equal(fmt.feedbackSummary({ feedbacks: [filed, failed] }), "2 feedbacks")
  assert.equal(fmt.feedbackSummary({}), "")
  assert.equal(fmt.normalizeFeedback(null), null)

  const snapshot = fmt.normalizeSnapshot({
    version: 1,
    runs: [{ id: "wf_fb", status: "completed", feedbacks: [filed, { bogus: true }] }],
  })
  const fbRun = snapshot.runs[0]!
  assert.equal(fbRun.feedbacks?.length, 1)
  assert.equal(fbRun.feedbacks?.[0].issueNumber, 42)
})

test("gui format helpers describe update banners, footers and pills", () => {
  const available = fmt.normalizeUpdate({
    current: "0.2.0",
    latest: "0.3.0",
    available: true,
    status: "available",
    mode: "managed",
    managed: true,
    canApply: true,
    autoUpdate: true,
    busy: false,
    dismissed: false,
    releaseUrl: "https://github.com/captainyugi00/opencode-workflow-plugin/releases/tag/v0.3.0",
    releaseNotes: "notes",
    justUpdated: { from: "0.1.0", to: "0.2.0", at: 123 },
  })!
  assert.equal(available.current, "0.2.0")
  assert.equal(available.latest, "0.3.0")
  assert.equal(available.managed, true)
  assert.equal(available.canApply, true)
  assert.deepEqual(available.justUpdated, { from: "0.1.0", to: "0.2.0", at: 123 })
  assert.equal(fmt.showUpdateBanner(available), true)
  assert.equal(fmt.updateBannerTitle(available), "Update available · v0.3.0")
  assert.match(fmt.updateBannerBody(available), /Installs automatically from GitHub when idle/)
  assert.equal(fmt.updateBannerTone(available), "info")
  assert.equal(fmt.updateActionLabel(available), "Update now")
  assert.equal(fmt.canInstallUpdate(available), true)
  assert.equal(fmt.updateFooter(available), "v0.2.0 · Update v0.3.0 available")
  assert.match(fmt.updateFooterDetail(available), /managed install · auto-update on/)
  assert.equal(fmt.updatePillLabel(available), "Workflows update · v0.3.0")
  assert.equal(fmt.showUpdateInPill(available), true)

  const busy = fmt.normalizeUpdate({ ...available, busy: true })!
  assert.equal(fmt.canInstallUpdate(busy), false)
  assert.equal(fmt.updateActionLabel(busy), "Waiting for workflows")
  assert.match(fmt.updateBannerBody(busy), /Waiting for active workflows/)

  const applying = fmt.normalizeUpdate({ ...available, status: "applying", available: true })!
  assert.equal(fmt.showUpdateBanner(applying), true)
  assert.equal(fmt.updateBannerTitle(applying), "Updating to v0.3.0…")
  assert.equal(fmt.updateActionLabel(applying), "Updating…")
  assert.equal(fmt.canInstallUpdate(applying), false)
  assert.equal(fmt.updateFooter(applying), "v0.2.0 · Updating to v0.3.0…")
  assert.equal(fmt.updatePillLabel(applying), "Updating Workflows to v0.3.0…")

  const installed = fmt.normalizeUpdate({ ...available, status: "installed", available: false })!
  assert.equal(fmt.showUpdateBanner(installed), true)
  assert.equal(fmt.updateBannerTitle(installed), "v0.3.0 installed")
  assert.equal(fmt.updateBannerTone(installed), "success")
  assert.equal(fmt.updateFooter(installed), "v0.2.0 · v0.3.0 installed, reloading")
  assert.equal(fmt.updatePillLabel(installed), "Restart to finish Workflows v0.3.0")
  assert.equal(fmt.showUpdateInPill(installed), true)

  const checkout = fmt.normalizeUpdate({
    ...available,
    mode: "checkout",
    managed: false,
    canApply: false,
  })!
  assert.equal(checkout.canApply, false)
  assert.equal(fmt.canInstallUpdate(checkout), false)
  assert.match(fmt.updateBannerBody(checkout), /cannot self-install/)

  const dismissed = fmt.normalizeUpdate({ ...available, dismissed: true })!
  assert.equal(fmt.showUpdateBanner(dismissed), false)
  assert.equal(fmt.showUpdateInPill(dismissed), false)

  const failedInstall = fmt.normalizeUpdate({
    ...available,
    status: "error",
    error: "disk full",
  })!
  assert.equal(fmt.updateBannerTone(failedInstall), "danger")
  assert.equal(fmt.updateBannerTitle(failedInstall), "Update v0.3.0 failed")
  assert.equal(fmt.updateActionLabel(failedInstall), "Try again")
  assert.equal(fmt.canInstallUpdate(failedInstall), true)
  assert.equal(fmt.updateBannerBody(failedInstall), "disk full")

  const failedCheck = fmt.normalizeUpdate({
    ...available,
    status: "error",
    error: "HTTP 500",
    available: false,
  })!
  assert.equal(fmt.showUpdateBanner(failedCheck), false)
  assert.equal(fmt.updateFooter(failedCheck), "v0.2.0 · Update check failed")
  assert.match(fmt.updateFooterDetail(failedCheck), /HTTP 500/)

  const disabled = fmt.normalizeUpdate({
    current: "0.2.0",
    status: "disabled",
    autoUpdate: false,
    mode: "managed",
    managed: true,
    canApply: true,
  })!
  assert.equal(fmt.updateFooter(disabled), "v0.2.0 · Update checks off")
  assert.equal(disabled.autoUpdate, false)
  assert.equal(fmt.normalizeUpdate(null), null)
})
