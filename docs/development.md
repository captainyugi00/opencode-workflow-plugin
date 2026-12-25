# Development

## Prerequisites

- Node.js **22.18+** (CI uses Node 24). Tests run directly on `.ts` files using Node's built-in type stripping, so the sources avoid non-erasable TypeScript syntax (`enum`, `namespace`, parameter properties, `import =`).
- OpenCode **2.6+** if you want to run the plugin in OpenCode (CLI or Desktop).

## Setup

```sh
npm install
npm run check      # typecheck (server + TUI + Desktop GUI) and all tests
npm run version:check # package.json / package-lock.json / gui/plugin.toml sync
npm run typecheck  # tsc for tsconfig.json and tsconfig.gui.json
npm test           # node --test test/*.test.ts
npm run test:watch
```

The package exports TypeScript/TSX sources directly (`"exports"` in `package.json`); OpenCode transpiles plugin entries on load, so there is no build step. `files` includes `src`, `gui`, `workflows`, `skills`, `docs` for publishing.

Formatting and linting are intentionally minimal (no Prettier/ESLint dependency): `tsc --strict` covers the TypeScript and JSDoc-checked GUI files, and tests cover behavior. Match the style of the surrounding file (2 spaces, no semicolons in `.ts`, semicolons in `gui/*.js` which follows the Desktop common style).

## Testing strategy

- **Pure modules** (`schema`, `script`, `knowledge`, `memory`, `gui/format`) are unit tested directly.
- **Runtime** (`test/runtime.test.ts`) uses `FakeGateway` and `FakeRunStore` to test orchestration, sections/iterations, shared knowledge, concurrency limits, null-on-failure semantics in `parallel`/`pipeline`, pause/resume/cancel, journal replay (including changed-prompt invalidation), reflection/self-learning, limits, shutdown/interruption and restart reconciliation without any model calls.
- **Gateway** (`test/gateway.test.ts`) uses `FakeHost` implementing the OpenCode `GatewayHost` contract: event-driven completion, polling fallback hooks, structured output through `submitStructuredResult`, transcript recovery, repair prompts, agent/model validation, errors, cancellation, timeout and shutdown.
- **Service/tools/catalog** (`test/service.test.ts`) tests discovery precedence, saving, validation, tool actions and session scoping.
- **Built-in `bug-hunt`** (`test/bug-hunt.test.ts`) simulates the full multi-round loop, carry-over of unverified fixes, durable fixed-bug memory and reflection.
- **GUI helpers** (`test/gui-format.test.ts`) cover formatting/status/pill/normalization logic and update banner/footer/pill copy. (`gui/format.js` is CommonJS, while the package is ESM; the test copies it to a `.cjs` temp file.)
- **Updates** (`test/update.test.ts`) cover SemVer parsing/precedence, tar.gz extraction (pax headers, GNU long names, ustar prefixes, traversal/symlink rejection, limits), and `UpdateManager` with an injected fake fetch: release checks/ETag caching/404/HTTP errors, managed vs checkout mode detection, dismiss/supersede, busy deferral + scheduled auto-apply, archive version validation, atomic replacement, rollback on tree conflict, preserved `node_modules` and `justUpdated` handoff after reload. No network calls are made by tests.
- **Usage** (`test/gateway.test.ts`, `test/runtime.test.ts`, `test/project.test.ts`, `test/gui-format.test.ts`): live `session.usage.updated` events, final session totals, assistant-message fallback summing, runtime aggregation/run snapshots/journal replay, report `## Usage` section, and GUI token/USD formatting.
- **Feedback** (`test/feedback.test.ts`): input validation, template-convention title/labels/body, secret/home-path redaction, token resolver env/`gh auth token`, fake GitHub API flow (label creation, issue creation, marker dedupe, failure/no-token/offline handling), tool active-agent/limit guards and runtime snapshot recording. Real end-to-end issue filing is verified in the manual integration recipe.
- **Version sync** (`test/project.test.ts`) asserts `package.json`, `package-lock.json` and `gui/plugin.toml` agree and versions are valid semver.

### Manual integration test in OpenCode

