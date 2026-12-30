import { describe, expect, test } from "bun:test"
import {
  AUTO_WARM_MS,
  BIG_TOKENS,
  CacheTaxTracker,
  DEFAULT_TTL_MS,
  DEFAULT_WINDOW_MS,
  defaultPingEvery,
  type UsageInput,
} from "../src"

const MIN = 60_000
const HOUR = 60 * MIN
const START = 1_000_000

const usage = (over: Partial<UsageInput> = {}): UsageInput => ({
  model: "claude-fable-5-1",
  input: 2,
  output: 10,
  cacheRead: 200_000,
  cacheWrite: 500,
  ...over,
})

const oneHour = (extra = {}) => new CacheTaxTracker({ ttlMs: HOUR, ...extra })

describe("warmth and countdown", () => {
  test("unknown until the first usage, then warm, expiring and cold on the assumed TTL", () => {
    const t = oneHour()
    expect(t.warmth(START)).toBe("unknown")
    expect(t.remainingMs(START)).toBe(0)
    expect(t.beforeSend(START)).toBeNull()
    expect(t.tick(START)).toEqual([])
    expect(t.nextWakeAt(START)).toBeNull()

    const r = t.recordUsage(START, usage())
    expect(r.warmth).toBe("warm")
    expect(r.miss).toBeUndefined()
    expect(r.autoArmed).toBe(false)
    expect(t.context).toBe(200_502)
    expect(t.model).toBe("claude-fable-5-1")
    expect(t.warmth(START + 30 * MIN)).toBe("warm")
    expect(t.remainingMs(START + 30 * MIN)).toBe(30 * MIN)
    expect(t.warmth(START + 59 * MIN - 1)).toBe("warm")
    expect(t.warmth(START + 59 * MIN)).toBe("expiring")
    expect(t.remainingMs(START + 59 * MIN)).toBe(MIN)
    expect(t.warmth(START + 60 * MIN)).toBe("cold")
    expect(t.remainingMs(START + 60 * MIN)).toBe(0)
    expect(t.warmth(START + 5 * HOUR)).toBe("cold")
  })

  test("default TTL is 5 minutes with a 60s expiring lead and 4m10s default ping", () => {
    const t = new CacheTaxTracker()
    expect(t.ttlMs).toBe(DEFAULT_TTL_MS)
    expect(t.expiringLeadMs).toBe(MIN)
    expect(defaultPingEvery(DEFAULT_TTL_MS)).toBe(250_000)
    t.recordUsage(START, usage())
    expect(t.warmth(START + 3 * MIN + 59_999)).toBe("warm")
    expect(t.warmth(START + 4 * MIN)).toBe("expiring")
    expect(t.warmth(START + 5 * MIN)).toBe("cold")
    expect(t.nextWakeAt(START)).toBe(START + 4 * MIN)
  })

  test("changing the assumed TTL keeps observed usage and resets warning flags", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    expect(t.tick(START + 59 * MIN).map((e) => e.type)).toEqual(["expiring"])
    expect(t.setTtlMs(5 * MIN)).toBe(true)
    expect(t.ttlMs).toBe(5 * MIN)
    expect(t.keepwarmEvery).toBe(250_000)
    expect(t.warmth(START + 30 * MIN)).toBe("cold")
    expect(t.setTtlMs(MIN)).toBe(false)
    expect(t.setTtlMs(Number.NaN)).toBe(false)
    expect(t.ttlMs).toBe(5 * MIN)
  })

  test("a request with no cache activity still refreshes the clock", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    t.recordUsage(START + 55 * MIN, usage({ cacheRead: 0, cacheWrite: 0, input: 200_000 }))
    expect(t.warmth(START + 70 * MIN)).toBe("warm")
    expect(t.context).toBe(200_000)
  })
})

