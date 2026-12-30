/**
 * Cache Tax estimation model: prompt-cache warmth, expiry countdown, token/cost accounting
 * and keepwarm window state, driven by real OpenCode usage data.
 *
 * IMPORTANT — what is real and what is estimated:
 * - Real inputs: token counts and costs from `session.step.ended` / `session.usage.updated`
 *   (and `Session.usage` when a session is first opened), timestamps, and keep-alive responses
 *   from `POST /api/session/:id/generate`.
 * - Estimated outputs: warmth (`warm` / `expiring` / `cold`), remaining lifetime and dollar
 *   figures. OpenCode exposes no client API for the provider's prompt-cache TTL or whether a
 *   server-side cache entry is actually still alive, so this model assumes every request
 *   refreshes a cache that lives for `ttlMs` (default 5 minutes, OpenCode's fallback for
 *   explicit prompt caches). A warm ping proves the cache was warm at that moment; a ping
 *   that reads nothing or writes at least a tenth of what it read proves it was gone.
 */

import { fmtDuration, fmtTok, fmtUsd } from "./format"
import {
  breakEvenPings,
  coldWriteUsd,
  estimateUsageUsd,
  pingUsd,
  priceOf,
  warmTurnUsd,
  type Price,
  type UsageLike,
} from "./pricing"

export type Warmth = "unknown" | "warm" | "expiring" | "cold"

/** Default assumed prompt-cache lifetime: 5 minutes (OpenCode's fallback for explicit caches). */
export const DEFAULT_TTL_MS = 5 * 60_000
/** Default keepwarm window: 6 hours. */
export const DEFAULT_WINDOW_MS = 6 * 60 * 60_000
/** Window armed automatically after a detected cold write. */
export const AUTO_WARM_MS = 3 * 60 * 60_000
/** Context size below which a cold send is not worth warning about. */
export const BIG_TOKENS = 50_000
/** Shortest allowed ping period, and the shortest keepwarm `every` knob. */
export const MIN_PING_MS = 60_000
/** Fraction of the TTL at which the default ping fires (50m for a 1h cache, as in Cache Tax 2.3.1). */
export const PING_FRACTION = 5 / 6
/** Fixed prompt sent for a keep-alive ping: no work, one word back. */
export const PING_PROMPT = "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK"

export function defaultPingEvery(ttlMs: number): number {
  return Math.max(MIN_PING_MS, Math.floor(ttlMs * PING_FRACTION))
}

export function defaultExpiringLead(ttlMs: number): number {
  return Math.max(10_000, Math.min(60_000, Math.floor(ttlMs / 5)))
}

