import type { NormalizedWorkflowMeta } from "./types.ts"
import type { JsonObject, JsonValue } from "./types.ts"
import { WorkflowScriptError, errorMessage } from "./errors.ts"
import { isPlainObject, sha256, toJsonValue } from "./json.ts"
import type { JsonSchema } from "./schema.ts"
import { assertValidSchemaDefinition, describeSchema } from "./schema.ts"

/**
 * Workflow scripts are plain JavaScript with top-level await, modelled after
 * Claude Code dynamic workflows:
 *
 * ```js
 * export const meta = {
 *   name: "audit-routes",
 *   description: "Audit every route handler for missing auth checks",
 *   sections: ["Audit", "Verify"],
 * }
 *
 * const found = await agent("List every .ts file under src/routes/.", {
 *   label: "discover",
 *   schema: { type: "object", required: ["files"], properties: { files: { type: "array", items: { type: "string" } } } },
 * })
 *
 * const audits = await parallel(found.files, (file) =>
 *   agent(`Audit ${file} for missing authentication checks.`, { label: file }),
 * )
 * return audits.filter(Boolean)
 * ```
 *
 * The script body never touches the filesystem, shell or network directly;
 * agents do that. The source is checked for module syntax and compiled with
 * `new AsyncFunction` so no imports can slip in. Host globals like `process`
 * and `fetch` are shadowed with `undefined` inside the script.
 */

export interface WorkflowGlobals {
  readonly agent: (prompt: string, options?: AgentCallOptions) => Promise<unknown>
  readonly parallel: ParallelFn
  readonly pipeline: PipelineFn
  readonly section: (title: string, options?: SectionOptions) => SectionHandle
  readonly phase: (title: string, options?: SectionOptions) => SectionHandle
  readonly log: (...args: unknown[]) => void
  readonly args: JsonValue | undefined
  readonly knowledge: KnowledgeApi
  readonly memory: MemoryApi
  readonly meta: Readonly<Record<string, unknown>>
  readonly limits: Readonly<{ maxConcurrentAgents: number; maxAgents: number }>
  readonly console: { log: (...args: unknown[]) => void; info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void }
}

export interface CompiledWorkflow {
  readonly source: string
  readonly body: string
  readonly meta: NormalizedWorkflowMeta
  readonly scriptHash: string
  readonly filename?: string
  invoke(globals: WorkflowGlobals): Promise<unknown>
}

export interface SectionOptions {
  /** Start a new occurrence of a section even if this title is already active. */
  readonly new?: boolean
}

export interface SectionHandle {
  readonly index: number
  readonly title: string
  readonly iteration: number
}

export interface AgentCallOptions {
  /** Short label shown in the Workflows view and used as the knowledge key. */
  readonly label?: string
  /** Section (phase) to run this agent in. Defaults to the current section. */
  readonly section?: string
  /** Claude-compatible alias for `section`. */
  readonly phase?: string
  /** JSON Schema for a structured result. The agent returns it through `workflow_result`. */
  readonly schema?: JsonSchema
  /** OpenCode subagent id. Defaults to `workflow-worker`. */
  readonly agent?: string
  /** Model override in `providerID/modelID[#variant]` form. */
  readonly model?: string
  /** Extra structured-output / error attempts after the first (0-3). */
  readonly retries?: number
  /** Per-agent timeout in milliseconds. */
  readonly timeoutMs?: number
  /** Set false to omit the shared-knowledge brief from this agent's prompt. */
  readonly knowledge?: boolean
}

export interface KnowledgeApi {
  /** Store a value that later agents see in their shared-knowledge brief. */
  remember(key: string, value: unknown, options?: { section?: string; durable?: boolean }): void
  /** Read a value remembered in this run (notes or a named agent result). */
  recall<T = JsonValue>(key: string): T | undefined
  /** Every remembered key in this run. */
  keys(): string[]
  /** Snapshot of entries recorded so far; agent outputs are appended automatically. */
  entries(): ReadonlyArray<{ key?: string; kind: string; section?: string; label?: string; summary: string }>
}