describe("cold send warning", () => {
  test("warns once per cold episode for a large context, with list-price estimates", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    expect(t.beforeSend(START + 30 * MIN)).toBeNull()
    const warn = t.beforeSend(START + 3 * HOUR)
    expect(warn).not.toBeNull()
    expect(warn!.tokens).toBe(200_502)
    expect(warn!.coldUsd).toBeCloseTo((200_502 * 20) / 1e6, 12)
    expect(warn!.warmUsd).toBeCloseTo((200_502 * 0.25) / 1e6, 12)
    expect(warn!.coldForMs).toBe(2 * HOUR)
    expect(warn!.ttlMs).toBe(HOUR)
    expect(t.beforeSend(START + 3 * HOUR + MIN)).toBeNull()
    expect(t.beforeSend(START + 4 * HOUR)).toBeNull()

    t.recordUsage(START + 4 * HOUR, usage())
    expect(t.beforeSend(START + 4 * HOUR + MIN)).toBeNull()
    expect(t.beforeSend(START + 5 * HOUR + MIN)).not.toBeNull()
  })

  test("stays quiet below the big-context threshold", () => {
    const t = oneHour()
    t.recordUsage(START, usage({ input: 100, cacheRead: 20_000, cacheWrite: 0 }))
    expect(t.context).toBeLessThan(BIG_TOKENS)
    expect(t.warmth(START + 3 * HOUR)).toBe("cold")
    expect(t.beforeSend(START + 3 * HOUR)).toBeNull()
  })

  test("compaction and clear reset the warning episode", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    expect(t.beforeSend(START + 2 * HOUR)).not.toBeNull()
    t.noteCompaction()
    expect(t.beforeSend(START + 2 * HOUR)).toBeNull()
    t.recordUsage(START + 3 * HOUR, usage())
    expect(t.beforeSend(START + 5 * HOUR)).not.toBeNull()
    t.clear()
    t.recordUsage(START, usage())
    expect(t.beforeSend(START + 2 * HOUR)).not.toBeNull()
  })
})

describe("token and cost accounting", () => {
  test("accumulates observed tokens, estimated cost and reported cost", () => {
    const t = oneHour()
    t.recordUsage(START, usage({ costUsd: 0.25 }))
    t.recordUsage(START + MIN, usage({ input: 10, output: 20, reasoning: 5, cacheRead: 100_000, cacheWrite: 1_000, cost: 0.1 }))
    const s = t.snapshot(START + 2 * MIN)
    expect(s.steps).toBe(2)
    expect(s.totals).toEqual({ input: 12, output: 30, reasoning: 5, cacheRead: 300_000, cacheWrite: 1_500 })
    expect(s.reportedCostUsd).toBeCloseTo(0.35, 12)
    expect(s.estimatedCostUsd).toBeGreaterThan(0)
    expect(s.unpricedSteps).toBe(0)
    expect(s.contextTokens).toBe(101_010)
  })

  test("accepts OpenCode's nested cache shape and explicit context size", () => {
    const t = oneHour()
    t.recordUsage(START, { model: "claude-sonnet-5", input: 1_000, output: 500, reasoning: 200, cache: { read: 50_000, write: 2_000 }, contextTokens: 80_000 })
    const s = t.snapshot(START)
    expect(s.totals).toEqual({ input: 1_000, output: 500, reasoning: 200, cacheRead: 50_000, cacheWrite: 2_000 })
    expect(s.contextTokens).toBe(80_000)
  })

  test("unknown models are counted as unpriced but reported cost is still tracked", () => {
    const t = oneHour()
    t.recordUsage(START, usage({ model: "local/unknown-model", costUsd: 0 }))
    t.recordUsage(START + MIN, usage({ model: "local/unknown-model" }))
    const s = t.snapshot(START + 2 * MIN)
    // The first step carried a reported cost of 0, so only the second had neither figure.
    expect(s.unpricedSteps).toBe(1)
    expect(s.estimatedCostUsd).toBe(0)
    expect(s.reportedCostUsd).toBe(0)
    expect(s.coldUsd).toBeNull()
    expect(s.warmUsd).toBeNull()
    expect(s.breakEvenPings).toBeNull()
  })

  test("stores authoritative OpenCode session totals separately from observed steps", () => {
    const t = oneHour()
    t.recordUsage(START, usage({ costUsd: 0.25 }))
    t.recordSessionTotals({ costUsd: 1.23, tokens: { input: 10_000, output: 3_000, reasoning: 1_000, cache: { read: 180_000, write: 9_000 } } })
    const s = t.snapshot(START)
    expect(s.sessionTotals).toEqual({ input: 10_000, output: 3_000, reasoning: 1_000, cacheRead: 180_000, cacheWrite: 9_000, costUsd: 1.23 })
    expect(s.reportedCostUsd).toBeCloseTo(0.25, 12)
    expect(t.statusCard(START)).toContain("OpenCode session $1.23, 203k tokens")
    t.recordSessionTotals(null)
    expect(t.snapshot(START).sessionTotals).toBeNull()
  })
})

