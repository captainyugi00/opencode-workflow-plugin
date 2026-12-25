import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/** Absolute path of the package root (the directory holding package.json). */
export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function readPackageVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8")) as { version?: unknown }
    if (typeof manifest.version === "string" && manifest.version.trim().length > 0) return manifest.version.trim()
  } catch {
    // Fall through to a clearly invalid placeholder; tests enforce package.json is present.
  }
  return "0.0.0"
}

/** Version from package.json — the single source of truth shared by server, TUI and update checks. */
export const PLUGIN_VERSION = readPackageVersion()
