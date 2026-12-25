import test from "node:test"
import assert from "node:assert/strict"
import {
  buildFeedbackIssueBody,
  buildWorkflowFeedbackTool,
  FEEDBACK_LABEL,
  FeedbackFiler,
  feedbackFingerprint,
  feedbackLabels,
  feedbackTitle,
  parseFeedbackInput,
  redactSecrets,
  resolveFeedbackToken,
  type FeedbackFilerConfig,
} from "../src/feedback.ts"
import { resolveOptions } from "../src/options.ts"
import { createTestContext } from "./helpers.ts"
import { compileWorkflowScript } from "../src/script.ts"
import type { WorkflowFeedbackRecord, WorkflowRunState } from "../src/types.ts"

const baseContext = {
  runID: "wf_test",
  workflowName: "demo",
  runStatus: "running",
  runAttempt: 1,
  sectionTitle: "Audit",
  sectionIteration: 2,
  agentLabel: "scanner",
  agentType: "workflow-worker",
  model: "openai/gpt-test",
  childSessionID: "ses_child",
  pluginVersion: "0.2.0",
  opencodeVersion: "2.6.7",
  surface: "Server",
  os: "win32 10.0",
}

const bugInput = parseFeedbackInput({
  kind: "bug",
  summary: "  Progress bar crashes on long section names  ",
  details: "When a section title is long, the Desktop panel throws.\nToken ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked.",
  expected: "The panel renders the truncated title.",
  reproduction: "Start a workflow with a 300-character section title.",
  evidence: "Error: Invalid hook call at C:/Users/example/project/file.ts",
  area: "Desktop panel / composer pill",
  severity: "high",
})

test("feedback input validation and redaction", () => {
  assert.equal(bugInput.kind, "bug")
  assert.equal(bugInput.summary, "Progress bar crashes on long section names")
  assert.throws(() => parseFeedbackInput({ details: "x" }), /`summary` must be a non-empty string/)
  assert.throws(() => parseFeedbackInput({ summary: "x" }), /`details` must be a non-empty string/)
  assert.throws(() => parseFeedbackInput({ summary: "x", details: "y", kind: "question" }), /`kind` must be "bug" or "feature"/)
  assert.throws(() => parseFeedbackInput({ summary: "x", details: "y", severity: "urgent" }), /`severity` must be/)
  assert.throws(() => parseFeedbackInput({ summary: "x".repeat(141), details: "y" }), /at most 140/)
  assert.equal(parseFeedbackInput({ summary: "x", details: "y" }).kind, "bug")

  const redacted = redactSecrets(
    "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 sk-abcdefghijklmnopqrstuvwx Bearer abcdefghijklmnopqrstuvwxyz",
  )
  assert.doesNotMatch(redacted, /ghp_|sk-abc|Bearer abc/)
  assert.match(redacted, /\[REDACTED\]/)
})

test("feedback conventions match repository issue templates", () => {
  const fingerprint = feedbackFingerprint(bugInput)
  assert.match(fingerprint, /^[a-f0-9]{16}$/)
  assert.equal(fingerprint, feedbackFingerprint({ kind: "bug", summary: "  progress bar crashes   ON long section names " }))
  assert.deepEqual(feedbackLabels("bug"), ["bug", "triage", FEEDBACK_LABEL])
  assert.deepEqual(feedbackLabels("feature"), ["enhancement", "triage", FEEDBACK_LABEL])
  assert.equal(feedbackTitle(bugInput), "bug: Progress bar crashes on long section names")
  assert.equal(feedbackTitle({ kind: "feature", summary: "Add X" }), "feat: Add X")

  const body = buildFeedbackIssueBody(bugInput, baseContext, fingerprint)
  for (const heading of [
    "### OpenCode version and surface",
    "### Plugin version / commit",
    "### Area",
    "### What happened?",
    "### What did you expect?",
    "### Minimal reproduction",
    "### Workflow agent context",
  ]) {
    assert.ok(body.includes(heading), `bug body missing ${heading}`)
  }
  assert.match(body, /2\.6\.7, Server/)
  assert.match(body, /v0\.2\.0/)
  assert.match(body, /Desktop panel \/ composer pill/)
  assert.ok(!body.includes("ghp_abcdefghijklmnopqrstuvwxyz0123456789"))
  assert.match(body, /\[REDACTED\]/)
  assert.ok(body.includes(`<!-- ${FEEDBACK_LABEL}:${fingerprint} -->`))
  assert.match(body, /`workflow-worker`.*model `openai\/gpt-test`.*child session `ses_child`/)

  const feature = parseFeedbackInput({
    kind: "feature",
    summary: "Expose a workflow pause hook",
    details: "Scripts need to detect user pauses.",
    expected: "Add a paused() helper.",
    evidence: "Useful for progress simulations.",
  })
  const featureBody = buildFeedbackIssueBody(feature, baseContext, feedbackFingerprint(feature))
  for (const heading of [
    "### Problem or use case",
    "### Proposed solution",
    "### Alternatives considered",
    "### Surface",
    "### Additional context",
  ]) {
    assert.ok(featureBody.includes(heading), `feature body missing ${heading}`)
  }
})

