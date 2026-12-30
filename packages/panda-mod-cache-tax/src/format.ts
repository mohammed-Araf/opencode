/** Duration parsing and display helpers shared by the Cache Tax model and its hosts. */

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/**
 * Parses a compact window such as `6h`, `90m` or `2h30m` into milliseconds.
 * Returns `null` for anything else (including an empty string). `0m` parses to 0;
 * callers that need a positive window must check the result.
 */
export function parseDuration(text: string): number | null {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text.trim())
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  return (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * MINUTE
}

/** Rounds to whole minutes: `2h30m`, `7m`, `2d 18h` (matching Cache Tax 2.3.1). */
export function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / MINUTE))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m`
}

/** Compact countdown for a status pill: `2h05m`, `4m`, `42s`. Rounds seconds up. */
export function fmtShort(ms: number): string {
  const total = Math.ceil(Math.max(0, ms) / 1000)
  if (total >= 3600) {
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    return m > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${h}h`
  }
  if (total >= 60) return `${Math.floor(total / 60)}m`
  return `${total}s`
}

/** US-dollar amount: `n/a`, `$4.01`, or `$120` from $100 up. */
export function fmtUsd(usd: number | null | undefined): string {
  return usd == null || !Number.isFinite(usd) ? "n/a" : "$" + (usd >= 100 ? usd.toFixed(0) : usd.toFixed(2))
}

/** Token count: `950`, `12k`, `1.2M`. */
export function fmtTok(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0"
  return n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1000 ? Math.round(n / 1000) + "k" : String(Math.round(n))
}

export { HOUR, MINUTE }
