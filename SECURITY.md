# Security Policy

## Supported versions

Security fixes are applied to the latest release on `main`.

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Report privately using GitHub's [Report a vulnerability](https://github.com/captainyugi00/opencode-workflow-plugin/security/advisories/new) feature (Security → Advisories → New draft security advisory), or email the maintainer listed on the GitHub profile. Include:

- affected version/commit and platform;
- a description of the issue and impact;
- reproduction steps or a proof of concept (redact secrets);
- any suggested fix or mitigation.

You should receive an acknowledgement within a few days. Please allow time for a fix and release before public disclosure.

## Threat model notes

`opencode-workflow-plugin` runs workflow scripts authored in your local OpenCode session. Scripts are compiled without a module system and with host globals (`process`, `require`, `fetch`, timers, etc.) shadowed, but they run in the OpenCode server process with plugin privileges and can cause agents to use their configured tools and permissions. Workflow scripts are therefore trusted to the same extent as code you allow your coding agent to write and run. Agents spawned by workflows use OpenCode's normal agent permission rules.

The plugin writes learned memory to `<project>/.opencode/workflows/memory/<workflow>.json` and saved workflows to `.opencode/workflows/` (or `~/.config/opencode/workflows/`). Workflow names are restricted to safe lowercase slugs, and no network requests or telemetry are made by the plugin itself. Run records are stored in OpenCode's plugin storage.
