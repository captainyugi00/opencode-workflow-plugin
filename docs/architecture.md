# Architecture

This document explains how the plugin is put together and why key decisions were made. For the scripting interface see [workflow-script-api.md](workflow-script-api.md).

## Repository layout

| Path | Purpose |
| --- | --- |
| `src/index.ts` | Server plugin entry (`Plugin.define`, id `opencode.workflows`): wiring, agent registration, tools, `/workflow` command, system guidance, hooks, cleanup. |
| `src/runtime.ts` | Pure orchestration engine: run lifecycle, script execution, sections, semaphore, knowledge entries, journal/replay, pause/cancel/resume, reflection, persistence. Independent of OpenCode via `AgentGateway`, `RunStore`, `WorkflowMemoryStore`. |
| `src/gateway.ts` | OpenCode adapter implementing `AgentGateway`: creates child sessions, prompts them, waits for execution events (with polling fallback), handles timeouts/cancellation, validates `workflow_result` submissions, recovers structured results from transcripts, hides/reveals tools via `isStructuredSession`. |
| `src/script.ts` | Workflow script compiler: literal-only `meta` parser, source scanner/masking, `AsyncFunction` compilation with shadowed host globals, option validation, prompt schema hints. |
| `src/schema.ts` | Dependency-free JSON Schema validator (draft 2020-12 subset) used for `workflow_result` validation and pre-flight contradiction checks. |
| `src/knowledge.ts` | Shared-knowledge brief builder (budgeted, grouped by section), result summarizer, run summarizer. |
| `src/memory.ts` | Project-scoped, file-backed long-term memory store with serialized writes, dedupe and caps. |
| `src/catalog.ts` | Workflow discovery/save across built-in, global and project layers; metadata parsing for listings; compile on load. |
| `src/paths.ts` | Cross-platform paths for project/global workflows and project memory. |
| `src/prompt.ts` | Prompt framing for agents, reflection prompt, worker system prompt, background report formatting, system guidance. |
| `src/tools.ts` | Agent-facing `workflow` and `workflow_result` tools (actions, summaries, validation, metadata). |
| `src/guide.ts` | Authoring reference returned by `workflow({action:"guide"})`. |
| `src/rpc.ts` | RPC contract (id `workflows`): `snapshot`, `control`, `memory`, `saved`, event `changed`. |
| `src/index.ts` + `src/rpc.ts` + `src/tools.ts` | Server part export (`.` in package exports). |
| `src/tui/index.tsx` | TUI part (`./tui`): session panel `workflows`, `/workflows` command, keyboard controls, RPC event subscription and polling fallback. |
| `gui/` | Desktop GUI part (`./gui-experimental`): `plugin.toml`, `init.js` state/RPC/ownership, `view.js` panel + composer pill popover, `format.js` pure helpers, `icons/workflow.svg`. |
| `workflows/bug-hunt.js` | Bundled example/utility workflow. |
| `skills/workflows/SKILL.md` | Authoring skill (also copied to `.opencode/skills/workflows/SKILL.md` so OpenCode sessions in this repo discover it). |
| `test/` | Node test runner unit tests: engine with fake gateway, gateway with fake OpenCode host, script compiler, schema validator, memory/knowledge, catalog/service/tools, bug-hunt simulation, GUI formatting. |

No runtime dependencies are needed beyond Node built-ins and the modules OpenCode provides to plugins (`@opencode/plugin`, `@opencode/plugin/rpc`, `@opencode/plugin/tui`).

## Runtime layers

```mermaid
flowchart TB
  subgraph OpenCode[OpenCode server]
    Tool[workflow tool / /workflow command / RPC control]
    Plugin[src/index.ts wiring]
    RT[WorkflowRuntime]
    GW[OpenCodeGateway]
    Sess[Session service: child sessions, events, storage]
    Mem[(ctx.storage: run records)]
    Files[(Project memory JSON + workflow files)]
  end
  subgraph UI[Views]
    TUI[TUI panel: src/tui]
    GUI[Desktop panel + composer pill: gui/]
  end
  Tool --> Plugin --> RT
  RT --> GW --> Sess
  RT --> Mem
  RT --> Files
  Plugin -- RPC events --> UI
  UI -- RPC snapshot/control --> Plugin
```

### Engine (`src/runtime.ts`)

`WorkflowRuntime` depends on three abstractions so it can be unit-tested without OpenCode:

- `AgentGateway.run(request)`: executes one agent turn and resolves with `{ childSessionID, text, value?, attempts }`.
- `RunStore`: `get/set/remove/scan` over JSON values (production wraps `ctx.storage` with key prefix `run:`; tests use an in-memory map).
- `WorkflowMemoryStore`: durable per-workflow memory files.

