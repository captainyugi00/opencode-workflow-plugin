# opencode-workflow-plugin

[![CI](https://github.com/captainyugi00/opencode-workflow-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/captainyugi00/opencode-workflow-plugin/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![OpenCode 2.6+](https://img.shields.io/badge/OpenCode-2.6%2B-111111)](https://opencode.ai)

Workflows for [OpenCode](https://opencode.ai): script-orchestrated swarms of subagents with ordered sections, parallel fan-out, shared knowledge passed from agent to agent, verification loops, pause/cancel/resume, and persistent self-improvement across runs.

A workflow is a JavaScript script (written by the main agent for your task) that the plugin runs in the background. Each `agent()` call is a real OpenCode child session, so every workflow agent shows up in the **same Subagents view** as ordinary subagents, while a dedicated **Workflows** view shows the sections, agents, shared knowledge and controls.

> **Works on Windows, macOS and Linux.** Everything in the runtime uses cross-platform Node APIs; there are no shell-script or POSIX-only dependencies. CI runs on all three platforms.

## Features

- **Scripted orchestration** — write a workflow as a plain JS script with `export const meta = {...}` and top-level `await`: `agent()`, `section()`, `parallel()`, `pipeline()`, `log()`, `knowledge`, `memory`, `args`, `limits`. Saved scripts are reusable, shareable and versionable (`.opencode/workflows/<name>.js`).
- **Sections and loops** — phases are tracked live; looping a section creates round `#2`, `#3`, … in the UI and in the shared state.
- **Real subagents, visible everywhere** — every agent is a child session parented to the calling session. It appears in the TUI **Subagents** tab and the Desktop subagents activity capsule/capsule popover like any other subagent. Titles carry `[workflow] section - task`; Desktop also badges child sessions `workflow` and keeps them out of the sidebar session list.
- **Shared knowledge between agents** — every agent automatically receives a bounded brief of what earlier sections produced, plus explicit notes (`knowledge.remember`) and learned lessons. Agents do not need to re-read code other agents inspected. `agent(..., { schema })` returns validated structured JSON through the `workflow_result` tool.
- **Self-improving / self-learning** — per-workflow long-term memory (`memory.get/set/learn`) lives in the project. After a successful run a retrospective agent extracts reusable lessons (toggle with `learning.reflect`), and the next run injects lessons, recent run summaries and remembered facts into every agent's brief.
- **Resilient execution** — concurrency limits, agent limits, per-agent and per-run timeouts, pause/resume, cancellation that interrupts children, server-restart recovery, and a replay journal so resuming a failed/cancelled/interrupted run returns cached results for completed agent calls and reruns from the first changed call.
- **Built-in `bug-hunt` workflow** — the full audit → find bugs → verify bugs → fix → verify fixes → integrate loop that repeats until a round finds nothing new, carrying unresolved bugs forward and remembering fixed bugs across runs.
- **First-class UI** — TUI panel + `/workflows` command; Desktop side panel + composer pill + `mod+shift+w` + `/workflows`; RPC events for live updates. Per-agent and per-run token usage (input/output/reasoning/cache) and USD price are shown like OpenCode's own session/subagent UI, and reported in each workflow's session report.
- **Agent feedback → GitHub issues** — active workflow agents can call the embedded `workflow_feedback` tool to report anything not working as it should (bugs or feature gaps). The plugin automatically files a well-formed GitHub issue using the repository's issue-template headings, title convention (`bug: ` / `feat: `), labels (`bug`/`enhancement`, `triage`, `workflow-feedback`), deduplication marker, secret/home-path redaction and workflow/agent context; feedback status and issue links are recorded in the run, UI and session report.
- **Safe defaults** — workflow scripts cannot import modules or touch the filesystem/shell/network directly (agents do that), host globals are shadowed, schemas are validated before agents start, and structured results are validated before returning.

## Install

Requirements: OpenCode **2.6+** (V2 plugin API, tested on 2.6.7) and Node.js 22.18+ for development/tests.

### Managed install — auto-updates from GitHub (recommended)

The plugin can manage its own installed copy and update it directly from GitHub Releases without cloning or pulling again:

1. Put the plugin files (a checkout or an extracted [release archive](https://github.com/captainyugi00/opencode-workflow-plugin/releases)) in the managed directory:
   - Windows/macOS/Linux: `~/.local/share/opencode/plugins/opencode-workflow-plugin` (respects `XDG_DATA_HOME`; override with `OPENCODE_WORKFLOWS_INSTALL_DIR`).
2. Point `opencode.jsonc` at that absolute path:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-workflow-plugin-managed",
      "options": {
        "autoUpdate": true,
        "updateCheckIntervalHours": 6
      }
    }
  ]
}
```

If you already installed the plugin from a git checkout in your global config, run this once from the checkout:

```sh
npm run install:global
```

That copies the current files into the managed directory, or the default managed directory on your platform, and rewrites the plugin path in your global `opencode.jsonc` if it points at the checkout. Restart OpenCode once; from then on updates download from GitHub automatically.

How updates work on a managed install:

- On startup and every `updateCheckIntervalHours` (default 6), the server checks the latest GitHub Release (`vX.Y.Z`).
- When a newer release exists, it downloads the release archive from GitHub, verifies `package.json`/`gui/plugin.toml` versions and required files, backs up the current files, replaces them atomically and rolls back on failure.
- Updates wait while a workflow run is active and install as soon as all runs are idle. OpenCode's local-plugin watcher reloads the plugin automatically; restart OpenCode if it does not.
- The Workflows panel, composer pill, `/workflows` screen, Desktop commands (`Workflows: Check for updates`, `Workflows: Install update`) and `workflow({action:"update", mode:"status"|"check"|"apply"|"dismiss"})` surface and control the update. Set `"autoUpdate": false` to disable checks and automatic installs.
- Update state, staging and backups live outside the plugin directory under `~/.local/share/opencode/plugin-updates/opencode-workflow-plugin` (or `$XDG_DATA_HOME`).

### Local checkout (development)

```jsonc
// opencode.jsonc (global or project)
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-workflow-plugin",
      "options": {
        "maxConcurrentAgents": 8
      }
    }
  ]
}
```

A relative path such as `"./tools/opencode-workflow-plugin"` works too. A package with server, TUI and GUI parts is loaded from one entry; the TUI and Desktop parts load automatically where available. A checkout copy can still check GitHub Releases and show available updates, but it will not overwrite your working tree — move to the managed install above for automatic updates.

### From npm (after publishing)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-workflow-plugin"]
}
```

