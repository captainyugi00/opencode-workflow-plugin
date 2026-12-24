import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import type {
  JsonValue,
  MemoryEntry,
  MemoryLesson,
  MemoryRunRecord,
  WorkflowMemoryDocument,
} from "./types.ts"
import { errorMessage } from "./errors.ts"
import { isPlainObject, toJsonValue } from "./json.ts"

const MAX_ENTRIES = 200
const MAX_RUNS = 12
const MAX_LESSON_CHARS = 600

export interface MemoryStoreOptions {
  /** Directory where `<workflow>.json` memory files are written. */
  dir: string
  maxLessons?: number
  maxRuns?: number
  now?: () => number
  onWarning?: (message: string) => void
}

function emptyDocument(workflow: string, now: number): WorkflowMemoryDocument {
  return { version: 1, workflow, updatedAt: now, entries: {}, lessons: [], runs: [] }
}

function normalizeDocument(raw: unknown, workflow: string, now: number): WorkflowMemoryDocument {
  const base = emptyDocument(workflow, now)
  if (!isPlainObject(raw)) return base
  const entries: Record<string, MemoryEntry> = {}
  if (isPlainObject(raw.entries)) {
    for (const [key, value] of Object.entries(raw.entries)) {
      if (!isPlainObject(value) || !("value" in value)) continue
      entries[key] = {
        value: safeJson(value.value),
        updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : now,
        ...(typeof value.runID === "string" ? { runID: value.runID } : {}),
      }
    }
  }
  const lessons: MemoryLesson[] = []
  if (Array.isArray(raw.lessons)) {
    for (const value of raw.lessons) {
      if (typeof value === "string" && value.trim()) {
        lessons.push({ text: normalizeLesson(value), tags: [], createdAt: now })
      } else if (isPlainObject(value) && typeof value.text === "string" && value.text.trim()) {
        lessons.push({
          text: normalizeLesson(value.text),
          tags: Array.isArray(value.tags) ? value.tags.filter((tag): tag is string => typeof tag === "string") : [],
          ...(typeof value.runID === "string" ? { runID: value.runID } : {}),
          createdAt: typeof value.createdAt === "number" ? value.createdAt : now,
        })
      }
    }
  }
  const runs: MemoryRunRecord[] = []
  if (Array.isArray(raw.runs)) {
    for (const value of raw.runs) {
      if (!isPlainObject(value) || typeof value.runID !== "string") continue
      runs.push({
        runID: value.runID,
        status: typeof value.status === "string" ? (value.status as MemoryRunRecord["status"]) : "completed",
        ...(typeof value.startedAt === "number" ? { startedAt: value.startedAt } : {}),
        ...(typeof value.finishedAt === "number" ? { finishedAt: value.finishedAt } : {}),
        ...(typeof value.durationMs === "number" ? { durationMs: value.durationMs } : {}),
        sections: typeof value.sections === "number" ? value.sections : 0,
        agents: typeof value.agents === "number" ? value.agents : 0,
        summary: typeof value.summary === "string" ? value.summary : "",
        ...(typeof value.error === "string" ? { error: value.error } : {}),
      })
    }
  }
  return {
    version: 1,
    workflow,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : now,
    entries,
    lessons,
    runs,
  }
}

function safeJson(value: unknown): JsonValue {
  try {
    return toJsonValue(value)
  } catch {
    return null
  }
}

export function normalizeLesson(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_LESSON_CHARS)
}

export function slugifyFileName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug || "workflow"
}

/**
 * File-backed long-term memory for workflows, one JSON file per workflow name.
 * Memory is scoped to the project (`<project>/.opencode/workflows/memory/`) so
 * lessons learned about one repository do not leak into another.
 */
export class WorkflowMemoryStore {
  readonly dir: string
  private readonly maxLessons: number
  private readonly maxRuns: number
  private readonly now: () => number
  private readonly warn: (message: string) => void
  private readonly documents = new Map<string, WorkflowMemoryDocument>()
  private readonly loading = new Map<string, Promise<WorkflowMemoryDocument>>()
  private readonly writeQueues = new Map<string, Promise<void>>()

  constructor(options: MemoryStoreOptions) {
    this.dir = options.dir
    this.maxLessons = options.maxLessons ?? 30
    this.maxRuns = options.maxRuns ?? MAX_RUNS
    this.now = options.now ?? Date.now
    this.warn = options.onWarning ?? (() => {})
  }

  fileFor(name: string): string {
    return path.join(this.dir, `${slugifyFileName(name)}.json`)
  }

  serialized(): ReadonlyArray<string> {
    return [...this.documents.keys()]
  }

  document(name: string): WorkflowMemoryDocument | undefined {
    return this.documents.get(name)
  }

  async load(name: string): Promise<WorkflowMemoryDocument> {
    const cached = this.documents.get(name)
    if (cached) return cached
    const pending = this.loading.get(name)
    if (pending) return pending
    const loading = this.readFromDisk(name)
      .then((doc) => {
        this.documents.set(name, doc)
        return doc
      })
      .finally(() => {
        this.loading.delete(name)
      })
    this.loading.set(name, loading)
    return loading
  }