A run is a plain `WorkflowRunState` object containing metadata, script source and hash, section/agent/knowledge/log arrays, result/error, usage counters, learning state, and the replay journal (`journal: Record<string, JournalEntry>`). It is persisted under `run:<id>` after meaningful changes (through a per-run write chain) and pruned to `keepRuns`.

`start()` validates input, resolves limits, persists the run, creates a `LiveRun` (abort controller, semaphore, pause waiters, pending-agent/pending-write sets, section tracking, key/value map), and launches `executeAttempt` without awaiting it. The tool/command returns immediately.

`executeAttempt`:

1. Compiles the script if needed (resume), loads memory snapshot, constructs globals, invokes the compiled async function with the run timeout timer armed.
2. Awaits the script; if the script throws with un-awaited agents still running, aborts the run signal so children are cancelled. Otherwise waits for outstanding agent promises and memory writes.
3. On success: converts the return value to JSON, closes the active section, optionally runs reflection, and calls `finish(completed)`.
4. On failure: aborts/cancels remaining children, classifies the outcome from `live.abortKind` (`cancel`, `timeout`, `shutdown`, else script/agent failure), closes sections, writes memory run history, persists, notifies the parent session, prunes old runs.

Script globals close over the run/live state:

- `agent()` validates options, resolves/opens the section, records an agent entry, computes the journal fingerprint, checks the journal, waits while paused, acquires a semaphore slot, builds the shared-knowledge brief + framed prompt, calls the gateway, stores knowledge + journal entries, and emits snapshots. Agent errors become `WorkflowAgentError`; cancellation becomes `WorkflowCancelledError`.
- `section()` opens/reuses sections and increments per-title iteration. Empty loop rounds can force a new iteration with `{ new: true }`.
- `parallel()`/`pipeline()` are implemented in the runtime globals using the same `agent()` closure; they convert `WorkflowAgentError` to `null` per slot and cap at 4096 items.
- `knowledge` values update the run's knowledge list and a per-attempt map for `recall`.
- `memory` proxies the run's `WorkflowMemorySession`.

### OpenCode gateway (`src/gateway.ts`)

`OpenCodeGateway` is constructed with a structural `GatewayHost` (`session.create/get/update/prompt/wait/context/interrupt`, `event.subscribe`, `agent.list`). The server plugin adapts its `ctx` to this interface; tests supply a fake host that can simulate terminal events, tool calls, interrupts and failures.

For each `run(request)`:

1. Lists agents to validate the requested id (must exist, must not be mode `primary`).
2. Reads the parent session to inherit its model when neither a per-call nor per-agent model is set.
3. Creates the child session with `parentID`, title `[workflow] section[ #round] - label`, chosen agent/model, and metadata `{ workflows: {...}, codemodeAgent: { childID, structured: false, kind: "agent" } }`.
   - **Metadata marker `workflows`** identifies workflow agents (for structured tool checks and debugging).
   - **Quiet-child marker `codemodeAgent`** is OpenCode core's own "Code Mode agent child" marker. Core's `SubagentReport` excludes sessions carrying it from per-child subagent reports (`execution/subagent-report.ts`), so the parent session is not woken once per workflow agent. The marker is written after create via `session.update` because it references the new session id. Workflow children still appear in the TUI Subagents tab and the Desktop subagents activity capsule because those views list running descendant sessions; the Desktop plugin additionally uses `Sessions.SetOwner` to badge them `workflow` and hide them from the sidebar list.
4. Registers the child in `active`/`structuredSessions` before prompting (so the `context` hook exposes `workflow_result` only to active structured children).
5. Loops over up to `1 + retries` turns:
   - Reads the transcript to find the last assistant message id baseline.
   - Installs a terminal-event waiter (`session.execution.succeeded/failed/interrupted`) **before** prompting, prompts the child, and waits for settlement. Wait logic races the terminal event against an abort signal, a timeout timer, and a 1.25 s safety-net poll that checks `session.wait` + new assistant messages in case an event is lost.
   - After settlement, waits for idle and reads the transcript. Assistant errors fail the agent. For unstructured agents, the last assistant message's text parts are returned.
   - For structured agents, the accepted value is taken from `submitStructuredResult` (called by the `workflow_result` tool) or recovered by scanning completed `workflow_result` tool parts in the new transcript. If no valid value exists, a repair prompt with the schema and last tool error is sent; after the final attempt the agent fails with `schema_missing`.
6. Cleans up `active`/`structuredSessions` in `finally`.

The tool `workflow_result` calls `submitStructuredResult(sessionID, result)` which validates with `validateJsonSchema` and stores the accepted value. A `session.hook("context")` listener removes the tool from every model request whose session is not currently an active structured child, and appends the workflow guidance to primary agents' system prompts.

### Script compiler (`src/script.ts`)

`compileWorkflowScript(source)`:

