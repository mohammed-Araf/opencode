export type TimerAction =
  | { readonly type: "sound"; readonly sound?: string; readonly volume?: number }
  | { readonly type: "sticker"; readonly asset: string; readonly text?: string; readonly ttlMs?: number }
  | { readonly type: "bubble"; readonly text: string; readonly ttlMs?: number }
  | { readonly type: "open_url"; readonly url: string }
  | { readonly type: "play_media"; readonly url?: string; readonly query?: string; readonly volume?: number }

export type TimerKind = "timer" | "alarm"

export interface PandaTimer {
  readonly id: string
  readonly kind: TimerKind
  readonly label: string
  readonly createdAt: number
  /** Wall-clock time when the timer is due, adjusted while paused. */
  dueAt: number
  /** Remaining milliseconds while paused, otherwise undefined. */
  pausedRemainingMs?: number
  readonly actions: readonly TimerAction[]
  readonly repeatDaily?: boolean
  readonly widget?: boolean
  firedCount: number
  readonly maxFires?: number
  cancelled?: boolean
}

export interface TimerInput {
  readonly id?: string
  readonly kind?: TimerKind
  readonly label?: string
  readonly durationMs?: number
  readonly dueAt?: number
  readonly actions?: readonly TimerAction[]
  readonly repeatDaily?: boolean
  readonly widget?: boolean
  readonly maxFires?: number
}

export class TimerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "TimerError"
  }
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export function parseDuration(text: string): number {
  const trimmed = text.trim().toLowerCase()
  if (trimmed === "") throw new TimerError("invalid_duration", "Duration is empty")
  const compact = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(trimmed)
  if (compact) return unitMs(Number(compact[1]), compact[2])
  const parts = trimmed.split(/\s+/)
  let total = 0
  let matched = 0
  for (const part of parts) {
    const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(part)
    if (!match) throw new TimerError("invalid_duration", `Cannot parse duration: ${text}`)
    total += unitMs(Number(match[1]), match[2])
    matched++
  }
  if (matched === 0 || total <= 0) throw new TimerError("invalid_duration", `Duration must be positive: ${text}`)
  return Math.round(total)
}

function unitMs(value: number, unit: string) {
  if (!Number.isFinite(value) || value <= 0) throw new TimerError("invalid_duration", "Duration must be positive")
  switch (unit) {
    case "ms": return value
    case "s": return value * 1000
    case "m": return value * MINUTE
    case "h": return value * HOUR
    case "d": return value * DAY
    default: throw new TimerError("invalid_duration", `Unknown duration unit: ${unit}`)
  }
}

/** Parses a local clock time like `7:30`, `7:30 pm`, or `19:45` into milliseconds from local midnight. */
export function parseClockTime(text: string): number {
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(text.trim())
  if (!match) throw new TimerError("invalid_time", `Cannot parse clock time: ${text}`)
  let hour = Number(match[1])
  const minute = match[2] === undefined ? 0 : Number(match[2])
  const suffix = match[3]?.toLowerCase()
  if (minute < 0 || minute > 59) throw new TimerError("invalid_time", `Invalid minutes: ${text}`)
  if (suffix) {
    if (hour < 1 || hour > 12) throw new TimerError("invalid_time", `Invalid 12-hour time: ${text}`)
    if (suffix === "am" && hour === 12) hour = 0
    if (suffix === "pm" && hour !== 12) hour += 12
  } else if (hour > 23) {
    throw new TimerError("invalid_time", `Invalid 24-hour time: ${text}`)
  }
  return (hour * 60 + minute) * MINUTE
}

/** Next local wall-clock occurrence at or after `now`, for a time-of-day offset from local midnight. */
export function nextOccurrence(timeOfDayMs: number, now: number): number {
  const date = new Date(now)
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  let due = start + timeOfDayMs
  if (due <= now) due += DAY
  return due
}

export class TimerScheduler {
  private timers = new Map<string, PandaTimer>()
  private nextId = 1
  private clock: () => number
  private maxTimers: number

  constructor(options?: { now?: () => number; maxTimers?: number }) {
    this.clock = options?.now ?? (() => Date.now())
    this.maxTimers = options?.maxTimers ?? 128
  }

  now() {
    return this.clock()
  }