export interface TokenCounts {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface UsageInput extends UsageLike {
  model?: string | null
  /** Authoritative cost OpenCode reported for this step, when available. */
  costUsd?: number | null
  /** Alias for `costUsd`, matching OpenCode's event field. */
  cost?: number | null
  /** Explicit context size (live window), when the host has a better figure than this step's prompt. */
  contextTokens?: number | null
}

export interface MissRecord {
  at: number
  tokens: number
  usd: number | null
}

export interface PingRecord {
  at: number
  read: number
  write: number
  input: number
  output: number
  usd: number | null
  warm: boolean
}

export interface SessionTotals extends TokenCounts {
  costUsd: number
}

export interface CacheTaxOptions {
  /** Assumed prompt-cache lifetime in ms. Default 5m. */
  ttlMs?: number
  /** How long before expiry the "expiring" state and warning start. Default min(60s, ttl/5). */
  expiringLeadMs?: number
  /** Context size (tokens) at or above which a cold send warns. Default 50,000. */
  bigTokens?: number
  /** Default ping period. Default floor(ttlMs * 5/6), at least 60s. */
  pingEveryMs?: number
  /** Default keepwarm window. Default 6h. */
  windowMs?: number
  /** Window armed after a cold write. Default 3h; 0 disables automatic arming. */
  autoWarmMs?: number
  /** Whether a detected cold write auto-arms a keepwarm window. Default true (as in Cache Tax 2.3.1). */
  autoWarmOnMiss?: boolean
  /** Start with the rolling "always" switch on. Default false. */
  always?: boolean
}

export interface UsageResult {
  miss?: MissRecord
  autoArmed: boolean
  warmth: Warmth
}

export type ArmResult = { ok: true } | { ok: false; reason: "window" | "every" }
export type PingToken = { gen: number }

export type PingResult =
  | { ok: true; usage?: UsageInput | null; text?: string }
  | { ok: false; error: string }

export interface PingOutcome {
  accepted: boolean
  warm?: boolean
  stopped?: boolean
  reason?: string
}

export type TrackerEvent =
  | {
      type: "expiring"
      at: number
      remainingMs: number
      contextTokens: number
      coldUsd: number | null
      warmUsd: number | null
    }
  | { type: "cold"; at: number; contextTokens: number; coldUsd: number | null; warmUsd: number | null }
  | { type: "ping-due"; at: number }
  | { type: "keepwarm-expired"; at: number }

export interface CacheTaxSnapshot {
  now: number
  /** Always true: the host must present warmth and dollar figures as estimates. */
  estimated: true
  warmth: Warmth
  ttlMs: number
  expiringLeadMs: number
  remainingMs: number
  expiresAt: number
  lastUsageAt: number
  lastModel: string | null
  contextTokens: number
  coldUsd: number | null
  warmUsd: number | null
  breakEvenPings: number | null
  compacted: boolean
  busy: boolean
  steps: number
  pingCount: number
  totals: TokenCounts
  estimatedCostUsd: number
  reportedCostUsd: number
  unpricedSteps: number
  misses: readonly MissRecord[]
  missCount: number
  missUsd: number
  sessionTotals: SessionTotals | null
  keepwarm: {
    armed: boolean
    always: boolean
    deadline: number
    leftMs: number
    everyMs: number
    stoppedReason: string | null
    inFlight: boolean
    nextPingAt: number | null
    lastPing: PingRecord | null
  }
  warnings: { expiring: boolean; coldSend: boolean }
}

const ZERO: TokenCounts = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }

function nonNegInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0
}

/** Accepts flat `cacheRead`/`cacheWrite` or OpenCode's nested `cache.{read,write}` shape. */
export function normalizeUsage(raw?: UsageInput | null): TokenCounts {
  const source = raw != null && typeof raw === "object" ? raw : {}
  const cache = source.cache != null && typeof source.cache === "object" ? source.cache : undefined
  return {
    input: nonNegInt(source.input),
    output: nonNegInt(source.output),
    reasoning: nonNegInt(source.reasoning),
    cacheRead: nonNegInt(source.cacheRead ?? cache?.read),
    cacheWrite: nonNegInt(source.cacheWrite ?? cache?.write),
  }
}

function costOf(raw: { costUsd?: number | null; cost?: number | null } | null | undefined): number | null {
  const v = raw?.costUsd ?? raw?.cost
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null
}

function addUsage(into: TokenCounts, u: TokenCounts): void {
  into.input += u.input
  into.output += u.output
  into.reasoning += u.reasoning
  into.cacheRead += u.cacheRead
  into.cacheWrite += u.cacheWrite
}

export class CacheTaxTracker {
  private _ttlMs: number
  private _expiringLeadMs: number
  private readonly customLead: number | undefined
  private readonly bigTokens: number
  private pingEveryMs: number
  private readonly windowMs: number
  private readonly autoWarmMs: number
  private readonly autoWarmOnMiss: boolean

  private lastUsageAt = 0
  private lastModel: string | null = null
  private contextTokens = 0
  private compacted = false
  private busy = false
  private totals: TokenCounts = { ...ZERO }
  private steps = 0
  private pingCount = 0
  private estimatedCostUsd = 0
  private reportedCostUsd = 0
  private unpricedSteps = 0
  private misses: MissRecord[] = []
  private sessionTotals: SessionTotals | null = null
  private expiringWarned = false
  private coldNotified = false
  private coldSendWarned = false

  private keepwarm = {
    armed: false,
    deadline: 0,
    everyMs: 0,
    always: false,
    stoppedReason: null as string | null,
    inFlight: false,
    inFlightSince: 0,
    gen: 0,
    lastPing: null as PingRecord | null,
  }

