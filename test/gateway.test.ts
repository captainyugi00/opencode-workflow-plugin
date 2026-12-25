import test from "node:test"
import assert from "node:assert/strict"
import {
  OpenCodeGateway,
  type GatewayAgentInfo,
  type GatewayEvent,
  type GatewayHost,
  type GatewayMessage,
  type WorkflowChildMarker,
} from "../src/gateway.ts"
import { WORKFLOW_METADATA_KEY } from "../src/gateway.ts"
import { WorkflowAgentError, WorkflowCancelledError } from "../src/errors.ts"
import type { AgentRunRequest } from "../src/runtime.ts"
import type { WorkflowCostUsage } from "../src/types.ts"

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

interface FakeSession {
  id: string
  parentID?: string
  title?: string
  agent?: string
  model?: { providerID: string; id: string; variant?: string }
  metadata?: Record<string, unknown>
  messages: GatewayMessage[]
  running: boolean
  waiters: Array<() => void>
  promptCount: number
  assistantCounter: number
  usage?: { cost?: number; tokens?: unknown }
}

interface ResponderResult {
  text?: string
  content?: unknown[]
  terminal?: "succeeded" | "failed" | "interrupted"
  error?: { type?: string; message?: string }
  reason?: string
  hang?: boolean
  /** Called instead of automatically emitting a terminal event. */
  manual?: boolean
  cost?: number
  tokens?: unknown
}

type Responder = (input: {
  sessionID: string
  text: string
  count: number
  host: FakeHost
}) => ResponderResult | Promise<ResponderResult>

class FakeHost implements GatewayHost {
  gateway?: OpenCodeGateway
  agents: GatewayAgentInfo[] = [
    { id: "workflow-worker", mode: "subagent" },
    { id: "explore", mode: "subagent" },
    { id: "general", mode: "subagent" },
    { id: "custom", mode: "all", model: { providerID: "acme", id: "agent-model", variant: "high" } },
    { id: "build", mode: "primary" },
  ]
  sessions = new Map<string, FakeSession>()
  created: Array<{ id: string; input: Parameters<GatewayHost["session"]["create"]>[0] }> = []
  prompts: Array<{ sessionID: string; text: string }> = []
  interrupts: string[] = []
  subscriberCount = 0
  responder: Responder = () => ({ text: "default reply" })
  private nextID = 0
  private subscribers = new Set<{ push: (event: GatewayEvent) => void }>()

  constructor() {
    this.sessions.set("ses_parent", {
      id: "ses_parent",
      model: { providerID: "acme", id: "parent-model" },
      messages: [],
      running: false,
      waiters: [],
      promptCount: 0,
      assistantCounter: 0,
    })
  }

  emit(type: string, data: GatewayEvent["data"]): void {
    for (const subscriber of this.subscribers) subscriber.push({ type, data })
  }

  emitTerminal(sessionID: string, type: "succeeded" | "failed" | "interrupted", extra: { error?: { type?: string; message?: string }; reason?: string } = {}): void {
    this.emit(`session.execution.${type}`, { sessionID, ...extra })
  }