  private async readFromDisk(name: string): Promise<WorkflowMemoryDocument> {
    const file = this.fileFor(name)
    try {
      const text = await readFile(file, "utf8")
      return normalizeDocument(JSON.parse(text), name, this.now())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== "ENOENT") {
        this.warn(`Could not read workflow memory ${file}: ${errorMessage(error)}; starting fresh.`)
      }
      return emptyDocument(name, this.now())
    }
  }

  session(name: string): WorkflowMemorySession {
    return new WorkflowMemorySession(this, name)
  }

  async snapshot(name: string): Promise<WorkflowMemoryDocument> {
    const doc = await this.load(name)
    return structuredClone(doc)
  }

  /** Schedule a write of the current in-memory document and return a promise for that write. */
  persist(name: string): Promise<void> {
    const previous = this.writeQueues.get(name) ?? Promise.resolve()
    const next = previous
      .catch(() => {})
      .then(async () => {
        const doc = await this.load(name)
        doc.updatedAt = this.now()
        await mkdir(this.dir, { recursive: true })
        await writeFile(this.fileFor(name), `${JSON.stringify(doc, null, 2)}\n`, "utf8")
      })
    this.writeQueues.set(name, next)
    return next
  }

  /** Resolve once every queued write has finished (mostly useful for tests and shutdown). */
  async flush(name?: string): Promise<void> {
    if (name !== undefined) {
      await (this.writeQueues.get(name) ?? Promise.resolve()).catch(() => {})
      return
    }
    const pending = [...this.writeQueues.values()]
    await Promise.allSettled(pending)
  }

  maxLessonCount(): number {
    return this.maxLessons
  }

  maxRunCount(): number {
    return this.maxRuns
  }

  nowMs(): number {
    return this.now()
  }
}

export class WorkflowMemorySession {
  private readonly store: WorkflowMemoryStore
  readonly name: string

  constructor(store: WorkflowMemoryStore, name: string) {
    this.store = store
    this.name = name
  }

  document(): Promise<WorkflowMemoryDocument> {
    return this.store.load(this.name)
  }

  async snapshot(): Promise<WorkflowMemoryDocument> {
    return structuredClone(await this.document())
  }

  async get<T = JsonValue>(key: string, fallback?: T): Promise<T | undefined> {
    const doc = await this.document()
    const entry = doc.entries[key]
    if (!entry) return fallback
    return structuredClone(entry.value) as T
  }

  async set(key: string, value: unknown): Promise<void> {
    if (typeof key !== "string" || key.trim() === "") throw new TypeError("memory key must be a non-empty string")
    const json = toJsonValue(value, `memory[${JSON.stringify(key)}]`)
    const doc = await this.document()
    doc.entries[key] = { value: json, updatedAt: this.store.nowMs() }
    const keys = Object.keys(doc.entries)
    if (keys.length > MAX_ENTRIES) {
      keys
        .sort((left, right) => doc.entries[left]!.updatedAt - doc.entries[right]!.updatedAt)
        .slice(0, keys.length - MAX_ENTRIES)
        .forEach((old) => delete doc.entries[old])
    }
    await this.store.persist(this.name)
  }

  async delete(key: string): Promise<boolean> {
    const doc = await this.document()
    if (!(key in doc.entries)) return false
    delete doc.entries[key]
    await this.store.persist(this.name)
    return true
  }

  async keys(): Promise<string[]> {
    return Object.keys((await this.document()).entries)
  }

  async all(): Promise<Record<string, JsonValue>> {
    const doc = await this.document()
    return Object.fromEntries(Object.entries(doc.entries).map(([key, entry]) => [key, structuredClone(entry.value)]))
  }

  async learn(lesson: string, tags: string[] = [], runID?: string): Promise<boolean> {
    const added = await this.mergeLessons([{ text: lesson, tags }], runID)
    return added > 0
  }

  /** Add lessons, skipping near-duplicates. Returns how many were added. */
  async mergeLessons(
    lessons: Array<{ text: string; tags?: string[] }>,
    runID?: string,
  ): Promise<number> {
    const doc = await this.document()
    let added = 0
    for (const lesson of lessons) {
      const text = normalizeLesson(lesson.text)
      if (text.length === 0) continue
      const fingerprint = text.toLowerCase()
      if (doc.lessons.some((existing) => existing.text.toLowerCase() === fingerprint)) continue
      doc.lessons.push({
        text,
        tags: (lesson.tags ?? []).map((tag) => tag.trim()).filter(Boolean).slice(0, 8),
        ...(runID === undefined ? {} : { runID }),
        createdAt: this.store.nowMs(),
      })
      added += 1
    }
    if (doc.lessons.length > this.store.maxLessonCount()) {
      doc.lessons.sort((left, right) => left.createdAt - right.createdAt)
      doc.lessons.splice(0, doc.lessons.length - this.store.maxLessonCount())
    }
    if (added > 0) await this.store.persist(this.name)
    return added
  }

  async lessons(): Promise<string[]> {
    return (await this.document()).lessons.map((lesson) => lesson.text)
  }

  async recordRun(record: Omit<MemoryRunRecord, "runID"> & { runID: string }): Promise<void> {
    const doc = await this.document()
    doc.runs = doc.runs.filter((entry) => entry.runID !== record.runID)
    doc.runs.push({ ...record, summary: record.summary.slice(0, 800) })
    if (doc.runs.length > this.store.maxRunCount()) {
      doc.runs.splice(0, doc.runs.length - this.store.maxRunCount())
    }
    await this.store.persist(this.name)
  }

  async flush(): Promise<void> {
    await this.store.flush(this.name)
  }
}