### Optional authoring skill

The plugin already appends a short workflow note to primary agents' system prompts and exposes `workflow({action:"guide"})`. For the full authoring playbook as a discoverable skill, copy [`skills/workflows/SKILL.md`](skills/workflows/SKILL.md) into `.opencode/skills/workflows/SKILL.md` (project, shown in this repo) or `~/.config/opencode/skills/workflows/SKILL.md` (global).

## Quick start

Ask the main agent:

```text
Use the bug-hunt workflow on src/ with maxRounds 3, then summarize what was fixed.
```

or start a saved/bundled workflow directly from the command palette:

```text
/workflow bug-hunt {"target":"src","maxRounds":3}
/workflow bug-hunt {"target":"src","testCommand":"npm test","focus":"auth and data loss"}
```

The agent can also write a task-specific workflow on the fly:

```json
{ "action": "start", "script": "export const meta = { name: \"audit\", description: \"Audit routes\" } ..." }
```

Watch progress:

- **TUI**: `/workflows` opens the Workflows panel (side panel). `←`/`→` selects runs, `p` pauses/resumes, `x` cancels (or resumes a resumable run), `r` refreshes, `c` checks GitHub for updates, `u` installs an available update, `d` dismisses it, `Esc` closes. The **Subagents** tab shows workflow agents as they run.
- **Desktop**: open the **Workflows** side panel from the session tab bar, press `mod+shift+w`, run `/workflows`, or click the **Workflows** pill above the composer. The panel and pill show update progress/availability (and an update pill appears when a new release is ready). The same running agents appear in the normal subagents activity list above the composer. Clicking an agent in the Workflows panel opens its child session. `Workflows: Check for updates` and `Workflows: Install update` are in the command palette.
- **Agent**: when a background run finishes, fails or is cancelled, a `<background-result kind="workflow" ...>` message is delivered to the calling session. The main agent does not need to poll. The report includes total and per-agent token counts (input/output/reasoning/cache read/write) and USD cost under `Usage:` / `## Usage`. Agents can also call `workflow({action:"update", mode:"status"|"check"|"apply"|"dismiss"})`.

