# Workflow script API

A workflow script is plain JavaScript with top-level `await`, executed in the background by the `workflow` plugin. The script coordinates agents; agents read, edit and run commands. The script itself has no direct filesystem, shell, network or module access.

> The same reference is returned at runtime by `workflow({ "action": "guide" })`, and a shorter authoring skill lives in [`skills/workflows/SKILL.md`](../skills/workflows/SKILL.md).

## Script format

```js
export const meta = {
  name: "audit-routes", // required: lowercase slug [a-z0-9][a-z0-9._-]{0,63}
  description: "Audit every route handler for missing auth checks", // required
  sections: ["Discover", "Audit", "Verify"], // optional planned sections (also accepts `phases`)
  tags: ["security"], // optional
  version: "1.0.0", // optional
  learning: { enabled: true, reflect: true, maxLessons: 30 }, // optional, or `learning: false`
  limits: { maxConcurrentAgents: 8, maxAgents: 250 }, // optional
  defaultAgent: "workflow-worker", // optional (or "explore", or any subagent id)
  defaultModel: "provider/model#variant", // optional; defaults to the caller's model
}

// body: plain JavaScript with top-level await
section("Discover")
const found = await agent("List every route file under src/routes/.", { label: "discover" })
return found
```

Rules:

- `export const meta = {...}` must be the first statement (whitespace and comments may precede it) and must be a **pure literal**: strings, numbers, booleans, null, arrays and plain objects only. No variables, calls, spreads or template interpolation. `meta.name` and `meta.description` are required. `sections` entries may be strings or `{ title, description? }`; duplicates are removed.
- No `import`, `import()`, `require`, or additional `export` statements. Module loading fails before the run starts.
- A script has one execution pass with top-level `await`; the runtime executes the whole script once per attempt.
- Host globals (`process`, `require`, `module`, `exports`, `globalThis`, `global`, `fetch`, timers, `Buffer`, `Bun`, `Deno`, `__dirname`, `__filename`, `window`, `self`, `XMLHttpRequest`, `WebSocket`) are shadowed with `undefined` inside the script. `Date.now()` and `Math.random()` are available; because resume matches calls by a fingerprint of prompt + options, avoid non-deterministic values in prompts when you want journal replay to hit.
- Script size is capped by the plugin option `maxScriptBytes` (default 256 KiB); schema size is capped at 64,000 characters per agent.

## `meta` fields

| Field | Type | Meaning |
| --- | --- | --- |
| `name` | string (required) | Workflow id and saved filename (`<name>.js`). Lowercase letters, digits, `.`, `_`, `-`; starts alphanumeric; ≤ 64 chars. |
| `description` | string (required) | One-line purpose shown in the UI and reports. |
| `sections` / `phases` | array (optional) | Planned section titles in display order. The UI shows them before the first `section()` call; runtime sections still come from `section()`. |
| `tags` | string[] (optional) | Free-form labels. |
| `version` | string (optional) | Script version. |
| `learning` | boolean \| object (optional) | `false` disables learning. Object: `{ enabled?: boolean, reflect?: boolean, maxLessons?: number }`. Defaults: enabled, reflect on, maxLessons = plugin option. Reflection also requires the plugin option `autoReflect` (default true). |
| `limits` | object (optional) | `maxConcurrentAgents` (1–32) and `maxAgents` (1–2000) override the plugin defaults for this run. |
| `defaultAgent` | string (optional) | Subagent id used when `agent()` has no `agent` option. Default `workflow-worker` (registered by the plugin); `explore` is a good read-only choice. |
| `defaultModel` | string (optional) | Default model `providerID/modelID[#variant]`. Per-call `model` wins. |

Extra fields are preserved in `meta` (and available as the `meta` global) but unknown meaning is ignored.

## Globals

### `agent(prompt, options?) → Promise<string | JsonValue | null>`

Spawns one child session (a real subagent) and waits for its result.

