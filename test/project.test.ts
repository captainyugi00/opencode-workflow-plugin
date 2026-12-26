import test from "node:test"
import assert from "node:assert/strict"
import { access, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { formatBackgroundResult } from "../src/prompt.ts"
import { isValidVersion } from "../src/update/semver.ts"
import type { WorkflowRunState } from "../src/types.ts"

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

test("package exports and documented files exist", async () => {
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
    exports: Record<string, string>
    files: string[]
  }
  for (const target of Object.values(manifest.exports)) {
    await access(path.join(root, target))
  }
  for (const file of [
    "workflows/bug-hunt.js",
    "gui/plugin.toml",
    "gui/init.js",
    "gui/view.js",
    "gui/format.js",
    "skills/workflows/SKILL.md",
    ".opencode/skills/workflows/SKILL.md",
    "docs/workflow-script-api.md",
    "docs/architecture.md",
    "docs/development.md",
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
  ]) {
    await access(path.join(root, file))
  }
  assert.ok(manifest.files.includes("workflows"))
  assert.ok(manifest.files.includes("gui"))
})

test("package, lockfile and Desktop manifest versions stay in sync", async () => {
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as { version: string }
  const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8")) as {
    version: string
    packages: Record<string, { version?: string }>
  }
  const toml = await readFile(path.join(root, "gui/plugin.toml"), "utf8")
  const match = /^\s*version\s*=\s*"([^"]+)"/m.exec(toml)
  assert.ok(match, "gui/plugin.toml must declare a version")
  assert.equal(isValidVersion(manifest.version), true, "package.json version must be valid semver")
  assert.equal(match[1], manifest.version)
  assert.equal(lock.version, manifest.version)
  assert.equal(lock.packages[""]?.version, manifest.version)
})