  constructor(options: CacheTaxOptions = {}) {
    const ttl = options.ttlMs ?? DEFAULT_TTL_MS
    if (!Number.isFinite(ttl) || ttl <= MIN_PING_MS) throw new RangeError(`ttlMs must be greater than ${MIN_PING_MS}ms`)
    this._ttlMs = Math.round(ttl)
    this.customLead = options.expiringLeadMs
    this._expiringLeadMs = this.leadFor(this._ttlMs)
    this.bigTokens = options.bigTokens ?? BIG_TOKENS
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS
    if (!Number.isFinite(this.windowMs) || this.windowMs <= 0) throw new RangeError("windowMs must be positive")
    this.autoWarmMs = options.autoWarmMs ?? AUTO_WARM_MS
    if (!Number.isFinite(this.autoWarmMs) || this.autoWarmMs < 0) throw new RangeError("autoWarmMs must be non-negative")
    this.autoWarmOnMiss = options.autoWarmOnMiss ?? true
    const every = options.pingEveryMs ?? defaultPingEvery(this._ttlMs)
    if (!this.validEvery(every)) throw new RangeError("pingEveryMs must be at least 60s and shorter than the TTL")
    this.pingEveryMs = Math.round(every)
    this.keepwarm.everyMs = this.pingEveryMs
    this.keepwarm.always = options.always === true
  }

  private leadFor(ttlMs: number): number {
    const raw = this.customLead ?? defaultExpiringLead(ttlMs)
    return Math.max(0, Math.min(Math.round(raw), ttlMs - 1000))
  }

  private validEvery(ms: number): boolean {
    return Number.isFinite(ms) && ms >= MIN_PING_MS && ms < this._ttlMs
  }

  get ttlMs(): number {
    return this._ttlMs
  }

  get expiringLeadMs(): number {
    return this._expiringLeadMs
  }

  /** Changes the assumed TTL. Does not alter observed usage; resets pending warning flags. */
  setTtlMs(ttlMs: number): boolean {
    if (!Number.isFinite(ttlMs) || ttlMs <= MIN_PING_MS) return false
    this._ttlMs = Math.round(ttlMs)
    this._expiringLeadMs = this.leadFor(this._ttlMs)
    this.pingEveryMs = defaultPingEvery(this._ttlMs)
    this.keepwarm.everyMs = this.pingEveryMs
    this.expiringWarned = false
    this.coldNotified = false
    this.coldSendWarned = false
    return true
  }

  /** Latest real usage timestamp (0 when none seen). */
  get lastUsageAtMs(): number {
    return this.lastUsageAt
  }

  get model(): string | null {
    return this.lastModel
  }

  get context(): number {
    return this.contextTokens
  }

  get isCompacted(): boolean {
    return this.compacted
  }

  get keepwarmArmed(): boolean {
    return this.keepwarm.armed
  }

  get keepwarmAlways(): boolean {
    return this.keepwarm.always
  }

  get keepwarmDeadline(): number {
    return this.keepwarm.deadline
  }

  get keepwarmEvery(): number {
    return this.keepwarm.everyMs
  }

  get keepwarmStoppedReason(): string | null {
    return this.keepwarm.stoppedReason
  }

  get pingInFlight(): boolean {
    return this.keepwarm.inFlight
  }

  get stepCount(): number {
    return this.steps
  }

  warmth(now: number): Warmth {
    if (!this.lastUsageAt || this.compacted) return "unknown"
    const remaining = this.lastUsageAt + this._ttlMs - now
    if (remaining <= 0) return "cold"
    if (remaining <= this._expiringLeadMs) return "expiring"
    return "warm"
  }

  remainingMs(now: number): number {
    if (!this.lastUsageAt || this.compacted) return 0
    return Math.max(0, Math.min(this._ttlMs, this.lastUsageAt + this._ttlMs - now))
  }

  expiresAt(): number {
    return this.lastUsageAt && !this.compacted ? this.lastUsageAt + this._ttlMs : 0
  }

