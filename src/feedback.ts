import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import os from "node:os"
import { promisify } from "node:util"
import { WorkflowError, errorMessage } from "./errors.ts"
import { PLUGIN_VERSION } from "./version.ts"
import { WORKFLOW_FEEDBACK_TOOL } from "./prompt.ts"
import type { WorkflowFeedbackKind, WorkflowFeedbackRecord, WorkflowRunState } from "./types.ts"
import type { WorkflowPluginOptions } from "./options.ts"

export const FEEDBACK_REPO_DEFAULT = "captainyugi00/opencode-workflow-plugin"
export const FEEDBACK_LABEL = "workflow-feedback"

const TOKEN_ENV_KEYS = ["OPENCODE_WORKFLOWS_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"] as const
const ISSUE_CACHE_TTL_MS = 60_000
const MAX_SUMMARY = 140
const MAX_DETAILS = 8_000
const MAX_OPTIONAL = 4_000
const MAX_AREA = 100

const LABEL_DEFINITIONS: Record<string, { color: string; description: string }> = {
  [FEEDBACK_LABEL]: { color: "6f42c1", description: "Filed automatically by workflow agents" },
  triage: { color: "fbca04", description: "Needs triage" },
  bug: { color: "d73a4a", description: "Something isn't working" },
  enhancement: { color: "a2eeef", description: "New feature or request" },
}

export interface WorkflowFeedbackInput {
  kind: WorkflowFeedbackKind
  summary: string
  details: string
  expected?: string
  reproduction?: string
  evidence?: string
  area?: string
  severity?: "low" | "medium" | "high"
}

export interface FeedbackContext {
  runID: string
  workflowName: string
  runStatus?: string
  runAttempt: number
  sectionTitle: string
  sectionIteration: number
  agentLabel: string
  agentType: string
  model?: string
  childSessionID?: string
  pluginVersion?: string
  opencodeVersion?: string
  surface?: string
  os?: string
}

export interface FeedbackSubmitResult {
  status: "filed" | "deduped" | "failed"
  fingerprint: string
  title: string
  labels: string[]
  issueNumber?: number
  issueUrl?: string
  error?: string
}

// ---------------------------------------------------------------------------
// Validation, redaction, formatting
// ---------------------------------------------------------------------------

function fullText(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim()
}

function requiredText(input: Record<string, unknown>, field: string, max: number): string {
  const raw = input[field]
  if (typeof raw !== "string") throw new WorkflowError(`\`${field}\` must be a non-empty string.`)
  const value = fullText(raw)
  if (value.length === 0) throw new WorkflowError(`\`${field}\` must be a non-empty string.`)
  if (value.length > max) throw new WorkflowError(`\`${field}\` must be at most ${max} characters.`)
  return value
}

function optionalText(input: Record<string, unknown>, field: string, max: number): string | undefined {
  const raw = input[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string") throw new WorkflowError(`\`${field}\` must be a string when provided.`)
  const value = fullText(raw)
  if (value.length === 0) return undefined
  if (value.length > max) throw new WorkflowError(`\`${field}\` must be at most ${max} characters.`)
  return value
}

export function parseFeedbackInput(raw: unknown): WorkflowFeedbackInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorkflowError("Invalid feedback input.")
  }
  const input = raw as Record<string, unknown>
  const kindRaw = input.kind
  if (kindRaw !== undefined && kindRaw !== "bug" && kindRaw !== "feature") {
    throw new WorkflowError('`kind` must be "bug" or "feature".')
  }
  const kind: WorkflowFeedbackKind = kindRaw === "feature" ? "feature" : "bug"
  const summary = requiredText(input, "summary", MAX_SUMMARY).replace(/\s+/g, " ")
  const details = requiredText(input, "details", MAX_DETAILS)
  const expected = optionalText(input, "expected", MAX_OPTIONAL)
  const reproduction = optionalText(input, "reproduction", MAX_OPTIONAL)
  const evidence = optionalText(input, "evidence", MAX_OPTIONAL)
  const area = optionalText(input, "area", MAX_AREA)
  const severityRaw = input.severity
  let severity: WorkflowFeedbackInput["severity"]
  if (severityRaw !== undefined && severityRaw !== null && severityRaw !== "") {
    if (severityRaw !== "low" && severityRaw !== "medium" && severityRaw !== "high") {
      throw new WorkflowError('`severity` must be "low", "medium" or "high".')
    }
    severity = severityRaw
  }
  return {
    kind,
    summary,
    details,
    ...(expected === undefined ? {} : { expected }),
    ...(reproduction === undefined ? {} : { reproduction }),
    ...(evidence === undefined ? {} : { evidence }),
    ...(area === undefined ? {} : { area }),
    ...(severity === undefined ? {} : { severity }),
  }
}

