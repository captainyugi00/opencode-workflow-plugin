import { isPlainObject } from "./json.ts"

/**
 * A small, dependency-free JSON Schema validator.
 *
 * Workflow agents return structured results through the `workflow_result` tool
 * and workflow authors describe those results with JSON Schema. The plugin
 * runtime must not depend on third-party packages (OpenCode only provides
 * `effect` and `@opencode/plugin` to plugins), so this module implements the
 * commonly used subset of JSON Schema draft 2020-12:
 *
 * - `type` (including arrays of types), `enum`, `const`
 * - object: `properties`, `required`, `additionalProperties`, `minProperties`, `maxProperties`
 * - array: `items`, `prefixItems`, `minItems`, `maxItems`, `uniqueItems`
 * - string: `minLength`, `maxLength`, `pattern`
 * - number: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`
 * - combinators: `allOf`, `anyOf`, `oneOf`, `not`
 * - local references: `$ref` to `#/$defs/...` or `#/definitions/...`
 *
 * Unknown keywords are ignored, matching JSON Schema semantics.
 */

export type JsonSchema = Record<string, unknown>

export interface ValidationResult {
  valid: boolean
  errors: string[]
}

type Path = string

function typeOfValue(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number"
  return typeof value
}

function matchesType(value: unknown, type: string): boolean {
  const actual = typeOfValue(value)
  if (type === "number") return actual === "number" || actual === "integer"
  return actual === type
}

function resolveRef(root: JsonSchema, ref: string): JsonSchema | undefined {
  if (!ref.startsWith("#/")) return undefined
  let current: unknown = root
  for (const part of ref.slice(2).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~")
    if (!isPlainObject(current) || !(key in current)) return undefined
    current = current[key]
  }
  return isPlainObject(current) ? current : undefined
}

interface Context {
  root: JsonSchema
  errors: string[]
  depth: number
}

function fail(ctx: Context, path: Path, message: string): void {
  ctx.errors.push(`${path}: ${message}`)
}

function validateInner(schema: unknown, value: unknown, path: Path, ctx: Context): void {
  if (schema === true || schema === undefined) return
  if (schema === false) {
    fail(ctx, path, "is not allowed")
    return
  }
  if (!isPlainObject(schema)) return
  if (ctx.depth > 64) {
    fail(ctx, path, "schema nesting is too deep")
    return
  }
  ctx.depth += 1
  try {
    const ref = schema.$ref
    if (typeof ref === "string") {
      const target = resolveRef(ctx.root, ref)
      if (target) {
        validateInner(target, value, path, ctx)
      } else {
        fail(ctx, path, `references unknown schema ${ref}`)
      }
      return
    }

    if ("const" in schema && !deepEqual(schema.const, value)) {
      fail(ctx, path, `must equal ${JSON.stringify(schema.const)}`)
    }

    if (Array.isArray(schema.enum)) {
      if (!schema.enum.some((entry) => deepEqual(entry, value))) {
        fail(ctx, path, `must be one of ${schema.enum.map((entry) => JSON.stringify(entry)).join(", ")}`)
      }
    }

    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type]
      if (types.every((entry) => typeof entry === "string") && types.length > 0) {
        if (!(types as string[]).some((type) => matchesType(value, type))) {
          fail(ctx, path, `must be ${types.join(" or ")} (received ${typeOfValue(value)})`)
          return
        }
      }
    }

    if (typeof value === "object" && value !== null) {
      validateObject(schema, value, path, ctx)
    }
    if (Array.isArray(value)) {
      validateArray(schema, value, path, ctx)
    }
    if (typeof value === "string") {
      validateString(schema, value, path, ctx)
    }
    if (typeof value === "number") {
      validateNumber(schema, value, path, ctx)
    }
    validateCombinators(schema, value, path, ctx)
  } finally {
    ctx.depth -= 1
  }
}

