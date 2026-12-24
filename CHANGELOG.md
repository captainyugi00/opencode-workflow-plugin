# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Server plugin (`opencode.workflows`)**:
  - `workflow` tool: `start` (inline script, saved/bundled `name`, or script `path`), `status`, `list`, `cancel`, `pause`, `resume`, `save`, `guide`, `memory`; runs in the background and reports completion as a `<background-result kind="workflow">` message.
  - `workflow_result` structured-output tool, exposed only to active workflow agents with a JSON Schema; validated results are returned to the script.
  - `/workflow <name> [json args]` command to start saved/bundled workflows directly.
  - Built-in `workflow-worker` subagent and system-prompt guidance for primary agents.
- **Workflow script runtime**:
  - Claude-workflows-style plain JS scripts with `export const meta` (literal-only parser) and top-level `await`; no modules/host globals.
  - Globals: `agent()`, `section()`/`phase()`, `parallel()`, `pipeline()`, `log()`, `knowledge` (`remember`/`recall`/`keys`/`entries`), `memory` (`get`/`set`/`delete`/`keys`/`all`/`learn`/`lessons`), `args`, `meta`, `limits`, `console`.
  - Ordered sections with loop iterations (`#2`, `#3`, …), explicit `{ new: true }`, automatic shared-knowledge briefs (budgeted, grouped by section) and agent result summaries.
  - Structured output validation with a dependency-free JSON Schema validator, pre-flight contradiction checks and repair turns.
  - Concurrency semaphore, agent/run timeouts, agent limits, pause/resume, cancellation interrupting children, replay journal, resume for failed/cancelled/interrupted runs and recovery after server restart.
  - Durable project-scoped long-term memory (`<project>/.opencode/workflows/memory/<name>.json`) with automatic retrospective agent extracting lessons after successful runs.
  - Workflow discovery and saving with project → global → bundled precedence and safe slug filenames.
- **Visible subagents**: every agent is a real OpenCode child session (parented to the caller, titled `[workflow] section[ #round] - label`), shown in the built-in Subagents views. Workflow children carry a quiet-child marker so OpenCode does not send a separate per-agent subagent report; the runtime delivers one consolidated workflow report.
- **TUI plugin**: Workflows side panel (`session.panel`) with run selection, sections, agents, shared knowledge, learning/result/error details, click-to-open child sessions, keyboard controls (`←/→`, `p`, `x`, `r`, `Esc`) and `/workflows` command.
- **Desktop GUI plugin**: Workflows side panel, composer pill with progress and Pause/Resume/Cancel/Open panel actions, `mod+shift+w` command and `/workflows` slash command, click-to-open agent child sessions, `workflow` badge/`hideFromList` ownership on child sessions, live RPC events and polling fallback.
- **RPC contract `workflows`**: `snapshot`, `control`, `memory`, `saved` and `changed` event.
- **Built-in `bug-hunt` workflow**: audit → parallel find → adversarial verify → sequential fix → independent proof → integration checks → loop with convergence, carry-over of unverified fixes, durable fixed-bug memory and reflection.
- **Authoring skill and docs**: `skills/workflows/SKILL.md` (and `.opencode/skills/workflows/SKILL.md` for this repo), `docs/workflow-script-api.md`, `docs/architecture.md`, `docs/development.md`, README, CONTRIBUTING, SECURITY, CODE_OF_CONDUCT.
- **Tests and CI**: 50+ unit tests covering script compilation/sandboxing, schema validation, gateway flows, runtime orchestration/replay/self-learning, bug-hunt simulation, service/tools/catalog and GUI formatting; GitHub Actions CI on Ubuntu, Windows and macOS with Node 24.

### Fixed

- (during development) Prevented per-child subagent completion reports from waking the parent for every workflow agent by marking children quiet with OpenCode's `codemodeAgent` metadata marker.
- (during development) Repeated empty loop rounds now use `section(..., { new: true })` in `bug-hunt` so each scan round is a distinct section.
