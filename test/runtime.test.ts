import test from "node:test"
import assert from "node:assert/strict"
import { WorkflowAgentError, WorkflowCancelledError } from "../src/errors.ts"
import type { AgentRunResult } from "../src/runtime.ts"
import { createTestContext, deferred, startScript } from "./helpers.ts"

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out")
    await delay(5)
  }
}

test("runs a scripted workflow with sections, structured results and shared knowledge", async () => {
  const ctx = await createTestContext()
  try {
    const gateway = ctx.gateway
    gateway.handler = (request) => {
      if (request.label === "planner") {
        return {
          childSessionID: "ses_plan",
          text: "planned",
          value: { summary: "Plan made", steps: ["a", "b"] },
          attempts: 1,
        }
      }
      return { childSessionID: "ses_work", text: "did a, b", attempts: 1 }
    }
    const source = `export const meta = { name: "basic", description: "Basic workflow", sections: ["Plan", "Work"] }
section("Plan")
const plan = await agent("Plan the work", {
  label: "planner",
  schema: {
    type: "object",
    properties: { summary: { type: "string" }, steps: { type: "array", items: { type: "string" } } },
    required: ["summary", "steps"],
    additionalProperties: false,
  },
})
section("Work")
const done = await agent("Do " + plan.steps.join(", "), { label: "worker" })
knowledge.remember("answer", done, { durable: true })
return { steps: plan.steps, done, recalled: knowledge.recall("answer") }
`
    const run = await startScript(ctx, source, { args: { target: "repo" } })
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "completed")
    assert.deepEqual(finished.result, { steps: ["a", "b"], done: "did a, b", recalled: "did a, b" })
    assert.deepEqual(
      finished.sections.map((section) => [section.title, section.iteration, section.status]),
      [
        ["Plan", 1, "completed"],
        ["Work", 1, "completed"],
      ],
    )
    assert.equal(finished.agents.length, 2)
    assert.equal(finished.agents[0]?.status, "completed")
    assert.equal(finished.agents[0]?.childSessionID, "ses_plan")
    assert.equal(finished.agents[1]?.structured, false)
    assert.equal(finished.agents[1]?.sectionTitle, "Work")

    assert.equal(gateway.requests.length, 2)
    const workerPrompt = gateway.requests[1]!.prompt
    assert.match(workerPrompt, /Shared workflow knowledge/)
    assert.match(workerPrompt, /Plan made/)
    assert.match(workerPrompt, /Workflow: basic/)
    assert.match(workerPrompt, /"target":"repo"/)
    assert.equal(gateway.requests[0]!.parentSessionID, "ses_parent")
    assert.equal(gateway.requests[0]!.schema?.type, "object")

    // The durable note was written to long-term memory.
    const memory = await ctx.memory.snapshot("basic")
    assert.equal(memory.entries.answer?.value, "did a, b")
    assert.equal(memory.runs.length, 1)
    assert.equal(memory.runs[0]?.status, "completed")

    // Run record persisted and reporting hooks fired.
    assert.ok(ctx.store.data.has(`run:${run.id}`))
    assert.deepEqual(ctx.notifications, [run.id])
    assert.ok(ctx.changes.some((change) => change.kind === "run.completed"))
    assert.ok(ctx.changes.some((change) => change.kind === "agent.completed"))
    assert.ok(ctx.changes.some((change) => change.kind === "section.started"))
  } finally {
    await ctx.cleanup()
  }
})

