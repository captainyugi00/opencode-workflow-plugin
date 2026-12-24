import test from "node:test"
import assert from "node:assert/strict"
import { compileWorkflowScript, parseAgentCallOptions, readWorkflowMeta, type WorkflowGlobals } from "../src/script.ts"
import { WorkflowScriptError } from "../src/errors.ts"

function fakeGlobals(overrides: Partial<WorkflowGlobals> = {}): WorkflowGlobals {
  return {
    agent: async (prompt) => `echo:${prompt}`,
    parallel: (async (tasks: unknown) => tasks) as WorkflowGlobals["parallel"],
    pipeline: (async (items: unknown) => items) as WorkflowGlobals["pipeline"],
    section: (title) => ({ index: 0, title, iteration: 1 }),
    phase: (title) => ({ index: 0, title, iteration: 1 }),
    log: () => {},
    args: { hello: "world" },
    knowledge: {
      remember: () => {},
      recall: () => undefined,
      keys: () => [],
      entries: () => [],
    },
    memory: {
      get: async () => undefined,
      set: async () => {},
      delete: async () => false,
      keys: async () => [],
      all: async () => ({}),
      learn: async () => {},
      lessons: async () => [],
    },
    meta: { name: "probe", description: "Probe" },
    limits: { maxConcurrentAgents: 2, maxAgents: 5 },
    console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  }
}

test("compileWorkflowScript normalizes meta, supports phases alias and preserves line numbers", async () => {
  const source = `// leading comment
/* block */
export const meta = {
  name: 'audit-routes', // trailing comment
  description: "Audit routes",
  phases: ["Discover", { title: "Verify", description: "check" }, "Discover"],
  tags: ["security", "security"],
  version: "1.2.0",
  learning: { reflect: false, maxLessons: 12 },
  limits: { maxConcurrentAgents: 4, maxAgents: 30 },
  defaultAgent: "explore",
  defaultModel: "acme/reasoner#high",
  extra: { nested: true },
};
const first = await agent("hello " + args.hello)
return { first, limit: limits.maxAgents, metaName: meta.name }
`
  const compiled = compileWorkflowScript(source, { defaultMaxLessons: 30, filename: "audit.js" })
  assert.equal(compiled.meta.name, "audit-routes")
  assert.equal(compiled.meta.description, "Audit routes")
  assert.deepEqual(compiled.meta.sections, ["Discover", "Verify"])
  assert.deepEqual(compiled.meta.tags, ["security"])
  assert.equal(compiled.meta.version, "1.2.0")
  assert.deepEqual(compiled.meta.learning, { enabled: true, reflect: false, maxLessons: 12 })
  assert.deepEqual(compiled.meta.limits, { maxConcurrentAgents: 4, maxAgents: 30 })
  assert.equal(compiled.meta.defaultAgent, "explore")
  assert.equal(compiled.meta.defaultModel, "acme/reasoner#high")
  assert.deepEqual(compiled.meta.raw.extra, { nested: true })
  assert.equal(compiled.body.split("\n").length, source.replace(/\r\n?/g, "\n").split("\n").length)
  assert.match(compiled.scriptHash, /^[0-9a-f]{64}$/)

  const result = await compiled.invoke(
    fakeGlobals({ meta: { name: compiled.meta.name, description: compiled.meta.description } }),
  )
  assert.deepEqual(result, { first: "echo:hello world", limit: 5, metaName: "audit-routes" })
})

test("readWorkflowMeta parses without executing the body or meta expressions", () => {
  ;(globalThis as Record<string, unknown>).__workflow_evil = undefined
  const source = `export const meta = { name: "safe", description: "Safe" }
throw new Error("body must not run")
`
  const meta = readWorkflowMeta(source)
  assert.equal(meta.name, "safe")

  const evil = `export const meta = { name: (globalThis.__workflow_evil = 1, "evil"), description: "evil" }`
  assert.throws(() => readWorkflowMeta(evil), WorkflowScriptError)
  assert.equal((globalThis as Record<string, unknown>).__workflow_evil, undefined)
})

