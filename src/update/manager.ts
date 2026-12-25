import { cp, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import path from "node:path"
import type {
  UpdateInstallMode,
  UpdateStatus,
  WorkflowUpdateInfo,
  WorkflowUpdateJustUpdated,
} from "../types.ts"
import { errorMessage } from "../errors.ts"
import { extractTarGz } from "./tar.ts"
import { isNewerVersion, isValidVersion, normalizeVersion, parseVersion } from "./semver.ts"

export const UPDATE_REPO = "captainyugi00/opencode-workflow-plugin"
export const UPDATE_PACKAGE_NAME = "opencode-workflow-plugin"
export const UPDATE_INTERVAL_HOURS_DEFAULT = 6

const STATE_FILE = "state.json"
const LOCK_FILE = "update.lock"
const LOCK_STALE_MS = 10 * 60_000
const JUST_UPDATED_WINDOW_MS = 15 * 60_000
const MAX_RELEASE_NOTES = 2000
const MAX_ARCHIVE_BYTES = 40 * 1024 * 1024
const PRESERVED_DIRS = new Set(["node_modules", ".git"])
const REQUIRED_FILES = [
  "package.json",
  "src/index.ts",
  "src/tui/index.tsx",
  "gui/plugin.toml",
  "gui/init.js",
  "gui/view.js",
  "gui/format.js",
  "workflows/bug-hunt.js",
  "skills/workflows/SKILL.md",
]

export type UpdateErrorCode = "not_managed" | "busy" | "unavailable" | "lock" | "failed" | "disabled"

export class UpdateError extends Error {
  readonly code: UpdateErrorCode

  constructor(code: UpdateErrorCode, message: string) {
    super(message)
    this.name = "UpdateError"
    this.code = code
  }
}

export interface UpdateManagerConfig {
  currentVersion: string
  pluginRoot: string
  managedDir: string
  stateDir: string
  repo?: string
  autoUpdate: boolean
  intervalMs: number
  initialDelayMs?: number
  autoApplyDelayMs?: number
  requestTimeoutMs?: number
  downloadTimeoutMs?: number
  maxArchiveBytes?: number
  isBusy?: () => boolean
  onChanged?: (info: WorkflowUpdateInfo) => void
  onLog?: (message: string, extra?: unknown) => void
  fetch?: typeof fetch
  now?: () => number
  platform?: NodeJS.Platform
}

interface PersistedState {
  version: 1
  lastCheckedAt?: number
  etag?: string
  latestVersion?: string
  latestTag?: string
  releaseUrl?: string
  releaseNotes?: string
  publishedAt?: string
  lastError?: string
  dismissedVersion?: string
  installedVersion?: string
  previousVersion?: string
  installedAt?: number
  pendingReload?: boolean
  lastUpdate?: WorkflowUpdateJustUpdated
}

interface GithubRelease {
  tag_name?: unknown
  html_url?: unknown
  body?: unknown
  published_at?: unknown
  draft?: unknown
  prerelease?: unknown
}

interface ApplyPhase {
  stage: "downloading" | "installing"
}

function compactError(error: unknown): string {
  return errorMessage(error).replace(/\s+/g, " ").trim().slice(0, 500)
}

function normalizeForCompare(value: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(value)
  return platform === "win32" ? resolved.toLowerCase() : resolved
}

async function realPathOrResolved(value: string): Promise<string> {
  try {
    return await realpath(value)
  } catch {
    return path.resolve(value)
  }
}

class FileLock {
  private readonly lockPath: string
  private handle: Awaited<ReturnType<typeof open>> | undefined

  constructor(lockPath: string) {
    this.lockPath = lockPath
  }

  async acquire(now: () => number, payload: Record<string, unknown>): Promise<void> {
    await mkdir(path.dirname(this.lockPath), { recursive: true })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        this.handle = await open(this.lockPath, "wx")
        await this.handle.writeFile(JSON.stringify({ ...payload, pid: process.pid, startedAt: now() }))
        return
      } catch (error) {
        if (!error || typeof error !== "object" || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        let stale = false
        try {
          const info = await stat(this.lockPath)
          stale = now() - info.mtimeMs > LOCK_STALE_MS
        } catch {
          stale = true
        }
        if (!stale || attempt > 0) {
          throw new UpdateError("lock", "Another update is already in progress. Try again when it finishes.")
        }
        await unlink(this.lockPath).catch(() => undefined)
      }
    }
    throw new UpdateError("lock", "Could not acquire the update lock.")
  }

  async release(): Promise<void> {
    try {
      await this.handle?.close()
    } catch {
      // already closed
    }
    this.handle = undefined
    await unlink(this.lockPath).catch(() => undefined)
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  await renameReplace(temp, file)
}

async function renameReplace(temp: string, target: string): Promise<void> {
  try {
    await rename(temp, target)
  } catch (error) {
    const code = error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined
    if (code !== "EPERM" && code !== "EEXIST" && code !== "EACCES") throw error
    await unlink(target).catch(() => undefined)
    await rename(temp, target)
  }
}

async function collectTree(root: string, relative = ""): Promise<{ files: Set<string>; dirs: Set<string> }> {
  const files = new Set<string>()
  const dirs = new Set<string>()
  const entries = await readdir(path.join(root, relative), { withFileTypes: true })
  for (const entry of entries) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name
    if (!relative && PRESERVED_DIRS.has(entry.name)) continue
    if (entry.isDirectory()) {
      dirs.add(rel)
      const nested = await collectTree(root, rel)
      for (const file of nested.files) files.add(file)
      for (const dir of nested.dirs) dirs.add(dir)
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      files.add(rel)
    }
  }
  return { files, dirs }
}