export interface MemoryApi {
  get<T = JsonValue>(key: string, fallback?: T): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  keys(): Promise<string[]>
  all(): Promise<Record<string, JsonValue>>
  /** Add a durable lesson learned by this run (deduplicated, bounded). */
  learn(lesson: string, tags?: string[]): Promise<void>
  lessons(): Promise<string[]>
}

export type ParallelFn = {
  <T, R>(items: readonly T[], mapper: (item: T, index: number) => Promise<R> | R): Promise<Array<R | null>>
  <R>(tasks: ReadonlyArray<(() => Promise<R> | R) | Promise<R> | R>): Promise<Array<R | null>>
}

export type PipelineFn = {
  <T, R1>(items: readonly T[], stage1: (item: T, index: number) => Promise<R1> | R1): Promise<Array<R1 | null>>
  <T, R1, R2>(
    items: readonly T[],
    stage1: (item: T, index: number) => Promise<R1> | R1,
    stage2: (value: R1, item: T, index: number) => Promise<R2> | R2,
  ): Promise<Array<R2 | null>>
  <T>(
    items: readonly T[],
    ...stages: Array<(value: any, item: T, index: number) => unknown>
  ): Promise<Array<unknown | null>>
}

const MAX_PARALLEL_ITEMS = 4096
const BLOCKED_GLOBALS = [
  "process",
  "require",
  "module",
  "exports",
  "globalThis",
  "global",
  "fetch",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "queueMicrotask",
  "Buffer",
  "Bun",
  "Deno",
  "__dirname",
  "__filename",
  "window",
  "self",
  "XMLHttpRequest",
  "WebSocket",
] as const

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>

// ---------------------------------------------------------------------------
// Source scanning helpers (strings/comments aware)
// ---------------------------------------------------------------------------

function skipTrivia(source: string, start: number): number {
  let index = start
  while (index < source.length) {
    const char = source[index]
    if (char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f" || char === "\v") {
      index += 1
      continue
    }
    if (char === "/" && source[index + 1] === "/") {
      index += 2
      while (index < source.length && source[index] !== "\n") index += 1
      continue
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2)
      if (end === -1) throw new WorkflowScriptError("Unterminated block comment in workflow script")
      index = end + 2
      continue
    }
    break
  }
  return index
}

function skipString(source: string, start: number): number {
  const quote = source[start]
  let index = start + 1
  while (index < source.length) {
    const char = source[index]
    if (char === "\\") {
      index += 2
      continue
    }
    if (quote === "`" && char === "$" && source[index + 1] === "{") {
      index = skipBalanced(source, index + 1)
      continue
    }
    if (char === quote) return index + 1
    index += 1
  }
  throw new WorkflowScriptError("Unterminated string literal in workflow script")
}

/** Given index at an opening bracket, return the index just past its matching closing bracket. */
function skipBalanced(source: string, start: number): number {
  const stack: string[] = []
  let index = start
  while (index < source.length) {
    const char = source[index]
    if (char === "'" || char === '"' || char === "`") {
      index = skipString(source, index)
      continue
    }
    if (char === "/" && source[index + 1] === "/") {
      index += 2
      while (index < source.length && source[index] !== "\n") index += 1
      continue
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2)
      if (end === -1) throw new WorkflowScriptError("Unterminated block comment in workflow script")
      index = end + 2
      continue
    }
    if (char === "{" || char === "[" || char === "(") {
      stack.push(char)
      index += 1
      continue
    }
    if (char === "}" || char === "]" || char === ")") {
      const expected = char === "}" ? "{" : char === "]" ? "[" : "("
      if (stack.pop() !== expected) throw new WorkflowScriptError(`Unbalanced '${char}' in workflow script`)
      index += 1
      if (stack.length === 0) return index
      continue
    }
    index += 1
  }
  throw new WorkflowScriptError("Unterminated bracket expression in workflow script")
}

/**
 * Replace comments and string/template contents with spaces, keeping newlines.
 * The result can be scanned with regular expressions without matching text
 * inside prompts or comments.
 */
