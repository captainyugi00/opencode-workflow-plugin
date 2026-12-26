# Contributing

Thanks for helping improve `opencode-workflow-plugin`!

## Development setup

```sh
git clone https://github.com/captainyugi00/opencode-workflow-plugin.git
cd opencode-workflow-plugin
npm install
npm run check   # typecheck (server, TUI, Desktop GUI) + tests
npm run version:check   # package.json, package-lock.json and gui/plugin.toml versions agree
```

See [docs/development.md](docs/development.md) for architecture/testing details and a manual OpenCode integration test recipe.

## Pull request process

1. Fork the repo (or create a branch if you have write access) and branch from `main`: `feat/short-description`, `fix/short-description`, `docs/...`.
2. Make focused changes with tests. Update docs (`README.md`, `docs/`, `CHANGELOG.md` under `[Unreleased]`) and, when script globals/options change, keep `src/guide.ts`, `docs/workflow-script-api.md`, `skills/workflows/SKILL.md` and `.opencode/skills/workflows/SKILL.md` in sync.
3. Run `npm run check` locally. CI runs it on Ubuntu, Windows and macOS with Node 24.
4. Use [Conventional Commits](https://www.conventionalcommits.org/) messages (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`).
5. Open a PR using the template, link related issues, and wait for CI and review. Keep PRs small and focused; avoid unrelated refactors.

## Reporting bugs and requesting features

Use the GitHub issue templates. For bugs, include:

- OpenCode version and surface (TUI `opencode` or Desktop app), OS, Node version;
- the workflow script or a minimal repro (redact secrets);
- the run status/error from the Workflows panel or `workflow({action:"status",runID})` and relevant log lines (never include API keys or private code);
- whether the issue happens on `main` and the last working commit if known.

For security issues, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## Coding guidelines

- TypeScript sources use erasable syntax only (no `enum`, `namespace`, parameter properties) because tests run directly under Node's type stripping.
- The server/TUI parts must not add third-party runtime dependencies; the Desktop GUI is plain CommonJS ES2021.
- Keep the plugin cross-platform (Windows, macOS, Linux): Node path/filesystem APIs only, no shell commands in runtime code, tests use temp directories.
- Preserve existing comments/docs about non-obvious behavior (especially the gateway quiet-child marker, journal replay, knowledge budget logic, and Desktop's Psychoscript sandbox lacking `Intl`/locale APIs).
- Follow the existing style (2-space indent, double quotes, no semicolons in `.ts`/`.tsx`, semicolons in `gui/*.js`).

## Code of conduct

This project follows the [Contributor Covenant v2.1](https://www.contributor-covenant.org/version/2/1/code_of_conduct/). By participating you agree to uphold a welcoming, harassment-free environment.