describe("cold-write scoring and auto keepwarm", () => {
  test("a cold comeback is scored and auto-arms a three-hour window at the default period", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    const at = START + 3 * HOUR
    const r = t.recordUsage(at, usage({ cacheRead: 0, cacheWrite: 200_502 }))
    expect(r.miss).toEqual({ at, tokens: 200_502, usd: (200_502 * 20) / 1e6 })
    expect(r.autoArmed).toBe(true)
    expect(t.keepwarmArmed).toBe(true)
    expect(t.keepwarmDeadline).toBe(at + AUTO_WARM_MS)
    expect(t.keepwarmEvery).toBe(50 * MIN)
    expect(t.snapshot(at).missCount).toBe(1)
    expect(t.snapshot(at).missUsd).toBeCloseTo(4.01004, 10)
    const card = t.statusCard(at)
    expect(card).toContain("session     1 cold write paid, $4.01; observed 2 steps")
    expect(card).toContain("keepwarm    on, 3h00m left")
    expect(card).toContain("ping in 50m")
  })

  test("a warm hit does not score another miss", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    const at = START + 3 * HOUR
    t.recordUsage(at, usage({ cacheRead: 0, cacheWrite: 200_000 }))
    const after = t.recordUsage(at + 50 * MIN, usage({ cacheRead: 200_000, cacheWrite: 500 }))
    expect(after.miss).toBeUndefined()
    expect(t.snapshot(at + 50 * MIN).missCount).toBe(1)
  })

  test("an unguarded full miss is scored even when the previous clock was warm", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    const at = START + MIN
    const r = t.recordUsage(at, usage({ cacheRead: 0, cacheWrite: 200_502 }))
    expect(r.miss?.tokens).toBe(200_502)
    expect(r.autoArmed).toBe(true)
    expect(t.snapshot(at).missCount).toBe(1)
  })

  test("a partial write or small context is not a miss", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    expect(t.recordUsage(START + MIN, usage({ cacheRead: 200_000, cacheWrite: 20_000 })).miss).toBeUndefined()
    const small = oneHour()
    small.recordUsage(START, usage({ input: 0, cacheRead: 10_000, cacheWrite: 0 }))
    // While still warm, a rewrite of a small context is below both miss rules.
    expect(small.recordUsage(START + MIN, usage({ cacheRead: 0, cacheWrite: 10_000 })).miss).toBeUndefined()
    // After the TTL it is a genuine (small) cold write and is tallied, even though it is under the warning threshold.
    expect(small.recordUsage(START + 2 * HOUR, usage({ cacheRead: 0, cacheWrite: 10_000 })).miss).toBeDefined()
  })

  test("auto-arming can be disabled, and always on arms six hours instead of three", () => {
    const off = oneHour({ autoWarmOnMiss: false })
    off.recordUsage(START, usage())
    const r = off.recordUsage(START + 2 * HOUR, usage({ cacheRead: 0, cacheWrite: 200_000 }))
    expect(r.miss).toBeDefined()
    expect(r.autoArmed).toBe(false)
    expect(off.keepwarmArmed).toBe(false)

    const zero = oneHour({ autoWarmMs: 0 })
    zero.recordUsage(START, usage())
    expect(zero.recordUsage(START + 2 * HOUR, usage({ cacheRead: 0, cacheWrite: 200_000 })).autoArmed).toBe(false)

    const always = oneHour({ always: true })
    always.recordUsage(START, usage())
    const at = START + 2 * HOUR
    const a = always.recordUsage(at, usage({ cacheRead: 0, cacheWrite: 200_000 }))
    expect(a.autoArmed).toBe(true)
    expect(always.keepwarmDeadline).toBe(at + DEFAULT_WINDOW_MS)
  })

  test("an existing longer window is not shortened by a cold write", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    t.arm(START, { windowMs: 24 * HOUR })
    const at = START + 2 * HOUR
    const r = t.recordUsage(at, usage({ cacheRead: 0, cacheWrite: 200_000 }))
    expect(r.autoArmed).toBe(false)
    expect(t.keepwarmDeadline).toBe(START + 24 * HOUR)
  })
})

