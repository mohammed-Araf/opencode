import {
  cacheHitPercent,
  normalizeTokenUsage,
  type NormalizedTokenUsage,
  type TokenUsageInput,
} from "./session"
import { clamp, finite, isRecord, nonNegativeInt, round } from "./util"

/** Context fullness thresholds as a fraction of the window limit. */
export const CONTEXT_THRESHOLDS = { high: 0.75, critical: 0.9 } as const

export type ContextLevel = "ok" | "high" | "critical" | "full"

export interface ContextGauge {
  readonly measured: number
  readonly limit: number
  /** Share of the context window used, 0..100 rounded to one decimal. */
  readonly percent: number
  readonly remaining: number
  readonly remainingPercent: number
  readonly level: ContextLevel
}

/** Builds the context gauge from a measured token count and the model's context limit. */
export function contextGauge(measuredInput: unknown, limitInput: unknown): ContextGauge {
  const measured = nonNegativeInt(measuredInput)
  const limit = nonNegativeInt(limitInput)
  if (limit <= 0) {
    return { measured, limit, percent: 0, remaining: 0, remainingPercent: 100, level: "ok" }
  }
  const ratio = measured / limit
  const percent = round(clamp(ratio * 100, 0, 100), 1)
  const remaining = Math.max(0, limit - measured)
  const remainingPercent = round(clamp(100 - ratio * 100, 0, 100), 1)
  const level: ContextLevel =
    measured >= limit
      ? "full"
      : ratio >= CONTEXT_THRESHOLDS.critical
        ? "critical"
        : ratio >= CONTEXT_THRESHOLDS.high
          ? "high"
          : "ok"
  return { measured, limit, percent, remaining, remainingPercent, level }
}

export interface ContextCacheTokensInput {
  readonly input?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
}

export interface ContextModelInput {
  readonly id?: string
  readonly providerID?: string
  readonly variant?: string
}

export interface ContextWindowInput {
  readonly measured?: number
  readonly limit?: number
  readonly compactionTrigger?: number
  readonly reserve?: number
  readonly lastOutput?: number
  readonly lastReasoning?: number
  readonly model?: ContextModelInput | null
}

export interface ContextCacheInput {
  readonly last?: ContextCacheTokensInput | null
  readonly session?: ContextCacheTokensInput | null
  readonly misses?: number
}

export interface ContextMediaInput {
  readonly count?: number
  readonly bytes?: number
}

export interface ContextBucketInput {
  readonly id?: string
  readonly tokens?: number
  readonly count?: number
}

/** The fields of `SessionContextUsage.Info` (GET /api/experimental/session/:id/context/usage) the bridge reads. */
export interface ContextUsageInput {
  readonly sessionID?: string
  readonly throughSeq?: number
  readonly compacted?: boolean
  readonly compactionCount?: number
  readonly estimatedTotal?: number
  readonly window?: ContextWindowInput | null
  readonly cache?: ContextCacheInput | null
  readonly media?: ContextMediaInput | null
  readonly buckets?: readonly ContextBucketInput[] | null
  readonly steps?: readonly unknown[] | null
}

export interface NormalizedContextCacheTokens {
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly hitPercent?: number
}

export interface NormalizedContextCache {
  readonly last: NormalizedContextCacheTokens
  readonly session: NormalizedContextCacheTokens
  readonly misses: number
}

export interface NormalizedContextModel {
  readonly id: string
  readonly providerID: string
  readonly variant?: string
}

export interface NormalizedContextBucket {
  readonly id: string
  readonly tokens: number
  readonly count: number
  /** Share of the measured window, 0..100. */
  readonly percent: number
}

export interface NormalizedContextUsage extends ContextGauge {
  readonly sessionID?: string
  readonly throughSeq: number
  readonly compacted: boolean
  readonly compactionCount: number
  readonly estimatedTotal: number
  readonly compactionTrigger?: number
  readonly untilCompaction?: number
  readonly reserve?: number
  readonly lastOutput?: number
  readonly lastReasoning?: number
  readonly model?: NormalizedContextModel
  readonly cache: NormalizedContextCache
  readonly media: { readonly count: number; readonly bytes: number }
  readonly buckets: readonly NormalizedContextBucket[]
  readonly stepCount: number
}

