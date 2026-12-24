import test from "node:test"
import assert from "node:assert/strict"
import { assertValidSchemaDefinition, describeSchema, validateJsonSchema } from "../src/schema.ts"

test("validateJsonSchema handles types, required, additionalProperties and nested items", () => {
  const schema = {
    type: "object",
    properties: {
      summary: { type: "string", minLength: 2, maxLength: 20 },
      findings: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            file: { type: "string" },
            line: { type: "integer", minimum: 1 },
            severity: { type: "string", enum: ["low", "high"] },
          },
          required: ["file", "line", "severity"],
          additionalProperties: false,
        },
      },
    },
    required: ["summary", "findings"],
    additionalProperties: false,
  }
  const good = {
    summary: "found bugs",
    findings: [{ file: "a.ts", line: 3, severity: "high" }],
  }
  assert.deepEqual(validateJsonSchema(schema, good), { valid: true, errors: [] })

  const bad = validateJsonSchema(schema, {
    summary: "x",
    findings: [{ file: "a.ts", line: 1.5, severity: "urgent", extra: true }],
    unknown: 1,
  })
  assert.equal(bad.valid, false)
  const joined = bad.errors.join("\n")
  assert.match(joined, /\$\.summary: must be at least 2/)
  assert.match(joined, /\$: has unexpected property "unknown"/)
  assert.match(joined, /\$\.findings\[0\]\.line: must be integer \(received number\)/)
  assert.match(joined, /\$\.findings\[0\]\.severity: must be one of "low", "high"/)
  assert.match(joined, /\$\.findings\[0\]: has unexpected property "extra"/)
})

test("validateJsonSchema supports combinators, refs, arrays and numbers", () => {
  const schema = {
    $defs: {
      id: { type: "string", pattern: "^[a-z]+$" },
    },
    type: "object",
    properties: {
      id: { $ref: "#/$defs/id" },
      value: { anyOf: [{ type: "number", exclusiveMinimum: 0, maximum: 10 }, { type: "string" }] },
      kind: { oneOf: [{ const: "a" }, { const: "b" }] },
      tags: { type: "array", items: { type: "string" }, uniqueItems: true, maxItems: 2 },
      extra: { allOf: [{ type: "number", multipleOf: 0.5 }] },
      blocked: { not: { type: "null" } },
      tuple: { type: "array", prefixItems: [{ type: "string" }, { type: "number" }], items: false },
      count: { type: ["integer", "null"], minimum: 1 },
    },
    required: ["id", "value", "kind"],
  }
  assert.equal(
    validateJsonSchema(schema, {
      id: "abc",
      value: 5,
      kind: "a",
      tags: ["x", "y"],
      extra: 1.5,
      blocked: 0,
      tuple: ["a", 1],
      count: 2,
    }).valid,
    true,
  )
  const bad = validateJsonSchema(schema, {
    id: "ABC",
    value: 0,
    kind: "c",
    tags: ["x", "x", "z"],
    extra: 0.3,
    blocked: null,
    tuple: ["a", 1, "extra"],
    count: 0.5,
  })
  assert.equal(bad.valid, false)
  const joined = bad.errors.join("\n")
  assert.match(joined, /pattern/)
  assert.match(joined, /anyOf/)
  assert.match(joined, /oneOf/)
  assert.match(joined, /unique items/)
  assert.match(joined, /at most 2 item/)
  assert.match(joined, /multiple of 0.5/)
  assert.match(joined, /must not match the schema in not/)
  assert.match(joined, /at most 2 item/)
  assert.match(joined, /must be integer or null/)
})

test("validateJsonSchema treats missing required properties and null cleanly", () => {
  assert.equal(validateJsonSchema({ type: "string" }, null).valid, false)
  assert.equal(validateJsonSchema({ type: ["string", "null"] }, null).valid, true)
  assert.equal(validateJsonSchema({ type: "object", required: ["x"] }, {}).valid, false)
  assert.equal(validateJsonSchema({}, { anything: true }).valid, true)
})

test("assertValidSchemaDefinition catches provable contradictions", () => {
  assert.doesNotThrow(() => assertValidSchemaDefinition({ type: "object", properties: { a: { type: "string" } } }))
  assert.throws(
    () =>
      assertValidSchemaDefinition({
        type: "object",
        properties: { a: { type: "string" } },
        required: ["a", "b"],
        additionalProperties: false,
      }),
    /required property "b" is forbidden/,
  )
  assert.throws(() => assertValidSchemaDefinition("nope"), /must be a JSON Schema object/)
})

test("describeSchema truncates long schemas", () => {
  const long = { type: "object", description: "x".repeat(100) }
  assert.ok(describeSchema(long, 30).length <= 30)
  assert.match(describeSchema(long, 30), /…$/)
})