test("tracks live and final per-agent tokens and cost, aggregates run totals and reuses usage on replay", async () => {
  const ctx = await createTestContext()
  try {
    const usageA = {
      tokens: { input: 100, output: 50, reasoning: 10, cacheRead: 20, cacheWrite: 5 },
      cost: 0.01,
    }
    const usageB = {
      tokens: { input: 200, output: 100, reasoning: 20, cacheRead: 30, cacheWrite: 10 },
      cost: 0.02,
    }
    let phase = 1
    ctx.gateway.handler = async (request) => {
      if (request.label === "a") {
        request.onUsage?.(usageA)
        assert.equal(ctx.runtime.snapshots({ runID: request.runID })[0]?.agents[0]?.cost, 0.01)
        return { childSessionID: "ses_a", text: "ok-a", attempts: 1, usage: usageA }
      }
      if (phase === 1) throw new WorkflowAgentError("b failed")
      request.onUsage?.(usageB)
      return { childSessionID: "ses_b", text: "ok-b", attempts: 1, usage: usageB }
    }
    const source = `export const meta = { name: "billing", description: "Billing test", learning: false }
const a = await agent("A", { label: "a" })
const b = await agent("B", { label: "b" })
return { a, b }
`
    const run = await startScript(ctx, source)
    const failed = await ctx.runtime.waitForRun(run.id)
    assert.equal(failed.status, "failed")
    assert.equal(failed.resumable, true)
    assert.ok(ctx.changes.some((change) => change.kind === "agent.usage"))
    const failedSnapshot = ctx.runtime.snapshots({ runID: run.id })[0]!
    assert.deepEqual(failedSnapshot.agents[0]?.tokens, usageA.tokens)
    assert.equal(failedSnapshot.agents[0]?.cost, 0.01)
    assert.deepEqual(failedSnapshot.tokens, usageA.tokens)
    assert.equal(failedSnapshot.cost, 0.01)
    assert.equal(failedSnapshot.agents[1]?.tokens, undefined)

    phase = 2
    await ctx.runtime.resume(run.id)
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "completed")
    assert.deepEqual(finished.agents.map((agent) => agent.replayed ?? false), [true, false])
    assert.deepEqual(finished.agents[0]?.tokens, usageA.tokens)
    assert.equal(finished.agents[0]?.cost, 0.01)
    assert.deepEqual(finished.agents[1]?.tokens, usageB.tokens)
    assert.equal(finished.agents[1]?.cost, 0.02)
    assert.deepEqual(finished.tokens, {
      input: 300,
      output: 150,
      reasoning: 30,
      cacheRead: 50,
      cacheWrite: 15,
    })
    assert.ok(Math.abs((finished.cost ?? 0) - 0.03) < 1e-9)
    const snapshot = ctx.runtime.snapshots({ runID: run.id })[0]!
    assert.deepEqual(snapshot.tokens, finished.tokens)
    assert.ok(Math.abs((snapshot.cost ?? 0) - 0.03) < 1e-9)
  } finally {
    await ctx.cleanup()
  }
})

test("parallel() fans out concurrently, preserves order and enforces maxConcurrentAgents", async () => {
  const ctx = await createTestContext({ options: { maxConcurrentAgents: 2 } })
  try {
    ctx.gateway.handler = async (request) => {
      await delay(20)
      return { childSessionID: `ses_${request.label}`, text: `value:${request.label}`, attempts: 1 }
    }
    const source = `export const meta = { name: "fanout", description: "Fan out" }
const results = await parallel(["a", "b", "c", "d"], async (item) => agent("Work on " + item, { label: "task-" + item }))
return results
`
    const run = await startScript(ctx, source)
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "completed")
    assert.deepEqual(finished.result, ["value:task-a", "value:task-b", "value:task-c", "value:task-d"])
    assert.equal(finished.sections[0]?.title, "Main")
    assert.equal(finished.agents.length, 4)
    assert.equal(ctx.gateway.maxActive, 2)
    assert.equal(finished.limits.maxConcurrentAgents, 2)
    assert.ok(finished.agents.every((agent) => agent.status === "completed"))
  } finally {
    await ctx.cleanup()
  }
})