/** Redact common secret shapes and the local home directory before posting publicly. */
export function redactSecrets(text: string): string {
  let result = text
  const home = os.homedir()
  if (home) {
    result = result.split(home).join("~")
    const forward = home.replaceAll("\\", "/")
    if (forward !== home) result = result.split(forward).join("~")
  }
  result = result.replace(
    /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
    "[REDACTED]",
  )
  result = result.replace(/\b(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, "$1[REDACTED]")
  return result
}

export function feedbackFingerprint(input: Pick<WorkflowFeedbackInput, "kind" | "summary">): string {
  const normalized = `${input.kind}:${input.summary.toLowerCase().replace(/\s+/g, " ").trim()}`
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16)
}

export function feedbackLabels(kind: WorkflowFeedbackKind): string[] {
  return kind === "bug" ? ["bug", "triage", FEEDBACK_LABEL] : ["enhancement", "triage", FEEDBACK_LABEL]
}

/** Follow the repository issue templates: `bug: ` / `feat: ` prefixes. */
export function feedbackTitle(input: Pick<WorkflowFeedbackInput, "kind" | "summary">): string {
  return `${input.kind === "bug" ? "bug: " : "feat: "}${input.summary}`.slice(0, 240)
}

export function buildFeedbackIssueBody(
  input: WorkflowFeedbackInput,
  context: FeedbackContext,
  fingerprint: string,
): string {
  const pluginVersion = context.pluginVersion ?? PLUGIN_VERSION
  const opencode = `${context.opencodeVersion ?? "unknown"}${context.surface ? `, ${context.surface}` : ""}`
  const osLabel = context.os ?? `${process.platform} ${os.release()}`
  const agentBits = [
    `\`${context.agentType}\``,
    ...(context.model ? [`model \`${context.model}\``] : []),
    ...(context.childSessionID ? [`child session \`${context.childSessionID}\``] : []),
  ].join(", ")
  const agentContext = [
    `- Plugin: v${pluginVersion}`,
    `- OpenCode: ${opencode}`,
    `- OS: ${osLabel}`,
    `- Workflow: \`${context.workflowName}\` (run \`${context.runID}\`, attempt ${context.runAttempt}${context.runStatus ? `, status ${context.runStatus}` : ""})`,
    `- Section: \`${context.sectionTitle}${context.sectionIteration > 1 ? ` #${context.sectionIteration}` : ""}\` / agent \`${context.agentLabel}\` (${agentBits})`,
  ].join("\n")
  const details = redactSecrets(input.details)
  const expected = input.expected ? redactSecrets(input.expected) : undefined
  const reproduction = input.reproduction ? redactSecrets(input.reproduction) : undefined
  const evidence = input.evidence ? redactSecrets(input.evidence) : undefined
  const marker = `<!-- ${FEEDBACK_LABEL}:${fingerprint} -->`
  const footer =
    "---\n*Filed automatically by a workflow agent via the `workflow_feedback` tool. Keep or edit this issue as needed; close it if it is not actionable.*"
  if (input.kind === "bug") {
    return [
      "### OpenCode version and surface",
      opencode,
      "",
      "### Plugin version / commit",
      `v${pluginVersion}`,
      "",
      "### Area",
      input.area ?? "Other",
      "",
      "### What happened?",
      details,
      "",
      "### What did you expect?",
      expected ?? "Not specified by the reporting agent.",
      "",
      "### Minimal reproduction",
      reproduction ?? "Not provided.",
      "",
      "### Evidence and notes",
      evidence ?? "Not provided.",
      "",
      "### Workflow agent context",
      agentContext,
      "",
      marker,
      footer,
    ].join("\n")
  }
  return [
    "### Problem or use case",
    details,
    "",
    "### Proposed solution",
    expected ?? "Not specified by the reporting agent.",
    "",
    "### Alternatives considered",
    reproduction ?? "Not provided.",
    "",
    "### Surface",
    input.area ?? "All",
    "",
    "### Additional context",
    evidence ?? "Not provided.",
    "",
    "### Workflow agent context",
    agentContext,
    "",
    marker,
    footer,
  ].join("\n")
}

