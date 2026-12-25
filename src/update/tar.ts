import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { gunzip } from "node:zlib"

const gunzipAsync = promisify(gunzip)

export interface ExtractOptions {
  /** Number of leading path segments to strip (GitHub tarballs wrap files in `<repo>-<sha>/`). */
  strip?: number
  maxFiles?: number
  maxBytes?: number
}

export interface ExtractResult {
  files: string[]
  bytes: number
}

const BLOCK_SIZE = 512

function readString(buffer: Buffer, offset: number, length: number): string {
  const slice = buffer.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8")
}

function parseNumeric(buffer: Buffer, offset: number, length: number): number {
  const field = buffer.subarray(offset, offset + length)
  if (field.length > 0 && (field[0]! & 0x80) !== 0) {
    // GNU base-256 extension for large sizes.
    let value = field[0]! & 0x7f
    for (let index = 1; index < field.length; index += 1) value = value * 256 + field[index]!
    return value
  }
  const text = field.toString("ascii").replace(/\0.*$/, "").trim()
  if (text === "") return 0
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`Invalid tar numeric field: ${JSON.stringify(text)}`)
  }
  return parseInt(text, 8)
}

function isZeroBlock(block: Buffer): boolean {
  for (let index = 0; index < block.length; index += 1) {
    if (block[index] !== 0) return false
  }
  return true
}

function parsePaxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>()
  let offset = 0
  const text = data.toString("utf8")
  while (offset < text.length) {
    const space = text.indexOf(" ", offset)
    if (space === -1) break
    const lengthText = text.slice(offset, space)
    const length = Number(lengthText)
    if (!Number.isSafeInteger(length) || length <= 0) break
    const record = text.slice(space + 1, offset + length - 1)
    const equals = record.indexOf("=")
    if (equals !== -1) records.set(record.slice(0, equals), record.slice(equals + 1))
    offset += length
  }
  return records
}

interface TarEntry {
  path: string
  type: "file" | "directory" | "symlink"
  data?: Buffer
  mode?: number
}

/** Parse a gzip-compressed tar archive into entries without touching the filesystem. */
async function readTarGz(archive: Buffer): Promise<TarEntry[]> {
  const tar = await gunzipAsync(archive)
  const entries: TarEntry[] = []
  let offset = 0
  let paxPath: string | undefined
  let paxSize: number | undefined
  let longName: string | undefined

  while (offset + BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK_SIZE)
    offset += BLOCK_SIZE
    if (isZeroBlock(header)) {
      // A tar stream normally ends with two zero blocks; tolerate padding after the first.
      if (offset + BLOCK_SIZE > tar.length || isZeroBlock(tar.subarray(offset, offset + BLOCK_SIZE))) break
      continue
    }
    const name = readString(header, 0, 100)
    const rawSize = parseNumeric(header, 124, 12)
    const typeflag = String.fromCharCode(header[156] ?? 0)
    const prefix = readString(header, 345, 155)
    const size = typeflag === "x" || typeflag === "g" || typeflag === "L" || typeflag === "K" ? rawSize : paxSize ?? rawSize
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Tar entry has an invalid size")
    const dataBlocks = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE
    if (offset + dataBlocks > tar.length) throw new Error("Truncated tar archive")
    const data = tar.subarray(offset, offset + size)
    offset += dataBlocks

    if (typeflag === "x" || typeflag === "X") {
      const records = parsePaxRecords(data)
      if (records.has("path")) paxPath = records.get("path")
      if (records.has("size")) {
        const parsed = Number(records.get("size"))
        if (Number.isSafeInteger(parsed) && parsed >= 0) paxSize = parsed
      }
      continue
    }
    if (typeflag === "g") {
      // Global pax headers carry archive metadata (for example the GitHub commit id); ignore them.
      continue
    }
    if (typeflag === "L") {
      longName = data.toString("utf8").replace(/\0.*$/, "")
      continue
    }
    if (typeflag === "K") continue

    const fullName = paxPath ?? longName ?? (prefix ? `${prefix}/${name}` : name)
    paxPath = undefined
    paxSize = undefined
    longName = undefined

    if (typeflag === "0" || typeflag === "\0") {
      entries.push({ path: fullName, type: "file", data, mode: parseNumeric(header, 100, 8) })
    } else if (typeflag === "5") {
      entries.push({ path: fullName, type: "directory", mode: parseNumeric(header, 100, 8) })
    } else if (typeflag === "2" || typeflag === "1") {
      entries.push({ path: fullName, type: "symlink" })
    }
    // Other entry kinds (fifo, devices, GNU sparse) are ignored.
  }
  return entries
}

function safeSegments(raw: string, strip: number): string[] | undefined {
  if (raw.includes("\0")) return undefined
  const normalized = raw.replace(/\\/g, "/")
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return undefined
  const parts = normalized
    .split("/")
    .filter((part) => part !== "" && part !== ".")
  if (parts.some((part) => part === "..")) return undefined
  if (parts.length <= strip) return undefined
  return parts.slice(strip)
}

/** Extract a .tar.gz archive under `destination`, stripping unsafe entries. */
export async function extractTarGz(archive: Buffer, destination: string, options: ExtractOptions = {}): Promise<ExtractResult> {
  const strip = options.strip ?? 1
  const maxFiles = options.maxFiles ?? 5000
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024
  const root = path.resolve(destination)
  const entries = await readTarGz(archive)
  const files: string[] = []
  let bytes = 0

  await mkdir(root, { recursive: true })

  for (const entry of entries) {
    const segments = safeSegments(entry.path, strip)
    if (!segments) continue
    if (entry.type === "symlink") continue
    const target = path.resolve(root, ...segments)
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`Refusing to extract outside destination: ${entry.path}`)
    }
    if (entry.type === "directory") {
      await mkdir(target, { recursive: true })
      continue
    }
    if (files.length >= maxFiles) throw new Error(`Archive contains too many files (limit ${maxFiles})`)
    const data = entry.data ?? Buffer.alloc(0)
    bytes += data.length
    if (bytes > maxBytes) throw new Error(`Archive is too large after extraction (limit ${maxBytes} bytes)`)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, data)
    files.push(segments.join("/"))
  }
  return { files, bytes }
}