test("Desktop GUI scripts avoid runtime globals missing from Psychoscript", async () => {
  // Desktop's Psychoscript sandbox has no `Intl`; locale helpers otherwise throw at render time.
  for (const file of ["gui/format.js", "gui/view.js", "gui/init.js"]) {
    const source = await readFile(path.join(root, file), "utf8")
    assert.doesNotMatch(source, /\bIntl\b/, `${file} must not use Intl`)
    assert.doesNotMatch(source, /\.toLocale[A-Z]/, `${file} must not use locale string methods`)
    assert.doesNotMatch(source, /\.localeCompare\(/, `${file} must not use localeCompare`)
  }
})

test("skill copies stay in sync", async () => {
  const canonical = await readFile(path.join(root, "skills/workflows/SKILL.md"), "utf8")
  const local = await readFile(path.join(root, ".opencode/skills/workflows/SKILL.md"), "utf8")
  assert.equal(local, canonical)
  assert.match(canonical, /^---\nname: workflows\n/)
})

test("background reports keep their envelope even when truncated", () => {
  const run: WorkflowRunState = {
    id: "wf_test",
    name: "demo",
    description: "Demo workflow",
    sessionID: "ses_parent",
    directory: "/repo",
    status: "completed",
    createdAt: 1,
    startedAt: 2,
    finishedAt: 12,
    meta: {
      name: "demo",
      description: "Demo workflow",
      sections: ["Work"],
      tags: [],
      learning: { enabled: true, reflect: true, maxLessons: 30 },
      limits: {},
      raw: {},
    },
    script: "",
    scriptHash: "hash",
    defaultAgent: "workflow-worker",
    limits: { maxConcurrentAgents: 2, maxAgents: 10 },
    sections: [{ id: "s1", index: 0, title: "Work", iteration: 1, status: "completed", startedAt: 2, finishedAt: 10, agentIds: ["a1"], summary: "1 agent · 1 completed" }],
    agents: [
      {
        id: "a1",
        index: 0,
        seq: 1,
        label: "worker",
        sectionId: "s1",
        sectionIndex: 0,
        sectionTitle: "Work",
        sectionIteration: 1,
        agent: "workflow-worker",
        status: "completed",
        promptPreview: "Do work",
        structured: false,
        attempts: 1,
        startedAt: 2,
        finishedAt: 10,
        resultPreview: "done",
      },
    ],
    knowledge: [],
    logs: [],
    journal: {},
    result: "x".repeat(50_000),
    usage: { agentCalls: 1, executedAgents: 1, replayedAgents: 0, failedAgents: 0, skippedAgents: 0 },
    learning: { reflected: true, lessonsAdded: 2 },
    attempt: 1,
    resumable: false,
  }
  const report = formatBackgroundResult(run, 1200)
  assert.ok(report.startsWith('<background-result kind="workflow" runID="wf_test" name="demo" status="completed">\n'))
  assert.ok(report.endsWith("\n</background-result>"))
  assert.ok(report.length < 1400, `report should respect maxChars (was ${report.length})`)
  assert.match(report, /Workflow: demo — Demo workflow/)
  assert.match(report, /Learned: 2 new lesson/)
  assert.match(report, /## Section summary/)
})

test("background reports include total and per-agent tokens and cost", () => {
  const run: WorkflowRunState = {
    id: "wf_usage",
    name: "billing",
    description: "Usage report",
    sessionID: "ses_parent",
    directory: "/repo",
    status: "completed",
    createdAt: 1,
    startedAt: 2,
    finishedAt: 12,
    meta: {
      name: "billing",
      description: "Usage report",
      sections: ["Work"],
      tags: [],
      learning: { enabled: false, reflect: false, maxLessons: 30 },
      limits: {},
      raw: {},
    },
    script: "",
    scriptHash: "hash",
    defaultAgent: "workflow-worker",
    limits: { maxConcurrentAgents: 2, maxAgents: 10 },
    sections: [{ id: "s1", index: 0, title: "Work", iteration: 1, status: "completed", startedAt: 2, finishedAt: 10, agentIds: ["a1", "a2"], summary: "2 agents" }],
    agents: [
      {
        id: "a1",
        index: 0,
        seq: 1,
        label: "scout",
        sectionId: "s1",
        sectionIndex: 0,
        sectionTitle: "Work",
        sectionIteration: 1,
        agent: "workflow-worker",
        status: "completed",
        promptPreview: "Scout",
        structured: false,
        attempts: 1,
        startedAt: 2,
        finishedAt: 6,
        tokens: { input: 1000, output: 300, reasoning: 100, cacheRead: 80, cacheWrite: 20 },
        cost: 0.02,
      },
      {
        id: "a2",
        index: 1,
        seq: 2,
        label: "fixer",
        sectionId: "s1",
        sectionIndex: 0,
        sectionTitle: "Work",
        sectionIteration: 1,
        agent: "workflow-worker",
        status: "completed",
        promptPreview: "Fix",
        structured: false,
        attempts: 1,
        startedAt: 6,
        finishedAt: 10,
        tokens: { input: 500, output: 200, reasoning: 50, cacheRead: 50, cacheWrite: 0 },
        cost: 0.01,
      },
    ],
    knowledge: [],
    logs: [],
    journal: {},
    result: "done",
    tokens: { input: 1500, output: 500, reasoning: 150, cacheRead: 130, cacheWrite: 20 },
    cost: 0.03,
    usage: { agentCalls: 2, executedAgents: 2, replayedAgents: 0, failedAgents: 0, skippedAgents: 0 },
    feedbacks: [
      {
        id: "fb_1",
        kind: "bug",
        summary: "Progress bar overflows in narrow panel",
        details: "Truncated label pushes the progress bar off-card.",
        fingerprint: "0123456789abcdef",
        status: "filed",
        title: "bug: Progress bar overflows in narrow panel",
        labels: ["bug", "triage", "workflow-feedback"],
        issueNumber: 42,
        issueUrl: "https://github.com/captainyugi00/opencode-workflow-plugin/issues/42",
        runID: "wf_usage",
        workflowName: "billing",
        sectionTitle: "Work",
        sectionIteration: 1,
        agentLabel: "scout",
        agentType: "workflow-worker",
        createdAt: 10,
      },
    ],
    learning: { reflected: false, lessonsAdded: 0 },
    attempt: 1,
    resumable: false,
  }
  const report = formatBackgroundResult(run, 8000)
  assert.match(report, /Usage: 2,300 tokens · \$0\.03/)
  assert.match(report, /Feedback: 1 report\(s\) \(1 filed\)/)
  assert.match(report, /## Usage\nTotal: 2,300 tokens \(in 1,500 · out 500 · reasoning 150 · cache read 130 · cache write 20\) · \$0\.03/)
  assert.match(report, /- \[Work \/ scout\] workflow-worker: 1\.5k tokens · \$0\.02/)
  assert.match(report, /- \[Work \/ fixer\] workflow-worker: 800 tokens · \$0\.01/)
  assert.match(report, /## Feedback\n- \[bug\] Progress bar overflows in narrow panel — filed as #42 \(https:\/\/github\.com\/captainyugi00\/opencode-workflow-plugin\/issues\/42\)/)
  assert.ok(report.indexOf("## Usage") < report.indexOf("## Feedback"))
  assert.ok(report.indexOf("## Feedback") < report.indexOf("## Result"))
})

test("failed reports include resume hint when resumable", () => {
  const run = {
    id: "wf_fail",
    name: "demo",
    description: "Demo",
    sessionID: "ses_parent",
    directory: "/repo",
    status: "failed",
    createdAt: 1,
    startedAt: 2,
    finishedAt: 12,
    meta: { name: "demo", description: "Demo", sections: [], tags: [], learning: { enabled: false, reflect: false, maxLessons: 30 }, limits: {}, raw: {} },
    script: "",
    scriptHash: "hash",
    defaultAgent: "workflow-worker",
    limits: { maxConcurrentAgents: 2, maxAgents: 10 },
    sections: [],
    agents: [],
    knowledge: [],
    logs: [],
    journal: {},
    error: "boom",
    usage: { agentCalls: 0, executedAgents: 0, replayedAgents: 0, failedAgents: 0, skippedAgents: 0 },
    learning: { reflected: false, lessonsAdded: 0 },
    attempt: 1,
    resumable: true,
  } satisfies WorkflowRunState
  const report = formatBackgroundResult(run, 5000)
  assert.match(report, /Status: failed/)
  assert.match(report, /Error:\nboom/)
  assert.match(report, /action:"resume"/)
})
