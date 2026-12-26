# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.2] - 2026-12-26

### Fixed

- Fixed the Desktop Workflows panel, composer pill and popover crashing in OpenCode's Psychoscript GUI runtime with `ReferenceError: Unknown identifier 'Intl'`. `gui/format.js` now formats USD prices, token counts and update-check timestamps with dependency-free helpers instead of `Intl`/locale APIs. Added a regression test forbidding `Intl`, `toLocale*` and `localeCompare` in `gui/*.js`.

## [0.2.1] - 2026-12-25

### Fixed

- Prevented managed self-update from re-installing the same release in a loop when OpenCode re-runs plugin setup without re-importing the new module generation (for example a release that changed only version metadata, or a watcher reload that reused cached modules). An old generation that sees `pendingReload` on disk now reports `installed`/reload-required status and waits for reload or restart instead of downloading the release again; a real reload clears `pendingReload` and reports `justUpdated` once.

## [0.2.0] - 2026-12-25

### Added

- **GitHub auto-update and versioning**: managed installs check GitHub Releases for newer semantic versions on startup and every 6 hours, install automatically while no workflow is active, validate release archives before replacing files atomically with rollback on failure, and surface update state in the RPC snapshot, TUI/Desktop panels and composer pill. `package.json`, `package-lock.json` and `gui/plugin.toml` share one version verified by tests and `scripts/verify-version.mjs`; pushing a `vX.Y.Z` tag runs the release workflow that publishes the GitHub Release used by the updater. Added plugin options `autoUpdate` (default `true`) and `updateCheckIntervalHours` (default `6`), RPC method `update` (`status`/`check`/`apply`/`dismiss`), `workflow({action:"update", mode})` tool action, `scripts/set-version.mjs`, `scripts/release-notes.mjs` and `scripts/install-global.mjs` (one-time migration to the managed install).
- **Per-agent tokens and price**: each workflow agent's OpenCode child session is billed and counted like any other subagent. Live `session.usage.updated` events (plus a polling fallback and final `session.get` totals, with assistant-message summing as fallback) feed each agent record's token breakdown (input, output, reasoning, cache read/write) and USD cost; run totals aggregate all agents including the retrospective and replayed calls. The TUI/Desktop Workflows UIs show tokens + price per agent row, per run (panel meta and composer pill), tool status output, and the `<background-result kind="workflow">` session report gains a top-level `Usage:` line plus a `## Usage` section with total breakdown and one line per agent.
- **Agent feedback → GitHub issues**: active workflow agents can call the embedded `workflow_feedback` tool to report anything not working as it should (bugs or feature gaps). The plugin auto-files a GitHub issue using the repository's issue-template headings, title convention (`bug: ` / `feat: `), labels (`bug`/`enhancement`, `triage`, `workflow-feedback`), dedupe marker, secret/home-path redaction and workflow/agent context; feedback status and issue links are stored on the run and shown in the UI and session report.
- **OpenCode-native UI**: Desktop Workflows panel, empty state, run cards and composer pill popover now follow OpenCode's own visual language (13 pt body and 11 pt metadata type, hairline borders, `bg-base` cards, semantic tokens, native badges/progress bars/collapsibles/ghost icon buttons, USD/token formatting like OpenCode) and TUI panel matches OpenCode's docked panels (raised surface, bold header label, muted counts, footer shortcut bar, inset cards, status colors). Added update banner/pill states and commands `Workflows: Check for updates` / `Workflows: Install update` in both surfaces.
- **Server plugin (`opencode.workflows`)**:
  - `workflow` tool: `start` (inline script, saved/bundled `name`, or script `path`), `status`, `list`, `cancel`, `pause`, `resume`, `save`, `guide`, `memory`, `update`; runs in the background and reports completion as a `<background-result kind="workflow">` message.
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
- **Tests and CI**: 85 unit tests covering script compilation/sandboxing, schema validation, gateway flows, runtime orchestration/replay/self-learning, bug-hunt simulation, service/tools/catalog, update semver/tar/manager behavior, agent feedback validation/formatting/filer, usage tracking and GUI formatting; GitHub Actions CI on Ubuntu, Windows and macOS with Node 24, plus a tag-triggered release workflow.

### Fixed

- (during development) Prevented per-child subagent completion reports from waking the parent for every workflow agent by marking children quiet with OpenCode's `codemodeAgent` metadata marker.
- (during development) Repeated empty loop rounds now use `section(..., { new: true })` in `bug-hunt` so each scan round is a distinct section.