  create(input: TimerInput): PandaTimer {
    if (this.timers.size >= this.maxTimers) throw new TimerError("too_many_timers", "Too many timers")
    const kind = input.kind ?? (input.dueAt !== undefined ? "alarm" : "timer")
    const id = input.id ?? `${kind}_${this.nextId++}`
    if (this.timers.has(id)) throw new TimerError("duplicate_id", `Timer already exists: ${id}`)
    const actions = [...(input.actions ?? [])]
    let dueAt: number
    if (input.dueAt !== undefined) {
      if (!Number.isFinite(input.dueAt)) throw new TimerError("invalid_due", "Alarm time must be finite")
      dueAt = input.dueAt
    } else if (input.durationMs !== undefined) {
      if (!Number.isFinite(input.durationMs) || input.durationMs <= 0) {
        throw new TimerError("invalid_duration", "Timer duration must be positive")
      }
      dueAt = this.now() + input.durationMs
    } else {
      throw new TimerError("missing_time", "Timer needs durationMs or dueAt")
    }
    const timer: PandaTimer = {
      id,
      kind,
      label: input.label ?? (kind === "alarm" ? "Alarm" : "Timer"),
      createdAt: this.now(),
      dueAt,
      actions,
      repeatDaily: input.repeatDaily,
      widget: input.widget ?? true,
      firedCount: 0,
      maxFires: input.maxFires,
    }
    this.timers.set(id, timer)
    return timer
  }

  get(id: string) {
    return this.timers.get(id)
  }

  list() {
    return Array.from(this.timers.values()).sort((a, b) => a.dueAt - b.dueAt || a.id.localeCompare(b.id))
  }

  find(key: string) {
    return this.timers.get(key) ?? this.list().find((timer) => timer.label.toLowerCase() === key.toLowerCase())
  }

  cancel(idOrLabel: string): boolean {
    const timer = this.find(idOrLabel)
    if (!timer) return false
    this.timers.delete(timer.id)
    return true
  }

  pause(idOrLabel: string): PandaTimer {
    const timer = this.find(idOrLabel)
    if (!timer) throw new TimerError("not_found", `Timer not found: ${idOrLabel}`)
    if (timer.pausedRemainingMs !== undefined) return timer
    timer.pausedRemainingMs = Math.max(0, timer.dueAt - this.now())
    return timer
  }

  resume(idOrLabel: string): PandaTimer {
    const timer = this.find(idOrLabel)
    if (!timer) throw new TimerError("not_found", `Timer not found: ${idOrLabel}`)
    if (timer.pausedRemainingMs === undefined) return timer
    timer.dueAt = this.now() + timer.pausedRemainingMs
    timer.pausedRemainingMs = undefined
    return timer
  }

  snooze(idOrLabel: string, durationMs = 5 * MINUTE): PandaTimer {
    const timer = this.find(idOrLabel)
    if (!timer) throw new TimerError("not_found", `Timer not found: ${idOrLabel}`)
    timer.pausedRemainingMs = undefined
    timer.dueAt = this.now() + durationMs
    return timer
  }

  updateLabel(idOrLabel: string, label: string): PandaTimer {
    const timer = this.find(idOrLabel)
    if (!timer) throw new TimerError("not_found", `Timer not found: ${idOrLabel}`)
    ;(timer as { label: string }).label = label
    return timer
  }

  /** Returns timers that became due by `now`. Each scheduled firing is returned once. */
  tick(now = this.now()): PandaTimer[] {
    const fired: PandaTimer[] = []
    for (const timer of this.list()) {
      if (timer.pausedRemainingMs !== undefined) continue
      if (timer.dueAt > now) continue
      if (timer.maxFires !== undefined && timer.firedCount >= timer.maxFires) {
        this.timers.delete(timer.id)
        continue
      }
      timer.firedCount++
      fired.push(timer)
      if (timer.repeatDaily) {
        timer.dueAt += DAY
        while (timer.dueAt <= now) timer.dueAt += DAY
        continue
      }
      this.timers.delete(timer.id)
    }
    return fired
  }

  serialize() {
    return { version: 1, nextId: this.nextId, timers: this.list() }
  }

  static restore(data: unknown, options?: { now?: () => number; maxTimers?: number }) {
    const scheduler = new TimerScheduler(options)
    if (data == null || typeof data !== "object") return scheduler
    const raw = data as { nextId?: unknown; timers?: unknown }
    if (Array.isArray(raw.timers)) {
      for (const item of raw.timers) {
        if (item == null || typeof item !== "object") continue
        const timer = item as PandaTimer
        if (typeof timer.id !== "string" || typeof timer.dueAt !== "number") continue
        scheduler.timers.set(timer.id, {
          ...timer,
          label: typeof timer.label === "string" ? timer.label : "Timer",
          kind: timer.kind === "alarm" ? "alarm" : "timer",
          actions: Array.isArray(timer.actions) ? timer.actions : [],
          firedCount: typeof timer.firedCount === "number" ? timer.firedCount : 0,
        })
      }
    }
    if (typeof raw.nextId === "number" && raw.nextId > 0) scheduler.nextId = Math.floor(raw.nextId)
    return scheduler
  }
}