| Option | Type | Description |
| --- | --- | --- |
| `label` | string | Short name shown in the Workflows view and used as the knowledge key. Defaults to the first line of `prompt` (truncated). Duplicate labels overwrite the knowledge key, so keep labels unique per stage. |
| `section` / `phase` | string | Section to run in. Opens/switches to that section if it is not current. Prefer calling `section(title)` once before a group; both names are accepted, not both with different values. |
| `schema` | JSON Schema object | Ask for a structured result. The agent sees `workflow_result` and must call `workflow_result({ result: ... })`; the tool validates the value against the schema and returns errors for the agent to fix. The script receives the validated JSON value. Supported JSON Schema subset: `type`, `enum`, `const`, `properties`, `required`, `additionalProperties`, `items`, `prefixItems`, `minItems`/`maxItems`, `uniqueItems`, `minLength`/`maxLength`, `pattern`, `minimum`/`maximum`, `exclusiveMinimum`/`exclusiveMaximum`, `multipleOf`, `allOf`/`anyOf`/`oneOf`/`not`, local `$ref` to `#/$defs/...` or `#/definitions/...`. Provable contradictions (e.g. a required property forbidden by `additionalProperties: false`) fail before the agent starts. |
| `agent` | string | Subagent id. Default `workflow-worker` (full tools, denied recursive `workflow`). `explore` for read-only discovery; any custom subagent with mode `subagent` or `all`. Primary-only agents are rejected. |
| `model` | string | `providerID/modelID` or `providerID/modelID#variant`. Order: explicit model → agent's configured model → caller session's model. |
| `retries` | number 0–3 | Extra structured-output repair turns after the first (default `agentRetries` = 1). Each repair turn re-prompts the same child with the schema and the last validation error. |
| `timeoutMs` | number ≥ 1000 | Per-attempt timeout (default `agentTimeoutMs` = 45 min, capped at 24h). |
| `knowledge` | boolean | `false` omits the shared-knowledge brief for this agent. Default `true`. |

Behavior:

- Awaited directly, a failed agent throws and fails the run. Inside `parallel()` or `pipeline()`, an agent error becomes `null` for that slot and the rest continues. Cancellation/timeouts always propagate as cancellation (the status becomes `cancelled` or `failed` with a timeout error).
- An agent started but not awaited still runs; the runtime waits for outstanding agents before completing the run (they are cancelled if the script throws or the run is cancelled).
- Unstructured agents return their last assistant message's text (trimmed).
- Structured agents that end without a valid `workflow_result` get up to `retries` reminder turns; then the agent fails with `schema_missing`.
- Child session titles are `[<workflow>] <section>[ #round] - <label>`. Metadata on the child carries the workflow marker and a quiet-child marker so OpenCode does not send a per-agent `<background-result kind="subagent">` message to the parent; the workflow runtime sends one workflow report at the end.

### `section(title, { new? })` (alias `phase`)

Opens a section and makes it current. Titles are trimmed, collapsed and limited to 80 characters. Calling `section(title)` with the title of the currently active section reuses it; calling it again later with the same title creates the next round (`#2`, `#3`, …). Switching sections closes the previous section as `completed`. Pass `{ new: true }` to force a fresh occurrence even if the same title is already active (useful when an empty loop round repeats the same section consecutively). Returns `{ index, title, iteration }`.

If `agent()` runs before any `section()`, an implicit `Main` section is created.

### `parallel(items, mapper?)` / `parallel(tasks)`

Runs independent tasks at once and returns results in input order:

```js
const results = await parallel(files, async (file, index) => agent(`Audit ${file}`, { label: `audit-${index}` }))
// or
const results = await parallel([() => agent("A"), () => agent("B")])
```

- `items` must be an array (≤ 4096 entries) and `mapper` a function; alternatively pass an array of thunks/promises/values.
- An `AgentError` in a slot becomes `null`; other exceptions (script bugs) and cancellation propagate.
- Concurrency is bounded by `limits.maxConcurrentAgents` through a per-run semaphore. Tasks queue until a slot is free.

### `pipeline(items, ...stages)`

Runs each item through the stages sequentially while different items proceed concurrently:

```js
const results = await pipeline(
  candidates,
  (bug) => agent(`Verify ${bug.title}`, { label: `verify-${bug.id}`, schema: VERIFY_SCHEMA }),
  (verdict, bug) => (verdict.verdict === "confirmed" ? bug : null),
)
```

- Stages are functions. The first receives `(item, index)`, later stages `(value, item, index)`.
- If a stage throws an `AgentError` or returns `null`/`undefined`, remaining stages for that item are skipped and its slot is `null`.
- Items ≤ 4096. Cancellation propagates.

### `log(...args)`

Formats arguments (Node `util.format` style) into the run log (last 200 lines shown in the UI/reports).