  coldWriteUsd(): number | null {
    return coldWriteUsd(this.lastModel, this.contextTokens)
  }

  warmTurnUsd(): number | null {
    return warmTurnUsd(this.lastModel, this.contextTokens)
  }

  breakEvenPings(): number | null {
    return breakEvenPings(this.lastModel, this.contextTokens)
  }

  setBusy(busy: boolean): void {
    this.busy = busy === true
  }

  /**
   * Records one real usage event (a finished step, or a seeded last step when a session is
   * first opened). Detects a paid cold write, accumulates token/cost accounting and refreshes
   * the warmth clock. `at` is milliseconds since the Unix epoch.
   */
  recordUsage(at: number, input: UsageInput): UsageResult {
    const before = this.warmth(at)
    const prevCtx = this.contextTokens
    const u = normalizeUsage(input)
    const model = typeof input.model === "string" && input.model.trim() !== "" ? input.model.trim() : this.lastModel
    const prompt = u.input + u.cacheRead + u.cacheWrite
    const override = typeof input.contextTokens === "number" && Number.isFinite(input.contextTokens) && input.contextTokens > 0
    const nextCtx = override ? Math.round(input.contextTokens as number) : prompt > 0 ? prompt : prevCtx

    const price = priceOf(model, prompt)
    const estimated = price ? estimateUsageUsd(u, price) : null
    const reported = costOf(input)
    addUsage(this.totals, u)
    this.steps += 1
    if (estimated != null) this.estimatedCostUsd += estimated
    else if (reported == null) this.unpricedSteps += 1
    if (reported != null) this.reportedCostUsd += reported

    const cold = before === "cold" && u.cacheWrite > 0
    const full = prevCtx > 20_000 && u.cacheWrite >= 0.5 * prevCtx
    let miss: MissRecord | undefined
    let autoArmed = false
    if (cold || full) {
      const writePrice = priceOf(model, prevCtx || prompt)
      const usd = writePrice ? (u.cacheWrite * writePrice[1]) / 1e6 : reported
      miss = { at, tokens: u.cacheWrite, usd }
      this.misses.push(miss)
      if (this.autoWarmOnMiss) {
        const hold = this.keepwarm.always ? this.windowMs : this.autoWarmMs
        if (hold > 0 && (!this.keepwarm.armed || this.keepwarm.deadline < at + hold)) {
          this.arm(at, { windowMs: hold, everyMs: this.keepwarm.everyMs })
          autoArmed = true
        }
      }
    }

    this.contextTokens = nextCtx
    this.lastUsageAt = at
    if (model) this.lastModel = model
    this.compacted = false
    this.expiringWarned = false
    this.coldNotified = false
    this.coldSendWarned = false
    this.rollAlways(at)
    return { miss, autoArmed, warmth: this.warmth(at) }
  }

  /** Stores OpenCode's authoritative cumulative session totals (`session.usage.updated`). */
  recordSessionTotals(totals: { costUsd?: number | null; cost?: number | null; tokens?: UsageInput | null } | null): void {
    if (totals == null) {
      this.sessionTotals = null
      return
    }
    const u = normalizeUsage(totals.tokens ?? undefined)
    this.sessionTotals = { ...u, costUsd: costOf(totals) ?? 0 }
  }

  /** A compaction replaced the cached prefix: the next request is cold and any ping in flight is stale. */
  noteCompaction(): void {
    this.compacted = true
    this.lastUsageAt = 0
    this.contextTokens = 0
    this.expiringWarned = false
    this.coldNotified = false
    this.coldSendWarned = false
    this.keepwarm.inFlight = false
    this.keepwarm.gen += 1
  }

  /** Forgets the conversation's cache/accounting state; keepwarm is disarmed and always cleared. */
  clear(): void {
    this.lastUsageAt = 0
    this.lastModel = null
    this.contextTokens = 0
    this.compacted = false
    this.busy = false
    this.totals = { ...ZERO }
    this.steps = 0
    this.pingCount = 0
    this.estimatedCostUsd = 0
    this.reportedCostUsd = 0
    this.unpricedSteps = 0
    this.misses = []
    this.sessionTotals = null
    this.expiringWarned = false
    this.coldNotified = false
    this.coldSendWarned = false
    this.keepwarm = {
      armed: false,
      deadline: 0,
      everyMs: this.pingEveryMs,
      always: false,
      stoppedReason: null,
      inFlight: false,
      inFlightSince: 0,
      gen: this.keepwarm.gen + 1,
      lastPing: null,
    }
  }