function validateObject(schema: JsonSchema, value: object, path: Path, ctx: Context): void {
  if (Array.isArray(value)) return
  const object = value as Record<string, unknown>
  const keys = Object.keys(object)

  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (typeof key === "string" && !(key in object)) {
        fail(ctx, path, `is missing required property "${key}"`)
      }
    }
  }

  if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) {
    fail(ctx, path, `must have at least ${schema.minProperties} properties`)
  }
  if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) {
    fail(ctx, path, `must have at most ${schema.maxProperties} properties`)
  }

  const properties = isPlainObject(schema.properties) ? (schema.properties as Record<string, unknown>) : {}
  for (const [key, propertySchema] of Object.entries(properties)) {
    if (key in object) validateInner(propertySchema, object[key], `${path}.${key}`, ctx)
  }

  const additional = schema.additionalProperties
  if (additional === false) {
    for (const key of keys) {
      if (!(key in properties)) fail(ctx, path, `has unexpected property "${key}"`)
    }
  } else if (isPlainObject(additional)) {
    for (const key of keys) {
      if (!(key in properties)) validateInner(additional, object[key], `${path}.${key}`, ctx)
    }
  }
}

function validateArray(schema: JsonSchema, value: unknown[], path: Path, ctx: Context): void {
  if (typeof schema.minItems === "number" && value.length < schema.minItems) {
    fail(ctx, path, `must contain at least ${schema.minItems} item(s)`)
  }
  if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
    fail(ctx, path, `must contain at most ${schema.maxItems} item(s)`)
  }
  if (schema.uniqueItems === true) {
    for (let index = 0; index < value.length; index += 1) {
      for (let other = index + 1; other < value.length; other += 1) {
        if (deepEqual(value[index], value[other])) {
          fail(ctx, path, "must contain unique items")
          index = value.length
          break
        }
      }
    }
  }

  let start = 0
  if (Array.isArray(schema.prefixItems)) {
    const prefix = schema.prefixItems
    const limit = Math.min(prefix.length, value.length)
    for (let index = 0; index < limit; index += 1) {
      validateInner(prefix[index], value[index], `${path}[${index}]`, ctx)
    }
    start = prefix.length
    if (schema.items === false && value.length > prefix.length) {
      fail(ctx, path, `must contain at most ${prefix.length} item(s)`)
    }
  }

  const items = schema.items
  if (items !== undefined && start < value.length) {
    if (Array.isArray(items)) {
      for (let index = start; index < value.length; index += 1) {
        validateInner(items[index], value[index], `${path}[${index}]`, ctx)
      }
    } else {
      for (let index = start; index < value.length; index += 1) {
        validateInner(items, value[index], `${path}[${index}]`, ctx)
      }
    }
  }
}

function validateString(schema: JsonSchema, value: string, path: Path, ctx: Context): void {
  const length = Array.from(value).length
  if (typeof schema.minLength === "number" && length < schema.minLength) {
    fail(ctx, path, `must be at least ${schema.minLength} character(s)`)
  }
  if (typeof schema.maxLength === "number" && length > schema.maxLength) {
    fail(ctx, path, `must be at most ${schema.maxLength} character(s)`)
  }
  if (typeof schema.pattern === "string") {
    try {
      if (!new RegExp(schema.pattern).test(value)) fail(ctx, path, `must match pattern ${schema.pattern}`)
    } catch {
      // An invalid pattern in the schema is the script author's bug; ignore it during validation.
    }
  }
}

function validateNumber(schema: JsonSchema, value: number, path: Path, ctx: Context): void {
  if (typeof schema.minimum === "number" && value < schema.minimum) fail(ctx, path, `must be >= ${schema.minimum}`)
  if (typeof schema.maximum === "number" && value > schema.maximum) fail(ctx, path, `must be <= ${schema.maximum}`)
  if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
    fail(ctx, path, `must be > ${schema.exclusiveMinimum}`)
  }
  if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
    fail(ctx, path, `must be < ${schema.exclusiveMaximum}`)
  }
  if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
    const quotient = value / schema.multipleOf
    if (Math.abs(quotient - Math.round(quotient)) > 1e-9) fail(ctx, path, `must be a multiple of ${schema.multipleOf}`)
  }
}

