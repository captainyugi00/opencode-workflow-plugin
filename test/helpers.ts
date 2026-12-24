import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { AgentGateway, AgentRunRequest, AgentRunResult, RunStore } from "../src/runtime.ts"
import { WorkflowRuntime, type RuntimeDeps } from "../src/runtime.ts"
import { WorkflowMemoryStore } from "../src/memory.ts"
import { DEFAULT_OPTIONS, type WorkflowPluginOptions } from "../src/options.ts"
import { compileWorkflowScript } from "../src/script.ts"

export class FakeRunStore implements RunStore {
  readonly data = new Map<string, unknown>()

  async get(key: string): Promise<unknown | undefined> {
    const value = this.data.get(key)
    return value === undefined ? undefined : structuredClone(value)
  }

  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, structuredClone(value))
  }

  async remove(key: string): Promise<void> {
    this.data.delete(key)
  }

  async scan(options: { prefix: string }): Promise<{ entries: ReadonlyArray<{ key: string; value: unknown }> }> {
    return {
      entries: [...this.data.entries()]
        .filter(([key]) => key.startsWith(options.prefix))
        .map(([key, value]) => ({ key, value: structuredClone(value) })),
    }
  }
}

export type FakeHandler = (request: AgentRunRequest, index: number) => Promise<AgentRunResult> | AgentRunResult

export class FakeGateway implements AgentGateway {
  requests: AgentRunRequest[] = []
  cancelled: string[] = []
  active = 0
  maxActive = 0
  handler: FakeHandler

  constructor(handler: FakeHandler = defaultHandler) {
    this.handler = handler
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    const index = this.requests.length
    this.requests.push(request)
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    const onAbort = () => {
      this.cancelled.push(request.label)
    }
    request.signal.addEventListener("abort", onAbort, { once: true })
    try {
      return await this.handler(request, index)
    } finally {
      request.signal.removeEventListener("abort", onAbort)
      this.active -= 1
    }
  }

  async cancel(sessionID: string): Promise<void> {
    this.cancelled.push(sessionID)
  }
}

export const defaultHandler: FakeHandler = (request, index) => {
  if (request.schema) {
    // Provide a minimal value matching common test schemas when the test does not supply a handler.
    return {
      childSessionID: `ses_child_${index + 1}`,
      text: `structured result ${request.label}`,
      value: { summary: `summary for ${request.label}`, ok: true },
      attempts: 1,
    }
  }
  return { childSessionID: `ses_child_${index + 1}`, text: `result for ${request.label}`, attempts: 1 }
}

export interface TestContext {
  runtime: WorkflowRuntime
  gateway: FakeGateway
  store: FakeRunStore
  memory: WorkflowMemoryStore
  memoryDir: string
  options: WorkflowPluginOptions
  notifications: string[]
  changes: Array<{ kind: string; runID: string }>
  cleanup: () => Promise<void>
}

export async function createTestContext(
  input: {
    gateway?: FakeGateway
    options?: Partial<WorkflowPluginOptions>
    store?: FakeRunStore
    memoryDir?: string
    runtimeDeps?: Partial<RuntimeDeps>
  } = {},
): Promise<TestContext> {
  const memoryDir = input.memoryDir ?? (await mkdtemp(path.join(os.tmpdir(), "wf-memory-")))
  const options: WorkflowPluginOptions = { ...DEFAULT_OPTIONS, autoReflect: false, ...input.options }
  const gateway = input.gateway ?? new FakeGateway()
  const store = input.store ?? new FakeRunStore()
  const memory = new WorkflowMemoryStore({ dir: memoryDir, maxLessons: options.maxLessons })
  let tick = 1_700_000_000_000
  let idCounter = 0
  const notifications: string[] = []
  const changes: Array<{ kind: string; runID: string }> = []
  const runtime = new WorkflowRuntime({
    gateway,
    store,
    memory,
    options,
    now: () => (tick += 100),
    generateId: (prefix) => `${prefix}_${++idCounter}`,
    onChanged: (run, kind) => {
      changes.push({ kind, runID: run.id })
    },
    onNotify: (run) => {
      notifications.push(run.id)
    },
    ...input.runtimeDeps,
  })
  return {
    runtime,
    gateway,
    store,
    memory,
    memoryDir,
    options,
    notifications,
    changes,
    cleanup: async () => {
      await runtime.stop().catch(() => {})
      await memory.flush().catch(() => {})
      if (!input.memoryDir) await rm(memoryDir, { recursive: true, force: true })
    },
  }
}

export async function startScript(
  context: TestContext,
  source: string,
  input: { args?: unknown; sessionID?: string; directory?: string; agent?: string; model?: string } = {},
) {
  const compiled = compileWorkflowScript(source, { defaultMaxLessons: context.options.maxLessons })
  return context.runtime.start({
    script: compiled,
    sessionID: input.sessionID ?? "ses_parent",
    directory: input.directory ?? "/repo",
    ...(input.args === undefined ? {} : { args: input.args as never }),
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    ...(input.model === undefined ? {} : { model: input.model }),
  })
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function workflowWith(meta: string, body: string): string {
  return `export const meta = ${meta}\n${body}`
}