/**
 * Mirror `sourceRoot` into `targetRoot`: atomic per-file replacements, then prune
 * files and folders that are not in the new tree. Keeps `node_modules`/`.git`.
 */
async function mirrorTree(sourceRoot: string, targetRoot: string): Promise<void> {
  await mkdir(targetRoot, { recursive: true })
  const source = await collectTree(sourceRoot)
  for (const rel of source.dirs) {
    await mkdir(path.join(targetRoot, ...rel.split("/")), { recursive: true })
  }
  for (const rel of source.files) {
    const from = path.join(sourceRoot, ...rel.split("/"))
    const to = path.join(targetRoot, ...rel.split("/"))
    await mkdir(path.dirname(to), { recursive: true })
    const data = await readFile(from)
    const temp = path.join(path.dirname(to), `.${path.basename(to)}.${randomUUID().slice(0, 8)}.tmp`)
    await writeFile(temp, data)
    await renameReplace(temp, to)
  }
  const existing = await collectTree(targetRoot)
  for (const rel of existing.files) {
    if (source.files.has(rel)) continue
    await unlink(path.join(targetRoot, ...rel.split("/"))).catch(() => undefined)
  }
  const dirs = [...existing.dirs].sort((a, b) => b.length - a.length)
  for (const rel of dirs) {
    if (source.dirs.has(rel)) continue
    await rm(path.join(targetRoot, ...rel.split("/")), { recursive: true, force: true }).catch(() => undefined)
  }
}

async function readJsonFile<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T
  } catch {
    return undefined
  }
}

async function validateExtractedRelease(stagingDir: string, expectedVersion: string): Promise<void> {
  for (const file of REQUIRED_FILES) {
    const target = path.join(stagingDir, ...file.split("/"))
    try {
      const info = await stat(target)
      if (!info.isFile()) throw new Error(`missing file ${file}`)
    } catch {
      throw new UpdateError("failed", `Release archive is missing ${file}.`)
    }
  }
  const manifest = await readJsonFile<{ name?: unknown; version?: unknown }>(path.join(stagingDir, "package.json"))
  if (!manifest || manifest.name !== UPDATE_PACKAGE_NAME) {
    throw new UpdateError("failed", "Release archive package.json is not opencode-workflow-plugin.")
  }
  if (manifest.version !== expectedVersion) {
    throw new UpdateError(
      "failed",
      `Release archive version ${String(manifest.version)} does not match expected ${expectedVersion}.`,
    )
  }
  const toml = await readFile(path.join(stagingDir, "gui", "plugin.toml"), "utf8")
  const versionMatch = /^\s*version\s*=\s*"([^"]+)"/m.exec(toml)
  if (!versionMatch || versionMatch[1] !== expectedVersion) {
    throw new UpdateError("failed", "Release archive gui/plugin.toml version does not match package.json.")
  }
}

