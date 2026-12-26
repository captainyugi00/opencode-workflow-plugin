# Architecture

This document explains how the plugin is put together and why key decisions were made. For the scripting interface see [workflow-script-api.md](workflow-script-api.md).

## Repository layout

| Path | Purpose |
| --- | --- |
| `src/index.ts` | Server plugin entry (`Plugin.define`, id `opencode.workflows`): wiring, agent registration, tools, `/workflow` command, system guidance, hooks, cleanup. |
| `src/runtime.ts` | Pure orchestration engine: run lifecycle, script execution, sections, semaphore, knowledge entries, journal/replay, pause/cancel/resume, reflection, persistence. Independent of OpenCode via `AgentGateway`, `RunStore`, `WorkflowMemoryStore`. |
| `src/gateway.ts` | OpenCode adapter implementing `AgentGateway`: creates child sessions, prompts them, waits for execution events (with polling fallback), handles timeouts/cancellation, validates `workflow_result` submissions, recovers structured results from transcripts, hides/reveals tools via `isStructuredSession`, exposes `activeAgent` context for `workflow_feedback`, and tracks live/final child token usage and USD cost. |
| `src/feedback.ts` | `workflow_feedback` tool + GitHub issue filer: input validation, template-convention formatting, secret redaction, token resolution (env / `gh auth token`), label ensure, issue dedupe by marker, API create and failure recording. |
| `src/usage.ts` | Token/cost normalization, aggregation and display helpers (compact/full tokens, USD formatting, usage labels). |
| `src/script.ts` | Workflow script compiler: literal-only `meta` parser, source scanner/masking, `AsyncFunction` compilation with shadowed host globals, option validation, prompt schema hints. |
| `src/schema.ts` | Dependency-free JSON Schema validator (draft 2020-12 subset) used for `workflow_result` validation and pre-flight contradiction checks. |
| `src/knowledge.ts` | Shared-knowledge brief builder (budgeted, grouped by section), result summarizer, run summarizer. |
| `src/memory.ts` | Project-scoped, file-backed long-term memory store with serialized writes, dedupe and caps. |
| `src/catalog.ts` | Workflow discovery/save across built-in, global and project layers; metadata parsing for listings; compile on load. |
| `src/paths.ts` | Cross-platform paths for project/global workflows and project memory. |
| `src/prompt.ts` | Prompt framing for agents, reflection prompt, worker system prompt, background report formatting, system guidance. |
| `src/tools.ts` | Agent-facing `workflow` and `workflow_result` tools (actions, summaries, validation, metadata; feedback tool lives in `src/feedback.ts`). |
| `src/guide.ts` | Authoring reference returned by `workflow({action:"guide"})`. |
| `src/rpc.ts` | RPC contract (id `workflows`): `snapshot`, `control`, `memory`, `saved`, `update`, event `changed`. |
| `src/version.ts` | Package version read from `package.json` (single source of truth) and package root path. |
| `src/update/manager.ts` | GitHub release updater: periodic checks, semantic version comparison, managed-install detection, single-flight lock, archive download/validation, atomic file replacement, rollback, persisted update state, `justUpdated` handoff. |
| `src/update/semver.ts` | Dependency-free SemVer parser/comparator and tag normalization. |
| `src/update/tar.ts` | Dependency-free `.tar.gz` reader/extractor with pax/GNU long-name support, path-traversal rejection and size/count limits. |
| `src/index.ts` + `src/rpc.ts` + `src/tools.ts` | Server part export (`.` in package exports). |
| `src/tui/index.tsx` | TUI part (`./tui`): session panel `workflows`, `/workflows` command, keyboard controls, update banner/actions, RPC event subscription and polling fallback. |
| `gui/` | Desktop GUI part (`./gui-experimental`): `plugin.toml`, `init.js` state/RPC/ownership/commands, `view.js` panel + composer pill popover, `format.js` pure helpers, `icons/workflow.svg`. |
| `workflows/bug-hunt.js` | Bundled example/utility workflow. |
| `skills/workflows/SKILL.md` | Authoring skill (also copied to `.opencode/skills/workflows/SKILL.md` so OpenCode sessions in this repo discover it). |
| `scripts/` | Release maintenance: `set-version.mjs` (sync package/lock/plugin.toml), `verify-version.mjs` (CI/tag gate), `release-notes.mjs` (CHANGELOG extraction), `install-global.mjs` (one-time managed-install migration). |
| `test/` | Node test runner unit tests: engine with fake gateway, gateway with fake OpenCode host, script compiler, schema validator, memory/knowledge, catalog/service/tools, bug-hunt simulation, GUI formatting, update semver/tar/manager, feedback validation/filer/tool, usage tracking, package/version checks. |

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
  UI -- RPC snapshot/control/update --> Plugin
  Plugin -- check/download GitHub Releases --> GH[(GitHub)]
  Plugin -- atomic file replace --> Install[(managed install dir)]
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
2. Create runtime (`RunStore` wrapper paginates `ctx.storage.scan` until `next` is empty), service, register RPC handlers. `onChanged` bumps the runtime revision (used as snapshot version), emits the RPC `changed` event and notifies the update manager so deferred auto-updates run once idle; `onNotify` delivers the `<background-result kind="workflow">` synthetic message to the calling session.
3. Create `UpdateManager` (`PLUGIN_VERSION`, `PLUGIN_ROOT`, managed/state dirs, auto-update options, busy callback over active runs, `onChanged` emitting `changed { kind:"update" }`) and `await updateManager.init()`. Snapshot responses include `plugin` metadata and `update` info; RPC `update` maps `UpdateError` codes (`not_managed`, `busy`, `unavailable`, `lock`, `failed`) to RPC errors.
4. `runtime.init()` to load/reconcile stored runs.
5. Register/update the `workflow-worker` subagent (`mode: "subagent"`, system prompt, color `#7c8cff`, permission deny `workflow` tool appended to the default ruleset so last-match-wins blocks recursive workflows; user-defined permissions for other tools are preserved).
6. Register `workflow`, `workflow_result` and `workflow_feedback` tools with `codemode: false`; the `workflow` tool receives the update controller for `action:"update"`, and the feedback tool receives active-agent lookup, run lookup/recording, `FeedbackFiler` (using `feedbackRepo`/`feedbackEnabled`) and OpenCode version/surface context.
7. Register the `/workflow` command: parses `<name> [json args]`, starts the run via the service, records a non-waking synthetic start notice.
8. Register the `context` session hook (hide `workflow_result` from non-structured sessions, hide `workflow_feedback` unless `feedbackEnabled` and the session is an active workflow agent, append guidance to primary agents' prompts). Primary agents are determined from the agents list at setup; subagents (`general`, `explore`, `workflow-worker`, etc.) do not get the guidance.
9. `updateManager.start()` schedules the first release check (~3 s, unref'd timer) and periodic checks when `autoUpdate` is true.
10. Cleanup: stop update manager first (prevents auto-apply during shutdown, aborts in-flight checks/downloads), stop runtime, stop gateway, dispose RPC, flush memory.

### Usage and cost tracking (`src/usage.ts`, `src/gateway.ts`, `src/runtime.ts`)

- OpenCode exposes cumulative session tokens/cost in `session.get` (`SessionInfo.cost`, `SessionInfo.tokens`) and pushes `session.usage.updated` events; assistant messages also carry per-step `tokens`/`cost`.
- `OpenCodeGateway` subscribes to `session.usage.updated` alongside terminal execution events. Each active child maps events to its `AgentRunRequest.onUsage(usage)` callback; a 1.25 s poll during `waitSettled` calls `session.get` as a fallback when events are missed. On settle (success or error) the gateway reads session totals (falling back to summing assistant messages) and reports them before the result resolves. `AgentRunResult.usage` carries the final values.
- `src/usage.ts` normalizes nested/flat token shapes (`input`, `output`, `reasoning`, `cacheRead`, `cacheWrite`) and cost, aggregates totals, and formats values consistently: compact tokens (`18.4k`, `843k`, `1.5M`), full comma-separated counts, and USD prices (2 decimals, 4 for sub-cent amounts).
- The runtime stores `tokens`/`cost` on `WorkflowAgentState` and aggregates run-level `tokens`/`cost` in `WorkflowRunState`/`WorkflowRunSnapshot`. Live `onUsage` updates emit `agent.usage` change events but do not persist on every step; completion/failure/cancellation persists the final totals. Journal entries store the original call's usage so replaying a resumed run restores its cost/tokens without double-billing or losing them. Resuming clears stale totals until replay/execution rebuilds them.
- UI: Desktop agent rows show compact tokens + price with a full breakdown tooltip; run headers and composer pill facts show run totals; TUI agent rows and run meta show the same compact tokens + price. The background report adds `Usage: <tokens> · <cost>` near the header and a `## Usage` section (Total breakdown + one line per agent) before the Result section so truncation preserves it; `workflow({action:"status"})` and `workflow({action:"status", runID})` include the same usage info.
- Feedback: `workflow_feedback` is registered globally and removed from model context unless the session is an active workflow child (and `feedbackEnabled` is true). `FeedbackFiler` builds the issue using the repository's issue-template headings, `bug: `/`feat: ` title prefixes, labels (`bug`/`enhancement`, `triage`, `workflow-feedback`), a hidden `<!-- workflow-feedback:<fingerprint> -->` marker, secret/home-path redaction and workflow/agent/run/version/OS context. Tokens come from `OPENCODE_WORKFLOWS_GITHUB_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN` or `gh auth token`; the filer caches labels/issues for 60 s, creates missing labels with standard colors/descriptions, dedupes by marker and creates issues via `POST /repos/<feedbackRepo>/issues`. Failures become `status:"failed"` records instead of exceptions. `runtime.recordFeedback` stores reports on the run, emits `feedback.recorded` and persists; Desktop/TUI render Feedback blocks with issue links/errors and the session report adds a `Feedback:` summary + `## Feedback` section.

## Updates and versioning

### Versioning and releases

- `package.json` is the source of truth; `src/version.ts` reads it at module load (`PLUGIN_VERSION`, `PLUGIN_ROOT`). `package-lock.json` and `gui/plugin.toml` must match, enforced by `npm test` and `scripts/verify-version.mjs`. `scripts/set-version.mjs` updates all three.
- Versions follow SemVer. A release is a `vX.Y.Z` tag matching `package.json`; `.github/workflows/release.yml` verifies sync/tag, runs checks/tests, extracts the matching `CHANGELOG.md` section with `scripts/release-notes.mjs` and creates the GitHub Release. The tag's source archive is what the updater installs.

### Update manager (`src/update/manager.ts`)

State is persisted to `<data>/opencode/plugin-updates/opencode-workflow-plugin/state.json` (outside the replaceable plugin directory) and contains last check/release metadata, `dismissedVersion`, installed/previous versions, `pendingReload` and `lastUpdate`.

- **Modes**: `managed` when the realpath of `PLUGIN_ROOT` equals the managed directory (`<data>/opencode/plugins/opencode-workflow-plugin`, overridable with `OPENCODE_WORKFLOWS_INSTALL_DIR`); `checkout` when the root contains `.git`; otherwise `external` (e.g. OpenCode's package cache). Only `managed` installs may apply updates.
- **Check**: `GET https://api.github.com/repos/captainyugi00/opencode-workflow-plugin/releases/latest` with ETag/If-None-Match caching, timeout, User-Agent, draft/prerelease guard and semantic tag validation. 404 means no release is published yet (not an error). If the REST API is rate-limited/unavailable, the manager falls back to `GET https://github.com/captainyugi00/opencode-workflow-plugin/releases/latest` and parses the `/releases/tag/<tag>` redirect (no API quota, no release notes); rate-limit failures persist `lastError` and surface `status:"error"` only when both paths fail.
- **Schedule**: `start()` runs a first check after ~3 s and repeats every `updateCheckIntervalHours` (unref'd timers); scheduled checks auto-apply when `autoUpdate` is true, mode is managed, the release is not dismissed and no workflow is active. If busy, the manager remembers the pending version and `notifyActivity` (called on run changes) schedules the install after runs finish. Manual RPC/tool checks do not auto-apply.
- **Apply**: single-flight promise; lock file with `wx` + stale-lock recovery; busy guard; archive URL `https://github.com/<repo>/archive/refs/tags/<tag>.tar.gz`; download timeout and size cap; `extractTarGz` with strip-1, traversal rejection, symlink skipping, file/byte limits; verify required files and `package.json`/`gui/plugin.toml` equal the target version; recursive backup (excluding `node_modules`/`.git`); `mirrorTree` writes each file via temp + rename and prunes stale entries; on any failure the backup is mirrored back and an error is returned; on success state records `installedVersion`, `previousVersion`, `installedAt`, `pendingReload`, `lastUpdate`.
- **Reload handoff**: replacing files in a local plugin directory triggers OpenCode's source watcher, which re-imports the plugin. The new generation's `init()` sees `pendingReload && installedVersion === currentVersion`, clears `pendingReload` and exposes in-memory `justUpdated {from,to,at}` for 15 minutes so UI toasts confirm the update once. If setup runs again with the old cached module generation (watcher reused cached modules, or the release changed only version metadata), `init()` sees `pendingReload && installedVersion !== currentVersion` and keeps an in-memory `installedPendingReload` flag: the manager reports `status:"installed"`, `available:false` and does not download/apply the same release again until a real reload or restart. Until either reload happens, the old generation shows a reloading/restart hint.
- **Dismissal**: `dismiss(version)` stores `dismissedVersion`; a newer release clears it; a manual `force` check clears dismissal for the same version.

## UI integration

### TUI (`src/tui/index.tsx`)

- `Plugin.define({ id: "opencode.workflows.tui", setup })`.
- Registers a `session.panel` slot contribution rendering `<WorkflowPanel>` when `panel.name === "workflows"`, plus global palette commands: `Workflows: Open panel` (`/workflows`), `Workflows: Check for updates`, `Workflows: Install update`.
- `WorkflowPanel` follows OpenCode's docked panel conventions (diff viewer): panel background `theme.background.raised.base` (or `base` fullscreen), header with `theme.text.action.secondary.base` bold title, muted counts/version, no heavy chrome; cards use `theme.background.raised.high` when docked; footer on `theme.background.base` with colored shortcut keys + muted labels.
- It subscribes to RPC `changed`, `server.connected`, and a 3 s poll fallback; requests `snapshot`; shows update banner/status, run selector rows, selected run card (status, usage meta, sections with agent rows including tokens/price, shared knowledge, feedback with issue links, retrospective, error, result, log), click-to-open agent sessions, and keyboard controls (`←/→`, `p`, `x`, `r`, `c` check, `u` update when installable, `d` dismiss, `Esc`).
- Update RPC responses and `justUpdated` trigger one-time toasts (module-level dedupe per version/timestamp) and refresh the snapshot.

### Desktop GUI (`gui/`)

- `plugin.toml` declares id `workflows`, contract `1.22`, entry `init.js`, capability `server-rpc`, custom icon `icons/workflow.svg`.
- `init.js` caches snapshots per session; `loadSession` calls `Server.RpcAsync("workflows","snapshot",{sessionID},{directory})`, unwraps `{output}` (or `{data:{output}}`/direct), compares a JSON signature to avoid redundant redraws, and bumps a signal. Subscriptions: `Sessions.RoutedChanged`, `Server.Connected`, `Server.OnEvent("rpc.workflows.changed")` (80 ms debounce), plus a `task.wait(2.5)` polling loop. No timers leak: `ctx.Disposing` cancels debounce and clears `Sessions.SetOwner` marks.
- Update actions call RPC `update` (`check`/`apply`/`dismiss`), update cached snapshot/global update state, announce toasts once per version/`justUpdated` timestamp, and expose command palette entries `Workflows: Check for updates` and `Workflows: Install update`. `Links.Open` opens release notes.
- `Sessions.SetOwner(childSessionId, {badge:"workflow", hideFromList:true})` marks each workflow child session; they still appear in the subagents activity capsule/popover (running descendants) and can be opened from the Workflows panel via `Tabs.Open`.
- Contributions: `AddPanel` (side panel `workflows`, loads on focus, renders via `view.js`), `AddComposerPill` (run pill while a run is active or finished within 15 minutes; also shows an update/restart pill when an update is active and no run pill takes precedence; popover with run progress/actions, update actions and version footer), `AddCommand` (`Workflows: Open panel` with `mod+shift+w` and `/workflows`, plus update commands).
- `view.js` renders with semantic tokens only and mirrors OpenCode's native components (Review/Usage/Goal patterns): frozen 13 pt/11 pt text styles, `ui.frame` cards on `bg-base` with 0.5 `border-base` edges, 8 pt radius, `ui.badge`, `ui.progressBar`, `ui.collapsible` details (shared knowledge, feedback with clickable issue links, retrospective, result, log), `ui.iconButton` ghost refresh, centered empty state with icon/title/description, update banner fills (`status-info-bg`, `status-danger-bg`, `status-success-bg`), Goal-style popover with hairline dividers. Agent rows show compact tokens/price with breakdown tooltips; run meta/pill facts show totals and feedback counts. Render output is wrapped in `view.Memo`; scroll regions use `scrollY`.
- Pure helpers in `gui/format.js` normalize plugin/update/usage/feedback fields, compute banner copy/tone/actions/footer/pill text, feedback labels/tones and format durations/statuses/tokens/USD; covered by `test/gui-format.test.ts`.

## Cross-platform notes

- All server filesystem access uses `node:fs/promises`, `node:path`, `node:os`; no shell invocations, backslash assumptions, or POSIX-only APIs. The only child process call is the optional `execFile("gh", ["auth", "token"])` fallback for feedback authentication (no shell, 4 s timeout, ignored if `gh` is missing).
- Workflow scripts are plain JS executed in-process via `AsyncFunction`; no shell is involved.
- Tests use `os.tmpdir()` and `fs.mkdtemp` and run on Windows, macOS and Linux in CI.
- GUI files are CommonJS ES2021 as required by Desktop's Psychoscript loader; `.ts`/`.tsx` sources use erasable TypeScript only (no enums/namespaces/parameter properties) so Node's type stripping can run tests directly.
- Desktop GUI files run in Psychoscript, which has no `Intl` or locale string APIs (`toLocaleString`, `toLocaleTimeString`, `localeCompare`). Format prices, grouped counts and timestamps manually in `gui/format.js`; `test/project.test.ts` guards this.

## Security and trust boundaries

- Workflow scripts are authored by the model/user in the local session and run with plugin privileges, but the script gets no module system and no host globals; it can only coordinate agents through the provided API.
- `meta` is parsed as a literal and never evaluated as code; the body is compiled only after module syntax is rejected.
- Agents run with their own configured agents/permissions; the `workflow-worker` inherits OpenCode's default permission ruleset plus a deny on recursive `workflow` launches. Workflow scripts do not bypass OpenCode's per-tool permission checks or sandboxing.
- Structured results are validated against the workflow author's JSON Schema before returning; agents cannot inject arbitrary tool results except through the schema. `workflow_result` is removed from contexts where it is not valid.
- Memory/workflow files are scoped to the project or global OpenCode config directory; workflow names are restricted to safe slugs and file paths are constructed from them without traversal.
- Persisted run records live in OpenCode's plugin storage for the location; network calls are: optional GitHub Releases update checks/downloads, and GitHub issue filing for explicit `workflow_feedback` reports from running agents (`POST /repos/<feedbackRepo>/issues`, label/issue reads). No telemetry is sent.
- Agent feedback security: `workflow_feedback` is exposed only inside active workflow agent sessions (or disabled), reports are limited per run, input lengths are bounded, common token patterns and home paths are redacted before posting, and GitHub auth tokens are used only in server-side API headers (never returned to agents/logs). Issue bodies include workflow/agent metadata but not repository file contents unless the agent puts redacted snippets into its report.
- Updater integrity: release archives come only from the fixed repository over HTTPS, are limited in size/file count/bytes, reject absolute/`..` paths and symlinks, must contain `opencode-workflow-plugin` with matching `package.json` and `gui/plugin.toml` versions and required files, are staged outside the plugin directory in the user data root, and are applied with atomic per-file renames + rollback. The updater never executes release scripts (no `npm install`/`postinstall`).

## Known limitations

- OpenCode V2 plugin context has no public API for closing/deleting a child session or cancelling background jobs left inside a child; workflow agents finish and remain as readable child sessions in history.
- Pause applies between agent launches; an agent already running completes (use Cancel to interrupt immediately).
- Resume replays statelessly: non-deterministic prompt content (time, random) invalidates cached calls from the first changed prompt.
- The quiet-child marker relies on OpenCode 2.6's `codemodeAgent` metadata convention; future OpenCode versions may change this internal mechanism. If the marker is ignored, workflows still work but the parent session may receive extra per-agent subagent notices.
- GUI contract features used are stable through contract 1.22 (OpenCode Desktop 2.6.7); the GUI plugin API is marked experimental by OpenCode.
- Self-update only applies to the managed install directory. Git checkouts and OpenCode's package cache are read-only to the updater; `npm run install:global` performs a one-time migration from a checkout to the managed copy. Reload after replacement relies on OpenCode's local-plugin watcher; if it does not fire, the old generation reports `status:"installed"` and asks for a restart.
- GitHub Releases API is unauthenticated (60 requests/hour/IP); checks are cached with ETags, spaced by `updateCheckIntervalHours` (default 6 h), and fall back to the `github.com/<repo>/releases/latest` redirect when the API is rate-limited. Offline failures surface an error state without affecting workflow execution.