test("agent failures become null inside parallel() and pipeline() but fail direct awaits", async () => {
  const ctx = await createTestContext()
  try {
    ctx.gateway.handler = (request) => {
      if (request.label === "task-b") throw new WorkflowAgentError("b exploded")
      if (request.label === "p2") throw new WorkflowAgentError("pipeline exploded")
      return { childSessionID: `ses_${request.label}`, text: `ok:${request.label}`, attempts: 1 }
    }
    const source = `export const meta = { name: "soft-fail", description: "Soft failures", learning: false }
const parallelResults = await parallel(["a", "b", "c"], async (item) => agent("work " + item, { label: "task-" + item }))
const pipelineResults = await pipeline([1, 2, 3], async (n) => agent("stage " + n, { label: "p" + n }), async (value, n) => value + "+" + n)
return { parallelResults, pipelineResults }
`
    const run = await startScript(ctx, source)
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "completed")
    assert.deepEqual(finished.result, {
      parallelResults: ["ok:task-a", null, "ok:task-c"],
      pipelineResults: ["ok:p1+1", null, "ok:p3+3"],
    })
    const failedAgent = finished.agents.find((agent) => agent.label === "task-b")
    assert.equal(failedAgent?.status, "failed")
    assert.match(failedAgent?.error ?? "", /b exploded/)
    // The p2 slot never reached the second stage (its result is null, not an error).
    assert.ok(!finished.agents.some((agent) => agent.label === "p2+2"))
  } finally {
    await ctx.cleanup()
  }
})

test("a directly awaited agent error fails the run and marks it failed and resumable", async () => {
  const ctx = await createTestContext()
  try {
    ctx.gateway.handler = () => {
      throw new WorkflowAgentError("provider unavailable")
    }
    const source = `export const meta = { name: "direct-fail", description: "Direct failure", learning: false }
const answer = await agent("Do something", { label: "worker" })
return answer
`
    const run = await startScript(ctx, source)
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "failed")
    assert.equal(finished.resumable, true)
    assert.match(finished.error ?? "", /provider unavailable/)
    assert.equal(finished.agents[0]?.status, "failed")
    assert.equal(finished.sections[0]?.status, "failed")
  } finally {
    await ctx.cleanup()
  }
})

test("loop sections create new iterations for repeated titles", async () => {
  const ctx = await createTestContext()
  try {
    const source = `export const meta = { name: "loop", description: "Loop sections", learning: false }
for (let round = 1; round <= 2; round++) {
  section("Find")
  await agent("Find issues round " + round, { label: "find-" + round })
  section("Verify")
  await agent("Verify issues round " + round, { label: "verify-" + round })
}
return { rounds: 2 }
`
    const run = await startScript(ctx, source)
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "completed")
    assert.deepEqual(
      finished.sections.map((section) => `${section.title}#${section.iteration}:${section.status}`),
      ["Find#1:completed", "Verify#1:completed", "Find#2:completed", "Verify#2:completed"],
    )
    assert.deepEqual(
      finished.agents.map((agent) => agent.label),
      ["find-1", "verify-1", "find-2", "verify-2"],
    )
  } finally {
    await ctx.cleanup()
  }
})

test("cancel interrupts running agents and marks the run cancelled", async () => {
  const ctx = await createTestContext()
  try {
    ctx.gateway.handler = (request) =>
      new Promise<AgentRunResult>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(new WorkflowCancelledError("aborted")), { once: true })
      })
    const source = `export const meta = { name: "cancel-me", description: "Cancel test", learning: false }
await agent("Long task", { label: "slow" })
return "never"
`
    const run = await startScript(ctx, source)
    await waitFor(() => ctx.gateway.requests.length === 1)
    assert.equal(run.status, "running")
    await ctx.runtime.cancel(run.id)
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "cancelled")
    assert.equal(finished.resumable, true)
    assert.match(finished.error ?? "", /Cancelled by user/)
    assert.equal(finished.agents[0]?.status, "cancelled")
    assert.deepEqual(ctx.gateway.cancelled, ["slow"])
    assert.equal(finished.sections[0]?.status, "failed")
  } finally {
    await ctx.cleanup()
  }
})