  /**
   * Called when the user submits a prompt. Returns a cold-send warning at most once per cold
   * episode, and only for a context of at least `bigTokens`; returns null otherwise.
   */
  beforeSend(now: number): {
    tokens: number
    coldUsd: number | null
    warmUsd: number | null
    coldForMs: number
    ttlMs: number
  } | null {
    if (this.warmth(now) !== "cold") return null
    if (this.contextTokens < this.bigTokens) return null
    if (this.coldSendWarned) return null
    this.coldSendWarned = true
    return {
      tokens: this.contextTokens,
      coldUsd: this.coldWriteUsd(),
      warmUsd: this.warmTurnUsd(),
      coldForMs: now - (this.lastUsageAt + this._ttlMs),
      ttlMs: this._ttlMs,
    }
  }

  /**
   * Arms (or replaces) the keepwarm window. A ping period must be at least 60s and shorter
   * than the assumed TTL, since a ping after expiry would only pay for a new write.
   */
  arm(now: number, options: { windowMs?: number; everyMs?: number; always?: boolean } = {}): ArmResult {
    const windowMs = options.windowMs ?? this.windowMs
    if (!Number.isFinite(windowMs) || windowMs <= 0) return { ok: false, reason: "window" }
    const everyMs = options.everyMs ?? this.pingEveryMs
    if (!this.validEvery(everyMs)) return { ok: false, reason: "every" }
    if (options.always === true) this.keepwarm.always = true
    if (options.always === false) this.keepwarm.always = false
    this.keepwarm.everyMs = Math.round(everyMs)
    this.keepwarm.deadline = now + Math.round(windowMs)
    this.keepwarm.armed = true
    this.keepwarm.stoppedReason = null
    return { ok: true }
  }

  /** Stops keepwarm and clears its window (the `/keepwarm off` action). */
  disarm(options: { forgetAlways?: boolean } = {}): void {
    this.keepwarm.armed = false
    this.keepwarm.deadline = 0
    this.keepwarm.everyMs = this.pingEveryMs
    this.keepwarm.stoppedReason = null
    this.keepwarm.inFlight = false
    this.keepwarm.inFlightSince = 0
    this.keepwarm.lastPing = null
    this.keepwarm.gen += 1
    if (options.forgetAlways === true) this.keepwarm.always = false
  }

  /** Sets the rolling "always" switch without touching an existing window or its period. */
  setAlwaysFlag(always: boolean): void {
    this.keepwarm.always = always === true
  }

  /** Turns the rolling "always" switch on (arming now) or off (leaving an existing window). */
  setAlways(always: boolean, now: number): ArmResult {
    if (!always) {
      this.keepwarm.always = false
      return { ok: true }
    }
    this.keepwarm.always = true
    return this.arm(now, { windowMs: this.windowMs, everyMs: this.pingEveryMs })
  }

  /** Stops keepwarm because a ping failed or found the cache gone; keeps the last receipt. */
  stopKeepwarm(reason: string): void {
    this.keepwarm.armed = false
    this.keepwarm.deadline = 0
    this.keepwarm.everyMs = this.pingEveryMs
    this.keepwarm.stoppedReason = reason
    this.keepwarm.inFlight = false
    this.keepwarm.inFlightSince = 0
    this.keepwarm.gen += 1
  }

  private rollAlways(at: number): void {
    if (!this.keepwarm.always) return
    this.keepwarm.armed = true
    this.keepwarm.stoppedReason = null
    this.keepwarm.everyMs = this.pingEveryMs
    this.keepwarm.deadline = Math.max(this.keepwarm.deadline, at + this.windowMs)
  }

