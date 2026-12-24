import { createHash } from "node:crypto"
import type { JsonObject, JsonValue } from "./types.ts"

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Deep-copy a value into JSON-compatible data. Values that JSON cannot carry
 * (`bigint`, functions, symbols, cycles, non-finite numbers) throw with the
 * path of the offending value so script errors are actionable.
 */
export function toJsonValue(value: unknown, path = "$"): JsonValue {
  if (value === null) return null
  const kind = typeof value
  if (kind === "string" || kind === "boolean") return value as string | boolean
  if (kind === "number") {
    if (!Number.isFinite(value as number)) throw new TypeError(`${path} is not a finite number`)
    return value as number
  }
  if (kind === "undefined") return null
  if (kind === "bigint") throw new TypeError(`${path} is a BigInt, which is not JSON-serializable`)
  if (kind === "function" || kind === "symbol") throw new TypeError(`${path} is a ${kind}, which is not JSON-serializable`)
  return toJsonInner(value, path, new WeakSet<object>())
}

function toJsonInner(value: unknown, path: string, seen: WeakSet<object>): JsonValue {
  if (value === null) return null
  if (typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${path} is not a finite number`)
    return value
  }
  if (typeof value !== "object") {
    if (typeof value === "undefined") return null
    throw new TypeError(`${path} is not JSON-serializable`)
  }
  if (seen.has(value)) throw new TypeError(`${path} contains a circular reference`)
  seen.add(value)
  try {
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) throw new TypeError(`${path} is an invalid Date`)
      return value.toISOString()
    }
    if (Array.isArray(value)) {
      return value.map((entry, index) => {
        if (entry === undefined) return null
        return toJsonInner(entry, `${path}[${index}]`, seen)
      })
    }
    const record = value as Record<string, unknown>
    const output: JsonObject = {}
    for (const key of Object.keys(record)) {
      const entry = record[key]
      if (entry === undefined) continue
      output[key] = toJsonInner(entry, `${path}.${key}`, seen)
    }
    return output
  } finally {
    seen.delete(value)
  }
}

export function cloneJson<T extends JsonValue>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function truncateText(value: string, max: number): string {
  if (max <= 0) return ""
  const chars = Array.from(value)
  if (chars.length <= max) return value
  if (max <= 1) return chars.slice(0, max).join("")
  return `${chars.slice(0, max - 1).join("")}…`
}

export function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

/** Deterministic JSON stringification: object keys are sorted recursively. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value))
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (isPlainObject(value)) {
    const output: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      const entry = value[key]
      if (entry !== undefined) output[key] = sortValue(entry)
    }
    return output
  }
  return value
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

export function shortHash(value: unknown, length = 12): string {
  return sha256(typeof value === "string" ? value : stableStringify(value)).slice(0, length)
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s"
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  if (minutes < 60) return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rem = minutes % 60
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`
}