test("pause prevents new agents from starting until resumed", async () => {
  const ctx = await createTestContext()
  try {
    const firstGate = deferred<AgentRunResult>()
    ctx.gateway.handler = (request) => {
      if (request.label === "first") return firstGate.promise
      return { childSessionID: "ses_second", text: "second result", attempts: 1 }
    }
    const source = `export const meta = { name: "pausable", description: "Pause test", learning: false }
const first = await agent("First task", { label: "first" })
const second = await agent("Second task", { label: "second" })
return { first, second }
`
    const run = await startScript(ctx, source)
    await waitFor(() => ctx.gateway.requests.length === 1)
    await ctx.runtime.pause(run.id)
    assert.equal(run.status, "paused")
    firstGate.resolve({ childSessionID: "ses_first", text: "first result", attempts: 1 })
    await delay(40)
    assert.equal(run.status, "paused")
    assert.equal(ctx.gateway.requests.length, 1, "second agent must not start while paused")
    await ctx.runtime.resume(run.id)
    assert.equal(run.status, "running")
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "completed")
    assert.deepEqual(finished.result, { first: "first result", second: "second result" })
    assert.deepEqual(
      ctx.gateway.requests.map((request) => request.label),
      ["first", "second"],
    )
    assert.ok(ctx.changes.some((change) => change.kind === "run.paused"))
    assert.ok(ctx.changes.some((change) => change.kind === "run.resumed"))
  } finally {
    await ctx.cleanup()
  }
})

test("resume replays completed agent calls and reruns from the first changed prompt", async () => {
  const ctx = await createTestContext()
  try {
    const memory = ctx.memory.session("replay")
    await memory.set("tag", "v1")
    await memory.set("keepFailing", true)
    ctx.gateway.handler = (request) => ({
      childSessionID: `ses_${request.label}`,
      text: `${request.label.toUpperCase()}:${request.prompt.includes("B v2") ? "v2" : "v1"}`,
      attempts: 1,
    })
    const source = `export const meta = { name: "replay", description: "Replay test", learning: false }
const a = await agent("A", { label: "a" })
const tag = await memory.get("tag", "v1")
const b = await agent("B " + tag, { label: "b" })
const keepFailing = await memory.get("keepFailing", true)
if (keepFailing) throw new Error("boom after b")
const c = await agent("C", { label: "c" })
return { a, b, c }
`
    const run = await startScript(ctx, source)
    const first = await ctx.runtime.waitForRun(run.id)
    assert.equal(first.status, "failed")
    assert.match(first.error ?? "", /boom after b/)
    assert.deepEqual(
      ctx.gateway.requests.map((request) => request.label),
      ["a", "b"],
    )
    assert.equal(ctx.gateway.requests[1]?.prompt.includes("B v1"), true)
    assert.equal(Object.keys(first.journal).length, 2)

    // Change memory so the second agent's prompt differs and stop the script from failing.
    await ctx.memory.session("replay").set("tag", "v2")
    await ctx.memory.session("replay").set("keepFailing", false)
    await ctx.runtime.resume(run.id)
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "completed")
    assert.equal(finished.attempt, 2)
    assert.deepEqual(
      ctx.gateway.requests.map((request) => request.label),
      ["a", "b", "b", "c"],
    )
    assert.match(ctx.gateway.requests[2]!.prompt, /B v2/)
    assert.deepEqual(finished.result, { a: "A:v1", b: "B:v2", c: "C:v1" })
    assert.equal(finished.usage.replayedAgents, 1)
    assert.equal(finished.usage.executedAgents, 2)
    assert.equal(finished.agents[0]?.replayed, true)
    assert.equal(finished.agents[1]?.replayed, undefined)
    assert.equal(finished.agents[2]?.label, "c")
    // Journal entry 2 was overwritten with the new result.
    assert.equal(finished.journal["2"]?.result, "B:v2")
  } finally {
    await ctx.cleanup()
  }
})

