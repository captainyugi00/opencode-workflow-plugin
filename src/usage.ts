import type { WorkflowCostUsage, WorkflowTokenUsage } from "./types.ts"

/** Normalize OpenCode's nested or flat token shapes into a safe non-negative breakdown. */
export function normalizeTokenUsage(raw: unknown): WorkflowTokenUsage {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const cache =
    record.cache && typeof record.cache === "object" ? (record.cache as Record<string, unknown>) : undefined
  const number = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0
    return value
  }
  return {
    input: number(record.input),
    output: number(record.output),
    reasoning: number(record.reasoning),
    cacheRead: number(record.cacheRead ?? cache?.read),
    cacheWrite: number(record.cacheWrite ?? cache?.write),
  }
}

export function normalizeCostUsage(tokens: unknown, cost: unknown): WorkflowCostUsage {
  const parsedCost = typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : 0
  return { tokens: normalizeTokenUsage(tokens), cost: parsedCost }
}

export function cloneTokenUsage(tokens: WorkflowTokenUsage | undefined): WorkflowTokenUsage | undefined {
  if (!tokens) return undefined
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cacheRead: tokens.cacheRead,
    cacheWrite: tokens.cacheWrite,
  }
}

export function addTokenUsage(a: WorkflowTokenUsage, b: WorkflowTokenUsage): WorkflowTokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  }
}

export function emptyTokenUsage(): WorkflowTokenUsage {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

export function totalTokens(tokens: WorkflowTokenUsage | undefined): number {
  if (!tokens) return 0
  return tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite
}

export function promptTokens(tokens: WorkflowTokenUsage | undefined): number {
  if (!tokens) return 0
  return tokens.input + tokens.cacheRead + tokens.cacheWrite
}

export function hasTokenUsage(tokens: WorkflowTokenUsage | undefined): boolean {
  return totalTokens(tokens) > 0
}

export function hasCostUsage(usage: WorkflowCostUsage | undefined): boolean {
  return Boolean(usage && (totalTokens(usage.tokens) > 0 || usage.cost > 0))
}

export function sameCostUsage(
  a: { tokens?: WorkflowTokenUsage; cost?: number } | undefined,
  b: { tokens?: WorkflowTokenUsage; cost?: number } | undefined,
): boolean {
  if (!a || !b) return a === b
  return (
    Math.abs((a.cost ?? 0) - (b.cost ?? 0)) < 1e-12 &&
    (a.tokens?.input ?? 0) === (b.tokens?.input ?? 0) &&
    (a.tokens?.output ?? 0) === (b.tokens?.output ?? 0) &&
    (a.tokens?.reasoning ?? 0) === (b.tokens?.reasoning ?? 0) &&
    (a.tokens?.cacheRead ?? 0) === (b.tokens?.cacheRead ?? 0) &&
    (a.tokens?.cacheWrite ?? 0) === (b.tokens?.cacheWrite ?? 0)
  )
}

/** Compact human token count like OpenCode's header: 843k, 1.2M, 18.4k. */
export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0"
  const trim = (value: string) => value.replace(/\.0$/, "")
  if (count >= 1_000_000) {
    const value = count / 1_000_000
    return `${trim(value.toFixed(count >= 10_000_000 ? 0 : 1))}M`
  }
  if (count >= 1_000) {
    const value = count / 1_000
    return `${trim(value.toFixed(count >= 100_000 ? 0 : 1))}k`
  }
  return String(Math.round(count))
}

export function formatTokensFull(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0"
  return Math.round(count).toLocaleString("en-US")
}

/** USD price using OpenCode's currency style; sub-cent prices keep enough digits to be meaningful. */
export function formatUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00"
  if (cost < 0.01) return `$${cost.toFixed(4)}`
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cost)
}

export function formatUsageCompact(usage: { tokens?: WorkflowTokenUsage; cost?: number } | undefined): string {
  if (!usage) return ""
  const parts: string[] = []
  const total = totalTokens(usage.tokens)
  if (total > 0) parts.push(`${formatCompactTokens(total)} tokens`)
  if (typeof usage.cost === "number" && usage.cost > 0) parts.push(formatUsd(usage.cost))
  return parts.join(" · ")
}

export function formatTokensBreakdown(tokens: WorkflowTokenUsage | undefined): string {
  if (!tokens) return ""
  return [
    `in ${formatTokensFull(tokens.input)}`,
    `out ${formatTokensFull(tokens.output)}`,
    `reasoning ${formatTokensFull(tokens.reasoning)}`,
    `cache read ${formatTokensFull(tokens.cacheRead)}`,
    `cache write ${formatTokensFull(tokens.cacheWrite)}`,
  ].join(" · ")
}

export function formatUsageFull(usage: { tokens?: WorkflowTokenUsage; cost?: number } | undefined): string {
  if (!usage) return ""
  const parts: string[] = []
  const total = totalTokens(usage.tokens)
  if (total > 0) parts.push(`${formatTokensFull(total)} tokens (${formatTokensBreakdown(usage.tokens)})`)
  if (typeof usage.cost === "number" && usage.cost > 0) parts.push(formatUsd(usage.cost))
  return parts.join(" · ")
}