// ---------------------------------------------------------------------------
// GitHub token + issue filer
// ---------------------------------------------------------------------------

export interface TokenResolverOptions {
  env?: NodeJS.ProcessEnv
  runGh?: () => Promise<string | undefined>
}

/** Token from env, then `gh auth token` as a convenience fallback. */
export async function resolveFeedbackToken(options: TokenResolverOptions = {}): Promise<string | undefined> {
  const env = options.env ?? process.env
  for (const key of TOKEN_ENV_KEYS) {
    const value = env[key]
    if (typeof value === "string" && value.trim().length > 0) return value.trim()
  }
  try {
    if (options.runGh) {
      const token = (await options.runGh())?.trim()
      return token && token.length > 0 ? token : undefined
    }
    const execFileAsync = promisify(execFile)
    const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: 4_000, windowsHide: true })
    const token = typeof stdout === "string" ? stdout.trim() : ""
    return token.length > 0 ? token : undefined
  } catch {
    return undefined
  }
}

export interface FeedbackFilerConfig {
  repo?: string
  enabled?: boolean
  tokenResolver?: () => Promise<string | undefined>
  fetch?: typeof fetch
  now?: () => number
  timeoutMs?: number
  log?: (message: string, extra?: unknown) => void
  os?: () => string
}

interface GitHubResponse {
  ok: boolean
  status: number
  json: unknown
  text: string
}

interface IssueRef {
  number: number
  url: string
}

function responseError(response: GitHubResponse): string {
  const body = response.json
  let message = ""
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const record = body as Record<string, unknown>
    if (typeof record.message === "string") message = record.message
    if (Array.isArray(record.errors)) {
      const details = record.errors
        .map((entry) => (entry && typeof entry === "object" && "message" in entry ? String(entry.message) : ""))
        .filter(Boolean)
        .join(", ")
      if (details) message = message ? `${message}: ${details}` : details
    }
  }
  if (!message) message = response.text.replace(/\s+/g, " ").trim().slice(0, 220)
  return `GitHub API HTTP ${response.status}${message ? `: ${message}` : ""}`
}

export class FeedbackFiler {
  private readonly repo: string
  private readonly enabled: boolean
  private readonly tokenResolver: () => Promise<string | undefined>
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly log?: (message: string, extra?: unknown) => void
  private readonly osLabel: () => string
  private ensuredLabels = new Set<string>()
  private issueCache: { at: number; byFingerprint: Map<string, IssueRef> } | undefined

  constructor(config: FeedbackFilerConfig = {}) {
    this.repo = config.repo ?? FEEDBACK_REPO_DEFAULT
    this.enabled = config.enabled !== false
    this.tokenResolver = config.tokenResolver ?? (() => resolveFeedbackToken())
    this.fetchImpl = config.fetch ?? ((input, init) => fetch(input, init))
    this.now = config.now ?? (() => Date.now())
    this.timeoutMs = config.timeoutMs ?? 15_000
    this.log = config.log
    this.osLabel = config.os ?? (() => `${process.platform} ${os.release()}`)
  }