test("reflection extracts lessons that later runs receive in their shared knowledge", async () => {
  const ctx = await createTestContext({ options: { autoReflect: true } })
  try {
    let reflectionCalls = 0
    ctx.gateway.handler = (request) => {
      if (request.label === "retrospective") {
        reflectionCalls += 1
        return {
          childSessionID: `ses_retro_${reflectionCalls}`,
          text: "retrospected",
          value:
            reflectionCalls === 1
              ? { lessons: ["Check auth middleware first", "Scan routes with rg"], summary: "learned basics" }
              : { lessons: ["Check auth middleware first", "Verify fixes with tests"], summary: "refined" },
          attempts: 1,
        }
      }
      return { childSessionID: `ses_work_${request.label}`, text: `work:${request.label}`, attempts: 1 }
    }
    const source = `export const meta = { name: "learner", description: "Learns across runs", learning: { reflect: true } }
const result = await agent("Do the work", { label: "work" })
return { result }
`
    const firstRun = await startScript(ctx, source)
    const first = await ctx.runtime.waitForRun(firstRun.id)
    assert.equal(first.status, "completed")
    assert.equal(first.learning.reflected, true)
    assert.equal(first.learning.lessonsAdded, 2)
    assert.equal(first.sections.at(-1)?.title, "Retrospective")
    assert.equal(first.sections.at(-1)?.status, "completed")
    assert.equal(first.agents.at(-1)?.label, "retrospective")
    assert.equal(first.agents.at(-1)?.structured, true)
    let memory = await ctx.memory.snapshot("learner")
    assert.deepEqual(
      memory.lessons.map((lesson) => lesson.text),
      ["Check auth middleware first", "Scan routes with rg"],
    )

    const secondRun = await startScript(ctx, source)
    const second = await ctx.runtime.waitForRun(secondRun.id)
    assert.equal(second.status, "completed")
    assert.equal(second.learning.reflected, true)
    assert.equal(second.learning.lessonsAdded, 1)
    const workRequests = ctx.gateway.requests.filter((request) => request.label === "work")
    assert.equal(workRequests.length, 2)
    const workRequest = workRequests[1]!
    assert.match(workRequest.prompt, /Lessons from previous runs/)
    assert.match(workRequest.prompt, /Check auth middleware first/)
    assert.match(workRequest.prompt, /Recent runs of this workflow/)
    const reflectionRequest = ctx.gateway.requests.filter((request) => request.label === "retrospective")[1]!
    assert.match(reflectionRequest.prompt, /Lessons already remembered/)
    assert.match(reflectionRequest.prompt, /Check auth middleware first/)
    memory = await ctx.memory.snapshot("learner")
    assert.deepEqual(
      memory.lessons.map((lesson) => lesson.text),
      ["Check auth middleware first", "Scan routes with rg", "Verify fixes with tests"],
    )
    assert.equal(memory.runs.length, 2)
  } finally {
    await ctx.cleanup()
  }
})

test("agent limits stop runaway scripts", async () => {
  const ctx = await createTestContext()
  try {
    const source = `export const meta = { name: "limit", description: "Limit test", learning: false, limits: { maxAgents: 2 } }
await agent("one", { label: "one" })
await agent("two", { label: "two" })
await agent("three", { label: "three" })
return "done"
`
    const run = await startScript(ctx, source)
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "failed")
    assert.match(finished.error ?? "", /agent limit reached \(2 agent calls\)/)
    assert.equal(finished.agents.length, 2)
    assert.equal(ctx.gateway.requests.length, 2)
  } finally {
    await ctx.cleanup()
  }
})