describe("compaction and clear", () => {
  test("compaction resets warmth to unknown and drops a ping in flight", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    t.arm(START, { windowMs: 6 * HOUR })
    const token = t.beginPing(START + 50 * MIN, { force: true })
    expect(token).not.toBeNull()
    t.noteCompaction()
    expect(t.isCompacted).toBe(true)
    expect(t.warmth(START + 50 * MIN)).toBe("unknown")
    expect(t.context).toBe(0)
    expect(t.remainingMs(START + 50 * MIN)).toBe(0)
    expect(t.keepwarmArmed).toBe(true)
    expect(t.pingInFlight).toBe(false)
    expect(t.recordPingResult(START + 50 * MIN, token, { ok: true, usage: { cacheRead: 200_000 } }).accepted).toBe(false)
    expect(t.tick(START + 2 * HOUR).some((e) => e.type === "ping-due")).toBe(false)
  })

  test("the first step after compaction is not scored as a cold write", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    t.noteCompaction()
    const r = t.recordUsage(START + 2 * HOUR, usage({ cacheRead: 0, cacheWrite: 150_000 }))
    expect(r.miss).toBeUndefined()
    expect(t.warmth(START + 2 * HOUR)).toBe("warm")
    expect(t.context).toBe(150_002)
    expect(t.snapshot(START + 2 * HOUR).missCount).toBe(0)
  })

  test("clear forgets usage, accounting, warnings and keepwarm", () => {
    const t = oneHour({ always: true })
    t.recordUsage(START, usage())
    t.recordUsage(START + 2 * HOUR, usage({ cacheRead: 0, cacheWrite: 200_000 }))
    t.clear()
    const s = t.snapshot(START + 2 * HOUR)
    expect(s.warmth).toBe("unknown")
    expect(s.contextTokens).toBe(0)
    expect(s.lastModel).toBeNull()
    expect(s.steps).toBe(0)
    expect(s.missCount).toBe(0)
    expect(s.keepwarm.armed).toBe(false)
    expect(s.keepwarm.always).toBe(false)
    expect(s.keepwarm.lastPing).toBeNull()
    expect(s.sessionTotals).toBeNull()
  })
})