  private warmEnoughToPing(now: number): boolean {
    if (!this.lastUsageAt || this.compacted) return false
    const w = this.warmth(now)
    return w === "warm" || w === "expiring"
  }

  /** True when a keep-alive ping should be sent now. */
  canPing(now: number): boolean {
    const k = this.keepwarm
    if (!k.armed || k.inFlight || this.busy) return false
    if (!this.warmEnoughToPing(now)) return false
    if (now >= Math.min(k.deadline, this.lastUsageAt + this._ttlMs)) return false
    return now >= this.lastUsageAt + k.everyMs
  }

  /**
   * Claims the single ping slot. Returns a token for `recordPingResult`, or null when a ping
   * is not allowed (disarmed, in flight, busy, cold/unknown, expired, or too early unless
   * `force` is set for a manual "ping now").
   */
  beginPing(now: number, options: { force?: boolean } = {}): PingToken | null {
    const k = this.keepwarm
    if (!k.armed || k.inFlight || this.busy) return null
    if (!this.warmEnoughToPing(now)) return null
    if (now >= Math.min(k.deadline, this.lastUsageAt + this._ttlMs)) return null
    if (options.force !== true && now < this.lastUsageAt + k.everyMs) return null
    k.inFlight = true
    k.inFlightSince = now
    return { gen: k.gen }
  }

  /**
   * Applies a ping reply. A warm ping (cache read > 0 and write < 10% of the read) resets
   * the warmth clock; a cold read or write stops the loop; an error stops it with the reason.
   * Replies that arrive after a disarm, compaction or newer schedule are ignored.
   */
  recordPingResult(now: number, token: PingToken | null, result: PingResult): PingOutcome {
    const k = this.keepwarm
    if (token == null || token.gen !== k.gen || !k.inFlight) return { accepted: false }
    k.inFlight = false
    if (!result.ok) {
      const reason = `the ping failed: ${result.error}`
      this.stopKeepwarm(reason)
      return { accepted: true, warm: false, stopped: true, reason }
    }
    const raw = result.usage ?? null
    const u = normalizeUsage(raw)
    const price = priceOf(this.lastModel, u.input + u.cacheRead + u.cacheWrite)
    const reported = costOf(raw)
    const usd = reported ?? (price ? pingUsd(u, price) : null)
    const warm = u.cacheRead > 0 && u.cacheWrite < 0.1 * u.cacheRead
    k.lastPing = {
      at: now,
      read: u.cacheRead,
      write: u.cacheWrite,
      input: u.input,
      output: u.output + u.reasoning,
      usd,
      warm,
    }
    this.pingCount += 1
    addUsage(this.totals, u)
    if (price) this.estimatedCostUsd += pingUsd(u, price)
    else if (reported == null) this.unpricedSteps += 1
    if (reported != null) this.reportedCostUsd += reported
    if (!warm) {
      const reason = `the ping read ${fmtTok(u.cacheRead)} and wrote ${fmtTok(u.cacheWrite)} tokens (${fmtUsd(usd)}), the cache was already gone`
      this.stopKeepwarm(reason)
      this.lastUsageAt = now - this._ttlMs
      this.compacted = false
      this.expiringWarned = false
      this.coldNotified = false
      this.coldSendWarned = false
      return { accepted: true, warm: false, stopped: true, reason }
    }
    this.lastUsageAt = now
    this.compacted = false
    this.expiringWarned = false
    this.coldNotified = false
    this.coldSendWarned = false
    this.rollAlways(now)
    return { accepted: true, warm: true, stopped: false }
  }

