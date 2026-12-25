import test from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { gzipSync } from "node:zlib"
import { compareVersions, isNewerVersion, normalizeVersion, parseVersion } from "../src/update/semver.ts"
import { extractTarGz } from "../src/update/tar.ts"
import { UPDATE_REPO, UpdateError, UpdateManager } from "../src/update/manager.ts"
import type { UpdateManagerConfig } from "../src/update/manager.ts"
import { resolveOptions } from "../src/options.ts"

// ---------------------------------------------------------------------------
// Synthetic tar.gz helpers
// ---------------------------------------------------------------------------

function tarHeader(name: string, size: number, type: string, prefix = ""): Buffer {
  const block = Buffer.alloc(512, 0)
  block.write(name, 0, 100, "utf8")
  block.write("0000644\0", 100, 8, "ascii")
  block.write("0000000\0", 108, 8, "ascii")
  block.write("0000000\0", 116, 8, "ascii")
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii")
  block.write(`${Math.floor(1_700_000_000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii")
  block.fill(0x20, 148, 156)
  block.write(type, 156, 1, "ascii")
  block.write("ustar\0", 257, 6, "ascii")
  block.write("00", 263, 2, "ascii")
  if (prefix) block.write(prefix, 345, 155, "utf8")
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii")
  return block
}

function pad(data: Buffer): Buffer {
  const remainder = data.length % 512
  return Buffer.concat([data, Buffer.alloc(remainder === 0 ? 0 : 512 - remainder)])
}

function tarEntry(name: string, content: string | Buffer, type = "0", prefix = ""): Buffer {
  const data = typeof content === "string" ? Buffer.from(content, "utf8") : content
  return Buffer.concat([tarHeader(name, data.length, type, prefix), pad(data)])
}

function paxData(fields: Record<string, string>): Buffer {
  let body = ""
  for (const [key, value] of Object.entries(fields)) {
    const payload = ` ${key}=${value}\n`
    let length = Buffer.byteLength(payload) + 1
    for (;;) {
      const line = `${length}${payload}`
      const actual = Buffer.byteLength(line)
      if (actual === length) break
      length = actual
    }
    body += `${length}${payload}`
  }
  return Buffer.from(body, "utf8")
}

function makeTarGz(parts: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]))
}

// ---------------------------------------------------------------------------
// Semver
// ---------------------------------------------------------------------------

test("semver parses, normalizes and compares versions", () => {
  assert.deepEqual(parseVersion("v1.2.3"), { major: 1, minor: 2, patch: 3, prerelease: [] })
  assert.deepEqual(parseVersion("0.2.0-beta.1+build.5"), {
    major: 0,
    minor: 2,
    patch: 0,
    prerelease: ["beta", 1],
    build: "build.5",
  })
  assert.equal(normalizeVersion("v0.2.0"), "0.2.0")
  assert.equal(normalizeVersion("v0.2.0-rc.1"), "0.2.0-rc.1")
  assert.equal(parseVersion("1.2"), undefined)
  assert.equal(parseVersion("01.2.3"), undefined)
  assert.equal(parseVersion("1.2.3-"), undefined)
  assert.equal(parseVersion("not-a-version"), undefined)

  assert.equal(compareVersions("0.1.0", "0.2.0") < 0, true)
  assert.equal(compareVersions("1.0.0", "0.9.9") > 0, true)
  assert.equal(compareVersions("1.0.0", "1.0.0+build.1"), 0)
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-alpha.1") < 0, true)
  assert.equal(compareVersions("1.0.0-alpha.1", "1.0.0-alpha.beta") < 0, true)
  assert.equal(compareVersions("1.0.0-beta.2", "1.0.0-beta.11") < 0, true)
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0") < 0, true)
  assert.equal(compareVersions("2.0.0", "1.9.9") > 0, true)

  assert.equal(isNewerVersion("0.2.0", "0.1.0"), true)
  assert.equal(isNewerVersion("0.1.0", "0.1.0"), false)
  assert.equal(isNewerVersion("0.1.0", "0.2.0"), false)
  assert.equal(isNewerVersion("garbage", "0.1.0"), false)
  assert.throws(() => compareVersions("bad", "0.1.0"), /non-semver/)
})

// ---------------------------------------------------------------------------
// Tar extraction
// ---------------------------------------------------------------------------

test("tar extraction handles pax headers, GNU long names, prefix and skips unsafe entries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wf-tar-"))
  try {
    const longPath = `repo-abc/${"nested/".repeat(20)}deep.txt`
    const gnuName = `repo-abc/${"x".repeat(110)}.txt`
    const archive = makeTarGz([
      tarEntry("pax_global_header", paxData({ comment: "0123456789abcdef" }), "g"),
      tarEntry("PaxHeaders/deep", paxData({ path: longPath }), "x"),
      tarEntry("placeholder.txt", "pax-path-override"),
      tarEntry("prefix-file.txt", "from-prefix", "0", "repo-abc/some-prefix"),
      tarEntry("repo-abc/plain.txt", "plain"),
      tarEntry("repo-abc/sub/dir/", "", "5"),
      tarEntry("repo-abc/link", "target", "2"),
      tarEntry("../escape.txt", "nope"),
      tarEntry("repo-abc/../../escape2.txt", "nope"),
      tarEntry("/absolute.txt", "nope"),
      tarEntry("././@LongLink", `${gnuName}\0`, "L"),
      tarEntry("truncated.txt", "from-gnu-longname"),
    ])
    const dest = path.join(root, "out")
    const result = await extractTarGz(archive, dest, { strip: 1 })
    assert.deepEqual(result.files.sort(), [
      `${"nested/".repeat(20)}deep.txt`,
      "plain.txt",
      "some-prefix/prefix-file.txt",
      `${"x".repeat(110)}.txt`,
    ].sort())
    assert.equal(await readFile(path.join(dest, "plain.txt"), "utf8"), "plain")
    assert.equal(await readFile(path.join(dest, "some-prefix", "prefix-file.txt"), "utf8"), "from-prefix")
    assert.equal(await readFile(path.join(dest, `${"nested/".repeat(20)}deep.txt`), "utf8"), "pax-path-override")
    assert.equal(await readFile(path.join(dest, `${"x".repeat(110)}.txt`), "utf8"), "from-gnu-longname")
    assert.deepEqual((await stat(path.join(dest, "sub", "dir"))).isDirectory(), true)
    await assert.rejects(() => stat(path.join(root, "escape.txt")))
    await assert.rejects(() => stat(path.join(root, "escape2.txt")))
    await assert.rejects(() => stat(path.join(root, "absolute.txt")))
    await assert.rejects(() => stat(path.join(dest, "link")))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("tar extraction enforces file count and size limits", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wf-tar-limits-"))
  try {
    const archive = makeTarGz([
      tarEntry("repo/a.txt", "1234567890"),
      tarEntry("repo/b.txt", "1234567890"),
    ])
    await assert.rejects(() => extractTarGz(archive, path.join(root, "count"), { strip: 1, maxFiles: 1 }), /too many files/)
    await assert.rejects(() => extractTarGz(archive, path.join(root, "bytes"), { strip: 1, maxBytes: 5 }), /too large/)
    await assert.rejects(() => extractTarGz(Buffer.from("not gzip"), path.join(root, "bad"), { strip: 1 }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Update manager
// ---------------------------------------------------------------------------

const RELEASE_FILES = [
  "src/index.ts",
  "src/tui/index.tsx",
  "gui/init.js",
  "gui/view.js",
  "gui/format.js",
  "workflows/bug-hunt.js",
  "skills/workflows/SKILL.md",
]

function releaseFiles(version: string): Record<string, string> {
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify({ name: "opencode-workflow-plugin", version }, null, 2)}\n`,
    "gui/plugin.toml": `id = "workflows"\nname = "Workflows"\nversion = "${version}"\n`,
    "README.md": "readme\n",
  }
  for (const file of RELEASE_FILES) files[file] = `// ${file} ${version}\n`
  return files
}

