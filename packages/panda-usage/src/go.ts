import { clamp, finite, isRecord, round, toMillis } from "./util"

export const GO_METER_IDS = ["rolling", "weekly", "monthly"] as const
export type GoMeterID = (typeof GO_METER_IDS)[number]

/** A Go allowance window as `UsageLimits.Meter` reports it, or as `/zen/go/v1/usage` sends it. */
export interface GoMeterInput {
  readonly percent?: number
  /** `UsageLimits.Meter` shape: whether Go refuses requests until the window resets. */
  readonly limited?: boolean
  /** Raw `/zen/go/v1/usage` shape: `"ok"` or `"rate-limited"`. */
  readonly status?: string
  readonly resetsAt?: number | string
}

export interface GoAllowanceInput {
  readonly rolling?: GoMeterInput
  readonly weekly?: GoMeterInput
  readonly monthly?: GoMeterInput
}

/** Either the `UsageLimits.Go` schema shape or the raw Go API shape (`{ usage: {...} }`). */
export type GoInput = GoAllowanceInput | { readonly usage?: GoAllowanceInput }

export type GoMeterLevel = "ok" | "high" | "limited"

export interface NormalizedGoMeter {
  readonly id: GoMeterID
  /** Display name: "Rolling", "Weekly" or "Monthly". */
  readonly label: string
  /** Window length: "5-hour", "weekly" or "monthly". */
  readonly window: string
  /** Share of the window's allowance used, 0..100. */
  readonly percent: number
  readonly remainingPercent: number
  /** Go refuses requests until this window resets. */
  readonly limited: boolean
  /** Milliseconds since the Unix epoch. */
  readonly resetsAt: number
  readonly level: GoMeterLevel
}

/** The allowance at a glance: the highest window percent, or the latest reset among rate-limited windows. */
export type GoSummary =
  | { readonly kind: "used"; readonly percent: number }
  | { readonly kind: "limited"; readonly resetsAt: number }

export interface NormalizedGo {
  readonly rolling: NormalizedGoMeter
  readonly weekly: NormalizedGoMeter
  readonly monthly: NormalizedGoMeter
  /** All windows, shortest first: rolling (5-hour), weekly, monthly. */
  readonly meters: readonly [NormalizedGoMeter, NormalizedGoMeter, NormalizedGoMeter]
  readonly limited: boolean
  readonly maxPercent: number
  readonly summary: GoSummary
}

const METER_INFO: Record<GoMeterID, { readonly label: string; readonly window: string }> = {
  rolling: { label: "Rolling", window: "5-hour" },
  weekly: { label: "Weekly", window: "weekly" },
  monthly: { label: "Monthly", window: "monthly" },
}

const HIGH_PERCENT = 80

function parseMeter(id: GoMeterID, raw: unknown): NormalizedGoMeter | undefined {
  if (!isRecord(raw)) return undefined
  const percentValue = finite(raw.percent)
  const resetsAt = toMillis(raw.resetsAt)
  if (percentValue === undefined || resetsAt === undefined) return undefined
  let limited: boolean
  if (typeof raw.limited === "boolean") limited = raw.limited
  else if (typeof raw.status === "string") limited = raw.status === "rate-limited"
  else return undefined
  const percent = round(clamp(percentValue, 0, 100), 2)
  const info = METER_INFO[id]
  return {
    id,
    label: info.label,
    window: info.window,
    percent,
    remainingPercent: round(100 - percent, 2),
    limited,
    resetsAt,
    level: limited || percent >= 100 ? "limited" : percent >= HIGH_PERCENT ? "high" : "ok",
  }
}

/** Normalizes one Go window, accepting either the `UsageLimits.Meter` shape or the raw Go usage meter. */
export function normalizeGoMeter(id: GoMeterID, raw: unknown): NormalizedGoMeter | undefined {
  if (!(GO_METER_IDS as readonly string[]).includes(id)) return undefined
  return parseMeter(id, raw)
}

/**
 * Normalizes the OpenCode Go allowance. Returns undefined when any of the three windows is missing or malformed,
 * matching how the desktop Usage dialog treats an incomplete Go payload.
 */
export function normalizeGo(input: unknown): NormalizedGo | undefined {
  if (!isRecord(input)) return undefined
  const nested = input.usage
  const source =
    isRecord(nested) && !("rolling" in input) && !("weekly" in input) && !("monthly" in input) ? nested : input
  const rolling = parseMeter("rolling", source.rolling)
  const weekly = parseMeter("weekly", source.weekly)
  const monthly = parseMeter("monthly", source.monthly)
  if (!rolling || !weekly || !monthly) return undefined
  const meters = [rolling, weekly, monthly] as const
  const limitedMeters = meters.filter((meter) => meter.limited)
  const limited = limitedMeters.length > 0
  const maxPercent = Math.max(rolling.percent, weekly.percent, monthly.percent)
  const summary: GoSummary = limited
    ? { kind: "limited", resetsAt: Math.max(...limitedMeters.map((meter) => meter.resetsAt)) }
    : { kind: "used", percent: maxPercent }
  return { rolling, weekly, monthly, meters, limited, maxPercent, summary }
}
