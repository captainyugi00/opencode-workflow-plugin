#!/usr/bin/env node
// Copy this checkout into the managed install directory used by the GitHub
// self-updater, and point the global OpenCode config at it when it currently
// references this checkout. Run once; future updates download from GitHub.
import { access, cp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
const managedDir = path.join(path.resolve(dataHome), "opencode", "plugins", "opencode-workflow-plugin")

const SKIP_TOP_LEVEL = new Set([".git", "node_modules"])

await rm(managedDir, { recursive: true, force: true })
await cp(root, managedDir, {
  recursive: true,
  filter: (source) => {
    const relative = path.relative(root, source)
    if (relative === "") return true
    const top = relative.split(path.sep)[0]
    return !SKIP_TOP_LEVEL.has(top)
  },
})
console.log(`Installed managed copy at ${managedDir}`)

function configCandidates() {
  const candidates = []
  if (process.env.OPENCODE_CONFIG_DIR) {
    candidates.push(path.join(process.env.OPENCODE_CONFIG_DIR, "opencode.jsonc"))
    candidates.push(path.join(process.env.OPENCODE_CONFIG_DIR, "opencode.json"))
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  candidates.push(path.join(configHome, "opencode", "opencode.jsonc"))
  candidates.push(path.join(configHome, "opencode", "opencode.json"))
  return candidates
}

function jsonStringBody(value) {
  return JSON.stringify(value).slice(1, -1)
}

let updated = false
let configured = false
const oldVariants = [root, root.replaceAll("\\", "/"), root.replaceAll("/", "\\")]
const newPath = managedDir.replaceAll("\\", "/")
for (const candidate of configCandidates()) {
  try {
    await access(candidate)
  } catch {
    continue
  }
  const original = await readFile(candidate, "utf8")
  if (original.includes(jsonStringBody(newPath))) configured = true
  let next = original
  for (const variant of oldVariants) {
    const before = jsonStringBody(variant)
    if (before.length === 0) continue
    const after = jsonStringBody(newPath)
    next = next.split(before).join(after)
  }
  if (next !== original) {
    await writeFile(candidate, next, "utf8")
    console.log(`Updated ${candidate} to use the managed install path`)
    updated = true
    configured = true
    break
  }
}

if (updated) {
  // reported above
} else if (configured) {
  console.log("Global config already points to the managed install path.")
} else {
  console.log("Global config was not changed. Add this path to your opencode.jsonc plugins array:")
  console.log(`  "${newPath}"`)
}
console.log("Restart OpenCode to load the managed copy. Future releases update automatically from GitHub.")
