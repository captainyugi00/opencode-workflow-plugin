#!/usr/bin/env node
// Fail when package.json, package-lock.json and gui/plugin.toml disagree on the version
// or when a release tag does not match it.
// Usage: node scripts/verify-version.mjs [--tag vX.Y.Z]
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"))
const toml = await readFile(path.join(root, "gui", "plugin.toml"), "utf8")
const match = /^\s*version\s*=\s*"([^"]+)"/m.exec(toml)
const version = packageJson.version

const failures = []
if (typeof version !== "string" || !SEMVER.test(version)) {
  failures.push(`package.json version is not valid semver: ${JSON.stringify(version)}`)
}
if (!match) failures.push("gui/plugin.toml has no version field")
else if (match[1] !== version) {
  failures.push(`gui/plugin.toml version ${match[1]} does not match package.json ${version}`)
}
if (lock.version !== version) {
  failures.push(`package-lock.json version ${lock.version} does not match package.json ${version}`)
}
if (lock.packages && lock.packages[""] && lock.packages[""].version !== version) {
  failures.push(`package-lock.json packages[""].version ${lock.packages[""].version} does not match package.json ${version}`)
}

let tag
const args = process.argv.slice(2)
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--tag") tag = args[index + 1]
}
if (tag === undefined && process.env.GITHUB_REF_TYPE === "tag") tag = process.env.GITHUB_REF_NAME
if (tag !== undefined && tag !== `v${version}`) {
  failures.push(`tag ${tag} does not match package version v${version}`)
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`version check failed: ${failure}`)
  process.exit(1)
}
console.log(`Version ${version} is synchronized${tag ? ` (tag ${tag})` : ""}.`)
