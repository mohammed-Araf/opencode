/**
 * List-price table and cost estimates ported from Cache Tax 2.3.1 (`hooks/register.ts`).
 *
 * Every row is `[cache read, cache write, output]` in USD per million tokens, using the
 * October 2026 list prices the original mod shipped. Uncached input is priced at half the
 * write rate (the same assumption the original ping estimate used). These are estimates:
 * OpenCode's reported `cost` (when present) is always the authoritative figure.
 */

/** `[cache read, cache write, output]` USD per million tokens. */
export type Price = readonly [read: number, write: number, output: number]
export type PriceRow = readonly [family: string | RegExp, read: number, write: number, output: number]
export type LongPriceRow = readonly [family: string, read: number, write: number, output: number]

export const LONG_PROMPT_TOKENS = 100_000

/** More specific families first: a model id takes the first row it matches. */
export const PRICES: readonly PriceRow[] = [
  ["fable-5-1", 0.25, 20, 50],
  ["mythos-5-1", 0.25, 20, 50],
  ["fable-5", 1, 20, 50],
  ["mythos-5", 1, 20, 50],
  ["opus-5-5", 0.2, 8, 20],
  ["opus-5", 0.5, 10, 25],
  // Opus 4 and 4.1 in every spelling (claude-opus-4-1-20250805, claude-opus-4@20250514,
  // the -0 and -1 aliases), never Opus 4.5 and later.
  [/opus-4(?:-[01])?(?:$|[^-\d]|-20\d{6})/, 1.5, 30, 75],
  ["opus-4", 0.5, 10, 25],
  ["sonnet-5-5", 0.1, 4, 10],
  ["sonnet-5", 0.2, 4, 10],
  ["sonnet", 0.3, 6, 15],
  ["haiku-5-5", 0.01, 0.2, 0.5],
  ["3-5-haiku", 0.08, 1.6, 4],
  ["haiku-3-5", 0.08, 1.6, 4],
  ["haiku", 0.1, 2, 5],
]

/** A request whose prompt (input, cache read and write included) is over 100k tokens pays these instead. */
export const LONG_PRICES: readonly LongPriceRow[] = [["haiku-5-5", 0.05, 1, 2.5]]

/** Token fields accepted by the cost helpers; both flat and OpenCode `cache.{read,write}` shapes work. */
export interface UsageLike {
  input?: number | null
  output?: number | null
  reasoning?: number | null
  cacheRead?: number | null
  cacheWrite?: number | null
  cache?: { read?: number | null; write?: number | null } | null
}

function n(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0
}

/** Resolves the list-price row for `model` at `promptTokens` (strictly over 100k uses the long tier). */
export function priceOf(model: string | null | undefined, promptTokens: number): Price | null {
  const m = (model ?? "").toLowerCase().replace(/[\s.]+/g, "-")
  if (promptTokens > LONG_PROMPT_TOKENS) {
    for (const [family, read, write, output] of LONG_PRICES) if (m.includes(family)) return [read, write, output]
  }
  for (const [family, read, write, output] of PRICES) {
    if (typeof family === "string" ? m.includes(family) : family.test(m)) return [read, write, output]
  }
  return null
}

/** Estimated list-price cost of re-writing `tokens` of context after a cache miss. */
export function coldWriteUsd(model: string | null | undefined, tokens: number): number | null {
  const price = priceOf(model, tokens)
  return price ? (n(tokens) * price[1]) / 1e6 : null
}

/** Estimated list-price cost of reading `tokens` of context from a warm cache. */
export function warmTurnUsd(model: string | null | undefined, tokens: number): number | null {
  const price = priceOf(model, tokens)
  return price ? (n(tokens) * price[0]) / 1e6 : null
}

/**
 * Estimated list-price cost of one request's usage:
 * cache read at the read rate, cache write at the write rate, uncached input at half the
 * write rate, and output plus reasoning at the output rate.
 */
export function estimateUsageUsd(usage: UsageLike, price: Price): number {
  const input = n(usage.input)
  const output = n(usage.output) + n(usage.reasoning)
  const cacheRead = n(usage.cacheRead ?? usage.cache?.read)
  const cacheWrite = n(usage.cacheWrite ?? usage.cache?.write)
  return (cacheRead * price[0] + cacheWrite * price[1] + input * (price[1] / 2) + output * price[2]) / 1e6
}

/** Alias used for keep-alive ping receipts: everything a ping bills, output included. */
export function pingUsd(usage: UsageLike, price: Price): number {
  return estimateUsageUsd(usage, price)
}

/** Read-only upper bound: pings at the cache-read rate that cost as much as one cold write. */
export function breakEvenPings(model: string | null | undefined, contextTokens: number): number | null {
  const price = priceOf(model, contextTokens)
  if (!price || contextTokens <= 0) return null
  return Math.floor(price[1] / price[0])
}