  session: GatewayHost["session"] = {
    create: async (input) => {
      const id = `ses_${++this.nextID}`
      const session: FakeSession = {
        id,
        parentID: input.parentID ?? undefined,
        title: input.title ?? undefined,
        agent: input.agent ?? undefined,
        model: input.model ?? undefined,
        metadata: input.metadata ?? undefined,
        messages: [],
        running: false,
        waiters: [],
        promptCount: 0,
        assistantCounter: 0,
      }
      this.sessions.set(id, session)
      this.created.push({ id, input })
      return { id }
    },
    get: async ({ sessionID }) => {
      const session = this.sessions.get(sessionID)
      if (!session) throw new Error(`Session not found: ${sessionID}`)
      return {
        id: session.id,
        ...(session.model ? { model: session.model } : {}),
        ...(session.metadata ? { metadata: session.metadata } : {}),
        ...(session.usage ? { cost: session.usage.cost, tokens: session.usage.tokens } : {}),
      }
    },
    update: async ({ sessionID, metadata }) => {
      const session = this.sessions.get(sessionID)
      if (!session) throw new Error(`Session not found: ${sessionID}`)
      if (metadata !== undefined) session.metadata = metadata
    },
    prompt: async ({ sessionID, text }) => {
      const session = this.sessions.get(sessionID)
      if (!session) throw new Error(`Session not found: ${sessionID}`)
      this.prompts.push({ sessionID, text })
      session.promptCount += 1
      const count = session.promptCount
      session.running = true
      void (async () => {
        try {
          const result = await this.responder({ sessionID, text, count, host: this })
          if (result.hang || result.manual) return
          const content = result.content ?? [{ type: "text", text: result.text ?? "" }]
          session.assistantCounter += 1
          session.messages.push({
            id: `msg_${session.assistantCounter}`,
            type: "assistant",
            content,
            ...(result.cost === undefined ? {} : { cost: result.cost }),
            ...(result.tokens === undefined ? {} : { tokens: result.tokens }),
          })
          if (!result.terminal || result.terminal === "succeeded") {
            this.finishTurn(session)
            this.emitTerminal(sessionID, "succeeded")
          } else {
            this.finishTurn(session)
            this.emitTerminal(sessionID, result.terminal, {
              ...(result.error ? { error: result.error } : {}),
              ...(result.reason ? { reason: result.reason } : {}),
            })
          }
        } catch (error) {
          this.finishTurn(session)
          this.emitTerminal(sessionID, "failed", { error: { message: error instanceof Error ? error.message : String(error) } })
        }
      })()
      return { id: `inbox_${count}` }
    },
    wait: async ({ sessionID }) => {
      const session = this.sessions.get(sessionID)
      if (!session) throw new Error(`Session not found: ${sessionID}`)
      if (!session.running) return
      await new Promise<void>((resolve) => session.waiters.push(resolve))
    },
    context: async ({ sessionID }) => {
      const session = this.sessions.get(sessionID)
      if (!session) throw new Error(`Session not found: ${sessionID}`)
      return structuredClone(session.messages)
    },
    interrupt: async ({ sessionID }) => {
      this.interrupts.push(sessionID)
      const session = this.sessions.get(sessionID)
      if (session) this.finishTurn(session)
    },
  }

  event: GatewayHost["event"] = {
    subscribe: (options) => {
      const types = options?.types ? new Set(options.types) : undefined
      const signal = options?.signal
      const subscribers = this.subscribers
      const queue: GatewayEvent[] = []
      let wake: (() => void) | undefined
      let closed = false
      const subscriber = {
        push: (event: GatewayEvent) => {
          if (types && !types.has(event.type)) return
          queue.push(event)
          wake?.()
          wake = undefined
        },
      }
      subscribers.add(subscriber)
      this.subscriberCount += 1
      const onAbort = () => {
        closed = true
        wake?.()
        wake = undefined
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      return {
        async *[Symbol.asyncIterator]() {
          try {
            while (!closed && !signal?.aborted) {
              const next = queue.shift()
              if (next) {
                yield next
                continue
              }
              await new Promise<void>((resolve) => {
                wake = resolve
                if (closed || signal?.aborted) resolve()
              })
            }
          } finally {
            subscribers.delete(subscriber)
            signal?.removeEventListener("abort", onAbort)
          }
        },
      }
    },
  }

  agent: GatewayHost["agent"] = {
    list: async () => this.agents,
  }

  finishTurn(session: FakeSession): void {
    session.running = false
    const waiters = session.waiters.splice(0)
    for (const resolve of waiters) resolve()
  }
}

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    runID: "wf_test",
    workflowName: "flow",
    parentSessionID: "ses_parent",
    sectionTitle: "Audit",
    sectionIteration: 1,
    label: "audit-auth",
    agent: "workflow-worker",
    prompt: "Audit auth",
    timeoutMs: 2_000,
    retries: 1,
    signal: new AbortController().signal,
    ...overrides,
  }
}

async function setup(responder?: Responder) {
  const host = new FakeHost()
  if (responder) host.responder = responder
  const gateway = new OpenCodeGateway(host)
  gateway.start()
  await delay(5)
  return { host, gateway }
}