### `args`

The JSON value passed at start (`{"action":"start", ..., "args": {...}}` or `/workflow name {...}`), or `undefined`. Must be JSON-serializable.

### `knowledge`

```js
knowledge.remember(key, value, { section?, durable? })
knowledge.recall(key)   // cloned value or undefined
knowledge.keys()
knowledge.entries()
```

- `remember(key, value)` adds a note (kind `note`) that appears in later agents' shared-knowledge briefs and under `knowledge.recall(key)`. `durable: true` also writes the value to long-term workflow memory under the same key.
- Every completed agent's result is recorded automatically (kind `agent-result`, key = label, summary = `summary` field or compact JSON/truncated text).
- `recall` returns the latest note or agent result for a key in this run.

### `memory`

Persistent per-workflow, project-scoped store in `.opencode/workflows/memory/<name>.json`:

```js
const fixed = (await memory.get("fixedBugs", [])) || []
await memory.set("fixedBugs", [...fixed, newBug])
await memory.learn("Check middleware before route handlers") // deduplicated lesson
const lessons = await memory.lessons()
```

Methods: `get(key, fallback?)`, `set(key, value)`, `delete(key)`, `keys()`, `all()`, `learn(lesson, tags?)`, `lessons()`. Values must be JSON-serializable; entries are capped at 200 keys (oldest updated evicted), lessons at `maxLessons`, run history at 12. Writes are serialized per workflow. Memory mutation promises returned by the API are tracked, so an un-awaited write still finishes before the run completes.

### `meta`, `limits`

Read-only snapshots of the normalized metadata and resolved limits (`{ maxConcurrentAgents, maxAgents }`).

### `console`

`console.log/info/warn/error` forward to `log(...)`.

## Shared knowledge briefs

Before each agent starts, the runtime builds a brief (budget `maxKnowledgeChars`, default 12,000 characters):