1. Create a temporary project folder with `.opencode/opencode.json`:

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["C:/absolute/path/to/opencode-workflow-plugin"]
   }
   ```

2. Start an isolated server in that folder:

   ```sh
   opencode serve --port 4098 --hostname 127.0.0.1
   ```

3. Call the RPC (response is wrapped in `{"output": ...}`):

   ```sh
   curl -X POST "http://127.0.0.1:4098/api/rpc/workflows/saved?location%5Bdirectory%5D=<encoded-project-path>" \
     -H "Authorization: Basic $(printf 'opencode:%s' "$OPENCODE_PASSWORD" | base64)" \
     -H "Content-Type: application/json" -d '{"input":{}}'
   ```

   `/api/agent` should list `workflow-worker`; `/api/command` should list `workflow`.
4. Create a tiny workflow in `.opencode/workflows/smoke.js`:

   ```js
   export const meta = { name: "smoke", description: "Smoke test", sections: ["Ping"], learning: false }
   section("Ping")
   const answer = await agent("Reply with exactly the word PONG and nothing else. Do not call any tools.", { label: "ping" })
   return { answer }
   ```

   Create a session (`POST /api/session?location[directory]=...`) and run the command (`POST /api/session/<id>/command` with `{"name":"workflow","text":"smoke"}`). Poll `POST /api/rpc/workflows/snapshot` with `{"input":{"sessionID":"<id>"}}` until completed. Check that:
   - the child session title is `[smoke] Ping - ping`, its `agent` is `workflow-worker`, and its metadata contains `workflows` and `codemodeAgent` markers;
   - the parent session gets one `synthetic` message with `metadata.source === "workflow"` and a `<background-result kind="workflow">` body, and no per-child `<background-result kind="subagent">` message;
   - a structured workflow (one that uses `workflow_result`) returns validated JSON and later agents see earlier results in their `Shared workflow knowledge` prompt section.
5. Update RPC smoke: `POST /api/rpc/workflows/update` with `{"input":{"action":"status"}}` returns `{"output":{"ok":true,"update":{...}}}`; `snapshot` includes `plugin.version`, `plugin.repoUrl` and `update` (`mode` is `managed` when the plugin loads from `<XDG_DATA_HOME>/opencode/plugins/opencode-workflow-plugin`, `checkout` when it contains `.git`). `{"input":{"action":"check"}}` calls GitHub (404/no releases is a clean `up-to-date` state) and `{"input":{"action":"apply"}}` on a non-managed copy returns an `unavailable`/`not_managed` RPC error.
6. TUI: run OpenCode inside a project with the plugin configured and use `/workflows`. Desktop: open the Workflows panel / composer pill (the Desktop app picks up the GUI part from the same plugin entry; enable it when prompted and check `opencode-desktop --plugin-index` if needed). Verify the panel follows OpenCode styling (header with refresh icon, centered empty state, card layout, footer with version/Check for updates), per-agent tokens/price rows and, when an older version is installed against a newer GitHub release, the update banner/pill/actions appear and apply.
7. Feedback smoke (needs a GitHub token or signed-in `gh`): run a workflow instructing its agent to call `workflow_feedback` with `kind:"bug"`, a summary, details and an area. Verify the snapshot/report/UI show a `filed` feedback record with issue number/URL, the GitHub issue has `bug: ` title, `bug`/`triage`/`workflow-feedback` labels and bug-template headings plus the hidden marker, and repeating the same summary dedupes to the existing issue instead of creating a duplicate. Use a verification summary and close the issue afterwards.

## Conventions

- **Commits**: [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`), small focused commits.
- **Branches / PRs**: branch from `main`, open a PR with the template, ensure CI passes, squash-merge or merge commit. CHANGELOG entries go under `[Unreleased]`, then move under the version at release time.
- **Types & validation**: no third-party runtime dependencies for the server/TUI; add helpers in `src/json.ts`/`src/schema.ts` instead. Use JSON Schema for tool/RPC inputs (validated by OpenCode) and validate manually inside tool handlers when more context is needed.
- **Errors**: throw `WorkflowError`/`WorkflowScriptError`/`WorkflowAgentError` from runtime/script code; user-facing tool/RPC errors should have actionable messages. Never swallow cancellation (`WorkflowCancelledError`).
- **Platforms**: use `node:path`/`node:os`/`node:fs/promises`; avoid hard-coded separators, shell commands, or POSIX-only paths. Tests must pass on Windows, macOS and Linux.
- **Docs and skills**: `src/guide.ts`, `docs/workflow-script-api.md`, `skills/workflows/SKILL.md` and `.opencode/skills/workflows/SKILL.md` describe the same script API; update them together when adding a global or option, and keep the two skill copies identical.

## Release checklist

1. Pick the next [SemVer](https://semver.org/) version. Update `CHANGELOG.md`: move `[Unreleased]` entries under `## [X.Y.Z] - YYYY-MM-DD`.
2. Run `npm run set-version -- X.Y.Z` (updates `package.json`, `package-lock.json` and `gui/plugin.toml` together), then `npm run version:check`, `npm run check` and `npm run pack:check`.
3. Commit `chore(release): vX.Y.Z` on a branch/PR, wait for CI on Ubuntu/Windows/macOS, and merge to `main`.
4. Tag the merge commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. The `Release` workflow verifies the tag matches the synchronized versions, runs the checks/tests, extracts the CHANGELOG section and creates the GitHub Release. Managed installs discover that release automatically on their next check (or via **Check for updates**).
5. Optionally publish to npm from the tag (`npm publish`) once npm auth/trusted publishing is configured; the package exports TS/TSX sources and has no build step.