test("gateway creates a real child session with workflow metadata and captures final text", async () => {
  const { host, gateway } = await setup(() => ({ text: "  Found two issues  " }))
  try {
    const timeline: string[] = []
    const result = await gateway.run(request({ onSessionCreated: (id) => timeline.push(id) }))
    assert.equal(result.text, "Found two issues")
    assert.equal(result.attempts, 1)
    assert.equal(result.childSessionID, "ses_1")
    assert.deepEqual(timeline, ["ses_1"])
    assert.equal(host.created.length, 1)
    const created = host.created[0]!
    assert.equal(created.input.parentID, "ses_parent")
    assert.equal(created.input.title, "[flow] Audit - audit-auth")
    assert.equal(created.input.agent, "workflow-worker")
    assert.deepEqual(created.input.model, { providerID: "acme", id: "parent-model" })
    const marker = created.input.metadata?.[WORKFLOW_METADATA_KEY] as WorkflowChildMarker
    assert.equal(marker.runID, "wf_test")
    assert.equal(marker.workflow, "flow")
    assert.equal(marker.structured, false)
    assert.equal(marker.label, "audit-auth")
    assert.equal(host.prompts.length, 1)
    assert.match(host.prompts[0]!.text, /Audit auth/)
    assert.equal(gateway.isStructuredSession("ses_1"), false)
  } finally {
    await gateway.stop()
  }
})

test("gateway reports live usage events and final session tokens and cost", async () => {
  const { gateway } = await setup(({ sessionID, host: h }) => {
    const session = h.sessions.get(sessionID)!
    const tokens = { input: 100, output: 20, reasoning: 5, cache: { read: 50, write: 10 } }
    session.usage = { cost: 0.01, tokens }
    h.emit("session.usage.updated", { sessionID, cost: 0.01, tokens })
    return { text: "done" }
  })
  try {
    const updates: WorkflowCostUsage[] = []
    const result = await gateway.run(request({ label: "measured", onUsage: (usage) => updates.push(usage) }))
    assert.equal(result.text, "done")
    assert.equal(result.usage?.cost, 0.01)
    assert.deepEqual(result.usage?.tokens, {
      input: 100,
      output: 20,
      reasoning: 5,
      cacheRead: 50,
      cacheWrite: 10,
    })
    assert.ok(updates.length >= 1, "live usage callback should fire")
    assert.equal(updates.at(-1)?.cost, 0.01)
  } finally {
    await gateway.stop()
  }
})

test("gateway exposes active workflow agent info while running and clears it after", async () => {
  let seen: ReturnType<OpenCodeGateway["activeAgent"]>
  const created = await setup(({ sessionID }) => {
    seen = created.gateway.activeAgent(sessionID)
    return { text: "ok" }
  })
  try {
    const result = await created.gateway.run(
      request({
        label: "contextual",
        workflowName: "ctx-flow",
        sectionTitle: "Verify",
        sectionIteration: 2,
        agent: "explore",
        model: "acme/model#fast",
      }),
    )
    assert.equal(result.text, "ok")
    assert.equal(seen?.runID, "wf_test")
    assert.equal(seen?.workflowName, "ctx-flow")
    assert.equal(seen?.sectionTitle, "Verify")
    assert.equal(seen?.sectionIteration, 2)
    assert.equal(seen?.label, "contextual")
    assert.equal(seen?.agent, "explore")
    assert.equal(seen?.model, "acme/model#fast")
    assert.equal(seen?.structured, false)
    assert.equal(created.gateway.activeAgent(result.childSessionID), undefined)
  } finally {
    await created.gateway.stop()
  }
})

test("gateway falls back to summing assistant message usage when session totals are absent", async () => {
  const { gateway } = await setup(() => ({
    text: "done",
    cost: 0.02,
    tokens: { input: 200, output: 40, reasoning: 10, cache: { read: 0, write: 5 } },
  }))
  try {
    const updates: WorkflowCostUsage[] = []
    const result = await gateway.run(request({ label: "fallback", onUsage: (usage) => updates.push(usage) }))
    assert.equal(result.usage?.cost, 0.02)
    assert.equal(result.usage?.tokens.input, 200)
    assert.equal(result.usage?.tokens.output, 40)
    assert.equal(result.usage?.tokens.reasoning, 10)
    assert.equal(result.usage?.tokens.cacheWrite, 5)
    assert.ok(updates.length >= 1)
  } finally {
    await gateway.stop()
  }
})