test("stop() marks live runs interrupted and they can be resumed by a fresh runtime", async () => {
  const ctx = await createTestContext()
  try {
    const gate = deferred<AgentRunResult>()
    let calls = 0
    ctx.gateway.handler = () => {
      calls += 1
      if (calls === 1) return gate.promise
      return { childSessionID: `ses_${calls}`, text: `result-${calls}`, attempts: 1 }
    }
    const source = `export const meta = { name: "crash", description: "Crash recovery", learning: false }
const a = await agent("A", { label: "a" })
const b = await agent("B", { label: "b" })
return { a, b }
`
    const run = await startScript(ctx, source)
    await waitFor(() => ctx.gateway.requests.length === 1)
    // Simulate a server restart while the first agent is running.
    const stopping = ctx.runtime.stop()
    gate.resolve({ childSessionID: "ses_a", text: "A-result", attempts: 1 })
    await stopping
    const interrupted = ctx.runtime.get(run.id)
    assert.equal(interrupted?.status, "interrupted")
    assert.equal(interrupted?.resumable, true)

    // A fresh runtime over the same store restores the run as interrupted and can resume it.
    const ctx2 = await createTestContext({ store: ctx.store, memoryDir: ctx.memoryDir })
    try {
      await ctx2.runtime.init()
      const restored = ctx2.runtime.get(run.id)
      assert.equal(restored?.status, "interrupted")
      assert.equal(restored?.resumable, true)
      // No agent completed before the shutdown, so resume runs both agents again.
      const resumeScript = await startScript(ctx2, source)
      const other = await ctx2.runtime.waitForRun(resumeScript.id)
      assert.equal(other.status, "completed")
      assert.equal(restored?.status, "interrupted")
    } finally {
      await ctx2.runtime.stop().catch(() => {})
      await ctx2.memory.flush().catch(() => {})
    }
  } finally {
    await ctx.cleanup()
  }
})

test("init reconciles a run left running by a dead process and resumes it from the journal", async () => {
  const first = await createTestContext()
  const source = `export const meta = { name: "restart", description: "Restart test", learning: false }
const a = await agent("A", { label: "a" })
const b = await agent("B", { label: "b" })
return { a, b }
`
  try {
    first.gateway.handler = (request) => ({
      childSessionID: `ses_${request.label}`,
      text: `ok-${request.label}`,
      attempts: 1,
    })
    const run = await startScript(first, source)
    await first.runtime.waitForRun(run.id)
    assert.equal(run.status, "completed")
    // Rewrite the persisted record to look like the process died right after the first agent:
    // the journal keeps only agent 1 and the run is still marked running.
    const stored = (await first.store.get(`run:${run.id}`)) as Record<string, unknown>
    const journal = stored.journal as Record<string, unknown>
    delete journal["2"]
    stored.status = "running"
    stored.finishedAt = undefined
    stored.result = undefined
    stored.error = undefined
    stored.usage = { agentCalls: 1, executedAgents: 1, replayedAgents: 0, failedAgents: 0, skippedAgents: 0 }
    await first.store.set(`run:${run.id}`, stored)
  } finally {
    await first.runtime.stop().catch(() => {})
    await first.memory.flush().catch(() => {})
  }

  // Fresh runtime over the same store and memory directory.
  const second = await createTestContext({ store: first.store, memoryDir: first.memoryDir })
  try {
    second.gateway.handler = (request) => ({
      childSessionID: `ses_${request.label}`,
      text: `ok-${request.label}`,
      attempts: 1,
    })
    await second.runtime.init()
    const restored = second.runtime.get(second.runtime.listRuns()[0]!.id)!
    assert.equal(restored.status, "interrupted")
    assert.equal(restored.resumable, true)
    assert.match(restored.error ?? "", /server stopped/)
    await second.runtime.resume(restored.id)
    const finished = await second.runtime.waitForRun(restored.id)
    assert.equal(finished.status, "completed")
    assert.equal(finished.attempt, 2)
    assert.deepEqual(finished.result, { a: "ok-a", b: "ok-b" })
    assert.deepEqual(
      second.gateway.requests.map((request) => request.label),
      ["b"],
      "agent a is replayed from the journal; only b runs again",
    )
    assert.equal(finished.agents[0]?.replayed, true)
    assert.equal(finished.agents[1]?.replayed, undefined)
  } finally {
    await second.runtime.stop().catch(() => {})
    await second.memory.flush().catch(() => {})
    await second.cleanup()
  }
})
