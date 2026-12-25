import os from "node:os"
import path from "node:path"
import type { WorkflowPluginOptions } from "./options.ts"

export const WORKFLOW_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function isValidWorkflowName(name: string): boolean {
  return WORKFLOW_NAME_PATTERN.test(name)
}

/**
 * Project workflows live in `<project>/.opencode/workflows/` by default, so they
 * can be committed alongside the code they orchestrate. `workflowsDir` may be
 * absolute or relative to the project directory.
 */
export function resolveProjectWorkflowsDir(projectDirectory: string, options: WorkflowPluginOptions): string {
  if (options.workflowsDir) {
    return path.isAbsolute(options.workflowsDir)
      ? options.workflowsDir
      : path.resolve(projectDirectory, options.workflowsDir)
  }
  return path.join(projectDirectory, ".opencode", "workflows")
}

/** Personal workflows live in `~/.config/opencode/workflows` on every platform, matching OpenCode's config home. */
export function resolveGlobalWorkflowsDir(options: WorkflowPluginOptions): string {
  if (options.globalWorkflowsDir) return path.resolve(options.globalWorkflowsDir)
  return path.join(os.homedir(), ".config", "opencode", "workflows")
}

/**
 * Learned memory is always project-scoped: lessons about one repository must not
 * leak into another. Files go under the project's `.opencode/workflows/memory/`.
 */
export function resolveMemoryDir(projectDirectory: string): string {
  return path.join(projectDirectory, ".opencode", "workflows", "memory")
}

/**
 * OpenCode's global data root (XDG data home on every platform, matching
 * OpenCode's own `@opencode/util/global` paths overridden by XDG_DATA_HOME).
 */
export function resolveOpencodeDataDir(): string {
  const override = process.env.XDG_DATA_HOME
  const base = override && override.trim().length > 0 ? override : path.join(os.homedir(), ".local", "share")
  return path.join(path.resolve(base), "opencode")
}

/**
 * Managed install directory used by the self-updater. It deliberately lives
 * under OpenCode's data root (not `<config>/plugins`, which OpenCode
 * auto-discovers) so the plugin loads once from the configured path.
 */
export function resolveManagedPluginDir(): string {
  const override = process.env.OPENCODE_WORKFLOWS_INSTALL_DIR
  if (override && override.trim().length > 0) return path.resolve(override)
  return path.join(resolveOpencodeDataDir(), "plugins", "opencode-workflow-plugin")
}

/** State, staging and backups for the self-updater (outside the replaced files). */
export function resolveUpdateStateDir(): string {
  const override = process.env.OPENCODE_WORKFLOWS_UPDATE_STATE_DIR
  if (override && override.trim().length > 0) return path.resolve(override)
  return path.join(resolveOpencodeDataDir(), "plugin-updates", "opencode-workflow-plugin")
}
