import { finite, isRecord, nonNegativeInt } from "./util"

/** Token counts as `TokenUsage.Info` stores them: input/output/reasoning plus cache read/write. */
export interface TokenUsageInput {
  readonly input?: number
  readonly output?: number
  readonly reasoning?: number
  readonly cache?: { readonly read?: number; readonly write?: number } | null
}

export interface NormalizedTokenUsage {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cache: { readonly read: number; readonly write: number }
  /** All tokens: input + output + reasoning + cache read + cache write. */
  readonly total: number
  /** Prompt tokens: input + cache read + cache write. */
  readonly prompt: number
  /** Generated tokens: output + reasoning. */
  readonly generated: number
}

/** Sanitizes token counts to non-negative integers and derives totals (`TokenUsage.total` semantics). */
export function normalizeTokenUsage(raw?: TokenUsageInput | null): NormalizedTokenUsage {
  const source: Record<string, unknown> = isRecord(raw) ? raw : {}
  const cacheSource = isRecord(source.cache) ? source.cache : {}
  const input = nonNegativeInt(source.input)
  const output = nonNegativeInt(source.output)
  const reasoning = nonNegativeInt(source.reasoning)
  const cacheRead = nonNegativeInt(cacheSource.read)
  const cacheWrite = nonNegativeInt(cacheSource.write)
  return {
    input,
    output,
    reasoning,
    cache: { read: cacheRead, write: cacheWrite },
    total: input + output + reasoning + cacheRead + cacheWrite,
    prompt: input + cacheRead + cacheWrite,
    generated: output + reasoning,
  }
}

/**
 * Prompt cache hit percentage `cache.read / (input + cache.read + cache.write) * 100`, or undefined when there are no
 * prompt tokens. Keeps one decimal place between 99% and 100% so near-full warm cache hits stay distinct.
 */
export function cacheHitPercent(tokens?: TokenUsageInput | NormalizedTokenUsage | null): number | undefined {
  const usage = normalizeTokenUsage(tokens)
  if (usage.prompt <= 0) return undefined
  const raw = (usage.cache.read / usage.prompt) * 100
  if (raw >= 99 && raw < 100) return Math.floor(raw * 10) / 10
  return Math.round(raw)
}

/** One catalog price tier (`Model.Cost` in the schema): USD per 1M tokens. */
export interface ModelCostInput {
  readonly tier?: { readonly type?: string; readonly size?: number } | null
  readonly input?: number
  readonly output?: number
  readonly cache?: { readonly read?: number; readonly write?: number } | null
}

function chooseCost(
  costs: readonly ModelCostInput[] | null | undefined,
  contextTokens: number,
): ModelCostInput | undefined {
  if (!Array.isArray(costs) || costs.length === 0) return undefined
  const usable = costs.filter((cost): cost is ModelCostInput => isRecord(cost))
  const tier = usable
    .filter((cost) => {
      if (!isRecord(cost.tier) || cost.tier.type !== "context") return false
      const size = finite(cost.tier.size)
      return size !== undefined && contextTokens > size
    })
    .toSorted((a, b) => (finite(b.tier?.size) ?? 0) - (finite(a.tier?.size) ?? 0))[0]
  return tier ?? usable.find((cost) => cost.tier === undefined || cost.tier === null)
}

/**
 * Estimates USD cost from catalog prices using the same rules as `SessionUsage.calculateCost` in core: the highest
 * matching context-price tier wins over the base price, `output + reasoning` bill at the output price, and prompt
 * cache read/write bill at their cache prices.
 */
export function estimateCost(
  costs: readonly ModelCostInput[] | null | undefined,
  tokens: TokenUsageInput | NormalizedTokenUsage | null | undefined,
  contextTokens?: number | null,
): number {
  const usage = normalizeTokenUsage(tokens)
  const explicitContext = finite(contextTokens)
  const context = explicitContext === undefined ? usage.prompt : Math.max(0, Math.round(explicitContext))
  const cost = chooseCost(costs, context)
  if (!cost) return 0
  const cache = isRecord(cost.cache) ? cost.cache : {}
  return (
    (usage.input * (finite(cost.input) ?? 0) +
      (usage.output + usage.reasoning) * (finite(cost.output) ?? 0) +
      usage.cache.read * (finite(cache.read) ?? 0) +
      usage.cache.write * (finite(cache.write) ?? 0)) /
    1_000_000
  )
}

export interface SessionUsageInput {
  readonly tokens?: TokenUsageInput | null
  /** Provider-reported cost in USD; a reported zero is authoritative. */
  readonly reportedCost?: number | null
  /** Catalog pricing tiers of the model that produced the usage, used when no provider-reported cost exists. */
  readonly costs?: readonly ModelCostInput[] | null
  /** Context-window token count recorded with the usage, when it differs from prompt tokens. */
  readonly contextTokens?: number | null
}

export type CostSource = "provider" | "catalog" | "none"

export interface NormalizedSessionUsage {
  readonly tokens: NormalizedTokenUsage
  readonly totalTokens: number
  /** USD: the provider-reported cost when present, otherwise the catalog estimate. */
  readonly estimatedCost: number
  readonly costSource: CostSource
  readonly cacheHitPercent?: number
}

/** Normalizes one session's (or message's) token usage and resolves its cost from reported cost or catalog prices. */
export function normalizeSessionUsage(input?: SessionUsageInput | null): NormalizedSessionUsage {
  const tokens = normalizeTokenUsage(input?.tokens)
  const hit = cacheHitPercent(tokens)
  const reported = finite(input?.reportedCost)
  const providerCost = reported !== undefined && reported >= 0 ? reported : undefined
  const costs = input?.costs
  const hasCatalog = Array.isArray(costs) && costs.some((cost) => isRecord(cost))
  const costSource: CostSource = providerCost !== undefined ? "provider" : hasCatalog ? "catalog" : "none"
  const estimatedCost =
    providerCost !== undefined
      ? providerCost
      : costSource === "catalog"
        ? estimateCost(costs, tokens, input?.contextTokens)
        : 0
  return {
    tokens,
    totalTokens: tokens.total,
    estimatedCost,
    costSource,
    ...(hit !== undefined ? { cacheHitPercent: hit } : {}),
  }
}