function makeReleaseArchive(version: string, overrides: Record<string, string> = {}): Buffer {
  const files = { ...releaseFiles(version), ...overrides }
  const prefix = `opencode-workflow-plugin-${version.replace(/\./g, "")}abcdef/`
  const parts: Buffer[] = [tarEntry("pax_global_header", paxData({ comment: "0123456789abcdef" }), "g")]
  for (const [file, content] of Object.entries(files)) parts.push(tarEntry(`${prefix}${file}`, content))
  return makeTarGz(parts)
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, ...file.split("/"))
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
  }
}

interface FetchScript {
  release: { status: number; body?: unknown; headers?: Record<string, string>; raw?: string }
  archive?: Buffer
  fallback?: { status: number; location?: string; html?: string }
  requests: Array<{ url: string; headers: Record<string, string> }>
}

function scriptedFetch(script: FetchScript): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value]),
    )
    script.requests.push({ url, headers })
    if (url.startsWith("https://github.com/") && url.endsWith("/releases/latest")) {
      if (!script.fallback) return new Response("missing fallback", { status: 404 })
      return new Response(script.fallback.html ?? null, {
        status: script.fallback.status,
        headers: script.fallback.location ? { location: script.fallback.location } : undefined,
      })
    }
    if (url.startsWith("https://api.github.com/")) {
      if (script.release.status === 304) return new Response(null, { status: 304 })
      if (script.release.raw !== undefined) {
        return new Response(script.release.raw, { status: script.release.status, headers: script.release.headers })
      }
      return new Response(JSON.stringify(script.release.body ?? null), {
        status: script.release.status,
        headers: { "content-type": "application/json", ...script.release.headers },
      })
    }
    if (url.includes("/archive/refs/tags/")) {
      if (!script.archive) return new Response("missing archive", { status: 404 })
      return new Response(new Uint8Array(script.archive), {
        status: 200,
        headers: { "content-type": "application/gzip", "content-length": String(script.archive.length) },
      })
    }
    return new Response("unexpected url", { status: 500 })
  }) as unknown as typeof fetch
}