test("feedback token resolution prefers env then gh auth token", async () => {
  assert.equal(
    await resolveFeedbackToken({ env: { GITHUB_TOKEN: "env-token" }, runGh: async () => "gh-token" }),
    "env-token",
  )
  assert.equal(
    await resolveFeedbackToken({
      env: { OPENCODE_WORKFLOWS_GITHUB_TOKEN: "plugin-token", GITHUB_TOKEN: "env-token" },
      runGh: async () => "gh-token",
    }),
    "plugin-token",
  )
  assert.equal(await resolveFeedbackToken({ env: {}, runGh: async () => " gh-token " }), "gh-token")
  assert.equal(
    await resolveFeedbackToken({
      env: {},
      runGh: async () => {
        throw new Error("gh missing")
      },
    }),
    undefined,
  )
})

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body: any
}

function fakeGitHub(options: {
  existingIssues?: Array<{ number: number; html_url: string; body: string; pull_request?: object }>
  existingLabels?: string[]
  issueCreateStatus?: number
  issueCreateBody?: Record<string, unknown>
  failAll?: boolean
}) {
  const calls: RecordedCall[] = []
  let issueNumber = 40
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value]),
    )
    let body: any
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body)
      } catch {
        body = init.body
      }
    }
    calls.push({ url, method, headers, body })
    if (options.failAll) throw new Error("network down")
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
    if (method === "GET" && url.includes("/labels?")) {
      return json((options.existingLabels ?? []).map((name) => ({ name })))
    }
    if (method === "POST" && url.endsWith("/labels")) {
      return json({ name: body?.name }, 201)
    }
    if (method === "GET" && url.includes("/issues?")) {
      return json(options.existingIssues ?? [])
    }
    if (method === "POST" && url.endsWith("/issues")) {
      if (options.issueCreateStatus && options.issueCreateStatus >= 400) {
        return json(options.issueCreateBody ?? { message: "Validation Failed" }, options.issueCreateStatus)
      }
      issueNumber += 1
      return json(
        options.issueCreateBody ?? {
          number: issueNumber,
          html_url: `https://github.com/captainyugi00/opencode-workflow-plugin/issues/${issueNumber}`,
        },
        201,
      )
    }
    return json({ message: "not found" }, 404)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

function filerConfig(fetchImpl: typeof fetch, overrides: Partial<FeedbackFilerConfig> = {}): FeedbackFilerConfig {
  return {
    repo: "captainyugi00/opencode-workflow-plugin",
    tokenResolver: async () => "test-token",
    fetch: fetchImpl,
    now: () => 1_700_000_000_000,
    ...overrides,
  }
}

test("FeedbackFiler creates issues with labels, template body and deduplicates", async () => {
  const git = fakeGitHub({ existingLabels: ["bug"] })
  const filer = new FeedbackFiler(filerConfig(git.fetchImpl))
  const first = await filer.submit(bugInput, baseContext)
  assert.equal(first.status, "filed")
  assert.equal(first.issueNumber, 41)
  assert.equal(first.issueUrl, "https://github.com/captainyugi00/opencode-workflow-plugin/issues/41")
  assert.equal(first.title, "bug: Progress bar crashes on long section names")

  const issueCall = git.calls.find((call) => call.method === "POST" && call.url.endsWith("/issues"))
  assert.ok(issueCall)
  assert.equal(issueCall.url, "https://api.github.com/repos/captainyugi00/opencode-workflow-plugin/issues")
  assert.equal(issueCall.headers.authorization, "Bearer test-token")
  assert.equal(issueCall.headers["x-github-api-version"], "2022-11-28")
  assert.match(issueCall.headers["user-agent"] ?? "", /opencode-workflow-plugin\/\d+\.\d+\.\d+/)
  assert.equal(issueCall.body.title, "bug: Progress bar crashes on long section names")
  assert.deepEqual(issueCall.body.labels, ["bug", "triage", FEEDBACK_LABEL])
  assert.ok(issueCall.body.body.includes("### What happened?"))
  assert.ok(issueCall.body.body.includes(`<!-- ${FEEDBACK_LABEL}:${first.fingerprint} -->`))
  const labelCreates = git.calls.filter((call) => call.method === "POST" && call.url.endsWith("/labels"))
  assert.deepEqual(labelCreates.map((call) => call.body.name).sort(), ["triage", FEEDBACK_LABEL])

  // Same summary/kind is deduplicated in memory without another POST.
  const before = git.calls.length
  const duplicate = await filer.submit(
    { ...bugInput, details: "A second occurrence with different details" },
    { ...baseContext, runID: "wf_other" },
  )
  assert.equal(duplicate.status, "deduped")
  assert.equal(duplicate.issueNumber, 41)
  assert.equal(git.calls.length, before)
})