describe("keepwarm windows and pings", () => {
  test("bare arm uses six hours and the TTL-derived period; invalid periods are refused", () => {
    const t = oneHour()
    expect(t.arm(START).ok).toBe(true)
    expect(t.keepwarmArmed).toBe(true)
    expect(t.keepwarmDeadline).toBe(START + 6 * HOUR)
    expect(t.keepwarmEvery).toBe(50 * MIN)
    expect(t.arm(START, { windowMs: 0 }).ok).toBe(false)
    expect(t.arm(START, { everyMs: 60 * MIN })).toEqual({ ok: false, reason: "every" })
    expect(t.arm(START, { everyMs: 90 * MIN })).toEqual({ ok: false, reason: "every" })
    expect(t.arm(START, { everyMs: 59 * MIN }).ok).toBe(true)
    expect(t.keepwarmEvery).toBe(59 * MIN)
    expect(t.arm(START, { windowMs: HOUR, everyMs: MIN }).ok).toBe(true)
    expect(t.keepwarmEvery).toBe(MIN)
  })

  test("the 5m default TTL refuses a 5m period and accepts 4m", () => {
    const t = new CacheTaxTracker()
    expect(t.arm(START, { everyMs: 5 * MIN })).toEqual({ ok: false, reason: "every" })
    expect(t.arm(START, { everyMs: 4 * MIN }).ok).toBe(true)
    expect(t.keepwarmEvery).toBe(4 * MIN)
  })

  test("a ping fires after each idle period and its receipt resets the warmth clock", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    expect(t.arm(START, { windowMs: 6 * HOUR }).ok).toBe(true)
    expect(t.nextWakeAt(START)).toBe(START + 50 * MIN)
    expect(t.tick(START + 49 * MIN)).toEqual([])
    expect(t.beginPing(START + 49 * MIN)).toBeNull()

    const due = t.tick(START + 50 * MIN)
    expect(due.map((e) => e.type)).toEqual(["ping-due"])
    const token = t.beginPing(START + 50 * MIN)
    expect(token).not.toBeNull()
    expect(t.beginPing(START + 50 * MIN)).toBeNull()
    expect(t.tick(START + 50 * MIN).map((e) => e.type)).toEqual([])
    const out = t.recordPingResult(START + 50 * MIN + 500, token, {
      ok: true,
      usage: { input: 2, output: 1, cacheRead: 200_000, cacheWrite: 0 },
    })
    expect(out).toEqual({ accepted: true, warm: true, stopped: false })
    expect(t.warmth(START + 50 * MIN + 500)).toBe("warm")
    const s = t.snapshot(START + 50 * MIN + 500)
    expect(s.keepwarm.lastPing).toMatchObject({ read: 200_000, write: 0, warm: true, output: 1 })
    expect(s.keepwarm.lastPing!.usd).toBeCloseTo((200_000 * 0.25 + 2 * 10 + 1 * 50) / 1e6, 12)
    expect(s.pingCount).toBe(1)
    expect(s.steps).toBe(1)
    expect(t.keepwarmStateText(START + 50 * MIN + 500)).toBe("ping in 50m")
    expect(t.statusCard(START + 50 * MIN + 500)).toContain("keepwarm    on, 5h10m left · ping in 50m · last ping read 200k $0.05")
    expect(t.nextWakeAt(START + 50 * MIN + 500)).toBe(START + 100 * MIN + 500)
    expect(t.tick(START + 100 * MIN + 500).map((e) => e.type)).toEqual(["ping-due"])
  })

  test("manual ping-now is allowed before the period only with force", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    t.arm(START, { windowMs: 6 * HOUR })
    expect(t.beginPing(START + MIN)).toBeNull()
    const token = t.beginPing(START + MIN, { force: true })
    expect(token).not.toBeNull()
    expect(t.recordPingResult(START + MIN, token, { ok: true, usage: { cacheRead: 200_000, cacheWrite: 0 } }).warm).toBe(true)
  })

  test("a cold window waits for the next turn before pinging", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    const at = START + 2 * HOUR
    expect(t.warmth(at)).toBe("cold")
    t.arm(at, { windowMs: 6 * HOUR })
    expect(t.keepwarmStateText(at)).toBe("cold now, first ping 50m after the next turn")
    expect(t.nextWakeAt(at)).toBe(at + 6 * HOUR)
    expect(t.tick(at + 60 * MIN).some((e) => e.type === "ping-due")).toBe(false)
    expect(t.beginPing(at + 60 * MIN, { force: true })).toBeNull()
    t.recordUsage(at + 61 * MIN, usage())
    expect(t.keepwarmStateText(at + 61 * MIN)).toBe("ping in 50m")
    expect(t.nextWakeAt(at + 61 * MIN)).toBe(at + 61 * MIN + 50 * MIN)
    expect(t.tick(at + 61 * MIN + 50 * MIN).map((e) => e.type)).toEqual(["ping-due"])
  })

  test("nothing pings before the first turn or after compaction", () => {
    const t = oneHour()
    t.arm(START, { windowMs: 6 * HOUR })
    expect(t.keepwarmStateText(START)).toBe("waiting for the first turn")
    expect(t.nextWakeAt(START)).toBe(START + 6 * HOUR)
    expect(t.tick(START + 2 * HOUR)).toEqual([])
    t.recordUsage(START, usage())
    t.noteCompaction()
    expect(t.keepwarmStateText(START + MIN)).toBe("waiting for the first turn after compaction")
    expect(t.nextWakeAt(START + MIN)).toBe(START + 6 * HOUR)
    expect(t.tick(START + 3 * HOUR)).toEqual([])
  })

  test("a busy session holds the ping until it goes idle", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    t.arm(START, { windowMs: 6 * HOUR })
    t.setBusy(true)
    expect(t.tick(START + 50 * MIN)).toEqual([])
    expect(t.beginPing(START + 50 * MIN)).toBeNull()
    expect(t.keepwarmStateText(START + 50 * MIN)).toBe("session busy, ping held")
    expect(t.nextWakeAt(START + 50 * MIN)).toBe(START + 59 * MIN)
    t.setBusy(false)
    expect(t.tick(START + 51 * MIN).map((e) => e.type)).toEqual(["ping-due"])
    expect(t.nextWakeAt(START + 51 * MIN)).toBe(START + 59 * MIN)
  })

  test("a ping that reads nothing or writes a tenth of what it read stops keepwarm and marks the cache cold", () => {
    for (const [read, write, text] of [
      [0, 180_000, "the ping read 0 and wrote 180k tokens ($3.60), the cache was already gone"],
      [75_000, 70_000, "the ping read 75k and wrote 70k tokens ($1.42), the cache was already gone"],
      [200_000, 20_000, "the ping read 200k and wrote 20k tokens ($0.45), the cache was already gone"],
      [0, 0, "the ping read 0 and wrote 0 tokens ($0.00), the cache was already gone"],
    ] as const) {
      const t = oneHour()
      t.recordUsage(START, usage())
      t.arm(START, { windowMs: 6 * HOUR })
      const token = t.beginPing(START + 50 * MIN)
      const out = t.recordPingResult(START + 50 * MIN, token, { ok: true, usage: { cacheRead: read, cacheWrite: write } })
      expect(out).toMatchObject({ accepted: true, warm: false, stopped: true })
      expect(out.reason).toBe(text)
      expect(t.keepwarmArmed).toBe(false)
      expect(t.keepwarmStoppedReason).toBe(text)
      expect(t.warmth(START + 50 * MIN)).toBe("cold")
      expect(t.tick(START + 51 * MIN).some((e) => e.type === "ping-due")).toBe(false)
      expect(t.statusCard(START + 51 * MIN)).toContain(`keepwarm    stopped, ${text}`)
    }
  })

  test("a ping just under the tenth threshold is warm", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    t.arm(START, { windowMs: 6 * HOUR })
    const token = t.beginPing(START + 50 * MIN)
    const out = t.recordPingResult(START + 50 * MIN, token, { ok: true, usage: { cacheRead: 200_000, cacheWrite: 19_999 } })
    expect(out).toEqual({ accepted: true, warm: true, stopped: false })
    expect(t.keepwarmArmed).toBe(true)
  })

  test("a ping failure stops the loop with the reason", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    t.arm(START, { windowMs: 6 * HOUR })
    const token = t.beginPing(START + 50 * MIN)
    const out = t.recordPingResult(START + 50 * MIN, token, { ok: false, error: "HTTP 429" })
    expect(out).toMatchObject({ accepted: true, warm: false, stopped: true, reason: "the ping failed: HTTP 429" })
    expect(t.keepwarmArmed).toBe(false)
    expect(t.keepwarmStoppedReason).toBe("the ping failed: HTTP 429")
    expect(t.snapshot(START + 50 * MIN).keepwarm.lastPing).toBeNull()
  })

  test("extending the window while a ping is out still counts that ping", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    t.arm(START, { windowMs: 3 * HOUR })
    const token = t.beginPing(START + 50 * MIN)
    expect(t.arm(START + 50 * MIN, { windowMs: 6 * HOUR }).ok).toBe(true)
    const out = t.recordPingResult(START + 50 * MIN + 1000, token, { ok: true, usage: { cacheRead: 200_000, cacheWrite: 0 } })
    expect(out.warm).toBe(true)
    expect(t.keepwarmDeadline).toBe(START + 50 * MIN + 6 * HOUR)
  })

  test("results that land after disarm or compaction are ignored", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    t.arm(START, { windowMs: 6 * HOUR })
    const a = t.beginPing(START + 50 * MIN)
    t.disarm()
    expect(t.recordPingResult(START + 50 * MIN, a, { ok: true, usage: { cacheRead: 200_000 } }).accepted).toBe(false)
    expect(t.keepwarmStoppedReason).toBeNull()

    t.arm(START + 50 * MIN, { windowMs: 6 * HOUR })
    const b = t.beginPing(START + 50 * MIN, { force: true })
    t.noteCompaction()
    expect(t.recordPingResult(START + 51 * MIN, b, { ok: false, error: "boom" }).accepted).toBe(false)
    expect(t.keepwarmArmed).toBe(true)
    expect(t.keepwarmStoppedReason).toBeNull()
  })

  test("the window ends on its own and off clears the window, receipt and always", () => {
    const t = oneHour({ always: true })
    t.recordUsage(START, usage())
    t.arm(START, { windowMs: 10 * MIN })
    expect(t.keepwarmArmed).toBe(true)
    const events = t.tick(START + 10 * MIN)
    expect(events.map((e) => e.type)).toContain("keepwarm-expired")
    expect(t.keepwarmArmed).toBe(false)
    expect(t.keepwarmStoppedReason).toBeNull()
    expect(t.keepwarmAlways).toBe(true)
    expect(t.nextWakeAt(START + 10 * MIN)).toBe(START + 59 * MIN)
    expect(t.tick(START + 20 * MIN).some((e) => e.type === "keepwarm-expired")).toBe(false)

    t.arm(START + 20 * MIN, { windowMs: 6 * HOUR })
    const token = t.beginPing(START + 20 * MIN, { force: true })
    t.recordPingResult(START + 20 * MIN, token, { ok: true, usage: { cacheRead: 200_000 } })
    t.disarm({ forgetAlways: true })
    expect(t.keepwarmArmed).toBe(false)
    expect(t.keepwarmAlways).toBe(false)
    expect(t.snapshot(START + 20 * MIN).keepwarm.lastPing).toBeNull()
    expect(t.keepwarmDeadline).toBe(0)
  })

  test("always rolls the window from each usage, brings a stopped window back and resets a testing period", () => {
    const t = oneHour()
    expect(t.setAlways(true, START)).toEqual({ ok: true })
    expect(t.keepwarmAlways).toBe(true)
    expect(t.keepwarmDeadline).toBe(START + 6 * HOUR)
    const at = START + 5 * HOUR + 30 * MIN
    t.recordUsage(at, usage())
    expect(t.keepwarmDeadline).toBe(at + 6 * HOUR)
    expect(t.keepwarmEvery).toBe(50 * MIN)

    // A testing period and a shorter window give way to six hours at the default period.
    const t2 = oneHour({ always: true })
    t2.arm(START, { windowMs: 90 * MIN, everyMs: 2 * MIN })
    t2.recordUsage(START + 10 * MIN, usage())
    expect(t2.keepwarmDeadline).toBe(START + 10 * MIN + 6 * HOUR)
    expect(t2.keepwarmEvery).toBe(50 * MIN)

    // A longer window the user set stays, with the period reset.
    const t3 = oneHour({ always: true })
    t3.arm(START, { windowMs: 48 * HOUR, everyMs: 2 * MIN })
    t3.recordUsage(START + HOUR, usage())
    expect(t3.keepwarmDeadline).toBe(START + 48 * HOUR)
    expect(t3.keepwarmEvery).toBe(50 * MIN)

    // A window that stopped comes back on the next usage.
    const t4 = oneHour({ always: true })
    t4.recordUsage(START, usage())
    t4.arm(START, { windowMs: 3 * HOUR })
    const token = t4.beginPing(START + 50 * MIN)
    t4.recordPingResult(START + 50 * MIN, token, { ok: false, error: "busy" })
    expect(t4.keepwarmArmed).toBe(false)
    t4.recordUsage(START + 51 * MIN, usage())
    expect(t4.keepwarmArmed).toBe(true)
    expect(t4.keepwarmStoppedReason).toBeNull()
    expect(t4.keepwarmDeadline).toBe(START + 51 * MIN + 6 * HOUR)
  })

  test("setAlwaysFlag flips the rolling switch without touching the window or period", () => {
    const t = oneHour()
    t.arm(START, { windowMs: 48 * HOUR, everyMs: 2 * MIN })
    t.setAlwaysFlag(true)
    expect(t.keepwarmAlways).toBe(true)
    expect(t.keepwarmDeadline).toBe(START + 48 * HOUR)
    expect(t.keepwarmEvery).toBe(2 * MIN)
    t.setAlwaysFlag(false)
    expect(t.keepwarmAlways).toBe(false)
    expect(t.keepwarmDeadline).toBe(START + 48 * HOUR)
    expect(t.keepwarmEvery).toBe(2 * MIN)
  })

  test("turning always off leaves an armed window alone", () => {
    const t = oneHour({ always: true })
    t.recordUsage(START, usage())
    expect(t.keepwarmArmed).toBe(true)
    expect(t.setAlways(false, START).ok).toBe(true)
    expect(t.keepwarmAlways).toBe(false)
    expect(t.keepwarmArmed).toBe(true)
    const at = START + HOUR
    t.recordUsage(at, usage())
    expect(t.keepwarmDeadline).toBe(START + 6 * HOUR)
  })
})