export class UpdateManager {
  private readonly config: UpdateManagerConfig
  private readonly repo: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly platform: NodeJS.Platform
  private readonly stateFile: string
  private readonly requestTimeoutMs: number
  private readonly downloadTimeoutMs: number
  private readonly maxArchiveBytes: number
  private readonly initialDelayMs: number
  private readonly autoApplyDelayMs: number

  private state: PersistedState = { version: 1 }
  private mode: UpdateInstallMode = "external"
  private persistChain: Promise<void> = Promise.resolve()
  private checkPromise: Promise<WorkflowUpdateInfo> | undefined
  private applyPromise: Promise<WorkflowUpdateInfo> | undefined
  private checkAbort: AbortController | undefined
  private applyAbort: AbortController | undefined
  private applyPhase: ApplyPhase | undefined
  private checking = false
  private applying = false
  private installedPendingReload = false
  private justUpdated: WorkflowUpdateJustUpdated | undefined
  private dismissedThisSession: string | undefined
  private pendingAutoVersion: string | undefined
  private initialTimer: ReturnType<typeof setTimeout> | undefined
  private intervalTimer: ReturnType<typeof setInterval> | undefined
  private autoApplyTimer: ReturnType<typeof setTimeout> | undefined
  private started = false
  private stopped = false

  constructor(config: UpdateManagerConfig) {
    this.config = config
    this.repo = config.repo ?? UPDATE_REPO
    this.fetchImpl = config.fetch ?? ((input, init) => fetch(input, init))
    this.now = config.now ?? (() => Date.now())
    this.platform = config.platform ?? process.platform
    this.stateFile = path.join(config.stateDir, STATE_FILE)
    this.requestTimeoutMs = config.requestTimeoutMs ?? 10_000
    this.downloadTimeoutMs = config.downloadTimeoutMs ?? 60_000
    this.maxArchiveBytes = config.maxArchiveBytes ?? MAX_ARCHIVE_BYTES
    this.initialDelayMs = config.initialDelayMs ?? 3_000
    this.autoApplyDelayMs = config.autoApplyDelayMs ?? 400
  }

  /** Load persisted update state and detect a just-reloaded plugin. No network calls. */
  async init(): Promise<void> {
    await mkdir(this.config.stateDir, { recursive: true }).catch(() => undefined)
    await this.cleanupStaleTempFiles()
    const loaded = await readJsonFile<PersistedState>(this.stateFile)
    if (loaded && loaded.version === 1 && typeof loaded === "object") {
      this.state = { ...loaded, version: 1 }
    }
    this.mode = await this.detectMode()
    if (this.state.dismissedVersion) {
      this.dismissedThisSession = this.state.dismissedVersion
    }
    const previous = this.state.previousVersion ?? this.state.lastUpdate?.from ?? "unknown"
    if (this.state.pendingReload && this.state.installedVersion === this.config.currentVersion) {
      const at = this.state.installedAt ?? this.state.lastUpdate?.at ?? this.now()
      this.justUpdated = { from: previous, to: this.config.currentVersion, at }
      this.state.pendingReload = false
      await this.persist()
    } else if (this.state.pendingReload && this.state.installedVersion !== undefined) {
      // The files on disk were replaced while this module generation stayed cached (for example
      // a release that only changed version metadata, or the watcher re-ran setup without
      // re-importing the module). Never re-install the same release in a loop; wait for the
      // plugin generation to reload or the user to restart OpenCode.
      this.installedPendingReload = true
    }
    if (this.state.latestVersion && !parseVersion(this.state.latestVersion)) {
      this.state.latestVersion = undefined
      this.state.latestTag = undefined
    }
  }