1. Normalizes BOM/line endings, enforces `maxBytes`.
2. Scans leading trivia (whitespace/comments) and requires `export const meta = {`.
3. Extracts the balanced object literal with a string/comment-aware bracket scanner and parses it with a **literal-only parser** (no execution of meta expressions). Validates and normalizes metadata.
4. Replaces the meta statement with whitespace (preserving line numbers) and scans the remaining body with strings/comments masked for `import`/`export` keywords.
5. Compiles with `new AsyncFunction(...paramNames, '"use strict";\n' + body)`. Parameters provide the workflow globals and shadow host globals with `undefined`. `invoke(globals)` calls the compiled function with those values.
6. Returns `{ source, body, meta, scriptHash, filename?, invoke }`.

### Knowledge (`src/knowledge.ts`)

`summarizeValue` prefers a structured result's `summary` field and appends scalar highlights (`verdict`, `status`, `fixed`, `verified`, `integrated`, `count`, `severity`), otherwise compact JSON/string truncation. `buildKnowledgeBrief` composes:

- header (workflow name/description/args),
- prior learning (lessons, recent runs, remembered facts; capped at 40% of budget, max 4,200 chars),
- work completed in this run grouped by section/round (up to 3 passes of shrinking summary lengths, then newest-sections-first accumulation with omitted-section index and a truncation notice).

### Memory (`src/memory.ts`)

One JSON document per workflow name (`slugifyFileName`) under `<project>/.opencode/workflows/memory/`. `WorkflowMemoryStore` caches documents, deduplicates concurrent loads, and serializes writes per name through a promise chain. Mutations update the in-memory document synchronously and queue a write; corrupt files fall back to an empty document with a warning callback. Lessons are whitespace-normalized (600 char cap), deduplicated case-insensitively and trimmed to `maxLessons`; run history keeps the last 12 records. Tests cover persistence across store instances, corrupt files, caps and concurrent writes.

### Persistence and recovery

- Run records live in OpenCode plugin `ctx.storage` under `run:<id>` (JSON encoded; `undefined` fields dropped by `toJsonValue`). `keepRuns` bounds how many runs are kept; older terminal runs are removed from storage too.
- `runtime.init()` loads stored runs at plugin startup. Any run left `queued`/`running`/`paused` is converted to `interrupted` (`resumable: true`), with running sections/agents marked failed/cancelled. The UI shows it with a Resume action; resuming replays the journal (`attempt` increments).
- `runtime.stop()` (plugin unload/reload) aborts live runs with kind `shutdown`, waits up to ~8 s for them to settle/persist as `interrupted`, then flushes writes. Completion notifications are skipped for shutdown.

### Concurrency and limits

- A per-run FIFO `Semaphore` bounds active `gateway.run` calls to `limits.maxConcurrentAgents`. Waiters are abortable; releases drain the queue.
- Pause sets a flag and waiters await a promise resolved by resume/cancel; in-flight agents are not interrupted.
- `maxAgents` is checked synchronously before creating an agent record; the reflection agent bypasses the limit (`ignoreAgentLimit`) so it still runs when a script uses its whole budget.
- Timeouts: per-agent timeout is enforced in the gateway (interrupt + `timeout` error); whole-run timeout aborts the live run with kind `timeout` → status `failed`.

## Server plugin wiring (`src/index.ts`)

Setup order:

1. Resolve options (`resolveOptions`), create memory store, catalog (`resolveProjectWorkflowsDir`, `resolveGlobalWorkflowsDir`, `resolveMemoryDir`), gateway and start its event listener.
2. Create runtime (`RunStore` wrapper paginates `ctx.storage.scan` until `next` is empty), service, register RPC handlers. `onChanged` bumps the runtime revision (used as snapshot version) and emits the RPC `changed` event; `onNotify` delivers the `<background-result kind="workflow">` synthetic message to the calling session.
3. `runtime.init()` to load/reconcile stored runs.
4. Register/update the `workflow-worker` subagent (`mode: "subagent"`, system prompt, color `#7c8cff`, permission deny `workflow` tool appended to the default ruleset so last-match-wins blocks recursive workflows; user-defined permissions for other tools are preserved).
5. Register `workflow` and `workflow_result` tools with `codemode: false`.
6. Register the `/workflow` command: parses `<name> [json args]`, starts the run via the service, records a non-waking synthetic start notice.
7. Register the `context` session hook (hide `workflow_result` for non-structured sessions, append guidance to primary agents' prompts). Primary agents are determined from the agents list at setup; subagents (`general`, `explore`, `workflow-worker`, etc.) do not get the guidance.
8. Cleanup: stop runtime, stop gateway, dispose RPC, flush memory.

## UI integration

### TUI (`src/tui/index.tsx`)

- `Plugin.define({ id: "opencode.workflows.tui", setup })`.
- Registers a `session.panel` slot contribution rendering `<WorkflowPanel>` when `panel.name === "workflows"`, and a global keymap command `workflows.open` with slash `/workflows`, palette entry and suggested flag. The command toggles the panel for the routed session.
- `WorkflowPanel` subscribes to the RPC `changed` event (`rpc.events.on("changed")`), `server.connected` for reconnects, and a 3 s poll fallback. It calls `rpc.snapshot({sessionID}, {location:{directory}})`; directory comes from the session location or plugin location.
- Shows run list with selection, selected run details (description, progress, sections with per-agent rows, shared knowledge, learning, error/result/log), and footer hints. Clicking an agent navigates to its child session (`context.ui.router.navigate`). Keys while focused: `r` refresh, `left/right` select run, `p` pause/resume, `x` cancel active or resume resumable, `escape` close. RPC errors are surfaced as toasts.
- TUI commands are defined in `context.keymap.layer`, enabled reactively when `panel.focused`.

### Desktop GUI (`gui/`)

- `plugin.toml` declares id `workflows`, contract `1.22`, entry `init.js`, capability `server-rpc`, custom icon `icons/workflow.svg`.
- `init.js` caches snapshots per session; `loadSession` calls `Server.RpcAsync("workflows","snapshot",{sessionID},{directory})`, unwraps `{output}` (or `{data:{output}}`/direct), compares a JSON signature to avoid redundant redraws, and bumps a signal. Subscriptions: `Sessions.RoutedChanged`, `Server.Connected`, `Server.OnEvent("rpc.workflows.changed")` (80 ms debounce), plus a `task.wait(2.5)` polling loop. No timers leak: `ctx.Disposing` cancels debounce and clears `Sessions.SetOwner` marks.
- `Sessions.SetOwner(childSessionId, {badge:"workflow", hideFromList:true})` marks each workflow child session; they still appear in the subagents activity capsule/popover (which reads running descendants and displays title/agent) and can be opened from the Workflows panel via `Tabs.Open`.
- Contributions: `AddPanel` (side panel `workflows`, loads on focus, renders via `view.js`), `AddComposerPill` (visible while a run is active or finished within 15 minutes; popover with per-run progress and Pause/Resume/Cancel/Open panel actions), `AddCommand` (`Workflows: Open panel`, `mod+shift+w`, slash `/workflows`, requires session).
- `view.js` renders with semantic tokens only (`surface-1`, `text-strong`, `text-weak`, `status-success/warning/danger`, etc.), wraps output in `view.Memo` keyed by session/version/width/focus, and uses `scrollY` regions rather than building huge trees.

## Cross-platform notes

- All server filesystem access uses `node:fs/promises`, `node:path`, `node:os`; no shell commands, backslash assumptions, or POSIX-only APIs.
- Workflow scripts are plain JS executed in-process via `AsyncFunction`; no shell is involved.
- Tests use `os.tmpdir()` and `fs.mkdtemp` and run on Windows, macOS and Linux in CI.
- GUI files are CommonJS ES2021 as required by Desktop's Psychoscript loader; `.ts`/`.tsx` sources use erasable TypeScript only (no enums/namespaces/parameter properties) so Node's type stripping can run tests directly.

## Security and trust boundaries

- Workflow scripts are authored by the model/user in the local session and run with plugin privileges, but the script gets no module system and no host globals; it can only coordinate agents through the provided API.
- `meta` is parsed as a literal and never evaluated as code; the body is compiled only after module syntax is rejected.
- Agents run with their own configured agents/permissions; the `workflow-worker` inherits OpenCode's default permission ruleset plus a deny on recursive `workflow` launches. Workflow scripts do not bypass OpenCode's per-tool permission checks or sandboxing.
- Structured results are validated against the workflow author's JSON Schema before returning; agents cannot inject arbitrary tool results except through the schema. `workflow_result` is removed from contexts where it is not valid.
- Memory/workflow files are scoped to the project or global OpenCode config directory; workflow names are restricted to safe slugs and file paths are constructed from them without traversal.
- Persisted run records live in OpenCode's plugin storage for the location; no telemetry or network calls are made by the plugin.

## Known limitations

- OpenCode V2 plugin context has no public API for closing/deleting a child session or cancelling background jobs left inside a child; workflow agents finish and remain as readable child sessions in history.
- Pause applies between agent launches; an agent already running completes (use Cancel to interrupt immediately).
- Resume replays statelessly: non-deterministic prompt content (time, random) invalidates cached calls from the first changed prompt.
- The quiet-child marker relies on OpenCode 2.6's `codemodeAgent` metadata convention; future OpenCode versions may change this internal mechanism. If the marker is ignored, workflows still work but the parent session may receive extra per-agent subagent notices.
- GUI contract features used are stable through contract 1.22 (OpenCode Desktop 2.6.7); the GUI plugin API is marked experimental by OpenCode.
