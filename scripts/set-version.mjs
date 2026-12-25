#!/usr/bin/env node
// Update every synchronized version field in the repository.
// Usage: node scripts/set-version.mjs 0.2.0
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const version = process.argv[2]

if (!version || !SEMVER.test(version)) {
  console.error("Usage: node scripts/set-version.mjs <major.minor.patch[-prerelease]>")
  process.exit(1)
}

const packagePath = path.join(root, "package.json")
const manifest = JSON.parse(await readFile(packagePath, "utf8"))
manifest.version = version
await writeFile(packagePath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")

const lockPath = path.join(root, "package-lock.json")
const lock = JSON.parse(await readFile(lockPath, "utf8"))
lock.version = version
if (lock.packages && lock.packages[""]) lock.packages[""].version = version
await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8")

const tomlPath = path.join(root, "gui", "plugin.toml")
let toml = await readFile(tomlPath, "utf8")
const versionField = /^(\s*version\s*=\s*")[^"]+(")/m
if (!versionField.test(toml)) {
  console.error("gui/plugin.toml has no version field")
  process.exit(1)
}
toml = toml.replace(versionField, `$1${version}$2`)
await writeFile(tomlPath, toml, "utf8")

console.log(`Set version ${version} in package.json, package-lock.json and gui/plugin.toml`)
