/**
 * Authoring reference returned by `workflow({action:"guide"})`.
 * The same content should stay in sync with docs/workflow-script-api.md and
 * skills/workflows/SKILL.md.
 */
export const WORKFLOW_AUTHORING_GUIDE = String.raw`# Workflow authoring guide

A Workflow is a JavaScript orchestration script executed in the background by OpenCode. Every \`agent()\` call runs a real subagent session parented to the calling session, so workflow agents appear in the normal Subagents view. The script holds the plan (sections, fan-out, verification, loops) while each agent keeps its own fresh context. Later agents automatically receive a shared-knowledge brief of what earlier sections produced, plus lessons learned by previous runs of the same workflow.

## Starting and managing runs

Use the \`workflow\` tool:

- \`{"action":"start","script":"<source>"}\` — start an inline script (best for a task-specific workflow the user asked for now).
- \`{"action":"start","name":"bug-hunt","args":{...}}\` — start a saved or bundled workflow (built-in: \`bug-hunt\`).
- \`{"action":"start","path":".opencode/workflows/my-flow.js"}\` — start a script file.
- \`{"action":"status","runID":"..."}\` / \`{"action":"list"}\` — inspect state, sections, agents, knowledge and result.
- \`{"action":"cancel","runID":"..."}\` / \`pause\` / \`resume\` — control a run. Resume replays completed agent calls from the journal and reruns from the first changed call.
- \`{"action":"save","script":"...","scope":"project"}\` — save a script to \`.opencode/workflows/<meta.name>.js\` (scope \`global\` writes to \`~/.config/opencode/workflows/<name>.js\`). A finished run can be saved with \`{"action":"save","runID":"..."}\`.
- \`{"action":"memory","name":"bug-hunt"}\` — inspect lessons/facts saved by previous runs.
- \`{"action":"guide"}\` — this reference.

Start returns immediately with a \`runID\`. Do not poll it; continue with non-overlapping work or finish your turn. A \`<background-result kind="workflow" ...>\` message arrives when the run completes, fails or is cancelled. If the user runs \`/workflow <name> [json args]\`, the workflow starts without calling you.

## Script format

The script must start with a plain-literal \`export const meta\` block, followed by plain JavaScript with top-level \`await\`:

\`\`\`js
export const meta = {
  name: "audit-routes",              // lowercase slug: a-z 0-9 . _ -
  description: "Audit every route handler for missing auth checks",
  sections: ["Discover", "Audit", "Verify", "Report"], // planned sections (optional, for the UI)
  tags: ["security"],
  learning: { enabled: true, reflect: true, maxLessons: 30 },
  limits: { maxConcurrentAgents: 8, maxAgents: 250 },
  defaultAgent: "workflow-worker",   // optional; any subagent id (e.g. "explore")
  defaultModel: "provider/model#variant", // optional; defaults to the caller's model
}

section("Discover")
const found = await agent("List every route file under the repository.", {
  label: "discover",
  agent: "explore", // read-only built-in agent
  schema: {
    type: "object",
    properties: {
      files: { type: "array", items: { type: "string" } },
      summary: { type: "string" },
    },
    required: ["files", "summary"],
    additionalProperties: false,
  },
})

section("Audit")
const audits = await parallel(found.files, (file) =>
  agent("Audit " + file + " for missing authentication checks. Report concrete findings with evidence.", {
    label: file,
    section: "Audit",
    schema: {
      type: "object",
      properties: {
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              file: { type: "string" },
              line: { type: "number" },
              severity: { type: "string", enum: ["low", "medium", "high", "critical"] },
              evidence: { type: "string" },
            },
            required: ["title", "file", "severity", "evidence"],
            additionalProperties: false,
          },
        },
        summary: { type: "string" },
      },
      required: ["findings", "summary"],
      additionalProperties: false,
    },
  }),
)

return audits.filter(Boolean)
\`\`\`

Limits: no \`import\`/\`require\`, no filesystem or shell access in the script (agents do that); no direct network access; no other \`export\` statements. \`process\`, \`fetch\`, \`setTimeout\` and similar host globals are shadowed with \`undefined\`. \`Date.now()\` / \`Math.random()\` are allowed but make resume replay consider later prompts changed; prefer \`args\` for values that must stay stable.

## Globals

### \`agent(prompt, options?)\` → Promise<text | value | null>
Spawns one child session (a real subagent) and waits for its final result. Valid options:
- \`label\` — short name shown in the Workflows view and used as the knowledge key (defaults to the first line of the prompt).
- \`section\` (alias \`phase\`) — section title; switches/opens that section. Usually call \`section(title)\` once before a group instead.
- \`schema\` — JSON Schema for a structured result. The agent gets the \`workflow_result\` tool and must call \`workflow_result({result: ...})\`; the call returns the validated value. Invalid results are rejected with detailed errors and the agent can retry; if it still does not return a value, up to \`retries\` (default 1, max 3) repair turns are sent.
- \`agent\` — subagent id to run as. Default \`workflow-worker\` (full tool access). Use \`explore\` for read-only discovery, or any custom subagent with mode \`subagent\` or \`all\`.
- \`model\` — \`providerID/modelID\` or \`providerID/modelID#variant\`. Defaults to the agent's model, then the caller session's model.
- \`retries\` — structured-output repair turns (0–3).
- \`timeoutMs\` — per-agent timeout (default 45 minutes; capped at 24h).
- \`knowledge\` — set \`false\` to omit the shared-knowledge brief from this agent's prompt.

Awaited directly, a failed agent rejects and fails the run. Inside \`parallel()\` or \`pipeline()\`, an \`AgentError\` becomes \`null\` for that slot and the rest of the run continues. Cancellation always propagates.

### \`section(title, { new? })\` (alias \`phase\`)
Starts a new section in the run's progress view and makes it current. Calling it with the current section's title reuses that section; calling it again later with the same title creates the next round (\`#2\`, \`#3\`, ...), which is how loops show up. Switching sections marks the previous one completed. If \`agent()\` runs before any \`section()\`, an implicit "Main" section is created.

### \`parallel(items, mapper?)\` → Promise<Array<value | null>>
Runs tasks at the same time:
- \`await parallel(items, async (item, index) => ...)\` maps items to tasks.
- \`await parallel([() => agent(...), () => agent(...)])\` runs thunks/promises directly.
The result preserves input order. Agent failures become \`null\`; other exceptions reject. Up to 4096 items. Concurrency is bounded by \`limits.maxConcurrentAgents\` / the plugin option.

### \`pipeline(items, ...stages)\` → Promise<Array<value | null>>
Runs each item through the stages sequentially, while different items proceed concurrently: \`pipeline(files, file => agent(...), result => agent(...))\`. The first stage receives \`(item, index)\`, later stages \`(value, item, index)\`. If a stage returns \`null\` or fails with an agent error, remaining stages for that item are skipped and its slot is \`null\`. Up to 4096 items.

### \`log(...args)\`
Adds a line to the run log shown in the Workflows view.

### \`args\`
The JSON value passed in the start request (or \`undefined\`). Use for targets, limits, paths, options.

### \`knowledge\`
Shared state for the current run. Every completed agent's result is recorded automatically under its label and included in later agents' knowledge briefs.
- \`knowledge.remember(key, value, { section?, durable? })\` — add a note; durable notes are also written to long-term memory.
- \`knowledge.recall(key)\` — read the latest value stored under a key in this run (use it to pass exact results between stages instead of re-reading code).
- \`knowledge.keys()\`, \`knowledge.entries()\`.

### \`memory\` (persistent across runs of this workflow name, stored per project)
- \`await memory.get(key, fallback?)\`, \`await memory.set(key, value)\`, \`await memory.delete(key)\`, \`await memory.keys()\`, \`await memory.all()\`.
- \`await memory.learn(lesson, tags?)\` — add a durable lesson; \`await memory.lessons()\` lists them.
Prior lessons, recent run summaries and remembered facts are automatically added to agents' knowledge briefs. Durable notes from \`knowledge.remember\` also appear there.

### \`meta\`, \`limits\`
Read-only copies of the normalized metadata and the resolved run limits (\`{maxConcurrentAgents, maxAgents}\`).

## Self-improvement: reflection and memory
- Every successful agent result is summarized into a shared brief so later agents do not re-read code earlier agents already inspected. Structured results with a \`summary\` field produce the best briefs; put key facts in \`summary\` and keep other fields concise.
- Keep the knowledge brief lean: put full detail in structured fields, a one or two sentence \`summary\`, and the essential facts (file paths, line numbers, decisions, commands) in the fields the next stage needs.
- After a successful run, unless \`learning.reflect\` (or \`learning: false\`, or the plugin option \`autoReflect\`) disables it, a retrospective agent extracts up to 5 new lessons into \`memory\` (project file \`.opencode/workflows/memory/<name>.json\`). Disable with \`learning: { reflect: false }\` if the extra agent is unwanted.
- Scripts can also write lessons directly with \`await memory.learn("...")\` and state across runs with \`memory.get/set\`. Avoid storing huge objects in memory (10 typical facts are shown in briefs; values are capped by JSON).
- Before reporting completion, write the summary of what happened into the shared knowledge or final result so the next round/run can use it.

## Patterns

**Fan out, then verify adversarially.** Run one agent per area/file in \`parallel\`, collect candidate findings, then run an independent verifier agent for each candidate with a schema requiring a verdict and evidence. Only trust findings whose verifier says "confirmed".

**Loop until convergence.** Use a \`for\`/\`while\` loop with \`section(...)\` called inside it. Track findings already fixed in script variables and \`memory\`; stop when a round finds no new confirmed findings or after \`maxRounds\`; cap rounds from \`args\`. Each \`section("Verify")\` call is a new round in the UI.

**Sequential edits, parallel research.** Parallel agents inspecting code is safe; parallel agents editing overlapping files can conflict. Group fixes by disjoint file sets or run fix agents sequentially, then verify fixes in parallel.

**Isolation.** If each agent must edit in a separate checkout, have the agent create and work in a git worktree (or give each agent disjoint files). Agents share the workspace by default.

**Keep child agents useful.** Include exact file paths, line numbers, prior findings and the acceptance criteria in each prompt. Tell verifier agents to inspect the actual code/tests, not just trust the fixer's summary.

**Guard against nulls.** \`parallel\`/\`pipeline\` return \`null\` for failed slots: \`const ok = results.filter(Boolean)\`. Do not call methods on \`null\`.

**Avoid declaration conflicts.** The script runs once per attempt; do not keep state in global variables outside the script. Everything the next run should learn belongs in \`memory\` or the run result.

## When to use a workflow
Use one when a job has many independent units of work, benefits from multiple perspectives or adversarial verification, needs repeatable phases, or must iterate until a condition is met. For a single focused change, answer directly or use one subagent.
`