function maskStringsAndComments(source: string): string {
  const chars = source.split("")
  const maskRange = (from: number, to: number) => {
    for (let index = from; index < to; index += 1) {
      if (chars[index] !== "\n" && chars[index] !== "\r") chars[index] = " "
    }
  }
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (char === "'" || char === '"' || char === "`") {
      const end = skipString(source, index)
      maskRange(index, end)
      index = end
      continue
    }
    if (char === "/" && source[index + 1] === "/") {
      const start = index
      index += 2
      while (index < source.length && source[index] !== "\n") index += 1
      maskRange(start, index)
      continue
    }
    if (char === "/" && source[index + 1] === "*") {
      const start = index
      const end = source.indexOf("*/", index + 2)
      if (end === -1) throw new WorkflowScriptError("Unterminated block comment in workflow script")
      index = end + 2
      maskRange(start, index)
      continue
    }
    index += 1
  }
  return chars.join("")
}

// ---------------------------------------------------------------------------
// Safe meta object literal parser
// ---------------------------------------------------------------------------

class MetaLiteralParser {
  private index = 0
  private readonly source: string

  constructor(source: string) {
    this.source = source
  }

  parse(): JsonValue {
    this.skip()
    const value = this.parseValue("$")
    this.skip()
    if (this.index < this.source.length) this.fail("Unexpected trailing content")
    return value
  }

  private fail(message: string): never {
    const consumed = this.source.slice(0, this.index)
    const line = consumed.split("\n").length
    const column = this.index - consumed.lastIndexOf("\n")
    throw new WorkflowScriptError(`meta must be a plain literal: ${message} (line ${line}, column ${column})`)
  }

  private skip(): void {
    while (this.index < this.source.length) {
      const char = this.source[this.index]
      if (char === " " || char === "\t" || char === "\n" || char === "\r") {
        this.index += 1
        continue
      }
      if (char === "/" && this.source[this.index + 1] === "/") {
        this.index += 2
        while (this.index < this.source.length && this.source[this.index] !== "\n") this.index += 1
        continue
      }
      if (char === "/" && this.source[this.index + 1] === "*") {
        const end = this.source.indexOf("*/", this.index + 2)
        if (end === -1) this.fail("Unterminated comment")
        this.index = end + 2
        continue
      }
      break
    }
  }

  private parseValue(path: string): JsonValue {
    this.skip()
    const char = this.source[this.index]
    if (char === "{") return this.parseObject(path)
    if (char === "[") return this.parseArray(path)
    if (char === '"' || char === "'" || char === "`") return this.parseString()
    if (char === "-" || (char !== undefined && char >= "0" && char <= "9")) return this.parseNumber()
    if (this.consumeKeyword("true")) return true
    if (this.consumeKeyword("false")) return false
    if (this.consumeKeyword("null")) return null
    this.fail(`unsupported value in meta at ${path}; use strings, numbers, booleans, null, arrays or plain objects only`)
  }

  private consumeKeyword(keyword: string): boolean {
    if (!this.source.startsWith(keyword, this.index)) return false
    const next = this.source[this.index + keyword.length]
    if (next !== undefined && /[A-Za-z0-9_$]/.test(next)) return false
    this.index += keyword.length
    return true
  }

  private parseObject(path: string): JsonObject {
    this.index += 1 // {
    const output: JsonObject = {}
    this.skip()
    if (this.source[this.index] === "}") {
      this.index += 1
      return output
    }
    while (this.index < this.source.length) {
      this.skip()
      const char = this.source[this.index]
      let key: string
      if (char === '"' || char === "'") {
        key = this.parseString()
      } else if (char === "`") {
        this.fail("template literal keys are not allowed in meta")
      } else {
        const match = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(this.source.slice(this.index))
        if (!match) this.fail("expected a property name in meta object")
        key = match[0]
        this.index += key.length
      }
      this.skip()
      if (this.source[this.index] !== ":") this.fail(`expected ':' after property "${key}"`)
      this.index += 1
      output[key] = this.parseValue(`${path}.${key}`)
      this.skip()
      const separator = this.source[this.index]
      if (separator === ",") {
        this.index += 1
        this.skip()
        if (this.source[this.index] === "}") {
          this.index += 1
          return output
        }
        continue
      }
      if (separator === "}") {
        this.index += 1
        return output
      }
      this.fail(`expected ',' or '}' after property "${key}"`)
    }
    this.fail("unterminated object in meta")
  }

