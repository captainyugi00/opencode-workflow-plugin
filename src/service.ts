import type {
  JsonValue,
  SavedWorkflowInfo,
  WorkflowMemoryDocument,
  WorkflowRunSnapshot,
  WorkflowSnapshotResponse,
} from "./types.ts"
import type { WorkflowPluginOptions } from "./options.ts"
import type { WorkflowMemoryStore } from "./memory.ts"
import { WorkflowMemoryStore as MemoryStore } from "./memory.ts"
import type { LoadedWorkflow, WorkflowCatalog } from "./catalog.ts"
import type { WorkflowRuntime } from "./runtime.ts"
import { toJsonValue } from "./json.ts"
import { WorkflowError } from "./errors.ts"
import { compileWorkflowScript } from "./script.ts"
import { resolveMemoryDir } from "./paths.ts"

export interface StartWorkflowRequest {
  sessionID: string
  directory: string
  /** Inline workflow source. Exactly one of `script`, `name` or `path` must be provided. */
  script?: string
  /** Name of a saved or bundled workflow. */
  name?: string
  /** Path to a workflow script (absolute, or relative to `directory`). */
  path?: string
  args?: unknown
  agent?: string
  model?: string
}

export interface ServiceDeps {
  runtime: WorkflowRuntime
  catalog: WorkflowCatalog
  memory: WorkflowMemoryStore
  options: WorkflowPluginOptions
}

/** Application service behind the workflow tool, command and RPC surface. */
export class WorkflowService {
  private readonly deps: ServiceDeps

  constructor(deps: ServiceDeps) {
    this.deps = deps
  }

  get runtime(): WorkflowRuntime {
    return this.deps.runtime
  }

  get catalog(): WorkflowCatalog {
    return this.deps.catalog
  }

  get memory(): WorkflowMemoryStore {
    return this.deps.memory
  }

  get options(): WorkflowPluginOptions {
    return this.deps.options
  }

  snapshot(filter?: { sessionID?: string; runID?: string }): WorkflowSnapshotResponse {
    return {
      version: this.deps.runtime.revision,
      generatedAt: Date.now(),
      runs: this.deps.runtime.snapshots(filter),
    }
  }

  async start(request: StartWorkflowRequest): Promise<WorkflowRunSnapshot> {
    if (!request.sessionID) throw new WorkflowError("A session is required to start a workflow.")
    const provided = [request.script, request.name, request.path].filter((value) => value !== undefined)
    if (provided.length === 0) {
      throw new WorkflowError('Provide a workflow to start: inline `script`, a saved/bundled `name`, or a script `path`.')
    }
    if (provided.length > 1) {
      throw new WorkflowError("Provide only one of `script`, `name` or `path` when starting a workflow.")
    }
    let compiled: LoadedWorkflow["compiled"]
    let scriptPath: string | undefined
    if (request.script !== undefined) {
      if (typeof request.script !== "string" || request.script.trim() === "") {
        throw new WorkflowError("Workflow `script` must be a non-empty string.")
      }
      compiled = compileWorkflowScript(request.script, {
        maxBytes: this.deps.options.maxScriptBytes,
        defaultMaxLessons: this.deps.options.maxLessons,
      })
    } else if (request.name !== undefined) {
      const definition = await this.deps.catalog.load(request.name)
      compiled = definition.compiled
      scriptPath = definition.info.path
    } else {
      const definition = await this.deps.catalog.loadFile(request.path!, request.directory)
      compiled = definition.compiled
      scriptPath = definition.info.path
    }
    let args: JsonValue | undefined
    if (request.args !== undefined) args = toJsonValue(request.args, "args")
    const run = await this.deps.runtime.start({
      script: compiled,
      sessionID: request.sessionID,
      directory: request.directory,
      ...(args === undefined ? {} : { args }),
      ...(scriptPath === undefined ? {} : { scriptPath }),
      ...(request.agent === undefined ? {} : { agent: request.agent }),
      ...(request.model === undefined ? {} : { model: request.model }),
    })
    return this.deps.runtime.snapshots({ runID: run.id })[0]!
  }

  async control(runID: string, action: "cancel" | "pause" | "resume"): Promise<WorkflowRunSnapshot> {
    if (action === "cancel") await this.deps.runtime.cancel(runID)
    else if (action === "pause") await this.deps.runtime.pause(runID)
    else await this.deps.runtime.resume(runID)
    const snapshots = this.deps.runtime.snapshots({ runID })
    if (snapshots.length === 0) throw new WorkflowError(`Workflow run not found: ${runID}`)
    return snapshots[0]!
  }

  async save(input: {
    script?: string
    runID?: string
    name?: string
    scope?: "project" | "global"
  }): Promise<{ info: SavedWorkflowInfo; path: string }> {
    let source = input.script
    let name = input.name
    if (source === undefined) {
      if (!input.runID) throw new WorkflowError("Saving requires either `script` or `runID`.")
      const run = this.deps.runtime.get(input.runID)
      if (!run) throw new WorkflowError(`Workflow run not found: ${input.runID}`)
      source = run.script
      name ??= run.name
    }
    return this.deps.catalog.save({
      source,
      ...(name === undefined ? {} : { name }),
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    })
  }

  async memoryFor(name: string): Promise<WorkflowMemoryDocument> {
    return this.deps.memory.snapshot(name)
  }
}

export function createMemoryStore(
  projectDirectory: string,
  options: WorkflowPluginOptions,
  onWarning?: (message: string) => void,
): WorkflowMemoryStore {
  return new MemoryStore({
    dir: resolveMemoryDir(projectDirectory),
    maxLessons: options.maxLessons,
    onWarning,
  })
}
