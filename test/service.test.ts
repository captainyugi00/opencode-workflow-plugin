import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { WorkflowCatalog } from "../src/catalog.ts"
import { WorkflowService } from "../src/service.ts"
import { buildWorkflowResultTool, buildWorkflowTool } from "../src/tools.ts"
import { createTestContext, deferred } from "./helpers.ts"
import { WorkflowCancelledError } from "../src/errors.ts"
import type { AgentRunResult } from "../src/runtime.ts"
import type { ResultGateway, UpdateToolController } from "../src/tools.ts"
import { UpdateError } from "../src/update/manager.ts"
import type { WorkflowUpdateInfo } from "../src/types.ts"

const workflowSource = (name: string, description = `${name} workflow`) =>
  `export const meta = { name: "${name}", description: "${description}", learning: false }\nreturn "ok:${name}"\n`

test("WorkflowCatalog discovers scripts with project > global > builtin precedence", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wf-catalog-"))
  try {
    const builtin = path.join(root, "builtin")
    const global = path.join(root, "global")
    const project = path.join(root, "project")
    for (const dir of [builtin, global, project]) await mkdir(dir, { recursive: true })
    await writeFile(path.join(builtin, "shared.js"), workflowSource("shared", "builtin shared"))
    await writeFile(path.join(builtin, "only-builtin.js"), workflowSource("only-builtin"))
    await writeFile(path.join(global, "shared.js"), workflowSource("shared", "global shared"))
    await writeFile(path.join(global, "only-global.js"), workflowSource("only-global"))
    await writeFile(path.join(project, "shared.js"), workflowSource("shared", "project shared"))
    await writeFile(path.join(project, "only-project.js"), workflowSource("only-project"))
    await writeFile(path.join(project, "broken.js"), "not a workflow")
    await writeFile(path.join(project, "notes.txt"), "ignored")

    const catalog = new WorkflowCatalog({
      projectDirectory: project,
      projectWorkflowsDir: project,
      globalWorkflowsDir: global,
      builtinDirectory: builtin,
      maxScriptBytes: 100_000,
      defaultMaxLessons: 30,
    })
    const list = await catalog.list()
    assert.deepEqual(
      list.map((entry) => `${entry.name}:${entry.source}`),
      ["only-builtin:builtin", "only-global:global", "only-project:project", "shared:project"],
    )
    const shared = await catalog.load("shared")
    assert.equal(shared.compiled.meta.description, "project shared")
    assert.equal(shared.info.source, "project")
    const onlyGlobal = await catalog.load("only-global")
    assert.equal(onlyGlobal.info.source, "global")
    const onlyBuiltin = await catalog.load("only-builtin")
    assert.equal(onlyBuiltin.info.source, "builtin")
    await assert.rejects(() => catalog.load("missing"), /not found.*Available workflows: only-builtin, only-global, only-project, shared/s)
    await assert.rejects(() => catalog.load("Bad Name"), /Invalid workflow name/)
    await assert.rejects(() => catalog.load("broken"), /failed to compile|must begin with/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("WorkflowCatalog validates names and saves scripts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wf-catalog-save-"))
  try {
    const project = path.join(root, "project")
    const global = path.join(root, "global")
    const builtin = path.join(root, "builtin")
    await mkdir(project, { recursive: true })
    const catalog = new WorkflowCatalog({
      projectDirectory: project,
      projectWorkflowsDir: path.join(project, ".opencode", "workflows"),
      globalWorkflowsDir: global,
      builtinDirectory: builtin,
      maxScriptBytes: 100_000,
      defaultMaxLessons: 30,
    })
    const saved = await catalog.save({ source: workflowSource("saved-one"), scope: "project" })
    assert.equal(saved.info.name, "saved-one")
    assert.equal(saved.info.source, "project")
    assert.equal(saved.path, path.join(project, ".opencode", "workflows", "saved-one.js"))
    assert.equal((await catalog.load("saved-one")).info.description, "saved-one workflow")

    const savedGlobal = await catalog.save({ source: workflowSource("global-one"), scope: "global" })
    assert.equal(savedGlobal.path, path.join(global, "global-one.js"))

    await assert.rejects(
      () => catalog.save({ source: workflowSource("actual-name"), name: "other-name" }),
      /does not match meta.name/,
    )
    await assert.rejects(() => catalog.save({ source: workflowSource("ok-name"), name: "Bad Name" }), /Invalid workflow name/)
    await assert.rejects(() => catalog.save({ source: "broken" }), /must begin with/)

    const loadedByPath = await catalog.loadFile(".opencode/workflows/saved-one.js", project)
    assert.equal(loadedByPath.compiled.meta.name, "saved-one")
    await assert.rejects(() => catalog.loadFile("nope.js", project), /Could not read workflow script/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("WorkflowService starts inline, named and path workflows and exposes snapshots", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wf-service-"))
  const ctx = await createTestContext()
  try {
    const project = path.join(root, "project")
    const builtin = path.join(root, "builtin")
    await mkdir(project, { recursive: true })
    await mkdir(builtin, { recursive: true })
    await writeFile(path.join(builtin, "named.js"), workflowSource("named"))
    const catalog = new WorkflowCatalog({
      projectDirectory: project,
      projectWorkflowsDir: path.join(project, ".opencode", "workflows"),
      globalWorkflowsDir: path.join(root, "global"),
      builtinDirectory: builtin,
      maxScriptBytes: 100_000,
      defaultMaxLessons: 30,
    })
    const service = new WorkflowService({
      runtime: ctx.runtime,
      catalog,
      memory: ctx.memory,
      options: ctx.options,
    })
    ctx.gateway.handler = (request) => ({ childSessionID: `ses_${request.label}`, text: `did ${request.label}`, attempts: 1 })

    const inline = await service.start({
      sessionID: "ses_parent",
      directory: project,
      script: `export const meta = { name: "inline-flow", description: "Inline", learning: false }
const out = await agent("Do inline work", { label: "worker" })
return { out }
`,
      args: { hello: 1 },
    })
    await ctx.runtime.waitForRun(inline.id)
    assert.equal(ctx.runtime.get(inline.id)?.status, "completed")
    assert.deepEqual(ctx.runtime.get(inline.id)?.result, { out: "did worker" })

    const named = await service.start({ sessionID: "ses_parent", directory: project, name: "named" })
    const namedDone = await ctx.runtime.waitForRun(named.id)
    assert.equal(namedDone.name, "named")
    assert.equal(namedDone.result, "ok:named")

    await mkdir(path.join(project, "flows"), { recursive: true })
    await writeFile(path.join(project, "flows", "local.js"), workflowSource("local-flow"))
    const byPath = await service.start({ sessionID: "ses_parent", directory: project, path: "flows/local.js" })
    const pathDone = await ctx.runtime.waitForRun(byPath.id)
    assert.equal(pathDone.result, "ok:local-flow")

    const snapshot = service.snapshot({ sessionID: "ses_parent" })
    assert.equal(snapshot.runs.length, 3)
    assert.ok(snapshot.version > 0)

    // Save a finished run's script and reload it as a named workflow.
    const saved = await service.save({ runID: inline.id, scope: "project" })
    assert.equal(saved.info.name, "inline-flow")
    assert.equal(saved.info.source, "project")
    assert.equal(service.snapshot({ runID: "wf_missing" }).runs.length, 0)

    await assert.rejects(
      () => service.start({ sessionID: "ses_parent", directory: project }),
      /Provide a workflow to start/,
    )
    await assert.rejects(
      () => service.start({ sessionID: "ses_parent", directory: project, name: "named", script: "x" }),
      /only one of/,
    )
    await assert.rejects(() => service.start({ sessionID: "", directory: project, name: "named" }), /session is required/)
    await assert.rejects(() => service.save({}), /requires either `script` or `runID`/)
  } finally {
    await ctx.cleanup()
    await rm(root, { recursive: true, force: true })
  }
})

test("workflow tool covers guide, start, status, list, pause/resume/cancel, save and memory", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wf-tools-"))
  const ctx = await createTestContext()
  try {
    const project = path.join(root, "project")
    await mkdir(project, { recursive: true })
    const catalog = new WorkflowCatalog({
      projectDirectory: project,
      projectWorkflowsDir: path.join(project, ".opencode", "workflows"),
      globalWorkflowsDir: path.join(root, "global"),
      builtinDirectory: null,
      maxScriptBytes: 100_000,
      defaultMaxLessons: 30,
    })
    const service = new WorkflowService({ runtime: ctx.runtime, catalog, memory: ctx.memory, options: ctx.options })
    const tool = buildWorkflowTool({ service, options: ctx.options, directory: project })
    const call = (input: Record<string, unknown>, sessionID = "ses_parent") =>
      tool.execute(input, { sessionID }) as Promise<{ content: string; metadata: Record<string, unknown> }>

    const guide = await call({ action: "guide" })
    assert.match(guide.content, /Workflow authoring guide/)
    assert.match(guide.content, /agent\(prompt/)

    const gate = deferred<AgentRunResult>()
    let first = true
    ctx.gateway.handler = (request) => {
      if (first) {
        first = false
        return gate.promise
      }
      return { childSessionID: `ses_${request.label}`, text: `result:${request.label}`, attempts: 1 }
    }
    const script = `export const meta = { name: "tool-flow", description: "Tool flow", learning: false }
section("Work")
const out = await agent("Do it", { label: "worker" })
knowledge.remember("out", out, { durable: true })
return { out }
`
    const started = await call({ action: "start", script, args: { a: 1 } })
    const runID = started.metadata.runID as string
    assert.match(started.content, /started in the background/)
    assert.match(started.content, /background-result kind="workflow"/)
    assert.equal(started.metadata.status, "running")
    while (ctx.gateway.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))

    const statusRunning = await call({ action: "status", runID })
    assert.match(statusRunning.content, /status: running/)
    assert.match(statusRunning.content, /worker \(workflow-worker\)/)
    // A different session cannot inspect or control the run.
    await assert.rejects(() => call({ action: "status", runID }, "ses_other"), /not found for this session/)

    const paused = await call({ action: "pause", runID })
    assert.match(paused.content, /now paused/)
    const resumed = await call({ action: "resume", runID })
    assert.match(resumed.content, /now running/)
    gate.resolve({ childSessionID: "ses_worker", text: "finished work", attempts: 1 })
    const finished = await ctx.runtime.waitForRun(runID)
    assert.equal(finished.status, "completed")

    const statusDone = await call({ action: "status", runID })
    assert.match(statusDone.content, /status: completed/)
    assert.match(statusDone.content, /finished work/)
    assert.match(statusDone.content, /Shared knowledge/)
    const list = await call({ action: "list" })
    assert.match(list.content, new RegExp(runID))
    assert.match(list.content, /completed/)

    const saved = await call({ action: "save", runID })
    assert.equal(saved.metadata.workflow, "tool-flow")
    assert.match(saved.content, /Saved workflow "tool-flow"/)
    const savedStart = await call({ action: "start", name: "tool-flow" })
    const savedDone = await ctx.runtime.waitForRun(savedStart.metadata.runID as string)
    assert.equal(savedDone.status, "completed")

    const memory = await call({ action: "memory", name: "tool-flow" })
    assert.match(memory.content, /"out": "result:worker"/)

    // Cancel a hanging run.
    ctx.gateway.handler = (request) =>
      new Promise<AgentRunResult>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(new WorkflowCancelledError("stop")), { once: true })
      })
    const secondStart = await call({ action: "start", script })
    const secondID = secondStart.metadata.runID as string
    await new Promise((resolve) => setTimeout(resolve, 20))
    const cancelled = await call({ action: "cancel", runID: secondID })
    assert.match(cancelled.content, /cancelled/)
    const cancelledRun = await ctx.runtime.waitForRun(secondID)
    assert.equal(cancelledRun.status, "cancelled")

    await assert.rejects(() => call({ action: "nope" }), /Unknown workflow action|must be equal to one of/)
    await assert.rejects(() => call({ action: "cancel" }), /`runID` is required/)
    await assert.rejects(() => call({ action: "start" }), /Provide a workflow to start/)
    await assert.rejects(() => call({ action: "memory" }), /`name` is required/)
    await assert.rejects(() => call({ action: "save", scope: "elsewhere" }), /must be "project" or "global"/)
  } finally {
    await ctx.cleanup()
    await rm(root, { recursive: true, force: true })
  }
})