function releasePayload(version: string, overrides: Record<string, unknown> = {}) {
  return {
    tag_name: `v${version}`,
    html_url: `https://github.com/${UPDATE_REPO}/releases/tag/v${version}`,
    body: `## Workflows v${version}\n- New stuff`,
    published_at: "2026-12-25T10:00:00Z",
    draft: false,
    prerelease: false,
    ...overrides,
  }
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (await check()) return
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function createManagedFixture(version = "0.1.0") {
  const root = await mkdtemp(path.join(os.tmpdir(), "wf-update-"))
  const managedDir = path.join(root, "managed")
  const stateDir = path.join(root, "state")
  await writeTree(managedDir, releaseFiles(version))
  await mkdir(path.join(managedDir, "node_modules"), { recursive: true })
  await writeFile(path.join(managedDir, "node_modules", "keep.txt"), "keep")
  await writeFile(path.join(managedDir, "stale.txt"), "stale")
  return { root, managedDir, stateDir }
}

function managedConfig(
  fixture: { managedDir: string; stateDir: string },
  fetchImpl: typeof fetch,
  overrides: Partial<UpdateManagerConfig> = {},
): UpdateManagerConfig {
  return {
    currentVersion: "0.1.0",
    pluginRoot: fixture.managedDir,
    managedDir: fixture.managedDir,
    stateDir: fixture.stateDir,
    autoUpdate: true,
    intervalMs: 3_600_000,
    initialDelayMs: 60_000,
    autoApplyDelayMs: 5,
    fetch: fetchImpl,
    requestTimeoutMs: 1000,
    downloadTimeoutMs: 2000,
    ...overrides,
  }
}

test("managed install checks GitHub releases, applies atomically and reports just-updated after reload", async () => {
  const fixture = await createManagedFixture("0.1.0")
  try {
    const targetArchive = makeReleaseArchive("0.2.0")
    const script: FetchScript = {
      release: { status: 200, body: releasePayload("0.2.0"), headers: { etag: '"release-etag"' } },
      archive: targetArchive,
      requests: [],
    }
    const manager = new UpdateManager(managedConfig(fixture, scriptedFetch(script)))
    await manager.init()
    assert.equal(manager.info().mode, "managed")
    assert.equal(manager.info().status, "idle")

    const checked = await manager.check()
    assert.equal(checked.available, true)
    assert.equal(checked.latest, "0.2.0")
    assert.equal(checked.latestTag, "v0.2.0")
    assert.equal(checked.status, "available")
    assert.equal(checked.canApply, true)
    assert.match(checked.releaseNotes ?? "", /New stuff/)
    assert.equal(script.requests[0]!.url, `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`)
    assert.match(script.requests[0]!.headers["user-agent"] ?? "", /opencode-workflow-plugin\/0\.1\.0/)

    // 304 with cached ETag keeps the known release.
    const script304: FetchScript = { release: { status: 304 }, requests: [] }
    const cached = new UpdateManager(managedConfig(fixture, scriptedFetch(script304)))
    await cached.init()
    const cachedInfo = await cached.check()
    assert.equal(cachedInfo.latest, "0.2.0")
    assert.equal(script304.requests[0]!.headers["if-none-match"], '"release-etag"')

    const applied = await manager.apply()
    assert.equal(applied.status, "installed")
    assert.equal(applied.available, false)
    assert.equal(applied.installedAt !== undefined, true)
    assert.equal(script.requests[1]!.url, `https://github.com/${UPDATE_REPO}/archive/refs/tags/v0.2.0.tar.gz`)
    assert.equal(JSON.parse(await readFile(path.join(fixture.managedDir, "package.json"), "utf8")).version, "0.2.0")
    assert.match(await readFile(path.join(fixture.managedDir, "gui", "plugin.toml"), "utf8"), /version = "0\.2\.0"/)
    assert.equal(await readFile(path.join(fixture.managedDir, "node_modules", "keep.txt"), "utf8"), "keep")
    await assert.rejects(() => stat(path.join(fixture.managedDir, "stale.txt")))
    assert.equal(await readFile(path.join(fixture.managedDir, "README.md"), "utf8"), "readme\n")

    const state = JSON.parse(await readFile(path.join(fixture.stateDir, "state.json"), "utf8"))
    assert.equal(state.installedVersion, "0.2.0")
    assert.equal(state.previousVersion, "0.1.0")
    assert.equal(state.pendingReload, true)

    // Simulate the plugin directory watcher re-running setup without re-importing the module
    // (the old generation still reports 0.1.0 while 0.2.0 is already on disk). It must not loop.
    const stale = new UpdateManager(
      managedConfig(fixture, scriptedFetch({ release: { status: 500 }, requests: [] }), { currentVersion: "0.1.0" }),
    )
    await stale.init()
    assert.equal(stale.info().status, "installed")
    assert.equal(stale.info().available, false)
    assert.equal(stale.info().latest, "0.2.0")
    const staleApply = await stale.apply()
    assert.equal(staleApply.status, "installed")
    assert.equal(script.requests.length, 2, "no second download for the already-installed release")
    assert.equal(JSON.parse(await readFile(path.join(fixture.stateDir, "state.json"), "utf8")).pendingReload, true)

    // Simulate OpenCode reloading the plugin from the replaced files.
    const reloaded = new UpdateManager(
      managedConfig(fixture, scriptedFetch({ release: { status: 500 }, requests: [] }), { currentVersion: "0.2.0" }),
    )
    await reloaded.init()
    const info = reloaded.info()
    assert.equal(info.justUpdated?.from, "0.1.0")
    assert.equal(info.justUpdated?.to, "0.2.0")
    assert.equal(info.available, false)
    assert.equal(info.status, "up-to-date")
    assert.equal(JSON.parse(await readFile(path.join(fixture.stateDir, "state.json"), "utf8")).pendingReload, false)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test("non-managed installs can check and dismiss updates but cannot self-install", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wf-update-checkout-"))
  try {
    const checkout = path.join(root, "checkout")
    const stateDir = path.join(root, "state")
    await writeTree(checkout, releaseFiles("0.1.0"))
    await mkdir(path.join(checkout, ".git"), { recursive: true })
    const script: FetchScript = { release: { status: 200, body: releasePayload("0.2.0") }, requests: [] }
    const manager = new UpdateManager({
      currentVersion: "0.1.0",
      pluginRoot: checkout,
      managedDir: path.join(root, "managed"),
      stateDir,
      autoUpdate: true,
      intervalMs: 3_600_000,
      fetch: scriptedFetch(script),
    })
    await manager.init()
    assert.equal(manager.info().mode, "checkout")
    assert.equal(manager.info().canApply, false)
    const checked = await manager.check()
    assert.equal(checked.available, true)
    await assert.rejects(
      () => manager.apply(),
      (error: unknown) => error instanceof UpdateError && error.code === "not_managed",
    )
    const dismissed = await manager.dismiss()
    assert.equal(dismissed.dismissed, true)
    assert.equal(dismissed.dismissedVersion, "0.2.0")

    // Dismissal persists across instances and suppresses automatic installs when managed.
    const managed = await createManagedFixture("0.1.0")
    try {
      await mkdir(path.join(managed.stateDir, "backups"), { recursive: true })
      await writeFile(path.join(managed.stateDir, "state.json"), await readFile(path.join(stateDir, "state.json")))
      const autoScript: FetchScript = { release: { status: 200, body: releasePayload("0.2.0") }, archive: makeReleaseArchive("0.2.0"), requests: [] }
      const auto = new UpdateManager(
        managedConfig(managed, scriptedFetch(autoScript), { initialDelayMs: 5, autoApplyDelayMs: 5 }),
      )
      await auto.init()
      assert.equal(auto.info().dismissed, true)
      auto.start()
      await new Promise((resolve) => setTimeout(resolve, 120))
      await auto.stop()
      assert.equal(autoScript.requests.length, 1)
      assert.equal(JSON.parse(await readFile(path.join(managed.managedDir, "package.json"), "utf8")).version, "0.1.0")
    } finally {
      await rm(managed.root, { recursive: true, force: true })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("automatic checks wait for active workflows, then install when idle", async () => {
  const fixture = await createManagedFixture("0.1.0")
  try {
    let busy = true
    const script: FetchScript = {
      release: { status: 200, body: releasePayload("0.2.0") },
      archive: makeReleaseArchive("0.2.0"),
      requests: [],
    }
    const manager = new UpdateManager(
      managedConfig(fixture, scriptedFetch(script), {
        initialDelayMs: 5,
        autoApplyDelayMs: 10,
        isBusy: () => busy,
      }),
    )
    await manager.init()
    manager.start()
    await waitFor(() => script.requests.length >= 1)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(manager.info().available, true)
    assert.equal(manager.info().busy, true)
    assert.equal(JSON.parse(await readFile(path.join(fixture.managedDir, "package.json"), "utf8")).version, "0.1.0")
    await assert.rejects(
      () => manager.apply(),
      (error: unknown) => error instanceof UpdateError && error.code === "busy",
    )
    busy = false
    manager.onActivity()
    await waitFor(async () => {
      try {
        return JSON.parse(await readFile(path.join(fixture.managedDir, "package.json"), "utf8")).version === "0.2.0"
      } catch {
        return false
      }
    })
    await waitFor(() => manager.info().status === "installed")
    await manager.stop()
  } finally {
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test("update application rejects mismatched releases, rolls back tree errors and reports check failures", async () => {
  const fixture = await createManagedFixture("0.1.0")
  try {
    // Mismatched archive version is rejected before touching the installed files.
    const wrongArchive = makeReleaseArchive("9.9.9")
    const mismatchScript: FetchScript = {
      release: { status: 200, body: releasePayload("0.2.0") },
      archive: wrongArchive,
      requests: [],
    }
    const manager = new UpdateManager(managedConfig(fixture, scriptedFetch(mismatchScript)))
    await manager.init()
    await manager.check()
    await assert.rejects(
      () => manager.apply(),
      (error: unknown) => error instanceof UpdateError && error.code === "failed" && /does not match/.test(error.message),
    )
    assert.equal(JSON.parse(await readFile(path.join(fixture.managedDir, "package.json"), "utf8")).version, "0.1.0")
    assert.equal(await readFile(path.join(fixture.managedDir, "stale.txt"), "utf8"), "stale")
    assert.match(manager.info().error ?? "", /does not match/)

    // A tree conflict during replacement triggers rollback to the previous version.
    await writeTree(fixture.managedDir, { "conflict/keep.txt": "old tree" })
    const conflictArchive = makeReleaseArchive("0.2.0", { conflict: "now a file" })
    const conflictScript: FetchScript = {
      release: { status: 200, body: releasePayload("0.2.0") },
      archive: conflictArchive,
      requests: [],
    }
    const conflictManager = new UpdateManager(managedConfig(fixture, scriptedFetch(conflictScript)))
    await conflictManager.init()
    await conflictManager.check()
    await assert.rejects(
      () => conflictManager.apply(),
      (error: unknown) => error instanceof UpdateError && error.code === "failed" && /restored/i.test(error.message),
    )
    assert.equal(JSON.parse(await readFile(path.join(fixture.managedDir, "package.json"), "utf8")).version, "0.1.0")
    assert.equal(await readFile(path.join(fixture.managedDir, "conflict", "keep.txt"), "utf8"), "old tree")
    assert.equal(await readFile(path.join(fixture.managedDir, "stale.txt"), "utf8"), "stale")

    // HTTP failures are recorded and surfaced.
    const failedScript: FetchScript = {
      release: { status: 500, raw: "server error" },
      requests: [],
    }
    const failing = new UpdateManager(
      managedConfig(fixture, scriptedFetch(failedScript), { currentVersion: "0.1.0" }),
    )
    await failing.init()
    await assert.rejects(
      () => failing.check(),
      (error: unknown) => error instanceof UpdateError && error.code === "failed" && /HTTP 500/.test(error.message),
    )
    assert.equal(failing.info().status, "error")
    assert.match(failing.info().error ?? "", /HTTP 500/)

    // 404 means no release has been published yet, not an error.
    const noReleaseScript: FetchScript = { release: { status: 404, raw: "not found" }, requests: [] }
    const noRelease = new UpdateManager(managedConfig(fixture, scriptedFetch(noReleaseScript)))
    await noRelease.init()
    const clean = await noRelease.check()
    assert.equal(clean.available, false)
    assert.equal(clean.status, "up-to-date")
    assert.equal(clean.error, undefined)
    assert.equal(clean.releaseUrl, `https://github.com/${UPDATE_REPO}/releases`)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test("release checks fall back to the github.com redirect when the API is rate-limited", async () => {
  const fixture = await createManagedFixture("0.1.0")
  try {
    const script: FetchScript = {
      release: { status: 403, raw: JSON.stringify({ message: "API rate limit exceeded" }) },
      fallback: {
        status: 302,
        location: `/${UPDATE_REPO}/releases/tag/v0.2.0`,
      },
      archive: makeReleaseArchive("0.2.0"),
      requests: [],
    }
    const manager = new UpdateManager(managedConfig(fixture, scriptedFetch(script)))
    await manager.init()
    const info = await manager.check()
    assert.equal(info.available, true)
    assert.equal(info.latest, "0.2.0")
    assert.equal(info.latestTag, "v0.2.0")
    assert.equal(info.releaseUrl, `https://github.com/${UPDATE_REPO}/releases/tag/v0.2.0`)
    assert.equal(info.error, undefined)
    assert.equal(script.requests[1]?.url, `https://github.com/${UPDATE_REPO}/releases/latest`)

    // The fallback release still installs normally.
    const applied = await manager.apply()
    assert.equal(applied.status, "installed")
    assert.equal(JSON.parse(await readFile(path.join(fixture.managedDir, "package.json"), "utf8")).version, "0.2.0")
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test("dismissal is ignored once a newer release supersedes it", async () => {
  const fixture = await createManagedFixture("0.1.0")
  try {
    let version = "0.2.0"
    const script: FetchScript = {
      release: { status: 200, body: releasePayload(version) },
      archive: makeReleaseArchive("0.2.0"),
      requests: [],
    }
    const dynamicFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith("https://api.github.com/")) {
        script.release.body = releasePayload(version)
      }
      if (String(input).startsWith("https://api.github.com/")) {
        script.requests.push({ url: String(input), headers: {} })
        return new Response(JSON.stringify(releasePayload(version)), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return scriptedFetch(script)(input as never, init)
    }) as unknown as typeof fetch
    const manager = new UpdateManager(managedConfig(fixture, dynamicFetch))
    await manager.init()
    await manager.check()
    await manager.dismiss()
    assert.equal(manager.info().dismissed, true)
    version = "0.3.0"
    const info = await manager.check({ force: true })
    assert.equal(info.latest, "0.3.0")
    assert.equal(info.dismissed, false)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test("plugin options resolve update settings with safe bounds", () => {
  const defaults = resolveOptions(undefined)
  assert.equal(defaults.autoUpdate, true)
  assert.equal(defaults.updateCheckIntervalHours, 6)

  const custom = resolveOptions({ autoUpdate: false, updateCheckIntervalHours: 12 })
  assert.equal(custom.autoUpdate, false)
  assert.equal(custom.updateCheckIntervalHours, 12)

  assert.equal(resolveOptions({ updateCheckIntervalHours: 0 }).updateCheckIntervalHours, 6)
  assert.equal(resolveOptions({ updateCheckIntervalHours: 500 }).updateCheckIntervalHours, 6)
  assert.equal(resolveOptions({ updateCheckIntervalHours: "12" }).updateCheckIntervalHours, 6)
})