## Script example

```js
export const meta = {
  name: "audit-routes",
  description: "Audit every route handler for missing auth checks",
  sections: ["Discover", "Audit", "Verify"],
  learning: { enabled: true, reflect: true },
  limits: { maxConcurrentAgents: 8, maxAgents: 200 },
}

section("Discover")
const found = await agent("List every route file under src/routes/.", {
  label: "discover",
  agent: "explore",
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
  agent(`Audit ${file} for missing authentication checks. Report concrete evidence.`, {
    label: file,
    schema: FINDINGS_SCHEMA,
  }),
)
return audits.filter(Boolean)
```

Read the complete reference in [docs/workflow-script-api.md](docs/workflow-script-api.md), or call `workflow({ action: "guide" })` from any agent.

## Built-in `bug-hunt`

`workflows/bug-hunt.js` implements:

1. **Audit** — one exploration agent maps the repository into areas (once per run).
2. **Find bugs** — parallel agents per area hunt for hidden defects, avoiding bugs already fixed in earlier rounds/runs.
3. **Verify bugs** — independent adversarial verifiers confirm or reject each candidate (only confirmed bugs move on).
4. **Fix** — sequential fixer agents apply minimal fixes (avoiding concurrent edits), one per confirmed bug.
5. **Verify fixes** — independent verifier agents prove each fix by inspecting the diff and running tests/reproductions.
6. **Integrate** — one agent reviews the combined changes, runs the repository checks (or `testCommand`), resolves integration fallout, and reports remaining issues.
7. **Loop** — back to **Find bugs** with updated shared knowledge until two scans find nothing new or `maxRounds` is reached. Unverified fixes carry into the next round with their failure notes.

Arguments (all optional): `target` (default `"."`), `focus`, `maxRounds` (default 4, max 8), `maxAreas` (6), `maxFindings` (12), `testCommand` (e.g. `"npm test"`), `commit` (default `false`). Verified bugs are stored in durable memory (`fixedBugs`) so future runs skip them, and the retrospective agent saves lessons. Reflection can be turned off globally with the plugin option `autoReflect: false` (or per saved copy of the script with `learning: { reflect: false }`).

## How it works

```
User / agent
   │  workflow tool, /workflow, or UI control
   ▼
Server plugin ── script runtime ── sections / knowledge / memory / journal
   │  agent()                      │
   │                               └─ shared knowledge brief + framed prompt
   ▼
OpenCode child sessions (workflow-worker, explore, custom subagents)  ◄── Subagents view
   │  workflow_result tool (schema agents)
   ▼
Run state (ctx.storage) + RPC events ──► TUI panel / Desktop panel + composer pill
```

- **Main session stays responsive**: runs are background tasks; completion is delivered as a background-result synthetic message.
- **Agents are real child sessions** created with `parentID` = calling session, the chosen subagent id, the caller's model (or an override), a title like `[audit-routes] Audit - src/routes/users.ts`, and workflow metadata. A quiet-child marker prevents OpenCode from sending a separate subagent report per child; the workflow runtime sends one consolidated report when the run finishes.
- **Resumability**: completed agent calls are stored in a replay journal keyed by call sequence + prompt/options fingerprint. Pausing stops new agents from starting while in-flight agents finish; cancelling interrupts children immediately. After a server restart, active runs become `interrupted` and can be resumed from the journal.

See [docs/architecture.md](docs/architecture.md) for the full design.

## Configuration

Plugin options go in the object form of the `plugins` entry:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-workflow-plugin",
      "options": {
        "maxConcurrentAgents": 8,
        "autoReflect": true,
        "injectGuidance": true
      }
    }
  ]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `maxConcurrentAgents` | `8` | Default cap on agents running at once in a run (1–32). Scripts can lower/raise via `meta.limits.maxConcurrentAgents` (hard cap 32). |