test("gateway validates agent ids and models", async () => {
  const { host, gateway } = await setup(() => ({ text: "ok" }))
  try {
    await assert.rejects(() => gateway.run(request({ agent: "missing" })), /Unknown workflow agent "missing"/)
    await assert.rejects(() => gateway.run(request({ agent: "build" })), /primary agent and cannot run as a subagent/)
    assert.equal(host.created.length, 0)

    await gateway.run(request({ agent: "custom", label: "uses-agent-model" }))
    assert.deepEqual(host.created[0]!.input.model, { providerID: "acme", id: "agent-model", variant: "high" })

    await gateway.run(request({ model: "other/model#low", label: "explicit-model" }))
    assert.deepEqual(host.created[1]!.input.model, { providerID: "other", id: "model", variant: "low" })

    await assert.rejects(() => gateway.run(request({ model: "not-a-model" })), /Invalid model/)

    const exploreResult = await gateway.run(request({ agent: "explore", sectionIteration: 2, label: "second-opinion" }))
    assert.equal(exploreResult.text, "ok")
    assert.equal(host.created[2]!.input.agent, "explore")
    assert.equal(host.created[2]!.input.title, "[flow] Audit #2 - second-opinion")
  } finally {
    await gateway.stop()
  }
})

test("structured agents submit validated results through workflow_result", async () => {
  const { host, gateway } = await setup(({ sessionID, host: h }) => {
    const accepted = h.gateway!.submitStructuredResult(sessionID, { summary: "two routes unprotected", count: 2 })
    assert.equal(accepted.ok, true)
    return {
      content: [
        { type: "tool", id: "call_1", name: "workflow_result", state: { status: "completed", input: { result: { summary: "two routes unprotected", count: 2 } }, content: [{ type: "text", text: "accepted" }] } },
        { type: "text", text: "Done" },
      ],
    }
  })
  host.gateway = gateway
  try {
    const schema = {
      type: "object",
      properties: { summary: { type: "string" }, count: { type: "integer", minimum: 0 } },
      required: ["summary", "count"],
      additionalProperties: false,
    }
    const result = await gateway.run(request({ label: "structured", schema, sectionIteration: 2 }))
    assert.deepEqual(result.value, { summary: "two routes unprotected", count: 2 })
    assert.equal(result.attempts, 1)
    assert.equal(host.created[0]!.input.title, "[flow] Audit #2 - structured")
    assert.equal((host.created[0]!.input.metadata?.[WORKFLOW_METADATA_KEY] as WorkflowChildMarker).structured, true)
    assert.equal(gateway.isStructuredSession("ses_1"), false)
    assert.equal(gateway.submitStructuredResult("ses_1", {}).ok, false)
  } finally {
    await gateway.stop()
  }
})

test("invalid structured results trigger a repair prompt and can succeed on retry", async () => {
  let firstOutcome: ReturnType<OpenCodeGateway["submitStructuredResult"]> | undefined
  const { host, gateway } = await setup(({ sessionID, count, host: h }) => {
    if (count === 1) {
      firstOutcome = h.gateway!.submitStructuredResult(sessionID, { summary: 42 })
      return {
        content: [
          {
            type: "tool",
            id: "call_bad",
            name: "workflow_result",
            state: {
              status: "error",
              input: { result: { summary: 42 } },
              error: { type: "tool", message: "The result does not match the required schema: $.summary: must be string (received number)" },
              content: [{ type: "text", text: "The result does not match the required schema: $.summary: must be string (received number)" }],
            },
          },
          { type: "text", text: "Sorry, I could not do it." },
        ],
      }
    }
    const accepted = h.gateway!.submitStructuredResult(sessionID, { summary: "fixed" })
    assert.equal(accepted.ok, true)
    return {
      content: [
        { type: "tool", id: "call_good", name: "workflow_result", state: { status: "completed", input: { result: { summary: "fixed" } } } },
        { type: "text", text: "Retried" },
      ],
    }
  })
  host.gateway = gateway
  try {
    assert.equal(firstOutcome, undefined)
    const schema = {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
      additionalProperties: false,
    }
    const result = await gateway.run(request({ label: "repair", schema, retries: 1 }))
    assert.deepEqual(result.value, { summary: "fixed" })
    assert.equal(result.attempts, 2)
    const outcome = firstOutcome as ReturnType<OpenCodeGateway["submitStructuredResult"]> | undefined
    assert.ok(outcome && outcome.ok === false)
    assert.match(outcome.message, /does not match the required schema/)
    assert.equal(host.prompts.length, 2)
    assert.match(host.prompts[1]!.text, /attempt 2 of 2/)
    assert.match(host.prompts[1]!.text, /must be string/)
    assert.match(host.prompts[1]!.text, /"required":\["summary"\]/)
  } finally {
    await gateway.stop()
  }
})