  /**
   * Processes everything due at `now` and returns the events the host should surface.
   * Idempotent: each warning fires once per warm episode and each expiry once.
   */
  tick(now: number): TrackerEvent[] {
    const events: TrackerEvent[] = []
    const k = this.keepwarm
    if (k.armed && now >= k.deadline) {
      k.armed = false
      k.deadline = 0
      k.everyMs = this.pingEveryMs
      k.stoppedReason = null
      k.inFlight = false
      k.inFlightSince = 0
      k.gen += 1
      events.push({ type: "keepwarm-expired", at: now })
    }
    const w = this.warmth(now)
    if (w === "warm" || w === "expiring") {
      const warnAt = this.lastUsageAt + this._ttlMs - this._expiringLeadMs
      if (!this.expiringWarned && now >= warnAt) {
        this.expiringWarned = true
        events.push({
          type: "expiring",
          at: now,
          remainingMs: this.remainingMs(now),
          contextTokens: this.contextTokens,
          coldUsd: this.coldWriteUsd(),
          warmUsd: this.warmTurnUsd(),
        })
      }
    } else if (w === "cold" && !this.coldNotified) {
      this.coldNotified = true
      events.push({
        type: "cold",
        at: now,
        contextTokens: this.contextTokens,
        coldUsd: this.coldWriteUsd(),
        warmUsd: this.warmTurnUsd(),
      })
    }
    if (this.canPing(now)) events.push({ type: "ping-due", at: now })
    return events
  }

  /**
   * Earliest time strictly after `now` at which `tick` has something to do, or null.
   * Call `tick(now)` first: due work is reported there, this only schedules the future.
   */
  nextWakeAt(now: number): number | null {
    let at: number | null = null
    const add = (t: number) => {
      if (Number.isFinite(t) && t > now && (at === null || t < at)) at = t
    }
    const k = this.keepwarm
    if (k.armed) {
      add(k.deadline)
      if (this.lastUsageAt && !this.compacted) {
        const w = this.warmth(now)
        const expires = this.lastUsageAt + this._ttlMs
        if (w === "warm" || w === "expiring") {
          if (!this.expiringWarned) add(expires - this._expiringLeadMs)
          add(expires)
          if (!k.inFlight && !this.busy) {
            const pingAt = this.lastUsageAt + k.everyMs
            if (pingAt < Math.min(k.deadline, expires)) add(pingAt)
          }
        }
      }
    }
    if (this.lastUsageAt && !this.compacted) {
      const w = this.warmth(now)
      const expires = this.lastUsageAt + this._ttlMs
      if (w === "warm") {
        if (!this.expiringWarned) add(expires - this._expiringLeadMs)
        add(expires)
      } else if (w === "expiring") {
        add(expires)
      }
    }
    return at
  }

  /** Human-readable keepwarm state for status text and the card. */
  keepwarmStateText(now: number): string {
    const k = this.keepwarm
    if (!k.armed) return ""
    if (this.compacted) return "waiting for the first turn after compaction"
    if (!this.lastUsageAt) return "waiting for the first turn"
    if (this.warmth(now) === "cold") return `cold now, first ping ${fmtDuration(k.everyMs)} after the next turn`
    if (this.busy) return "session busy, ping held"
    if (k.inFlight) return "ping in flight"
    const pingAt = this.lastUsageAt + k.everyMs
    if (now < pingAt) return `ping in ${fmtDuration(pingAt - now)}`
    if (now < Math.min(k.deadline, this.lastUsageAt + this._ttlMs)) return "ping due now"
    return "ping waiting"
  }

  snapshot(now: number): CacheTaxSnapshot {
    const k = this.keepwarm
    const w = this.warmth(now)
    let nextPingAt: number | null = null
    if (k.armed && this.lastUsageAt && !this.compacted && !this.busy && (w === "warm" || w === "expiring")) {
      const at = this.lastUsageAt + k.everyMs
      if (at < Math.min(k.deadline, this.lastUsageAt + this._ttlMs)) nextPingAt = at
    }
    const missUsd = this.misses.reduce((sum, m) => sum + (m.usd ?? 0), 0)
    return {
      now,
      estimated: true,
      warmth: w,
      ttlMs: this._ttlMs,
      expiringLeadMs: this._expiringLeadMs,
      remainingMs: this.remainingMs(now),
      expiresAt: this.expiresAt(),
      lastUsageAt: this.lastUsageAt,
      lastModel: this.lastModel,
      contextTokens: this.contextTokens,
      coldUsd: this.coldWriteUsd(),
      warmUsd: this.warmTurnUsd(),
      breakEvenPings: this.breakEvenPings(),
      compacted: this.compacted,
      busy: this.busy,
      steps: this.steps,
      pingCount: this.pingCount,
      totals: { ...this.totals },
      estimatedCostUsd: this.estimatedCostUsd,
      reportedCostUsd: this.reportedCostUsd,
      unpricedSteps: this.unpricedSteps,
      misses: this.misses.map((m) => ({ ...m })),
      missCount: this.misses.length,
      missUsd,
      sessionTotals: this.sessionTotals ? { ...this.sessionTotals } : null,
      keepwarm: {
        armed: k.armed,
        always: k.always,
        deadline: k.deadline,
        leftMs: k.armed ? Math.max(0, k.deadline - now) : 0,
        everyMs: k.everyMs,
        stoppedReason: k.stoppedReason,
        inFlight: k.inFlight,
        nextPingAt,
        lastPing: k.lastPing ? { ...k.lastPing } : null,
      },
      warnings: { expiring: this.expiringWarned, coldSend: this.coldSendWarned },
    }
  }