  private parseArray(path: string): JsonValue[] {
    this.index += 1 // [
    const output: JsonValue[] = []
    this.skip()
    if (this.source[this.index] === "]") {
      this.index += 1
      return output
    }
    while (this.index < this.source.length) {
      output.push(this.parseValue(`${path}[${output.length}]`))
      this.skip()
      const separator = this.source[this.index]
      if (separator === ",") {
        this.index += 1
        this.skip()
        if (this.source[this.index] === "]") {
          this.index += 1
          return output
        }
        continue
      }
      if (separator === "]") {
        this.index += 1
        return output
      }
      this.fail("expected ',' or ']' in meta array")
    }
    this.fail("unterminated array in meta")
  }

  private parseString(): string {
    const quote = this.source[this.index]
    if (quote === "`" && this.hasInterpolation()) this.fail("template interpolation is not allowed in meta")
    this.index += 1
    let output = ""
    while (this.index < this.source.length) {
      const char = this.source[this.index]
      if (char === "\\") {
        const escape = this.source[this.index + 1]
        if (escape === undefined) this.fail("unterminated escape")
        const simple: Record<string, string> = {
          n: "\n",
          r: "\r",
          t: "\t",
          b: "\b",
          f: "\f",
          v: "\v",
          "0": "\0",
          "\\": "\\",
          "'": "'",
          '"': '"',
          "`": "`",
        }
        if (escape in simple) {
          output += simple[escape]
          this.index += 2
          continue
        }
        if (escape === "u") {
          const hex = this.source.slice(this.index + 2, this.index + 6)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail("invalid unicode escape")
          output += String.fromCharCode(parseInt(hex, 16))
          this.index += 6
          continue
        }
        if (escape === "x") {
          const hex = this.source.slice(this.index + 2, this.index + 4)
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) this.fail("invalid hex escape")
          output += String.fromCharCode(parseInt(hex, 16))
          this.index += 4
          continue
        }
        if (escape === "\n") {
          this.index += 2
          continue
        }
        this.fail(`unsupported escape \\${escape} in meta string`)
      }
      if (char === quote) {
        this.index += 1
        return output
      }
      if (char === "\n" && quote !== "`") this.fail("unterminated string in meta")
      output += char
      this.index += 1
    }
    this.fail("unterminated string in meta")
  }

  private hasInterpolation(): boolean {
    let index = this.index + 1
    while (index < this.source.length) {
      const char = this.source[index]
      if (char === "\\") {
        index += 2
        continue
      }
      if (char === "`") return false
      if (char === "$" && this.source[index + 1] === "{") return true
      index += 1
    }
    return false
  }

  private parseNumber(): number {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.source.slice(this.index))
    if (!match) this.fail("invalid number in meta")
    this.index += match[0].length
    const value = Number(match[0])
    if (!Number.isFinite(value)) this.fail("non-finite number in meta")
    return value
  }
}

// ---------------------------------------------------------------------------
// Meta extraction + normalization
// ---------------------------------------------------------------------------

interface ExtractedMeta {
  literal: string
  /** Index just past the meta statement (including an optional semicolon). */
  end: number
}

function extractMeta(source: string): ExtractedMeta {
  const start = skipTrivia(source, 0)
  const rest = source.slice(start)
  const head = /^export\s+const\s+meta\s*=\s*/.exec(rest)
  if (!head) {
    throw new WorkflowScriptError(
      'A workflow script must begin with `export const meta = { name, description, ... }` before any other statement.',
    )
  }
  const braceStart = start + head[0].length
  if (source[braceStart] !== "{") {
    throw new WorkflowScriptError("meta must be a plain object literal starting with `{`.")
  }
  let metaEnd: number
  try {
    metaEnd = skipBalanced(source, braceStart)
  } catch (error) {
    throw new WorkflowScriptError(`Invalid meta literal: ${errorMessage(error)}`)
  }
  const literal = source.slice(braceStart, metaEnd)
  let end = metaEnd
  const after = skipTrivia(source, metaEnd)
  if (source[after] === ";") end = after + 1
  return { literal, end }
}

