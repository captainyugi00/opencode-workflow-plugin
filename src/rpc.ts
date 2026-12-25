import { Rpc } from "@opencode/plugin/rpc"

const emptyObjectSchema = { type: "object", additionalProperties: false } as const
const errorSchema = {
  type: "object",
  properties: { message: { type: "string" } },
  additionalProperties: true,
} as const

/**
 * RPC contract shared by the server plugin, the TUI plugin and (by hardcoded
 * id/method names) the Desktop GUI plugin.
 */
export const WorkflowsRpc = Rpc.define({
  id: "workflows",
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          runID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        additionalProperties: true,
      },
    },
    control: {
      input: {
        type: "object",
        properties: {
          runID: { type: "string", minLength: 1 },
          action: { type: "string", enum: ["cancel", "pause", "resume"] },
        },
        required: ["runID", "action"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        additionalProperties: true,
      },
      errors: {
        not_found: {
          type: "object",
          properties: { runID: { type: "string" } },
          required: ["runID"],
          additionalProperties: false,
        },
        conflict: {
          type: "object",
          properties: { runID: { type: "string" }, status: { type: "string" } },
          required: ["runID", "status"],
          additionalProperties: false,
        },
      },
    },
    memory: {
      input: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 1 },
        },
        required: ["name"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        additionalProperties: true,
      },
    },
    saved: {
      input: emptyObjectSchema,
      output: {
        type: "object",
        additionalProperties: true,
      },
    },
    update: {
      input: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["status", "check", "apply", "dismiss"] },
          version: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        additionalProperties: true,
      },
      errors: {
        not_managed: errorSchema,
        busy: errorSchema,
        unavailable: errorSchema,
        lock: errorSchema,
        failed: errorSchema,
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          runID: { type: "string" },
          sessionID: { type: "string" },
          kind: { type: "string" },
          version: { type: "string" },
          status: { type: "string" },
        },
        required: ["kind"],
        additionalProperties: false,
      },
    },
  },
})

export type WorkflowsRpcContract = typeof WorkflowsRpc

// ---------------------------------------------------------------------------
// Plain TypeScript views of RPC payloads (JSON Schema outputs are `unknown`).
// ---------------------------------------------------------------------------

export interface WorkflowSnapshotPayload {
  version: number
  generatedAt: number
  runs: import("./types.ts").WorkflowRunSnapshot[]
  plugin?: import("./types.ts").WorkflowPluginInfo
  update?: import("./types.ts").WorkflowUpdateInfo
}

export interface WorkflowUpdateInput {
  action?: "status" | "check" | "apply" | "dismiss"
  version?: string
}

export interface WorkflowUpdatePayload {
  ok: boolean
  update: import("./types.ts").WorkflowUpdateInfo
}

export interface WorkflowControlInput {
  runID: string
  action: "cancel" | "pause" | "resume"
}

export interface WorkflowControlPayload {
  ok: boolean
  run?: import("./types.ts").WorkflowRunSnapshot
  error?: string
}

export interface WorkflowMemoryPayload {
  name: string
  document: import("./types.ts").WorkflowMemoryDocument
}

export interface SavedWorkflowsPayload {
  workflows: import("./types.ts").SavedWorkflowInfo[]
}