test("workflow tool update action reports update status and maps update errors", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wf-tools-update-"))
  const ctx = await createTestContext()
  try {
    const project = path.join(root, "project")
    await mkdir(project, { recursive: true })
    const catalog = new WorkflowCatalog({
      projectDirectory: project,
      projectWorkflowsDir: path.join(project, ".opencode", "workflows"),
      globalWorkflowsDir: path.join(root, "global"),
      builtinDirectory: null,
      maxScriptBytes: 100_000,
      defaultMaxLessons: 30,
    })
    const service = new WorkflowService({ runtime: ctx.runtime, catalog, memory: ctx.memory, options: ctx.options })
    const baseInfo: WorkflowUpdateInfo = {
      current: "0.2.0",
      latest: "0.3.0",
      available: true,
      status: "available",
      mode: "managed",
      managed: true,
      canApply: true,
      autoUpdate: true,
      intervalHours: 6,
      busy: false,
      dismissed: false,
      checkedAt: 1_700_000_000_000,
      releaseUrl: "https://github.com/captainyugi00/opencode-workflow-plugin/releases/tag/v0.3.0",
      releaseNotes: "- New things",
      repoUrl: "https://github.com/captainyugi00/opencode-workflow-plugin",
    }
    let checkCalls = 0
    let applyError: UpdateError | undefined
    const controller: UpdateToolController = {
      info: () => baseInfo,
      check: async () => {
        checkCalls += 1
        return baseInfo
      },
      apply: async () => {
        if (applyError) throw applyError
        return { ...baseInfo, status: "installed", available: false, installedAt: 123 }
      },
      dismiss: async () => ({ ...baseInfo, dismissed: true, dismissedVersion: "0.3.0" }),
    }
    const tool = buildWorkflowTool({ service, options: ctx.options, directory: project, update: controller })
    const call = (input: Record<string, unknown>) =>
      tool.execute(input, { sessionID: "ses_parent" }) as Promise<{ content: string; metadata: Record<string, unknown> }>

    const status = await call({ action: "update" })
    assert.match(status.content, /Workflows v0\.2\.0 — managed install/)
    assert.match(status.content, /Update available: v0\.3\.0/)
    assert.equal(status.metadata.available, true)

    const checked = await call({ action: "update", mode: "check" })
    assert.equal(checkCalls, 1)
    assert.match(checked.content, /Release: https:\/\/github\.com\/captainyugi00/)
    assert.match(checked.content, /- New things/)

    const installed = await call({ action: "update", mode: "apply" })
    assert.match(installed.content, /v0\.3\.0 is installed/)

    const dismissed = await call({ action: "update", mode: "dismiss" })
    assert.match(dismissed.content, /Update v0\.3\.0 is available \(dismissed\)/)

    applyError = new UpdateError("not_managed", "Managed copy required.")
    await assert.rejects(() => call({ action: "update", mode: "apply" }), /Managed copy required/)
    await assert.rejects(() => call({ action: "update", mode: "bogus" }), /`mode` must be/)

    const withoutController = buildWorkflowTool({ service, options: ctx.options, directory: project })
    await assert.rejects(
      () => withoutController.execute({ action: "update" }, { sessionID: "ses_parent" }) as Promise<unknown>,
      /Update management is not available/,
    )
  } finally {
    await ctx.cleanup()
    await rm(root, { recursive: true, force: true })
  }
})