1. Workflow name/description and `args`.
2. Prior long-term memory (up to 40% of the budget): the most recent lessons (up to `maxLessonsInPrompt`), recent run summaries (last 3), and remembered facts (last 10).
3. Work completed so far in this run, grouped by section/round, newest sections prioritized when over budget; older sections collapse into an index of omitted sections. Each entry uses the stored `summary` (a structured result's `summary` field is ideal).

The brief is wrapped in `## Shared workflow knowledge` inside the agent prompt with instructions to treat prior outputs as leads and verify what the task depends on. Set `knowledge: false` on an agent to skip it, or pass exact values in the prompt via `knowledge.recall(label)`.

## Long-term memory and reflection

- File layout: `{ version: 1, workflow, updatedAt, entries: { key: { value, updatedAt, runID? } }, lessons: [{ text, tags, runID?, createdAt }], runs: [{ runID, status, startedAt, finishedAt, durationMs, sections, agents, summary, error? }] }`.
- After a run completes (status `completed`, at least one agent completed, learning enabled and reflection enabled), the runtime opens a `Retrospective` section, runs one structured agent (label `retrospective`) with the run summary, final result and existing lessons, and asks for up to 5 new generalizable lessons. New lessons are deduplicated and appended to memory; `run.learning` records `{ reflected, lessonsAdded, error? }`.
- Reflection failure marks the section failed and records `learning.error` but does not fail the run.
- The run history entry (including failed/cancelled runs, not interrupted shutdowns) is appended to memory for future briefs.
- Save reflection cost by setting `meta.learning.reflect = false` (still allows `memory.set/learn` and memory briefs) or `meta.learning = false`.

## Run lifecycle, pause, cancel, resume

- States: `queued` → `running` → `completed` | `failed` | `cancelled`; paused runs are `paused`; runs left active when the server stopped become `interrupted` after restart.
- **Pause**: `pause` stops new agents from acquiring slots/starting; in-flight agents finish; the script resumes when `resume` is called.
- **Cancel**: interrupts active child sessions, rejects pending agents, closes the current section as failed, and marks the run `cancelled` (resumable).
- **Resume**: for paused runs, unpauses in place. For `failed`/`cancelled`/`interrupted` runs, starts a new attempt (`attempt` increments) and replays the script from the top:
  - Each `agent()` call increments a sequence number and computes a fingerprint from raw prompt + `label`, `section`, `agent`, `model`, `schema`, effective retries, knowledge flag, and timeout.
  - If the journal holds an entry for that sequence with the same fingerprint, its result is returned immediately as a replayed agent (no new child session; `replayed: true` in snapshots).
  - On the first fingerprint mismatch at sequence N, journal entries ≥ N are dropped and fresh agents run from there.
  - Script `memory.get` values read current disk state; if they change a prompt, that call is treated as changed and reruns. `memory.set`/`learn` during replay are idempotent for lessons (deduped) and overwrite keys.
- A run is bounded by `runTimeoutMs`; a timeout fails the run and interrupts active agents. Per-agent timeouts interrupt that child and fail/timeout that agent (or turn it into `null` in parallel/pipeline).
- Agent limit (`maxAgents`) is checked before each `agent()` call and throws an `AgentError` when exceeded.

## Errors

- `WorkflowScriptError`: invalid meta/source, sandbox violation, invalid `agent()` options, non-JSON-serializable return.
- `WorkflowAgentError`: agent failure/timeout/schema miss; has `code` (`schema_missing`, `timeout`, `agent_limit`, provider error type, …) and `agentId`.
- `WorkflowCancelledError`: cancellation/timeout/shutdown; never swallowed by parallel/pipeline.
- Run failures store `error` (message plus a short stack) and status `failed`; the background report includes the error and resume hint.

## What a run returns

The script's `return` value is converted to JSON (`undefined` → `null`); non-serializable values (`bigint`, functions, symbols, cycles, non-finite numbers) fail the run. Results are included in the completion report (up to `maxReportChars`) and in snapshots (`result`).

## Patterns

**Fan out, then verify adversarially.** Discover items → `parallel` finders → independent verifier agents per candidate with a schema requiring `verdict` and `evidence` → keep only confirmed items.

**Loop until convergence.** Loop with `section(..., { new: true })` inside; stop when a round finds nothing new (`emptyRounds >= 2` in `bug-hunt`) or `args.maxRounds` is reached. Track fixed items in `memory` so later rounds/runs skip them; carry unresolved confirmed bugs forward with the previous fixer/verifier notes.

**Sequential edits, parallel research.** Code inspection and verification can fan out; edits to shared files should be sequential or grouped by disjoint file sets. Agents share the caller's workspace; use git worktrees inside an agent when isolation is required.

**Null safety.** Treat `parallel`/`pipeline` slots as nullable: `const ok = results.filter(Boolean)`. Inside schema instructions, tell agents to put the essential facts in `summary` for the knowledge brief.

**Avoid bloat.** Keep schemas small (they are injected into prompts), cap findings per round, truncate summaries, and don't store huge objects in memory.

**Give agents acceptance criteria.** Each prompt should include paths, context, what proof is required, and whether edits are allowed. Verifiers should inspect code/diff and run commands, not trust another agent's report.

## Built-in `bug-hunt`

See [`workflows/bug-hunt.js`](../workflows/bug-hunt.js). It demonstrates schema-validated fan-out, adversarial verification, sequential fixes, independent proof, integration checks, loop convergence, cross-round carry-over of failed fixes, durable `fixedBugs` memory, and reflection.

## Worked example: loop until checks pass

```js
export const meta = {
  name: "fix-types",
  description: "Run tsc --noEmit until it passes or progress stalls",
  sections: ["Check", "Fix"],
  learning: { reflect: true },
}

let failures = null
let stall = 0
let previous = ""
for (let round = 1; round <= 5; round += 1) {
  section("Check", { new: true })
  const check = await agent("Run `npx tsc --noEmit` and report every error with file, line and message. Do not edit files.", {
    label: `check-${round}`,
    agent: "explore",
    schema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        passed: { type: "boolean" },
        errors: { type: "array", items: { type: "object", properties: { file: { type: "string" }, line: { type: "number" }, message: { type: "string" } }, required: ["file", "line", "message"] } },
      },
      required: ["summary", "passed", "errors"],
      additionalProperties: false,
    },
  })
  if (check.passed) return { passed: true, rounds: round }
  const signature = JSON.stringify(check.errors)
  stall = signature === previous ? stall + 1 : 0
  previous = signature
  if (stall >= 2) return { passed: false, reason: "no progress", errors: check.errors }
  section("Fix")
  await agent(`Fix these TypeScript errors without changing public behaviour:\n${signature}`, { label: `fix-${round}` })
}
return { passed: false, reason: "round limit" }
```
