/** Minimal SemVer 2.0.0 parser/comparator for update checks (no runtime dependencies). */

export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: Array<string | number>
  build?: string
}

const VERSION_PATTERN = /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/

export function parseVersion(input: string): ParsedVersion | undefined {
  if (typeof input !== "string") return undefined
  const match = VERSION_PATTERN.exec(input.trim())
  if (!match) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (![major, minor, patch].every((value) => Number.isSafeInteger(value))) return undefined
  const prerelease: Array<string | number> = []
  if (match[4] !== undefined) {
    for (const part of match[4].split(".")) {
      if (part === "") return undefined
      if (/^\d+$/.test(part)) {
        if (part.length > 1 && part.startsWith("0")) return undefined
        prerelease.push(Number(part))
      } else {
        prerelease.push(part)
      }
    }
  }
  return {
    major,
    minor,
    patch,
    prerelease,
    ...(match[5] === undefined ? {} : { build: match[5] }),
  }
}

/** Canonical version string without a leading `v` (build metadata kept). */
export function normalizeVersion(input: string): string | undefined {
  const parsed = parseVersion(input)
  if (!parsed) return undefined
  const prerelease = parsed.prerelease.length > 0 ? `-${parsed.prerelease.join(".")}` : ""
  const build = parsed.build ? `+${parsed.build}` : ""
  return `${parsed.major}.${parsed.minor}.${parsed.patch}${prerelease}${build}`
}

export function isValidVersion(input: string): boolean {
  return parseVersion(input) !== undefined
}

/** SemVer precedence comparison. Returns <0, 0 or >0. */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) {
    throw new Error(`Cannot compare non-semver versions: ${JSON.stringify(a)} and ${JSON.stringify(b)}`)
  }
  if (left.major !== right.major) return left.major < right.major ? -1 : 1
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1
  const leftPre = left.prerelease
  const rightPre = right.prerelease
  if (leftPre.length === 0 && rightPre.length === 0) return 0
  if (leftPre.length === 0) return 1
  if (rightPre.length === 0) return -1
  const length = Math.max(leftPre.length, rightPre.length)
  for (let index = 0; index < length; index += 1) {
    const l = leftPre[index]
    const r = rightPre[index]
    if (l === undefined) return -1
    if (r === undefined) return 1
    if (l === r) continue
    const lNumeric = typeof l === "number"
    const rNumeric = typeof r === "number"
    if (lNumeric && rNumeric) return l < r ? -1 : 1
    if (lNumeric) return -1
    if (rNumeric) return 1
    return String(l) < String(r) ? -1 : 1
  }
  return 0
}

/** True when `candidate` is a strictly newer semantic version than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  if (!parseVersion(candidate)) return false
  if (!parseVersion(current)) return true
  return compareVersions(candidate, current) > 0
}
