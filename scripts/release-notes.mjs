#!/usr/bin/env node
// Print the CHANGELOG section for a version, for GitHub release notes.
// Usage: node scripts/release-notes.mjs 0.2.0
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const version = process.argv[2]
if (!version) {
  console.error("Usage: node scripts/release-notes.mjs <version>")
  process.exit(1)
}

const changelog = await readFile(path.join(root, "CHANGELOG.md"), "utf8")
const lines = changelog.split(/\r?\n/)
const start = lines.findIndex((line) => new RegExp(`^## \\[${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`).test(line))
if (start === -1) {
  console.error(`CHANGELOG.md has no section for ${version}`)
  process.exit(1)
}
let end = lines.length
for (let index = start + 1; index < lines.length; index += 1) {
  if (/^## \[/.test(lines[index])) {
    end = index
    break
  }
}
const body = lines
  .slice(start + 1, end)
  .join("\n")
  .trim()
if (body === "") {
  console.error(`CHANGELOG.md section for ${version} is empty`)
  process.exit(1)
}
process.stdout.write(`${body}\n`)