test("structured results can be recovered from a completed workflow_result tool part", async () => {
  const { host, gateway } = await setup(() => ({
    content: [
      {
        type: "tool",
        id: "call_1",
        name: "workflow_result",
        state: { status: "completed", input: { result: { summary: "from transcript" } } },
      },
      { type: "text", text: "done" },
    ],
  }))
  host.gateway = gateway
  try {
    const schema = {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
      additionalProperties: false,
    }
    const result = await gateway.run(request({ label: "recover", schema, retries: 0 }))
    assert.deepEqual(result.value, { summary: "from transcript" })
  } finally {
    await gateway.stop()
  }
})

test("missing structured output eventually fails with schema_missing", async () => {
  const { gateway } = await setup(() => ({ text: "I answered in prose instead" }))
  try {
    const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }
    await assert.rejects(
      () => gateway.run(request({ label: "no-schema", schema, retries: 0 })),
      (error: unknown) => {
        assert.ok(error instanceof WorkflowAgentError)
        assert.equal(error.code, "schema_missing")
        return true
      },
    )
  } finally {
    await gateway.stop()
  }
})

test("failed executions surface the error without retrying", async () => {
  const { host, gateway } = await setup(() => ({
    terminal: "failed",
    error: { type: "provider", message: "API key rejected" },
    content: [],
  }))
  try {
    await assert.rejects(
      () => gateway.run(request({ label: "fails", retries: 2 })),
      (error: unknown) => {
        assert.ok(error instanceof WorkflowAgentError)
        assert.match(error.message, /API key rejected/)
        assert.equal(error.code, "provider")
        return true
      },
    )
    assert.equal(host.prompts.length, 1)
  } finally {
    await gateway.stop()
  }
})

test("assistant messages carrying an error property fail the agent", async () => {
  const { host, gateway } = await setup(() => ({
    manual: true,
  }))
  host.responder = ({ sessionID, host: h }) => {
    const session = h.sessions.get(sessionID)!
    session.messages.push({
      id: "msg_err",
      type: "assistant",
      content: [],
      error: { type: "provider", message: "quota exceeded" },
    })
    h.finishTurn(session)
    h.emitTerminal(sessionID, "succeeded")
    return { hang: true }
  }
  try {
    await assert.rejects(() => gateway.run(request({ label: "errored-assistant" })), /quota exceeded/)
  } finally {
    await gateway.stop()
  }
})

test("cancelling the signal interrupts the child session and rejects with WorkflowCancelledError", async () => {
  const { host, gateway } = await setup(() => ({ hang: true }))
  try {
    const controller = new AbortController()
    const run = gateway.run(request({ label: "slow", signal: controller.signal }))
    const rejection = assert.rejects(run, (error: unknown) => error instanceof WorkflowCancelledError)
    while (host.prompts.length === 0) await delay(5)
    controller.abort()
    await rejection
    assert.equal(host.interrupts.length, 1)
    assert.equal(host.interrupts[0], "ses_1")
    assert.equal(gateway.isStructuredSession("ses_1"), false)
  } finally {
    await gateway.stop()
  }
})

test("agent timeout interrupts the child and fails with a timeout agent error", async () => {
  const { host, gateway } = await setup(() => ({ hang: true }))
  try {
    await assert.rejects(
      () => gateway.run(request({ label: "too-slow", timeoutMs: 60 })),
      (error: unknown) => {
        assert.ok(error instanceof WorkflowAgentError)
        assert.equal(error.code, "timeout")
        assert.match(error.message, /timed out/)
        return true
      },
    )
    assert.equal(host.interrupts.length, 1)
  } finally {
    await gateway.stop()
  }
})

test("gateway stop interrupts active sessions and closes the event listener", async () => {
  const { host, gateway } = await setup(() => ({ hang: true }))
  const controller = new AbortController()
  const run = gateway
    .run(request({ label: "stopping", signal: controller.signal }))
    .catch((error: unknown) => error)
  while (host.prompts.length === 0) await delay(5)
  await gateway.stop()
  assert.ok(host.interrupts.length >= 1)
  controller.abort()
  const outcome = await run
  assert.ok(outcome instanceof WorkflowCancelledError)
})