  /** Plain-text status card (English; the desktop plugin localizes its own view). */
  statusCard(now: number): string {
    const s = this.snapshot(now)
    const lines: string[] = []
    lines.push(s.lastModel ?? "model not seen yet")
    if (s.compacted) lines.push("state       reset by compaction, waiting for the first turn (estimated)")
    else if (!s.lastUsageAt) lines.push("state       no request yet this session")
    else if (s.warmth === "cold") lines.push(`state       COLD (estimated), last request ${fmtDuration(now - s.lastUsageAt)} ago`)
    else if (s.warmth === "expiring") lines.push(`state       warm, expiring in ${fmtDuration(s.remainingMs)} (estimated)`)
    else lines.push(`state       warm, ${fmtDuration(s.remainingMs)} left (estimated)`)
    lines.push(`context     ${s.contextTokens.toLocaleString("en-US")} tokens`)
    lines.push(`cold cost   ${fmtUsd(s.coldUsd)} to re-write it (warm turn ${fmtUsd(s.warmUsd)}) [list-price estimate]`)
    const always = s.keepwarm.always ? " (always)" : ""
    let keep: string
    if (s.keepwarm.armed) {
      const parts = [`on, ${fmtDuration(s.keepwarm.leftMs)} left`, this.keepwarmStateText(now)]
      if (s.keepwarm.lastPing) {
        parts.push(`last ping read ${fmtTok(s.keepwarm.lastPing.read)} ${fmtUsd(s.keepwarm.lastPing.usd)}`)
      }
      keep = parts.filter(Boolean).join(" · ") + always
    } else if (s.keepwarm.stoppedReason) {
      keep = `stopped, ${s.keepwarm.stoppedReason}${always}`
    } else {
      keep = `off (/keepwarm to arm it for ${fmtDuration(this.windowMs)})${always}`
    }
    lines.push(`keepwarm    ${keep}`)
    if (s.breakEvenPings != null) {
      lines.push(
        `break-even  up to ${s.breakEvenPings} pings at the read rate cost one cold write, about ${fmtDuration(s.breakEvenPings * s.keepwarm.everyMs)} of idle at one ping per ${fmtDuration(s.keepwarm.everyMs)}`,
      )
    }
    const real = s.sessionTotals
      ? `; OpenCode session ${fmtUsd(s.sessionTotals.costUsd)}, ${fmtTok(
          s.sessionTotals.input +
            s.sessionTotals.output +
            s.sessionTotals.reasoning +
            s.sessionTotals.cacheRead +
            s.sessionTotals.cacheWrite,
        )} tokens`
      : ""
    lines.push(
      `session     ${s.missCount} cold write${s.missCount === 1 ? "" : "s"} paid, ${fmtUsd(s.missUsd)}; observed ${s.steps} step${s.steps === 1 ? "" : "s"}${real}`,
    )
    lines.push("note        warmth and costs are estimates from usage events and an assumed TTL; OpenCode exposes no cache TTL API")
    return lines.join("\n")
  }
}

/** Convenience: the price row for a model at a prompt size (re-exported for hosts). */
export function priceFor(model: string | null | undefined, promptTokens: number): Price | null {
  return priceOf(model, promptTokens)
}