test("FeedbackFiler finds existing issues by marker and reports failures gracefully", async () => {
  const fingerprint = feedbackFingerprint(bugInput)
  const git = fakeGitHub({
    existingLabels: ["bug", "triage", FEEDBACK_LABEL],
    existingIssues: [
      {
        number: 12,
        html_url: "https://github.com/captainyugi00/opencode-workflow-plugin/issues/12",
        body: `existing body\n<!-- ${FEEDBACK_LABEL}:${fingerprint} -->`,
      },
      {
        number: 13,
        html_url: "https://github.com/captainyugi00/opencode-workflow-plugin/pull/13",
        body: `pull request <!-- ${FEEDBACK_LABEL}:deadbeefdeadbeef -->`,
        pull_request: {},
      },
    ],
  })
  const filer = new FeedbackFiler(filerConfig(git.fetchImpl))
  const deduped = await filer.submit(bugInput, baseContext)
  assert.equal(deduped.status, "deduped")
  assert.equal(deduped.issueNumber, 12)
  assert.equal(git.calls.filter((call) => call.method === "POST").length, 0)

  const failing = new FeedbackFiler(
    filerConfig(fakeGitHub({ existingLabels: ["bug", "triage", FEEDBACK_LABEL], issueCreateStatus: 422, issueCreateBody: { message: "Validation Failed", errors: [{ message: "title is too long" }] } }).fetchImpl),
  )
  const failed = await failing.submit({ ...bugInput, summary: "Another distinct bug" }, baseContext)
  assert.equal(failed.status, "failed")
  assert.match(failed.error ?? "", /HTTP 422: Validation Failed: title is too long/)

  const noToken = new FeedbackFiler(filerConfig(fakeGitHub({}).fetchImpl, { tokenResolver: async () => undefined }))
  const missing = await noToken.submit(bugInput, baseContext)
  assert.equal(missing.status, "failed")
  assert.match(missing.error ?? "", /No GitHub token available/)

  const offline = new FeedbackFiler(filerConfig(fakeGitHub({ failAll: true }).fetchImpl))
  const network = await offline.submit(bugInput, baseContext)
  assert.equal(network.status, "failed")
  assert.match(network.error ?? "", /Could not file feedback: network down/)

  const disabled = new FeedbackFiler(filerConfig(fakeGitHub({}).fetchImpl, { enabled: false }))
  const off = await disabled.submit(bugInput, baseContext)
  assert.equal(off.status, "failed")
  assert.match(off.error ?? "", /disabled/)
})