function maskRangePreservingNewlines(text: string): string {
  return text.replace(/[^\n\r]/g, " ")
}

function normalizeMeta(raw: JsonValue, defaultMaxLessons: number): NormalizedWorkflowMeta {
  if (!isPlainObject(raw)) throw new WorkflowScriptError("meta must be a plain object literal.")
  const name = raw.name
  if (typeof name !== "string" || name.trim() === "") {
    throw new WorkflowScriptError("meta.name must be a non-empty string.")
  }
  const normalizedName = name.trim()
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(normalizedName)) {
    throw new WorkflowScriptError(
      `meta.name "${normalizedName}" must be a lowercase slug: letters, digits, '.', '_' or '-', starting with a letter or digit, at most 64 characters.`,
    )
  }
  const description = raw.description
  if (typeof description !== "string" || description.trim() === "") {
    throw new WorkflowScriptError("meta.description must be a non-empty string.")
  }

  const sections: string[] = []
  const rawSections = raw.sections ?? raw.phases
  if (rawSections !== undefined) {
    if (!Array.isArray(rawSections)) throw new WorkflowScriptError("meta.sections must be an array.")
    for (const entry of rawSections) {
      let title: string | undefined
      if (typeof entry === "string") title = entry
      else if (isPlainObject(entry)) {
        const candidate = entry.title ?? entry.name
        if (typeof candidate === "string") title = candidate
      }
      if (title === undefined || title.trim() === "") {
        throw new WorkflowScriptError(
          "Each meta.sections entry must be a non-empty string or an object with a non-empty `title`.",
        )
      }
      const trimmed = title.trim()
      if (!sections.includes(trimmed)) sections.push(trimmed)
    }
    if (sections.length > 50) throw new WorkflowScriptError("meta.sections supports at most 50 sections.")
  }

  const tags: string[] = []
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || raw.tags.some((tag) => typeof tag !== "string")) {
      throw new WorkflowScriptError("meta.tags must be an array of strings.")
    }
    for (const tag of raw.tags as string[]) {
      const trimmed = tag.trim()
      if (trimmed && !tags.includes(trimmed)) tags.push(trimmed)
    }
  }

  const version = typeof raw.version === "string" ? raw.version : undefined

  let learningEnabled = true
  let reflect = true
  let maxLessons = defaultMaxLessons
  if (raw.learning === false) {
    learningEnabled = false
    reflect = false
  } else if (isPlainObject(raw.learning)) {
    const learning = raw.learning as Record<string, unknown>
    if (typeof learning.enabled === "boolean") learningEnabled = learning.enabled
    if (typeof learning.reflect === "boolean") reflect = learning.reflect
    if (typeof learning.maxLessons === "number" && Number.isFinite(learning.maxLessons)) {
      maxLessons = Math.min(200, Math.max(1, Math.floor(learning.maxLessons)))
    }
  } else if (raw.learning !== undefined && raw.learning !== true) {
    throw new WorkflowScriptError("meta.learning must be a boolean or an object like { enabled, reflect, maxLessons }.")
  }
  if (!learningEnabled) reflect = false

  const limits: NormalizedWorkflowMeta["limits"] = {}
  if (raw.limits !== undefined) {
    if (!isPlainObject(raw.limits)) throw new WorkflowScriptError("meta.limits must be an object.")
    const rawLimits = raw.limits as Record<string, unknown>
    for (const key of ["maxConcurrentAgents", "maxAgents"] as const) {
      const value = rawLimits[key]
      if (value === undefined) continue
      if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
        throw new WorkflowScriptError(`meta.limits.${key} must be a positive number.`)
      }
      limits[key] = Math.floor(value)
    }
  }

  const defaultAgent =
    typeof raw.defaultAgent === "string" && raw.defaultAgent.trim() ? raw.defaultAgent.trim() : undefined
  const defaultModel =
    typeof raw.defaultModel === "string" && raw.defaultModel.trim() ? raw.defaultModel.trim() : undefined

  return {
    name: normalizedName,
    description: description.trim(),
    sections,
    tags,
    ...(version === undefined ? {} : { version }),
    learning: { enabled: learningEnabled, reflect, maxLessons },
    limits,
    ...(defaultAgent === undefined ? {} : { defaultAgent }),
    ...(defaultModel === undefined ? {} : { defaultModel }),
    raw: raw as JsonObject,
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface CompileOptions {
  filename?: string
  maxBytes?: number
  defaultMaxLessons?: number
}

/** Parse a workflow script's `meta` block without executing any script code. */
export function readWorkflowMeta(source: string, options: CompileOptions = {}): NormalizedWorkflowMeta {
  const normalized = normalizeSource(source, options)
  const extracted = extractMeta(normalized)
  const literal = new MetaLiteralParser(extracted.literal).parse()
  return normalizeMeta(literal, options.defaultMaxLessons ?? 30)
}

function normalizeSource(source: string, options: CompileOptions): string {
  if (typeof source !== "string" || source.trim() === "") {
    throw new WorkflowScriptError("Workflow script is empty.")
  }
  const bytes = Buffer.byteLength(source, "utf8")
  if (options.maxBytes !== undefined && bytes > options.maxBytes) {
    throw new WorkflowScriptError(`Workflow script is too large (${bytes} bytes; limit ${options.maxBytes}).`)
  }
  return source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
}

/** Compile and validate a workflow script. Does not execute it. */
export function compileWorkflowScript(source: string, options: CompileOptions = {}): CompiledWorkflow {
  const normalized = normalizeSource(source, options)
  const extracted = extractMeta(normalized)
  const literal = new MetaLiteralParser(extracted.literal).parse()
  const meta = normalizeMeta(literal, options.defaultMaxLessons ?? 30)

  const metaStart = skipTrivia(normalized, 0)
  const body = `${normalized.slice(0, metaStart)}${maskRangePreservingNewlines(normalized.slice(metaStart, extracted.end))}${normalized.slice(extracted.end)}`
  const masked = maskStringsAndComments(body)

  // A bare import/export keyword outside strings/comments is invalid inside an async function body.
  const moduleSyntax = /(^|[^A-Za-z0-9_$.])(import|export)(?![A-Za-z0-9_$])/.exec(masked)
  if (moduleSyntax) {
    const word = moduleSyntax[2]
    throw new WorkflowScriptError(
      word === "import"
        ? "Workflow scripts cannot use import/import(). Put work that needs a library in an agent's task instead."
        : "Workflow scripts may only export the leading `meta` block; remove other export statements.",
    )
  }

  const paramNames = ["agent", "parallel", "pipeline", "section", "phase", "log", "args", "knowledge", "memory", "meta", "limits", "console", ...BLOCKED_GLOBALS]
  let fn: (...values: unknown[]) => Promise<unknown>
  try {
    fn = new AsyncFunction(
      ...paramNames,
      `"use strict";\n${body}\n//# sourceURL=${options.filename ? encodeURI(options.filename) : "workflow-script.js"}`,
    )
  } catch (error) {
    throw new WorkflowScriptError(`Workflow script failed to compile: ${errorMessage(error)}`)
  }

  const scriptHash = sha256(normalized)
  return {
    source: normalized,
    body,
    meta,
    scriptHash,
    filename: options.filename,
    async invoke(globals: WorkflowGlobals): Promise<unknown> {
      const values: unknown[] = [
        globals.agent,
        globals.parallel,
        globals.pipeline,
        globals.section,
        globals.phase,
        globals.log,
        globals.args,
        globals.knowledge,
        globals.memory,
        globals.meta,
        globals.limits,
        globals.console,
        ...BLOCKED_GLOBALS.map(() => undefined),
      ]
      return fn(...values)
    },
  }
}

// ---------------------------------------------------------------------------
// Agent options validation + helpers used by the runtime
// ---------------------------------------------------------------------------

const AGENT_OPTION_KEYS = new Set([
  "label",
  "section",
  "phase",
  "schema",
  "agent",
  "model",
  "retries",
  "timeoutMs",
  "knowledge",
])

export interface NormalizedAgentCall {
  label?: string
  section?: string
  schema?: JsonSchema
  agent?: string
  model?: string
  retries?: number
  timeoutMs?: number
  knowledge: boolean
}

export function parseAgentCallOptions(raw: unknown): NormalizedAgentCall {
  if (raw === undefined || raw === null) return { knowledge: true }
  if (!isPlainObject(raw)) {
    throw new WorkflowScriptError("agent(prompt, options): options must be an object.")
  }
  for (const key of Object.keys(raw)) {
    if (!AGENT_OPTION_KEYS.has(key)) {
      throw new WorkflowScriptError(
        `agent() received unknown option "${key}". Supported options: ${[...AGENT_OPTION_KEYS].join(", ")}.`,
      )
    }
  }
  if (raw.section !== undefined && raw.phase !== undefined && raw.section !== raw.phase) {
    throw new WorkflowScriptError("agent() received both `section` and `phase` with different values.")
  }
  const sectionValue = raw.section ?? raw.phase
  if (sectionValue !== undefined && (typeof sectionValue !== "string" || sectionValue.trim() === "")) {
    throw new WorkflowScriptError("agent() option `section` must be a non-empty string.")
  }
  if (raw.label !== undefined && (typeof raw.label !== "string" || raw.label.trim() === "")) {
    throw new WorkflowScriptError("agent() option `label` must be a non-empty string.")
  }
  if (raw.agent !== undefined && (typeof raw.agent !== "string" || raw.agent.trim() === "")) {
    throw new WorkflowScriptError("agent() option `agent` must be a non-empty string.")
  }
  if (raw.model !== undefined && (typeof raw.model !== "string" || raw.model.trim() === "")) {
    throw new WorkflowScriptError("agent() option `model` must be a string like 'provider/model#variant'.")
  }
  if (raw.retries !== undefined) {
    if (typeof raw.retries !== "number" || !Number.isFinite(raw.retries) || raw.retries < 0 || raw.retries > 3) {
      throw new WorkflowScriptError("agent() option `retries` must be a number between 0 and 3.")
    }
  }
  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs < 1000) {
      throw new WorkflowScriptError("agent() option `timeoutMs` must be a number of milliseconds >= 1000.")
    }
  }
  if (raw.knowledge !== undefined && typeof raw.knowledge !== "boolean") {
    throw new WorkflowScriptError("agent() option `knowledge` must be a boolean.")
  }
  if (raw.schema !== undefined) {
    assertValidSchemaDefinition(raw.schema)
    // Validate with our own validator so unsupported schema objects fail before spawning an agent.
    const schemaText = JSON.stringify(raw.schema)
    if (schemaText.length > 64_000) throw new WorkflowScriptError("agent() schema is too large (limit 64000 characters).")
  }
  return {
    label: typeof raw.label === "string" ? raw.label.trim() : undefined,
    section: typeof sectionValue === "string" ? sectionValue.trim() : undefined,
    schema: raw.schema as JsonSchema | undefined,
    agent: typeof raw.agent === "string" ? raw.agent.trim() : undefined,
    model: typeof raw.model === "string" ? raw.model.trim() : undefined,
    retries: typeof raw.retries === "number" ? Math.floor(raw.retries) : undefined,
    timeoutMs: typeof raw.timeoutMs === "number" ? Math.floor(raw.timeoutMs) : undefined,
    knowledge: raw.knowledge !== false,
  }
}

export function agentOutputSchemaHint(schema: JsonSchema): string {
  return [
    "When you are done, call the `workflow_result` tool once with your result under the `result` key.",
    "Its input must match this JSON Schema:",
    describeSchema(schema),
    "Do not put the result only in a text reply. If the tool reports validation errors, fix the result and call it again.",
  ].join("\n")
}

export function ensureJsonSerializableResult(value: unknown): JsonValue {
  try {
    return toJsonValue(value)
  } catch (error) {
    throw new WorkflowScriptError(`Workflow result must be JSON-serializable: ${errorMessage(error)}`)
  }
}

export { MAX_PARALLEL_ITEMS }