test("meta validation reports clear errors", () => {
  const cases: Array<[string, RegExp]> = [
    ["", /empty/i],
    ['const x = 1\nexport const meta = { name: "a", description: "b" }', /must begin with/],
    ['export const meta = { name: "", description: "b" }', /meta\.name/],
    ['export const meta = { name: "Bad Name", description: "b" }', /lowercase slug/],
    ['export const meta = { name: "a" }', /meta\.description/],
    ['export const meta = { name: "a", description: "b", sections: "nope" }', /meta\.sections/],
    ['export const meta = { name: "a", description: "b", sections: [""] }', /meta\.sections/],
    ['export const meta = { name: "a", description: "b", learning: "yes" }', /meta\.learning/],
    ['export const meta = { name: "a", description: "b", limits: { maxAgents: 0 } }', /maxAgents/],
    ['export const meta = { name: "a", description: "b", tags: [1] }', /meta\.tags/],
    ['export const meta = { name: `t${1}`, description: "b" }', /plain literal|interpolation/i],
    ['export const meta = { name: "a", description: "b" }.name', /failed to compile|unexpected/i],
  ]
  for (const [source, pattern] of cases) {
    assert.throws(() => compileWorkflowScript(source), (error: unknown) => {
      assert.ok(error instanceof WorkflowScriptError, `expected WorkflowScriptError for ${source}`)
      assert.match(error.message, pattern)
      return true
    })
  }
})

test("module syntax is rejected outside strings and comments", () => {
  const bad = [
    'export const meta = { name: "a", description: "b" }\nimport fs from "node:fs"',
    'export const meta = { name: "a", description: "b" }\nconst fs = await import("node:fs")',
    'export const meta = { name: "a", description: "b" }\nexport const other = 1',
    'export const meta = { name: "a", description: "b" }\nconst m = import.meta',
  ]
  for (const source of bad) {
    assert.throws(() => compileWorkflowScript(source), /import|export/i)
  }
  const good = `export const meta = { name: "a", description: "b" }
// import fs from "node:fs" is only a comment
const prompt = 'Do not import("x") in this task; export nothing'
const other = \`template with import fs and export words\`
return { prompt, other }
`
  assert.doesNotThrow(() => compileWorkflowScript(good))
})

test("host globals are shadowed with undefined inside scripts", async () => {
  const source = `export const meta = { name: "sandbox", description: "Sandbox" }
return {
  process: typeof process,
  require: typeof require,
  module: typeof module,
  exports: typeof exports,
  globalThis: typeof globalThis,
  global: typeof global,
  fetch: typeof fetch,
  setTimeout: typeof setTimeout,
  setInterval: typeof setInterval,
  queueMicrotask: typeof queueMicrotask,
  Buffer: typeof Buffer,
  Bun: typeof Bun,
  Deno: typeof Deno,
  dirname: typeof __dirname,
}
`
  const compiled = compileWorkflowScript(source)
  const result = (await compiled.invoke(fakeGlobals())) as Record<string, string>
  assert.ok(Object.values(result).every((value) => value === "undefined"), JSON.stringify(result))
})

test("script syntax errors are reported before running", () => {
  assert.throws(
    () => compileWorkflowScript('export const meta = { name: "a", description: "b" }\nconst x = {'),
    /failed to compile/i,
  )
})

test("parseAgentCallOptions validates options strictly", () => {
  assert.deepEqual(parseAgentCallOptions(undefined), { knowledge: true })
  const parsed = parseAgentCallOptions({
    label: " audit ",
    phase: "Verify",
    schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
    agent: "explore",
    model: "acme/model#high",
    retries: 2,
    timeoutMs: 5000,
    knowledge: false,
  })
  assert.equal(parsed.label, "audit")
  assert.equal(parsed.section, "Verify")
  assert.equal(parsed.agent, "explore")
  assert.equal(parsed.knowledge, false)
  assert.equal(parsed.retries, 2)

  assert.throws(() => parseAgentCallOptions({ unknown: true }), /unknown option "unknown"/)
  assert.throws(() => parseAgentCallOptions({ section: "A", phase: "B" }), /both `section` and `phase`/)
  assert.throws(() => parseAgentCallOptions({ label: "" }), /`label`/)
  assert.throws(() => parseAgentCallOptions({ retries: 9 }), /between 0 and 3/)
  assert.throws(() => parseAgentCallOptions({ timeoutMs: 10 }), />= 1000/)
  assert.throws(() => parseAgentCallOptions({ knowledge: "yes" }), /boolean/)
  assert.throws(() => parseAgentCallOptions({ schema: "nope" }), /JSON Schema/)
  assert.throws(
    () =>
      parseAgentCallOptions({
        schema: {
          type: "object",
          properties: { summary: { type: "string" } },
          required: ["missing"],
          additionalProperties: false,
        },
      }),
    /required property "missing" is forbidden/,
  )
})