describe("timers, events and the status card", () => {
  test("expiring and cold events fire once per warm episode", () => {
    const t = oneHour({ autoWarmOnMiss: false })
    t.recordUsage(START, usage())
    expect(t.tick(START + 58 * MIN)).toEqual([])
    const exp = t.tick(START + 59 * MIN)
    expect(exp.map((e) => e.type)).toEqual(["expiring"])
    expect(exp[0]).toMatchObject({ type: "expiring", at: START + 59 * MIN, remainingMs: MIN, contextTokens: 200_502 })
    expect(t.tick(START + 59 * MIN + 30_000)).toEqual([])
    const cold = t.tick(START + 60 * MIN)
    expect(cold.map((e) => e.type)).toEqual(["cold"])
    expect(cold[0]).toMatchObject({ type: "cold", at: START + 60 * MIN, contextTokens: 200_502 })
    expect(t.tick(START + 61 * MIN)).toEqual([])

    t.recordUsage(START + 2 * HOUR, usage({ cacheWrite: 0 }))
    expect(t.tick(START + 2 * HOUR + 59 * MIN).map((e) => e.type)).toEqual(["expiring"])
    expect(t.tick(START + 3 * HOUR).map((e) => e.type)).toEqual(["cold"])
  })

  test("a wake after the cache is already cold reports cold, not a stale expiring warning", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    const events = t.tick(START + 2 * HOUR)
    expect(events.map((e) => e.type)).toEqual(["cold"])
    expect(t.tick(START + 2 * HOUR)).toEqual([])
  })

  test("nextWakeAt walks through expiring, expiry, ping and deadline", () => {
    const t = new CacheTaxTracker()
    t.recordUsage(START, usage())
    expect(t.nextWakeAt(START)).toBe(START + 4 * MIN)
    expect(t.tick(START + 4 * MIN).map((e) => e.type)).toEqual(["expiring"])
    // Without keepwarm armed there is no ping; the next wake is the expiry itself.
    expect(t.nextWakeAt(START + 4 * MIN)).toBe(START + 5 * MIN)
    expect(t.tick(START + 5 * MIN).map((e) => e.type)).toEqual(["cold"])
    expect(t.nextWakeAt(START + 5 * MIN)).toBeNull()

    const armed = new CacheTaxTracker()
    armed.recordUsage(START, usage())
    armed.arm(START, { windowMs: 6 * HOUR })
    // Ping (4m10s) comes before expiry (5m), but the expiring warning (4m) comes first.
    expect(armed.nextWakeAt(START)).toBe(START + 4 * MIN)
    expect(armed.tick(START + 4 * MIN).map((e) => e.type)).toEqual(["expiring"])
    expect(armed.nextWakeAt(START + 4 * MIN)).toBe(START + 250_000)
    expect(armed.tick(START + 250_000).map((e) => e.type)).toEqual(["ping-due"])
  })

  test("the card shows state, estimates, keepwarm, break-even and session accounting", () => {
    const t = oneHour()
    t.recordUsage(START, usage())
    const card = t.statusCard(START + 30 * MIN)
    expect(card).toContain("claude-fable-5-1")
    expect(card).toContain("state       warm, 30m left (estimated)")
    expect(card).toContain("context     200,502 tokens")
    expect(card).toContain("cold cost   $4.01 to re-write it (warm turn $0.05) [list-price estimate]")
    expect(card).toContain("keepwarm    off (/keepwarm to arm it for 6h00m)")
    expect(card).toContain("break-even  up to 80 pings at the read rate cost one cold write, about 2d 18h of idle at one ping per 50m")
    expect(card).toContain("session     0 cold writes paid, $0.00; observed 1 step")
    expect(card).toContain("note        warmth and costs are estimates from usage events and an assumed TTL; OpenCode exposes no cache TTL API")

    expect(t.statusCard(START + 2 * HOUR)).toContain("state       COLD (estimated), last request 2h00m ago")
    t.arm(START + 2 * HOUR, { windowMs: 6 * HOUR })
    expect(t.statusCard(START + 2 * HOUR + MIN)).toContain("keepwarm    on, 5h59m left · cold now, first ping 50m after the next turn")
    t.recordUsage(START + 2 * HOUR + 2 * MIN, usage())
    t.noteCompaction()
    expect(t.statusCard(START + 2 * HOUR + 2 * MIN)).toContain("state       reset by compaction, waiting for the first turn (estimated)")
  })

  test("the default 5m TTL card is honest about the model's estimate", () => {
    const t = new CacheTaxTracker()
    t.recordUsage(START, usage({ model: "claude-sonnet-5" }))
    const card = t.statusCard(START + 30_000)
    expect(card).toContain("state       warm, 5m left (estimated)")
    expect(card).toContain("cold cost   $0.80 to re-write it (warm turn $0.04) [list-price estimate]")
    expect(card).toContain("about 1h23m of idle at one ping per 4m")
  })
})