| `maxAgentsPerRun` | `250` | Default cap on `agent()` calls per run (1–2000); overridable via `meta.limits.maxAgents`. |
| `agentTimeoutMs` | `2700000` (45m) | Per-agent attempt timeout (1s–24h). Scripts may set `timeoutMs` per call. |
| `runTimeoutMs` | `21600000` (6h) | Whole-run timeout (10s–7d). |
| `autoReflect` | `true` | Run the retrospective agent after successful runs. Can also be disabled per workflow with `meta.learning.reflect = false`. |
| `injectGuidance` | `true` | Append the short workflow note to primary agents' system prompts. |
| `maxKnowledgeChars` | `12000` | Budget for the shared-knowledge brief injected into each agent prompt. |
| `maxLessons` | `30` | Lessons retained per workflow in long-term memory. |
| `maxLessonsInPrompt` | `12` | Most recent lessons included in each brief. |
| `defaultAgent` | `"workflow-worker"` | Subagent used when a script does not name one. Registered by the plugin. |
| `defaultModel` | caller's model | Default `providerID/modelID[#variant]` for agents. |
| `reflectionAgent` | `defaultAgent` | Subagent used for the retrospective step. |
| `agentRetries` | `1` | Default structured-output repair turns (0–3). |
| `workflowsDir` | `.opencode/workflows` | Project workflows directory (absolute, or relative to the project). |
| `globalWorkflowsDir` | `~/.config/opencode/workflows` | Personal workflows directory. |
| `maxScriptBytes` | `262144` | Maximum workflow script size. |
| `keepRuns` | `100` | Persisted runs kept per location (bounded storage). |
| `maxReportChars` | `24000` | Maximum size of the background completion report. |
| `autoUpdate` | `true` | Check GitHub Releases on startup and periodically; self-install updates on managed installs when idle. `false` disables automatic checks and installs (manual check/apply still works). |
| `updateCheckIntervalHours` | `6` | Hours between automatic GitHub release checks (1–168). |
| `feedbackEnabled` | `true` | Expose `workflow_feedback` to active workflow agents and auto-file GitHub issues. `false` hides/disables the tool and context hook. |
| `feedbackRepo` | `"captainyugi00/opencode-workflow-plugin"` | GitHub `owner/repo` that receives agent feedback issues. |
| `feedbackMaxPerRun` | `5` | Maximum feedback submissions recorded per workflow run (0–20). Prevents runaway agents from filing many issues. |

Workflow scripts are discovered with precedence **project** (`.opencode/workflows/*.js`) → **global** (`~/.config/opencode/workflows/*.js`) → **bundled** (`workflows/*.js` in this package), matching by `meta.name`. Save a script with `workflow({action:"save", script})` or `{action:"save", runID}`; `scope: "global"` writes to the global directory.

Long-term memory lives in `<project>/.opencode/workflows/memory/<name>.json` (project-scoped so lessons about one repository never leak into another). Add `.opencode/workflows/memory/` to `.gitignore` if you do not want to commit learned lessons.

## Tools, commands and RPC

- `workflow` tool (actions: `start`, `status`, `list`, `cancel`, `pause`, `resume`, `save`, `guide`, `memory`, `update`). `workflow-worker` is denied this tool to avoid recursive swarms. `update` accepts `mode: "status" | "check" | "apply" | "dismiss"`.
- `workflow_result` tool: only available to workflow agents running with a schema while they are active.
- `workflow_feedback` tool: exposed only to active workflow agent child sessions while `feedbackEnabled` is true. Running agents use it to report plugin/tooling bugs (`kind:"bug"`) or missing capabilities (`kind:"feature"`) with summary, details, expected behavior/proposed solution, reproduction, evidence, area and severity; details are in the “Agent feedback issues” section below.
- `/workflow <name> [json args]` server command starts a saved/bundled workflow directly in the background.
- `/workflows` opens the Workflows panel (TUI and Desktop); Desktop also binds `mod+shift+w` and adds the Workflows side panel, composer pill and update commands. TUI palette adds `Workflows: Check for updates` and `Workflows: Install update`.
- RPC contract id `workflows`: `snapshot`, `control`, `memory`, `saved`, `update` (`action: "status" | "check" | "apply" | "dismiss"`), plus the `changed` event (used by the TUI and Desktop plugins). See `src/rpc.ts`.

