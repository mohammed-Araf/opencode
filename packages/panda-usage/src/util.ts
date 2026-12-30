/** Internal normalization helpers shared by the Panda usage bridge modules. */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function nonNegativeInt(value: unknown, fallback = 0): number {
  const n = finite(value)
  return n === undefined ? fallback : Math.max(0, Math.round(n))
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** Accepts milliseconds since the epoch or an ISO/date string; undefined when unparseable. */
export function toMillis(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value)
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  return undefined
}

/** Unwraps a server `{ location, data }` response while leaving a bare `UsageLimits.Info` untouched. */
export function unwrapLimitsData(raw: unknown): unknown {
  if (isRecord(raw) && !("workspace" in raw) && "data" in raw) return raw.data
  return raw
}