  /** Schedule automatic update checks. Safe to call once; no-op when autoUpdate is false. */
  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    if (!this.config.autoUpdate) return
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined
      void this.runScheduledCheck()
    }, Math.max(0, this.initialDelayMs))
    this.initialTimer.unref?.()
    const interval = Math.max(60_000, this.config.intervalMs)
    this.intervalTimer = setInterval(() => void this.runScheduledCheck(), interval)
    this.intervalTimer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.initialTimer) clearTimeout(this.initialTimer)
    if (this.intervalTimer) clearInterval(this.intervalTimer)
    if (this.autoApplyTimer) clearTimeout(this.autoApplyTimer)
    this.initialTimer = undefined
    this.intervalTimer = undefined
    this.autoApplyTimer = undefined
    this.checkAbort?.abort()
    this.applyAbort?.abort()
    await Promise.allSettled([this.checkPromise, this.applyPromise])
    await this.persistChain.catch(() => undefined)
  }

  info(): WorkflowUpdateInfo {
    const current = this.config.currentVersion
    const latest = this.state.latestVersion
    const newer = latest !== undefined && isValidVersion(latest) && isNewerVersion(latest, current)
    const available = newer && !this.installedPendingReload
    const dismissed = available && latest !== undefined && this.dismissedThisSession === latest
    const checking = this.checking
    const applying = this.applying || this.applyPhase !== undefined
    let status: UpdateStatus
    if (applying) status = "applying"
    else if (checking) status = "checking"
    else if (this.installedPendingReload) status = "installed"
    else if (this.state.lastError) status = "error"
    else if (!this.config.autoUpdate && !this.state.lastCheckedAt) status = "disabled"
    else if (available) status = "available"
    else if (this.state.lastCheckedAt) status = "up-to-date"
    else status = "idle"

    const justUpdated =
      this.justUpdated && this.now() - this.justUpdated.at <= JUST_UPDATED_WINDOW_MS ? { ...this.justUpdated } : undefined
    const managed = this.mode === "managed"
    return {
      current,
      ...(latest === undefined ? {} : { latest }),
      ...(this.state.latestTag === undefined ? {} : { latestTag: this.state.latestTag }),
      available,
      status,
      mode: this.mode,
      managed,
      canApply: managed,
      autoUpdate: this.config.autoUpdate,
      intervalHours: Math.round((this.config.intervalMs / 3_600_000) * 100) / 100,
      busy: Boolean(this.config.isBusy?.()),
      dismissed,
      ...(this.dismissedThisSession ? { dismissedVersion: this.dismissedThisSession } : {}),
      ...(this.state.lastCheckedAt === undefined ? {} : { checkedAt: this.state.lastCheckedAt }),
      ...(this.state.publishedAt === undefined ? {} : { publishedAt: this.state.publishedAt }),
      ...(this.state.releaseUrl === undefined ? {} : { releaseUrl: this.state.releaseUrl }),
      ...(this.state.releaseNotes === undefined ? {} : { releaseNotes: this.state.releaseNotes }),
      ...(this.state.installedAt === undefined ? {} : { installedAt: this.state.installedAt }),
      ...(this.state.lastError === undefined ? {} : { error: this.state.lastError }),
      ...(justUpdated === undefined ? {} : { justUpdated }),
      repoUrl: `https://github.com/${this.repo}`,
    }
  }

  /** Check GitHub releases. Does not auto-install; scheduled checks do that themselves. */
  async check(options: { force?: boolean } = {}): Promise<WorkflowUpdateInfo> {
    if (this.stopped) throw new UpdateError("disabled", "Update checks are disabled while the plugin is stopping.")
    if (this.applyPromise) return this.info()
    if (this.checkPromise) return this.checkPromise
    this.checking = true
    const run = this.performCheck(options.force === true).then(
      () => {
        this.checking = false
        this.checkPromise = undefined
        this.emitChanged()
        return this.info()
      },
      (error: unknown) => {
        this.checking = false
        this.checkPromise = undefined
        this.emitChanged()
        throw error
      },
    )
    this.checkPromise = run
    this.emitChanged()
    return run
  }

  /** Install the latest known release (checks first when nothing is known yet). Managed installs only. */
  async apply(): Promise<WorkflowUpdateInfo> {
    if (this.mode !== "managed") {
      throw new UpdateError(
        "not_managed",
        `This plugin is running from a ${this.mode} copy at ${this.config.pluginRoot}. Auto-update installs into the managed directory ${this.config.managedDir}; use the managed install to enable it.`,
      )
    }
    if (this.installedPendingReload) return this.info()
    if (this.applyPromise) return this.applyPromise
    this.applying = true
    const run = this.performApply().then(
      () => {
        this.applying = false
        this.applyPhase = undefined
        this.applyPromise = undefined
        const info = this.info()
        this.emitChanged()
        return info
      },
      (error: unknown) => {
        this.applying = false
        this.applyPhase = undefined
        this.applyPromise = undefined
        this.emitChanged()
        throw error
      },
    )
    this.applyPromise = run
    this.emitChanged()
    return run
  }

  async dismiss(version?: string): Promise<WorkflowUpdateInfo> {
    const target = version ?? this.state.latestVersion
    if (!target || !isValidVersion(target)) {
      throw new UpdateError("unavailable", "There is no available update to dismiss.")
    }
    this.dismissedThisSession = target
    this.state.dismissedVersion = target
    await this.persist()
    this.emitChanged()
    return this.info()
  }

  /** Called when workflow runs change state; installs a deferred auto-update once idle. */
  onActivity(): void {
    if (this.stopped) return
    this.maybeScheduleAutoApply()
  }

  private async detectMode(): Promise<UpdateInstallMode> {
    const root = normalizeForCompare(await realPathOrResolved(this.config.pluginRoot), this.platform)
    const managed = normalizeForCompare(await realPathOrResolved(this.config.managedDir), this.platform)
    if (root === managed) return "managed"
    if (await pathExists(path.join(this.config.pluginRoot, ".git"))) return "checkout"
    return "external"
  }

  private emitChanged(): void {
    try {
      this.config.onChanged?.(this.info())
    } catch {
      // UI notification must never break update logic
    }
  }

  private persist(): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify(this.state)) as PersistedState
    this.persistChain = this.persistChain
      .catch(() => undefined)
      .then(() => writeJsonAtomic(this.stateFile, snapshot))
      .catch((error) => {
        this.config.onLog?.("failed to persist update state", { error: compactError(error) })
      })
    return this.persistChain
  }

  private log(message: string, extra?: unknown): void {
    this.config.onLog?.(message, extra)
  }

  private async cleanupStaleTempFiles(): Promise<void> {
    try {
      const entries = await readdir(this.config.stateDir)
      for (const name of entries) {
        if (!/^state\.json\.\d+\.[0-9a-f]+\.tmp$/.test(name)) continue
        const file = path.join(this.config.stateDir, name)
        try {
          const info = await stat(file)
          if (this.now() - info.mtimeMs > 5 * 60_000) await unlink(file).catch(() => undefined)
        } catch {
          // gone already
        }
      }
    } catch {
      // state directory may not exist yet
    }
  }

  private async applyRelease(input: {
    version: string
    tag: string
    releaseUrl: string
    releaseNotes?: string
    publishedAt?: string
    etag?: string
    force: boolean
  }): Promise<void> {
    const wasDismissed = this.state.dismissedVersion
    this.state.latestVersion = input.version
    this.state.latestTag = input.tag
    this.state.releaseUrl = input.releaseUrl
    this.state.releaseNotes = input.releaseNotes
    this.state.publishedAt = input.publishedAt
    this.state.etag = input.etag
    this.state.lastCheckedAt = this.now()
    this.state.lastError = undefined
    if (wasDismissed === input.version) {
      if (input.force) {
        this.state.dismissedVersion = undefined
        this.dismissedThisSession = undefined
      }
    } else if (wasDismissed) {
      // A newer release supersedes an earlier dismissal.
      this.state.dismissedVersion = undefined
      if (this.dismissedThisSession === wasDismissed) this.dismissedThisSession = undefined
    }
  }

  private async clearLatestRelease(): Promise<void> {
    this.state.lastCheckedAt = this.now()
    this.state.lastError = undefined
    this.state.latestVersion = undefined
    this.state.latestTag = undefined
    this.state.etag = undefined
    this.state.releaseUrl = `https://github.com/${this.repo}/releases`
    this.state.releaseNotes = undefined
    this.state.publishedAt = undefined
    await this.persist()
  }

  private async applyFallbackTag(tag: string, force: boolean): Promise<WorkflowUpdateInfo> {
    const version = normalizeVersion(tag)
    if (!version) throw new Error(`Release tag is not a valid semantic version: ${tag}`)
    const sameRelease = this.state.latestVersion === version
    await this.applyRelease({
      version,
      tag,
      releaseUrl: `https://github.com/${this.repo}/releases/tag/${encodeURIComponent(tag)}`,
      releaseNotes: sameRelease ? this.state.releaseNotes : undefined,
      publishedAt: sameRelease ? this.state.publishedAt : undefined,
      force,
    })
    await this.persist()
    return this.info()
  }

  /**
   * Fallback used when the GitHub REST API is unavailable or rate-limited:
   * `/releases/latest` redirects to `/releases/tag/<tag>` without API quota.
   * Returns the tag, `null` when no release exists, or undefined when the
   * fallback also failed.
   */
  private async lookupLatestTagFallback(
    controller: AbortController,
  ): Promise<{ tag?: string; none?: boolean } | undefined> {
    let response: Response
    try {
      response = await this.fetchImpl(`https://github.com/${this.repo}/releases/latest`, {
        redirect: "manual",
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "User-Agent": `opencode-workflow-plugin/${this.config.currentVersion}`,
        },
        signal: controller.signal,
      })
    } catch {
      return undefined
    }
    if (response.status === 404) return { none: true }
    const location = response.headers.get("location") ?? response.url ?? ""
    const fromLocation = /\/releases\/tag\/([^/?#]+)/.exec(location)
    if (fromLocation?.[1]) return { tag: decodeURIComponent(fromLocation[1]) }
    if (/\/releases\/?$/.test(location)) return { none: true }
    if (response.ok) {
      const html = await response.text().catch(() => "")
      const fromHtml = /\/releases\/tag\/([A-Za-z0-9._+-]+)/.exec(html)
      if (fromHtml?.[1]) return { tag: decodeURIComponent(fromHtml[1]) }
      if (/There aren.t any releases/i.test(html) || /releases\/latest/.test(location)) return { none: true }
    }
    return undefined
  }

  private async performCheck(force: boolean): Promise<WorkflowUpdateInfo> {
    const controller = new AbortController()
    this.checkAbort = controller
    const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${this.requestTimeoutMs}ms`)), this.requestTimeoutMs)
    timer.unref?.()
    try {
      const url = `https://api.github.com/repos/${this.repo}/releases/latest`
      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": `opencode-workflow-plugin/${this.config.currentVersion}`,
        "X-GitHub-Api-Version": "2022-11-28",
      }
      if (!force && this.state.etag) headers["If-None-Match"] = this.state.etag
      if (force) headers["Cache-Control"] = "no-cache"
      let response: Response | undefined
      let apiFailure: string | undefined
      try {
        response = await this.fetchImpl(url, { headers, signal: controller.signal })
      } catch (error) {
        if (controller.signal.aborted) {
          const reason = controller.signal.reason
          throw new Error(reason instanceof Error ? reason.message : `Request to ${url} was aborted`)
        }
        apiFailure = compactError(error)
      }
      if (!response) {
        const fallback = await this.lookupLatestTagFallback(controller)
        if (fallback?.tag) return await this.applyFallbackTag(fallback.tag, force)
        throw new Error(apiFailure ?? "GitHub releases request failed")
      }
      if (response.status === 304 && this.state.latestVersion) {
        this.state.lastCheckedAt = this.now()
        this.state.lastError = undefined
        await this.persist()
        return this.info()
      }
      if (response.status === 404) {
        // No release has been published yet.
        await this.clearLatestRelease()
        return this.info()
      }
      if (!response.ok) {
        const body = await response.text().catch(() => "")
        const detail = body.replace(/\s+/g, " ").trim().slice(0, 180)
        const failure = `GitHub releases request failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`
        const fallback = await this.lookupLatestTagFallback(controller)
        if (fallback?.tag) {
          this.config.onLog?.("GitHub release API unavailable; used the release redirect fallback", {
            error: failure,
            tag: fallback.tag,
          })
          return await this.applyFallbackTag(fallback.tag, force)
        }
        if (fallback?.none && (response.status === 403 || response.status === 429)) {
          await this.clearLatestRelease()
          return this.info()
        }
        throw new Error(failure)
      }
      const payload = (await response.json()) as GithubRelease
      if (!payload || typeof payload !== "object") throw new Error("GitHub releases response was not a JSON object")
      if (payload.draft === true || payload.prerelease === true) {
        throw new Error("GitHub latest release is marked draft or prerelease")
      }
      if (typeof payload.tag_name !== "string") throw new Error("GitHub releases response is missing tag_name")
      const version = normalizeVersion(payload.tag_name)
      if (!version) throw new Error(`Release tag is not a valid semantic version: ${payload.tag_name}`)
      const etag = response.headers.get("etag") ?? undefined
      const releaseUrl =
        typeof payload.html_url === "string" && payload.html_url.startsWith("https://")
          ? payload.html_url
          : `https://github.com/${this.repo}/releases/tag/${encodeURIComponent(payload.tag_name)}`
      const notes = typeof payload.body === "string" ? payload.body.trim() : ""
      await this.applyRelease({
        version,
        tag: payload.tag_name,
        releaseUrl,
        releaseNotes: notes ? notes.slice(0, MAX_RELEASE_NOTES) : undefined,
        publishedAt: typeof payload.published_at === "string" ? payload.published_at : undefined,
        etag,
        force,
      })
      await this.persist()
      return this.info()
    } catch (error) {
      const message = compactError(error)
      this.state.lastCheckedAt = this.now()
      this.state.lastError = message
      await this.persist()
      throw new UpdateError("failed", `Could not check for updates: ${message}`)
    } finally {
      clearTimeout(timer)
      if (this.checkAbort === controller) this.checkAbort = undefined
    }
  }

  private rawNewer(): boolean {
    const latest = this.state.latestVersion
    return latest !== undefined && isValidVersion(latest) && isNewerVersion(latest, this.config.currentVersion)
  }

  private async ensureLatestForApply(): Promise<string> {
    if (!this.rawNewer()) {
      await this.check({ force: true })
    }
    const latest = this.state.latestVersion
    if (!latest) throw new UpdateError("unavailable", "No release is available to install.")
    if (!isNewerVersion(latest, this.config.currentVersion)) {
      throw new UpdateError("unavailable", `Workflows is already up to date (v${this.config.currentVersion}).`)
    }
    return latest
  }

  private async performApply(): Promise<WorkflowUpdateInfo> {
    const latest = await this.ensureLatestForApply()
    const tag = this.state.latestTag ?? `v${latest}`
    if (this.config.isBusy?.()) {
      this.pendingAutoVersion = latest
      throw new UpdateError("busy", "A workflow is running. The update will install once no workflow is active.")
    }
    const lock = new FileLock(path.join(this.config.stateDir, LOCK_FILE))
    await lock.acquire(this.now, { version: latest, pluginRoot: this.config.pluginRoot })
    const controller = new AbortController()
    this.applyAbort = controller
    const downloadTimer = setTimeout(
      () => controller.abort(new Error(`Timed out after ${this.downloadTimeoutMs}ms`)),
      this.downloadTimeoutMs,
    )
    downloadTimer.unref?.()
    const stagingParent = path.join(this.config.stateDir, "staging")
    const stagingDir = path.join(stagingParent, `${latest}-${Date.now()}-${randomUUID().slice(0, 8)}`)
    const backupsParent = path.join(this.config.stateDir, "backups")
    const backupDir = path.join(backupsParent, `${this.config.currentVersion}-${Date.now()}`)
    try {
      this.applyPhase = { stage: "downloading" }
      this.emitChanged()
      const url = `https://github.com/${this.repo}/archive/refs/tags/${encodeURIComponent(tag)}.tar.gz`
      let response: Response
      try {
        response = await this.fetchImpl(url, {
          headers: {
            Accept: "application/gzip, application/octet-stream;q=0.9, */*;q=0.1",
            "User-Agent": `opencode-workflow-plugin/${this.config.currentVersion}`,
          },
          signal: controller.signal,
        })
      } catch (error) {
        if (controller.signal.aborted) {
          const reason = controller.signal.reason
          throw new Error(reason instanceof Error ? reason.message : "Release download was aborted")
        }
        throw error
      }
      if (!response.ok) throw new Error(`Release download failed (HTTP ${response.status})`)
      const declaredLength = Number(response.headers.get("content-length") ?? "")
      if (Number.isFinite(declaredLength) && declaredLength > this.maxArchiveBytes) {
        throw new Error(`Release archive is too large (${declaredLength} bytes)`)
      }
      const archive = Buffer.from(await response.arrayBuffer())
      clearTimeout(downloadTimer)
      if (archive.length === 0) throw new Error("Release archive is empty")
      if (archive.length > this.maxArchiveBytes) throw new Error(`Release archive exceeds ${this.maxArchiveBytes} bytes`)

      this.applyPhase = { stage: "installing" }
      this.emitChanged()
      await mkdir(stagingParent, { recursive: true })
      await rm(stagingDir, { recursive: true, force: true })
      await extractTarGz(archive, stagingDir, { strip: 1 })
      await validateExtractedRelease(stagingDir, latest)

      await mkdir(backupsParent, { recursive: true })
      await rm(backupDir, { recursive: true, force: true })
      await cp(this.config.pluginRoot, backupDir, {
        recursive: true,
        filter: (source) => {
          const name = path.basename(source)
          return !PRESERVED_DIRS.has(name)
        },
      })
      try {
        await mirrorTree(stagingDir, this.config.pluginRoot)
      } catch (error) {
        try {
          await mirrorTree(backupDir, this.config.pluginRoot)
        } catch (rollbackError) {
          throw new Error(
            `Failed to install update (${compactError(error)}) and rollback failed (${compactError(rollbackError)}). Backup kept at ${backupDir}.`,
          )
        }
        throw new Error(`Failed to install update; previous version restored (${compactError(error)})`)
      }
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
      const installedAt = this.now()
      this.state.installedVersion = latest
      this.state.previousVersion = this.config.currentVersion
      this.state.installedAt = installedAt
      this.state.pendingReload = true
      this.state.lastUpdate = { from: this.config.currentVersion, to: latest, at: installedAt }
      this.state.lastError = undefined
      await this.persist()
      this.installedPendingReload = true
      this.pendingAutoVersion = undefined
      this.log(`installed update v${latest} (was v${this.config.currentVersion})`, { mode: this.mode })
      return this.info()
    } catch (error) {
      const message = error instanceof UpdateError ? error.message : compactError(error)
      const transient = error instanceof UpdateError && (error.code === "busy" || error.code === "lock")
      if (!transient) {
        this.state.lastError = message
        await this.persist()
      }
      if (error instanceof UpdateError) throw error
      throw new UpdateError("failed", `Update failed: ${message}`)
    } finally {
      clearTimeout(downloadTimer)
      if (this.applyAbort === controller) this.applyAbort = undefined
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      await lock.release()
    }
  }

  private maybeScheduleAutoApply(): void {
    if (!this.config.autoUpdate || this.mode !== "managed" || this.stopped) return
    if (this.installedPendingReload || this.applyPromise) return
    if (!this.rawNewer()) return
    const latest = this.state.latestVersion
    if (!latest || latest === this.dismissedThisSession) return
    this.pendingAutoVersion = latest
    if (this.config.isBusy?.()) return
    if (this.autoApplyTimer) return
    this.autoApplyTimer = setTimeout(() => {
      this.autoApplyTimer = undefined
      void this.runPendingAutoApply()
    }, this.autoApplyDelayMs)
    this.autoApplyTimer.unref?.()
  }

  private async runPendingAutoApply(): Promise<void> {
    if (this.stopped || !this.pendingAutoVersion || this.config.isBusy?.()) return
    if (!this.rawNewer()) return
    if (this.state.latestVersion === this.dismissedThisSession) return
    try {
      await this.apply()
    } catch (error) {
      this.log("automatic update failed", { error: error instanceof UpdateError ? `${error.code}: ${error.message}` : compactError(error) })
    }
  }

  private async runScheduledCheck(): Promise<void> {
    if (this.stopped || this.applyPromise) return
    try {
      await this.check()
      this.maybeScheduleAutoApply()
    } catch (error) {
      this.log("update check failed", { error: error instanceof UpdateError ? error.message : compactError(error) })
    }
  }
}