  private async github(
    token: string,
    method: "GET" | "POST",
    pathname: string,
    body?: Record<string, unknown>,
  ): Promise<GitHubResponse> {
    const response = await this.fetchImpl(`https://api.github.com${pathname}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": `opencode-workflow-plugin/${PLUGIN_VERSION}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    const text = await response.text().catch(() => "")
    let json: unknown
    if (text.trim().length > 0) {
      try {
        json = JSON.parse(text)
      } catch {
        json = undefined
      }
    }
    return { ok: response.ok, status: response.status, json, text }
  }

  private async ensureLabels(token: string, labels: string[]): Promise<string[]> {
    const missing = labels.filter((label) => !this.ensuredLabels.has(label.toLowerCase()))
    if (missing.length > 0) {
      const listed = await this.github(token, "GET", `/repos/${this.repo}/labels?per_page=100`)
      const existing = new Set<string>()
      if (listed.ok && Array.isArray(listed.json)) {
        for (const entry of listed.json) {
          if (entry && typeof entry === "object" && "name" in entry && typeof entry.name === "string") {
            existing.add(entry.name.toLowerCase())
          }
        }
      }
      for (const label of missing) {
        const key = label.toLowerCase()
        if (existing.has(key)) {
          this.ensuredLabels.add(key)
          continue
        }
        const definition = LABEL_DEFINITIONS[label] ?? { color: "ededed", description: "Workflow feedback" }
        const created = await this.github(token, "POST", `/repos/${this.repo}/labels`, {
          name: label,
          color: definition.color,
          description: definition.description,
        })
        if (created.ok || created.status === 422) {
          existing.add(key)
          this.ensuredLabels.add(key)
        } else {
          this.log?.("could not create GitHub label for feedback", {
            label,
            error: responseError(created),
          })
        }
      }
    }
    return labels.filter((label) => this.ensuredLabels.has(label.toLowerCase()))
  }

  private rememberIssue(fingerprint: string, issue: IssueRef): void {
    if (!this.issueCache) this.issueCache = { at: this.now(), byFingerprint: new Map() }
    this.issueCache.byFingerprint.set(fingerprint, issue)
  }

  private async findExistingIssue(token: string, fingerprint: string): Promise<IssueRef | undefined> {
    const now = this.now()
    if (!this.issueCache || now - this.issueCache.at > ISSUE_CACHE_TTL_MS) {
      const response = await this.github(
        token,
        "GET",
        `/repos/${this.repo}/issues?state=all&per_page=100&sort=updated&direction=desc`,
      )
      if (response.ok && Array.isArray(response.json)) {
        const byFingerprint = new Map<string, IssueRef>()
        for (const entry of response.json) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
          const issue = entry as Record<string, unknown>
          if (issue.pull_request) continue
          if (typeof issue.number !== "number" || typeof issue.html_url !== "string") continue
          if (typeof issue.body !== "string") continue
          const pattern = new RegExp(`<!--\\s*${FEEDBACK_LABEL}:([a-f0-9]{16})\\s*-->`, "g")
          for (const match of issue.body.matchAll(pattern)) {
            const key = match[1]
            if (key) byFingerprint.set(key, { number: issue.number, url: issue.html_url })
          }
        }
        this.issueCache = { at: now, byFingerprint }
      } else {
        this.log?.("could not list GitHub issues for feedback dedupe", { error: responseError(response) })
        if (!this.issueCache) this.issueCache = { at: now, byFingerprint: new Map() }
      }
    }
    return this.issueCache?.byFingerprint.get(fingerprint)
  }

