---
name: workflows
description: Author and run OpenCode Workflows - background swarms of subagents orchestrated by a JavaScript script with ordered sections, parallel fan-out, shared knowledge between agents, verification/fix loops, and persistent lessons across runs. Use when the user asks for a workflow or "ultracode", or for large, repeatable, multi-agent jobs (repo-wide audits, adversarial verification, find/verify/fix loops, migration or research fan-outs).
---

# OpenCode Workflows

A Workflow is a JavaScript script that orchestrates many real OpenCode subagents in the background. The script owns the plan (sections, fan-out, verification, loops); each agent has its own fresh context and appears as a child session in the normal **Subagents** view. Later agents automatically receive a shared-knowledge brief of everything earlier sections produced, plus lessons learned by previous runs of the same workflow.

Use a workflow when a job is larger than one agent's context, needs independent verification, runs the same step across many items, or must repeat until a condition is met. For a single small change, just do the work (or use one subagent).

## How to run one

Use the `workflow` tool:

- Read the full authoring reference first: `workflow({ "action": "guide" })`.
- Start an inline script: `workflow({ "action": "start", "script": "..." })`.
- Start a saved/built-in workflow: `workflow({ "action": "start", "name": "bug-hunt", "args": { "target": "src", "maxRounds": 3 } })` (built-in: `bug-hunt`).
- Start a script file: `workflow({ "action": "start", "path": ".opencode/workflows/my-flow.js" })`.
- Check progress on demand: `workflow({ "action": "status", "runID": "..." })` or `{"action":"list"}`. Do not poll after starting: finish your turn or do non-overlapping work; a `<background-result kind="workflow">` message arrives on completion, failure or cancellation.
- Control: `cancel` / `pause` / `resume` with `runID`. Resume replays completed agent calls from the journal and reruns from the first changed call; it also resumes failed/cancelled/interrupted runs.
- Save a reusable flow: `workflow({ "action": "save", "script": "..." })` or `{"action":"save","runID":"..."}` (project `.opencode/workflows/<name>.js`, or `scope: "global"` for `~/.config/opencode/workflows/`).
- Read long-term lessons/facts: `workflow({ "action": "memory", "name": "bug-hunt" })`.

The user can also run `/workflow <name> [json args]` directly; the UI panel opens with `/workflows` in the TUI or Desktop (mod+shift+w in Desktop). Workflow child sessions show up in the Subagents view, titled `[<workflow>] <section> - <label>`.

## Script shape

```js
export const meta = {
  name: "audit-routes", // lowercase slug: a-z 0-9 . _ -
  description: "Audit route handlers for missing auth checks",
  sections: ["Discover", "Audit", "Verify"],
  learning: { enabled: true, reflect: true }, // reflection is on by default; set false to skip the retrospective agent
  limits: { maxConcurrentAgents: 8, maxAgents: 250 },
  defaultAgent: "workflow-worker", // or "explore" for read-only work
}

section("Discover")
const found = await agent("List every route file under src/routes.", {
  label: "discover",
  agent: "explore",
  schema: {
    type: "object",
    properties: { files: { type: "array", items: { type: "string" } }, summary: { type: "string" } },
    required: ["files", "summary"],
    additionalProperties: false,
  },
})

section("Audit")
const audits = await parallel(found.files, (file) =>
  agent(`Audit ${file} for missing authentication checks. Report concrete evidence.`, {
    label: file,
    schema: FINDINGS_SCHEMA,
  }),
)
return audits.filter(Boolean)
```

Body is plain JS with top-level `await`. No `import`/`require`/`export` (except `meta`), no filesystem/shell/network from the script (agents do that). `process`, `fetch`, timers and similar host globals are `undefined` inside scripts.

## Globals

- `agent(prompt, { label?, section?, phase?, schema?, agent?, model?, retries?, timeoutMs?, knowledge? })` → `Promise<text | value | null>`: run one child session to completion. With `schema` (JSON Schema), the agent must call the `workflow_result` tool with `{ result: ... }`; the validated value is returned. Up to `retries` (default 1) repair turns are sent if needed. Failed agents reject when awaited directly; inside `parallel()`/`pipeline()` they become `null` for that slot.
- `section(title, { new? })` (alias `phase`): start a section in the progress view and make it current. Calling it again later with the same title creates the next round (`#2`, `#3`, …); use `{ new: true }` to force a new round when the same section is called twice in a row (for example an empty scan round).
- `parallel(items, mapper?)` or `parallel(tasks)`: run concurrently, results keep input order. Agent failures become `null`.
- `pipeline(items, ...stages)`: each item runs through the stages in order while items run concurrently.
- `log(...args)`: append to the run log shown in the Workflows view.
- `args`: JSON passed at start.
- `knowledge`: `remember(key, value, { section?, durable? })`, `recall(key)`, `keys()`, `entries()`. Every agent result is recorded automatically under its label.
- `memory` (persistent per workflow name, stored in the project at `.opencode/workflows/memory/<name>.json`): `get(key, fallback?)`, `set(key, value)`, `delete(key)`, `keys()`, `all()`, `learn(lesson, tags?)`, `lessons()`. Prior lessons and remembered facts are automatically included in agent briefs.
- `meta`, `limits`: read-only copies.

## Writing effective workflows

1. **Put the plan in the script, not in one agent's head.** Sections make progress visible and structured; loops repeat them.
2. **Summaries are the knowledge interface.** Structured results should include a concise `summary` field; later agents get these summaries automatically (bounded by a knowledge budget). Put full detail in the fields your next stage needs, and pass exact values forward in prompts with `knowledge.recall(label)` or script variables.
3. **Verify independently.** A finder's finding is a lead until a separate verifier inspects the code and proves reachability; a fixer's report is unproven until a separate verifier checks the actual diff and runs a test or reproduction.
4. **Loops need convergence.** Bound rounds from `args` (e.g. `maxRounds`), stop when a round finds nothing new, and carry unresolved items forward explicitly. Remember fixed bugs in `memory` so later runs do not re-report them.
5. **Avoid concurrent edits to the same files.** Research and verification can fan out; fixes should be sequential or grouped by disjoint files. Agents share the workspace unless told to use isolated worktrees.
6. **Keep agents focused.** Include target paths, context, acceptance criteria and the output schema in each prompt. Use `agent: "explore"` for read-only discovery.
7. **Let reflection work, or call `memory.learn`.** After a successful run the retrospective agent extracts new lessons into long-term memory; the next run sees them in every brief. Disable with `learning: { reflect: false }` if the extra agent is unwanted.
8. **Handle nulls and partial failures.** Check `result` before using it; `parallel()`/`pipeline()` slots can be `null`.
9. **Report plugin/tooling problems from inside the run.** Active workflow agents can call `workflow_feedback` to auto-file a GitHub issue (bug or feature request) with redacted logs/context; never include secrets or private code. Filed issues and failures are recorded in the run UI/report.

## Built-in `bug-hunt`

`workflow({ action: "start", name: "bug-hunt", args: { target: ".", focus: "auth and data loss", maxRounds: 4, maxAreas: 6, maxFindings: 12, testCommand: "npm test", commit: false } })` runs: map repository areas once → per-round find bugs in parallel → independently verify each candidate → fix confirmed bugs → independently prove each fix → integrate and run checks → next round with the updated knowledge until two scans find nothing new or `maxRounds` is reached. Fixed bugs and lessons persist for future runs.