function validateCombinators(schema: JsonSchema, value: unknown, path: Path, ctx: Context): void {
  if (Array.isArray(schema.allOf)) {
    for (const entry of schema.allOf) validateInner(entry, value, path, ctx)
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const matches = schema.anyOf.some((entry) => {
      const trial: Context = { root: ctx.root, errors: [], depth: ctx.depth }
      validateInner(entry, value, path, trial)
      return trial.errors.length === 0
    })
    if (!matches) fail(ctx, path, "must match at least one schema in anyOf")
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let count = 0
    for (const entry of schema.oneOf) {
      const trial: Context = { root: ctx.root, errors: [], depth: ctx.depth }
      validateInner(entry, value, path, trial)
      if (trial.errors.length === 0) count += 1
    }
    if (count !== 1) fail(ctx, path, `must match exactly one schema in oneOf (matched ${count})`)
  }
  if (schema.not !== undefined) {
    const trial: Context = { root: ctx.root, errors: [], depth: ctx.depth }
    validateInner(schema.not, value, path, trial)
    if (trial.errors.length === 0) fail(ctx, path, "must not match the schema in not")
  }
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== typeof right || left === null || right === null) return false
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    return left.every((entry, index) => deepEqual(entry, right[index]))
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every((key) => key in right && deepEqual(left[key], right[key]))
  }
  return false
}

export function validateJsonSchema(schema: unknown, value: unknown): ValidationResult {
  if (!isPlainObject(schema)) return { valid: true, errors: [] }
  const ctx: Context = { root: schema, errors: [], depth: 0 }
  validateInner(schema, value, "$", ctx)
  return { valid: ctx.errors.length === 0, errors: ctx.errors }
}

/** A short, friendly summary of a JSON schema, used in prompts and guides. */
export function describeSchema(schema: unknown, maxLength = 6000): string {
  let text: string
  try {
    text = JSON.stringify(schema, null, 2)
  } catch {
    text = String(schema)
  }
  if (text.length <= maxLength) return text
  return `${text.slice(0, maxLength - 1)}…`
}

export function assertValidSchemaDefinition(schema: unknown): asserts schema is JsonSchema {
  if (!isPlainObject(schema)) throw new TypeError("schema must be a JSON Schema object")
  if (typeof schema.type === "string" && schema.type !== "object") {
    // The workflow_result tool wraps the value under a top-level `result` key, so the
    // user-provided schema itself may describe any JSON type; no restriction needed here.
  }
  // Detect the one contradiction the runtime can prove cheaply: a required key that
  // additionalProperties: false rules out. Catching this before spawning is friendlier
  // than failing after the agent finishes.
  validSchemaShape(schema, "$")
}

function validSchemaShape(schema: unknown, path: string): void {
  if (!isPlainObject(schema)) return
  if (
    schema.additionalProperties === false &&
    Array.isArray(schema.required) &&
    isPlainObject(schema.properties)
  ) {
    for (const key of schema.required) {
      if (typeof key === "string" && !(key in schema.properties)) {
        throw new TypeError(`${path}: required property "${key}" is forbidden by additionalProperties: false`)
      }
    }
  }
  if (isPlainObject(schema.properties)) {
    for (const [key, child] of Object.entries(schema.properties)) validSchemaShape(child, `${path}.properties.${key}`)
  }
  if (isPlainObject(schema.items)) validSchemaShape(schema.items, `${path}.items`)
  if (isPlainObject(schema.$defs)) {
    for (const [key, child] of Object.entries(schema.$defs)) validSchemaShape(child, `${path}.$defs.${key}`)
  }
  if (isPlainObject(schema.definitions)) {
    for (const [key, child] of Object.entries(schema.definitions)) {
      validSchemaShape(child, `${path}.definitions.${key}`)
    }
  }
  for (const key of ["allOf", "anyOf", "oneOf"] as const) {
    if (Array.isArray(schema[key])) {
      schema[key].forEach((child, index) => validSchemaShape(child, `${path}.${key}[${index}]`))
    }
  }
}