test("workflow_result tool submits to the gateway and surfaces validation errors", async () => {
  let response: { ok: true } | { ok: false; errors: string[]; message: string } = {
    ok: false,
    errors: ["$.summary: must be string"],
    message: "The result does not match the required schema: $.summary: must be string",
  }
  const gateway: ResultGateway = {
    submitStructuredResult: () => response,
  }
  const tool = buildWorkflowResultTool(gateway)
  await assert.rejects(
    () => tool.execute({ result: { summary: 1 } }, { sessionID: "ses_1" }) as Promise<unknown>,
    /does not match the required schema/,
  )
  response = { ok: true }
  const accepted = (await tool.execute({ result: { summary: "ok" } }, { sessionID: "ses_1" })) as {
    content: string
    metadata: Record<string, unknown>
  }
  assert.match(accepted.content, /Result accepted and validated/)
  assert.equal(accepted.metadata.accepted, true)
  await assert.rejects(
    () => tool.execute({} as never, { sessionID: "ses_1" }) as Promise<unknown>,
    /Call workflow_result/,
  )
})

test("WorkflowService start rejects invalid JSON args and unknown agents via runtime errors", async () => {
  const ctx = await createTestContext()
  try {
    const catalog = new WorkflowCatalog({
      projectDirectory: "/tmp",
      projectWorkflowsDir: "/tmp/workflows",
      globalWorkflowsDir: "/tmp/global-workflows",
      builtinDirectory: null,
      maxScriptBytes: 100_000,
      defaultMaxLessons: 30,
    })
    const service = new WorkflowService({ runtime: ctx.runtime, catalog, memory: ctx.memory, options: ctx.options })
    await assert.rejects(
      () =>
        service.start({
          sessionID: "ses_parent",
          directory: "/tmp",
          script: workflowSource("bad-args"),
          args: { n: Number.NaN },
        }),
      /not a finite number/,
    )

    const failingScript = `export const meta = { name: "exp", description: "explodes", learning: false }
await agent("x", { label: "x" })
throw new Error("script exploded")
`
    ctx.gateway.handler = () => ({ childSessionID: "ses_x", text: "x", attempts: 1 })
    const run = await service.start({ sessionID: "ses_parent", directory: "/tmp", script: failingScript })
    const failed = await ctx.runtime.waitForRun(run.id)
    assert.equal(failed.status, "failed")
    assert.match(failed.error ?? "", /script exploded/)
    assert.equal(failed.resumable, true)
  } finally {
    await ctx.cleanup()
  }
})