## Updates and versioning

- **Versioning**: the version lives in `package.json` (the server reads it at runtime via `src/version.ts`), with `package-lock.json` and `gui/plugin.toml` kept in sync by `npm run set-version -- X.Y.Z` and checked by `npm test` plus `npm run version:check`. Versions follow [SemVer](https://semver.org/).
- **Releases**: push a tag `vX.Y.Z` matching `package.json`. The `Release` GitHub Actions workflow verifies the tag and version sync, runs typecheck/tests, extracts the `CHANGELOG.md` section and publishes the GitHub Release. That release's tag archive is what the updater downloads.
- **Detection**: the server keeps update state (`idle`/`checking`/`available`/`applying`/`installed`/`error`) and includes `plugin` + `update` in every RPC snapshot; changed updates emit the RPC `changed` event with `kind: "update"`. Desktop/TUI show a banner, footer status, composer/update pill, toasts and command palette actions; `workflow({action:"update"})` reports the same information to agents. When the GitHub REST API is rate-limited, the release tag is resolved from the `github.com/<repo>/releases/latest` redirect instead of failing the check.
- **Install safety**: updates only run from managed installs, never while workflows are active, use a single lock, validate the archive version and required files, extract with path-traversal and size protections, replace files atomically, preserve `node_modules`/`.git`, and restore the previous copy on any failure. The state file records `justUpdated` so the UI confirms the new version after OpenCode reloads the plugin.
- **Non-managed copies** (git checkouts, OpenCode's package cache) can detect updates and open release notes but return a clear `not_managed` error for installs; use the managed install for automatic updates.

### Agent feedback issues

While a workflow agent is running, its tool list includes `workflow_feedback` (and never when it is not an active workflow child). Calling it validates a concise report and immediately files or deduplicates a GitHub issue:

- **Conventions**: `kind:"bug"` uses title `bug: <summary>`, labels `bug`, `triage`, `workflow-feedback` and the repository bug-report template headings (`OpenCode version and surface`, `Plugin version / commit`, `Area`, `What happened?`, `What did you expect?`, `Minimal reproduction`, `Evidence and notes`, `Workflow agent context`). `kind:"feature"` uses `feat: <summary>`, labels `enhancement`, `triage`, `workflow-feedback` and the feature-request headings (`Problem or use case`, `Proposed solution`, `Alternatives considered`, `Surface`, `Additional context`). Missing labels are created automatically with standard colors/descriptions. A hidden `<!-- workflow-feedback:<fingerprint> -->` marker enables dedupe across runs: an existing open/closed issue with the same fingerprint is matched instead of creating a duplicate.
- **Context**: each issue includes plugin version, OpenCode version/surface, OS, workflow name/run/attempt/status, section/round, agent label/type/model and child session ID. Common secret shapes (GitHub/OpenAI/Slack/AWS tokens, Bearer headers) and the local home directory are redacted automatically before posting; agents are instructed never to include secrets or private code.
- **Auth**: the filer takes a token from `OPENCODE_WORKFLOWS_GITHUB_TOKEN`, `GITHUB_TOKEN` or `GH_TOKEN`, or falls back to `gh auth token` when the GitHub CLI is signed in. If no token is available or GitHub errors, the feedback is still recorded on the run with `status:"failed"` and the error, and the agent gets a clear message instead of crashing.
- **Limits/UI/report**: at most `feedbackMaxPerRun` (default 5) submissions are recorded per run; feedback is stored in run snapshots, shown in the TUI/Desktop Feedback panel block (click a filed issue to open it in Desktop) and in the session background report as `Feedback: N report(s) (...)` plus a `## Feedback` section with issue links. `workflow({action:"status"})` includes the same report statuses.

## Documentation

- [Workflow script API](docs/workflow-script-api.md) — complete scripting reference, patterns and gotchas.
- [Architecture](docs/architecture.md) — components, lifecycle, persistence, UI integration, safety.
- [Development](docs/development.md) — build/test, local integration testing, conventions, release process.

## Contributing

Issues and PRs are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Commits follow [Conventional Commits](https://www.conventionalcommits.org/); CI runs typecheck and tests on Windows, macOS and Ubuntu with Node 24.

## License

[MIT](LICENSE)