test("workflow_feedback tool records feedback and enforces active agent/limits", async () => {
  const git = fakeGitHub({ existingLabels: ["bug", "triage", FEEDBACK_LABEL] })
  const filer = new FeedbackFiler(filerConfig(git.fetchImpl))
  const run = {
    id: "wf_test",
    status: "running",
    attempt: 1,
    feedbacks: [],
  } as unknown as WorkflowRunState
  const records: WorkflowFeedbackRecord[] = []
  const options = resolveOptions({ feedbackMaxPerRun: 1 })
  const agentInfo = {
    runID: "wf_test",
    workflowName: "demo",
    sectionTitle: "Audit",
    sectionIteration: 2,
    label: "scanner",
    agent: "workflow-worker",
    model: "openai/gpt-test",
    structured: false,
  }
  const tool = buildWorkflowFeedbackTool({
    activeAgent: (sessionID) => (sessionID === "ses_active" ? agentInfo : undefined),
    getRun: (runID) => (runID === "wf_test" ? run : undefined),
    recordFeedback: (_runID, record) => {
      records.push(record)
      run.feedbacks!.push(record)
      return true
    },
    filer,
    options,
    opencodeVersion: "2.6.7",
    surface: "TUI",
    os: "linux 6.1",
    now: () => 1_700_000_000_000,
    generateId: () => "fb_test",
  })

  const result = (await tool.execute(
    {
      summary: "Button is unresponsive",
      details: "Clicking Check for updates does nothing.",
      expected: "Run update check.",
      area: "TUI panel (/workflows)",
    },
    { sessionID: "ses_active" },
  )) as { content: string; metadata: Record<string, unknown> }
  assert.match(result.content, /Feedback filed as GitHub issue #41/)
  assert.equal(result.metadata.status, "filed")
  assert.equal(result.metadata.issueNumber, 41)
  assert.equal(records.length, 1)
  assert.equal(records[0]?.id, "fb_test")
  assert.equal(records[0]?.agentLabel, "scanner")
  assert.equal(records[0]?.sectionIteration, 2)
  assert.equal(records[0]?.status, "filed")
  assert.ok(git.calls.some((call) => call.body?.body?.includes("TUI, 2.6.7") || call.body?.body?.includes("2.6.7, TUI")))

  await assert.rejects(
    () => tool.execute({ summary: "Another", details: "Second report" }, { sessionID: "ses_active" }),
    /Feedback limit reached for this run/,
  )
  await assert.rejects(
    () => tool.execute({ summary: "Inactive", details: "nope" }, { sessionID: "ses_other" }),
    /only available to active workflow agents/,
  )
  const disabledOptions = resolveOptions({ feedbackEnabled: false })
  const disabledTool = buildWorkflowFeedbackTool({
    activeAgent: () => agentInfo,
    getRun: () => run,
    recordFeedback: () => true,
    filer,
    options: disabledOptions,
  })
  await assert.rejects(
    () => disabledTool.execute({ summary: "x", details: "y" }, { sessionID: "ses_active" }),
    /disabled/,
  )
})

test("runtime records feedback in snapshots and options resolve feedback settings", async () => {
  const ctx = await createTestContext()
  try {
    ctx.gateway.handler = (request) => {
      request.onUsage?.({ tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0.001 })
      return { childSessionID: `ses_${request.label}`, text: "ok", attempts: 1 }
    }
    const compiled = compileWorkflowScript(
      'export const meta = { name: "fb", description: "Feedback", learning: false }\nawait agent("x", { label: "x" })\nreturn "done"\n',
    )
    const started = await ctx.runtime.start({
      sessionID: "ses_parent",
      directory: "/tmp",
      script: compiled,
    })
    const record: WorkflowFeedbackRecord = {
      id: "fb_1",
      kind: "bug",
      summary: "Something broke",
      details: "Details",
      fingerprint: "0123456789abcdef",
      status: "filed",
      title: "bug: Something broke",
      labels: ["bug", "triage", FEEDBACK_LABEL],
      issueNumber: 7,
      issueUrl: "https://github.com/captainyugi00/opencode-workflow-plugin/issues/7",
      runID: started.id,
      workflowName: "fb",
      sectionTitle: "Work",
      sectionIteration: 1,
      agentLabel: "x",
      agentType: "workflow-worker",
      createdAt: 123,
    }
    assert.equal(ctx.runtime.recordFeedback(started.id, record), true)
    const snapshot = ctx.runtime.snapshots({ runID: started.id })[0]!
    assert.equal(snapshot.feedbacks?.length, 1)
    assert.equal(snapshot.feedbacks?.[0]?.issueNumber, 7)
    assert.equal(snapshot.feedbacks?.[0]?.labels.includes(FEEDBACK_LABEL), true)
    assert.ok(ctx.changes.some((change) => change.kind === "feedback.recorded"))
    await ctx.runtime.waitForRun(started.id)
    const persisted = (await ctx.store.get(`run:${started.id}`)) as { feedbacks?: WorkflowFeedbackRecord[] }
    assert.equal(persisted.feedbacks?.[0]?.summary, "Something broke")

    const defaults = resolveOptions(undefined)
    assert.equal(defaults.feedbackEnabled, true)
    assert.equal(defaults.feedbackRepo, "captainyugi00/opencode-workflow-plugin")
    assert.equal(defaults.feedbackMaxPerRun, 5)
    assert.equal(resolveOptions({ feedbackRepo: "bad repo" }).feedbackRepo, "captainyugi00/opencode-workflow-plugin")
    assert.equal(resolveOptions({ feedbackRepo: "acme/widgets" }).feedbackRepo, "acme/widgets")
    assert.equal(resolveOptions({ feedbackMaxPerRun: 999 }).feedbackMaxPerRun, 20)
    assert.equal(resolveOptions({ feedbackMaxPerRun: 0 }).feedbackMaxPerRun, 0)
  } finally {
    await ctx.cleanup()
  }
})