  async submit(input: WorkflowFeedbackInput, context: FeedbackContext): Promise<FeedbackSubmitResult> {
    const fingerprint = feedbackFingerprint(input)
    const title = feedbackTitle(input)
    const labels = feedbackLabels(input.kind)
    const failed = (error: string): FeedbackSubmitResult => ({
      status: "failed",
      fingerprint,
      title,
      labels,
      error,
    })
    if (!this.enabled) return failed("Automatic feedback filing is disabled (feedbackEnabled: false).")
    let token: string | undefined
    try {
      token = await this.tokenResolver()
    } catch (error) {
      token = undefined
      this.log?.("failed to resolve GitHub token for feedback", { error: errorMessage(error) })
    }
    if (!token) {
      return failed(
        "No GitHub token available. Set OPENCODE_WORKFLOWS_GITHUB_TOKEN, GITHUB_TOKEN or GH_TOKEN, or run `gh auth login`.",
      )
    }
    try {
      const appliedLabels = await this.ensureLabels(token, labels)
      const existing = await this.findExistingIssue(token, fingerprint)
      if (existing) {
        return {
          status: "deduped",
          fingerprint,
          title,
          labels,
          issueNumber: existing.number,
          issueUrl: existing.url,
        }
      }
      const body = buildFeedbackIssueBody(input, { ...context, os: context.os ?? this.osLabel() }, fingerprint)
      const created = await this.github(token, "POST", `/repos/${this.repo}/issues`, {
        title,
        body,
        ...(appliedLabels.length > 0 ? { labels: appliedLabels } : {}),
      })
      if (!created.ok) return failed(`Could not create GitHub issue: ${responseError(created)}`)
      if (!created.json || typeof created.json !== "object" || Array.isArray(created.json)) {
        return failed("GitHub returned an unexpected response when creating the issue.")
      }
      const payload = created.json as Record<string, unknown>
      const issueNumber = typeof payload.number === "number" ? payload.number : undefined
      const issueUrl = typeof payload.html_url === "string" ? payload.html_url : undefined
      if (!issueNumber || !issueUrl) {
        return failed("GitHub created the issue but did not return its number/url.")
      }
      this.rememberIssue(fingerprint, { number: issueNumber, url: issueUrl })
      return { status: "filed", fingerprint, title, labels, issueNumber, issueUrl }
    } catch (error) {
      return failed(`Could not file feedback: ${errorMessage(error)}`)
    }
  }
}

// ---------------------------------------------------------------------------
// workflow_feedback tool (available only to active workflow agents)
// ---------------------------------------------------------------------------

export interface FeedbackAgentInfo {
  runID: string
  workflowName: string
  sectionTitle: string
  sectionIteration: number
  label: string
  agent: string
  model?: string
  structured: boolean
}

export interface FeedbackToolDeps {
  activeAgent(sessionID: string): FeedbackAgentInfo | undefined
  getRun(runID: string): WorkflowRunState | undefined
  recordFeedback(runID: string, record: WorkflowFeedbackRecord): boolean
  filer: FeedbackFiler
  options: WorkflowPluginOptions
  opencodeVersion?: string
  surface?: string
  os?: string
  now?: () => number
  generateId?: () => string
}

