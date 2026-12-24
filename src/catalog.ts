import { readdir, readFile, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { SavedWorkflowInfo } from "./types.ts"
import type { CompiledWorkflow } from "./script.ts"
import { compileWorkflowScript, readWorkflowMeta } from "./script.ts"
import { WorkflowError, errorMessage } from "./errors.ts"
import { isValidWorkflowName } from "./paths.ts"

export type WorkflowSourceKind = SavedWorkflowInfo["source"]

export interface LoadedWorkflow {
  info: SavedWorkflowInfo
  source: string
  compiled: CompiledWorkflow
}

export interface WorkflowCatalogOptions {
  projectDirectory: string
  projectWorkflowsDir: string
  globalWorkflowsDir: string
  /** Directory containing the bundled workflows; defaults to the package's `workflows/` folder. */
  builtinDirectory?: string | null
  maxScriptBytes: number
  defaultMaxLessons: number
}

const BUILTIN_DIR = fileURLToPath(new URL("../workflows", import.meta.url))

interface Entry extends SavedWorkflowInfo {
  /** Absolute path, or undefined for bundled-in-memory workflows. */
  filePath?: string
}

function isWorkflowFile(name: string): boolean {
  return name.endsWith(".js") && !name.startsWith(".")
}

/**
 * Discovers workflow scripts from three layers, most specific first:
 * project `.opencode/workflows/`, global `~/.config/opencode/workflows/`, and
 * the plugin's bundled `workflows/`. A closer file overrides a farther one with
 * the same `meta.name`.
 */
export class WorkflowCatalog {
  private readonly options: WorkflowCatalogOptions

  constructor(options: WorkflowCatalogOptions) {
    this.options = options
  }

  private get builtinDirectory(): string | null {
    if (this.options.builtinDirectory === null) return null
    return this.options.builtinDirectory ?? BUILTIN_DIR
  }

  async list(): Promise<SavedWorkflowInfo[]> {
    const entries = new Map<string, Entry>()
    await this.scanDirectory(this.builtinDirectory, "builtin", entries)
    await this.scanDirectory(this.options.globalWorkflowsDir, "global", entries)
    // Project entries override farther layers with the same name.
    const projectEntries = new Map<string, Entry>()
    await this.scanDirectory(this.options.projectWorkflowsDir, "project", projectEntries)
    for (const [name, entry] of projectEntries) entries.set(name, entry)
    return [...entries.values()]
      .map(({ name, description, sections, source, path: filePath }) => ({
        name,
        description,
        sections,
        source,
        ...(filePath === undefined ? {} : { path: filePath }),
      }))
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  private async scanDirectory(
    directory: string | null,
    kind: WorkflowSourceKind,
    entries: Map<string, Entry>,
  ): Promise<void> {
    if (!directory) return
    let files: string[]
    try {
      files = await readdir(directory)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        // Unreadable optional directories should not break the plugin; skip them.
      }
      return
    }
    files.sort()
    for (const file of files) {
      if (!isWorkflowFile(file)) continue
      const filePath = path.join(directory, file)
      try {
        const text = await readFile(filePath, "utf8")
        if (Buffer.byteLength(text, "utf8") > this.options.maxScriptBytes) continue
        const meta = readWorkflowMeta(text, {
          filename: filePath,
          maxBytes: this.options.maxScriptBytes,
          defaultMaxLessons: this.options.defaultMaxLessons,
        })
        entries.set(meta.name, {
          name: meta.name,
          description: meta.description,
          sections: meta.sections,
          source: kind,
          path: filePath,
        })
      } catch {
        // A broken script in a directory must not hide the rest; it is reported when loaded by name.
      }
    }
  }

  /** Load a saved or bundled workflow by its `meta.name`. Project > global > bundled. */
  async load(name: string): Promise<LoadedWorkflow> {
    if (!isValidWorkflowName(name)) {
      throw new WorkflowError(`Invalid workflow name "${name}". Use lowercase letters, digits, '.', '_' or '-'.`)
    }
    const layers: Array<{ directory: string | null; source: WorkflowSourceKind }> = [
      { directory: this.options.projectWorkflowsDir, source: "project" },
      { directory: this.options.globalWorkflowsDir, source: "global" },
      { directory: this.builtinDirectory, source: "builtin" },
    ]
    for (const layer of layers) {
      if (!layer.directory) continue
      const filePath = path.join(layer.directory, `${name}.js`)
      let source: string
      try {
        source = await readFile(filePath, "utf8")
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === "ENOENT" || code === "ENOTDIR") continue
        throw new WorkflowError(`Could not read workflow "${name}" at ${filePath}: ${errorMessage(error)}`)
      }
      const compiled = compileWorkflowScript(source, {
        filename: filePath,
        maxBytes: this.options.maxScriptBytes,
        defaultMaxLessons: this.options.defaultMaxLessons,
      })
      if (compiled.meta.name !== name) {
        throw new WorkflowError(
          `Workflow file ${filePath} declares meta.name "${compiled.meta.name}", expected "${name}". Rename the file or fix meta.name.`,
        )
      }
      return {
        info: {
          name,
          description: compiled.meta.description,
          sections: compiled.meta.sections,
          source: layer.source,
          path: filePath,
        },
        source,
        compiled,
      }
    }
    const available = (await this.list()).map((entry) => entry.name)
    throw new WorkflowError(
      `Workflow "${name}" not found. Available workflows: ${available.length > 0 ? available.join(", ") : "(none)"}. Save one with action "save" or create .opencode/workflows/${name}.js.`,
    )
  }

  /** Load and compile a script from an explicit file path (absolute, or relative to the project directory). */
  async loadFile(filePath: string, baseDirectory: string): Promise<LoadedWorkflow> {
    const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(baseDirectory, filePath)
    let source: string
    try {
      source = await readFile(resolved, "utf8")
    } catch (error) {
      throw new WorkflowError(`Could not read workflow script ${resolved}: ${errorMessage(error)}`)
    }
    const compiled = compileWorkflowScript(source, {
      filename: resolved,
      maxBytes: this.options.maxScriptBytes,
      defaultMaxLessons: this.options.defaultMaxLessons,
    })
    return {
      info: {
        name: compiled.meta.name,
        description: compiled.meta.description,
        sections: compiled.meta.sections,
        source: "project",
        path: resolved,
      },
      source,
      compiled,
    }
  }

  /** Validate and save a workflow script into the project or global workflows directory. */
  async save(input: {
    source: string
    name?: string
    scope?: "project" | "global"
  }): Promise<{ info: SavedWorkflowInfo; path: string }> {
    const compiled = compileWorkflowScript(input.source, {
      maxBytes: this.options.maxScriptBytes,
      defaultMaxLessons: this.options.defaultMaxLessons,
    })
    const name = input.name ?? compiled.meta.name
    if (!isValidWorkflowName(name)) {
      throw new WorkflowError(`Invalid workflow name "${name}". Use lowercase letters, digits, '.', '_' or '-'.`)
    }
    if (name !== compiled.meta.name) {
      throw new WorkflowError(
        `Workflow name "${name}" does not match meta.name "${compiled.meta.name}". Change meta.name in the script or omit the name argument.`,
      )
    }
    const scope = input.scope ?? "project"
    const directory = scope === "global" ? this.options.globalWorkflowsDir : this.options.projectWorkflowsDir
    await mkdir(directory, { recursive: true })
    const filePath = path.join(directory, `${name}.js`)
    await writeFile(filePath, compiled.source, "utf8")
    return {
      info: {
        name,
        description: compiled.meta.description,
        sections: compiled.meta.sections,
        source: scope,
        path: filePath,
      },
      path: filePath,
    }
  }
}