function normalizeCacheTokens(raw: unknown): NormalizedContextCacheTokens {
  const source = isRecord(raw) ? raw : {}
  const input = nonNegativeInt(source.input)
  const cacheRead = nonNegativeInt(source.cacheRead)
  const cacheWrite = nonNegativeInt(source.cacheWrite)
  const hit = cacheHitPercent({ input, cache: { read: cacheRead, write: cacheWrite } })
  return { input, cacheRead, cacheWrite, ...(hit !== undefined ? { hitPercent: hit } : {}) }
}

function normalizeModel(raw: unknown): NormalizedContextModel | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.id !== "string" || raw.id === "" || typeof raw.providerID !== "string" || raw.providerID === "") {
    return undefined
  }
  return {
    id: raw.id,
    providerID: raw.providerID,
    ...(typeof raw.variant === "string" && raw.variant !== "" ? { variant: raw.variant } : {}),
  }
}

function optionalNonNegative(source: Record<string, unknown>, key: string): number | undefined {
  const value = finite(source[key])
  return value === undefined ? undefined : Math.max(0, Math.round(value))
}

/**
 * Normalizes a session's context usage (`SessionContextUsage.Info`): measured/limit gauge, remaining room,
 * compaction headroom, prompt-cache hit rates, media and bucket shares. Returns undefined when the payload has no
 * usable window measurement and limit.
 */
export function normalizeContextUsage(
  raw: ContextUsageInput | null | undefined,
): NormalizedContextUsage | undefined {
  if (!isRecord(raw)) return undefined
  const window = raw.window
  if (!isRecord(window)) return undefined
  if (finite(window.measured) === undefined || finite(window.limit) === undefined) return undefined
  const gauge = contextGauge(window.measured, window.limit)
  const compactionTrigger = optionalNonNegative(window, "compactionTrigger")
  const reserve = optionalNonNegative(window, "reserve")
  const lastOutput = optionalNonNegative(window, "lastOutput")
  const lastReasoning = optionalNonNegative(window, "lastReasoning")
  const model = normalizeModel(window.model)
  const cacheRaw = isRecord(raw.cache) ? raw.cache : {}
  const cache: NormalizedContextCache = {
    last: normalizeCacheTokens(cacheRaw.last),
    session: normalizeCacheTokens(cacheRaw.session),
    misses: nonNegativeInt(cacheRaw.misses),
  }
  const mediaRaw = isRecord(raw.media) ? raw.media : {}
  const media = { count: nonNegativeInt(mediaRaw.count), bytes: nonNegativeInt(mediaRaw.bytes) }
  const buckets: NormalizedContextBucket[] = Array.isArray(raw.buckets)
    ? raw.buckets.flatMap((bucket) => {
        if (!isRecord(bucket) || typeof bucket.id !== "string") return []
        const tokens = nonNegativeInt(bucket.tokens)
        return [
          {
            id: bucket.id,
            tokens,
            count: nonNegativeInt(bucket.count),
            percent: gauge.measured > 0 ? round(clamp((tokens / gauge.measured) * 100, 0, 100), 1) : 0,
          },
        ]
      })
    : []
  const stepCount = Array.isArray(raw.steps) ? raw.steps.length : 0
  const sessionID = typeof raw.sessionID === "string" && raw.sessionID !== "" ? raw.sessionID : undefined
  return {
    ...gauge,
    ...(sessionID !== undefined ? { sessionID } : {}),
    throughSeq: nonNegativeInt(raw.throughSeq),
    compacted: raw.compacted === true,
    compactionCount: nonNegativeInt(raw.compactionCount),
    estimatedTotal: nonNegativeInt(raw.estimatedTotal),
    ...(compactionTrigger !== undefined ? { compactionTrigger } : {}),
    ...(compactionTrigger !== undefined ? { untilCompaction: Math.max(0, compactionTrigger - gauge.measured) } : {}),
    ...(reserve !== undefined ? { reserve } : {}),
    ...(lastOutput !== undefined ? { lastOutput } : {}),
    ...(lastReasoning !== undefined ? { lastReasoning } : {}),
    ...(model ? { model } : {}),
    cache,
    media,
    buckets,
    stepCount,
  }
}

/**
 * Lightweight context gauge from message token usage and the model's context limit, for when the dedicated
 * `/context/usage` endpoint isn't available. Counts all tokens (input + output + reasoning + cache read + write),
 * matching the TUI's message-based context indicator.
 */
export function contextUsageFromTokens(
  tokens: TokenUsageInput | NormalizedTokenUsage | null | undefined,
  limit: number,
): ContextGauge & { readonly tokens: NormalizedTokenUsage } {
  const usage = normalizeTokenUsage(tokens)
  return { ...contextGauge(usage.total, limit), tokens: usage }
}