export function buildWorkflowFeedbackTool(deps: FeedbackToolDeps) {
  const now = deps.now ?? (() => Date.now())
  const generateId = deps.generateId ?? (() => `fb_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`)
  return {
    name: WORKFLOW_FEEDBACK_TOOL,
    description: [
      "Report something that is not working as it should (a plugin bug, workflow runtime/tool error, UI/API gap, or environment issue) directly from this running workflow agent.",
      "Automatically files a GitHub issue in the Workflows repository with the repository's issue-template headings, labels (bug/enhancement, triage, workflow-feedback), deduplication, redaction and workflow/agent context.",
      "Use kind \"bug\" for something broken (summary, what happened, expected behavior, reproduction/evidence) or \"feature\" for a missing capability (problem/use case, proposed solution). Never include API keys, tokens, passwords or private code; secrets and your home directory path are redacted automatically.",
      "Only report problems with the plugin/tooling itself, not task findings; task findings belong in your final result.",
    ].join("\n"),
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: {
          type: "string",
          enum: ["bug", "feature"],
          description: 'Issue type: "bug" (default) or "feature".',
        },
        summary: {
          type: "string",
          minLength: 1,
          maxLength: MAX_SUMMARY,
          description: "One-line, specific issue title (without the bug:/feat: prefix, which is added automatically).",
        },
        details: {
          type: "string",
          minLength: 1,
          maxLength: MAX_DETAILS,
          description: "What happened / the problem or use case. Be concrete and redact private data.",
        },
        expected: {
          type: "string",
          maxLength: MAX_OPTIONAL,
          description: "Expected behavior (bug) or proposed solution (feature).",
        },
        reproduction: {
          type: "string",
          maxLength: MAX_OPTIONAL,
          description: "Minimal reproduction/steps/script snippet (bug) or alternatives considered (feature).",
        },
        evidence: {
          type: "string",
          maxLength: MAX_OPTIONAL,
          description: "Error messages, tool output, logs or additional context (redacted automatically).",
        },
        area: {
          type: "string",
          maxLength: MAX_AREA,
          description:
            'Affected area (bug template), e.g. "Workflow script runtime", "TUI panel (/workflows)", "Desktop panel / composer pill", "Tool or command (/workflow, workflow tool)", "Subagents view / child sessions", "Bug-hunt workflow", "Install / loading / types", "Other".',
        },
        severity: {
          type: "string",
          enum: ["low", "medium", "high"],
          description: "Optional urgency hint recorded with the report.",
        },
      },
      required: ["summary", "details"],
    },
    options: { codemode: false },
    async execute(rawInput: unknown, context: { sessionID: string }): Promise<{ content: string; metadata: Record<string, unknown> }> {
      const info = deps.activeAgent(context.sessionID)
      if (!info) throw new WorkflowError(`${WORKFLOW_FEEDBACK_TOOL} is only available to active workflow agents.`)
      if (!deps.options.feedbackEnabled) {
        throw new WorkflowError("Automatic feedback filing is disabled (feedbackEnabled: false).")
      }
      const run = deps.getRun(info.runID)
      if (!run) throw new WorkflowError("The workflow run for this agent is no longer available.")
      const existing = run.feedbacks?.length ?? 0
      if (existing >= deps.options.feedbackMaxPerRun) {
        throw new WorkflowError(
          `Feedback limit reached for this run (${deps.options.feedbackMaxPerRun}). Summarize remaining observations in your final answer instead.`,
        )
      }
      const input = parseFeedbackInput(rawInput)
      const result = await deps.filer.submit(input, {
        runID: info.runID,
        workflowName: info.workflowName,
        runStatus: run.status,
        runAttempt: run.attempt,
        sectionTitle: info.sectionTitle,
        sectionIteration: info.sectionIteration,
        agentLabel: info.label,
        agentType: info.agent,
        ...(info.model ? { model: info.model } : {}),
        childSessionID: context.sessionID,
        pluginVersion: PLUGIN_VERSION,
        ...(deps.opencodeVersion ? { opencodeVersion: deps.opencodeVersion } : {}),
        ...(deps.surface ? { surface: deps.surface } : {}),
        ...(deps.os ? { os: deps.os } : {}),
      })
      const record: WorkflowFeedbackRecord = {
        id: generateId(),
        kind: input.kind,
        summary: input.summary,
        details: input.details,
        ...(input.expected === undefined ? {} : { expected: input.expected }),
        ...(input.reproduction === undefined ? {} : { reproduction: input.reproduction }),
        ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
        ...(input.area === undefined ? {} : { area: input.area }),
        ...(input.severity === undefined ? {} : { severity: input.severity }),
        fingerprint: result.fingerprint,
        status: result.status,
        title: result.title,
        labels: [...result.labels],
        ...(result.issueNumber === undefined ? {} : { issueNumber: result.issueNumber }),
        ...(result.issueUrl === undefined ? {} : { issueUrl: result.issueUrl }),
        ...(result.error === undefined ? {} : { error: result.error }),
        runID: info.runID,
        workflowName: info.workflowName,
        sectionTitle: info.sectionTitle,
        sectionIteration: info.sectionIteration,
        agentLabel: info.label,
        agentType: info.agent,
        ...(info.model ? { model: info.model } : {}),
        childSessionID: context.sessionID,
        createdAt: now(),
      }
      const recorded = deps.recordFeedback(info.runID, record)
      const message =
        result.status === "filed"
          ? `Feedback filed as GitHub issue #${result.issueNumber}: ${result.issueUrl}`
          : result.status === "deduped"
            ? `Feedback matches existing GitHub issue #${result.issueNumber}: ${result.issueUrl} (no duplicate created).`
            : `Feedback recorded locally but could not be filed automatically: ${result.error ?? "unknown error"}. Mention it in your final answer if it affects your task.`
      return {
        content: `${message}${recorded ? "" : " (The workflow run ended before the report could be attached.)"}`,
        metadata: {
          action: "feedback",
          status: result.status,
          kind: input.kind,
          fingerprint: result.fingerprint,
          ...(result.issueNumber === undefined ? {} : { issueNumber: result.issueNumber }),
          ...(result.issueUrl === undefined ? {} : { issueUrl: result.issueUrl }),
          ...(result.error === undefined ? {} : { error: result.error }),
        },
      }
    },
  }
}
