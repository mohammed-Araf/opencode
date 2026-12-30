import { describe, expect, test } from "bun:test"
import { createRequire } from "node:module"
import * as core from "../src"

const require = createRequire(import.meta.url)
// The desktop plugin cannot require outside its own folder, so it carries a CommonJS mirror.
const pluginEngine = require("../../desktop/plugins/cache-tax/engine.js")

const MIN = 60_000
const HOUR = 60 * MIN
const START = 1_000_000

const usage = (over: Record<string, unknown> = {}) => ({
  model: "claude-fable-5-1",
  input: 2,
  output: 10,
  cacheRead: 200_000,
  cacheWrite: 500,
  ...over,
})

describe("desktop plugin engine parity", () => {
  test("exports and pure helpers match the TypeScript module", () => {
    expect(pluginEngine.PING_PROMPT).toBe(core.PING_PROMPT)
    expect(pluginEngine.DEFAULT_TTL_MS).toBe(core.DEFAULT_TTL_MS)
    expect(pluginEngine.DEFAULT_WINDOW_MS).toBe(core.DEFAULT_WINDOW_MS)
    expect(pluginEngine.AUTO_WARM_MS).toBe(core.AUTO_WARM_MS)
    expect(pluginEngine.BIG_TOKENS).toBe(core.BIG_TOKENS)
    expect(pluginEngine.MIN_PING_MS).toBe(core.MIN_PING_MS)
    for (const text of ["6h", "90m", "2h30m", "soon", "", "0m"]) {
      expect(pluginEngine.parseDuration(text)).toBe(core.parseDuration(text))
    }
    for (const ms of [0, 42_000, 250_000, 90 * MIN, 150 * MIN, (15 * 24 + 9) * HOUR]) {
      expect(pluginEngine.fmtDuration(ms)).toBe(core.fmtDuration(ms))
      expect(pluginEngine.fmtShort(ms)).toBe(core.fmtShort(ms))
    }
    for (const usd of [null, 0, 4.01004, 123.4]) expect(pluginEngine.fmtUsd(usd)).toBe(core.fmtUsd(usd))
    for (const n of [0, 950, 1200, 200_000, 1_250_000]) expect(pluginEngine.fmtTok(n)).toBe(core.fmtTok(n))
    for (const model of ["claude-fable-5-1", "claude-haiku-5-5", "claude-opus-4-1-20250805", "claude-opus-4-5", "unknown", null]) {
      for (const tokens of [0, 100_000, 100_001, 200_000]) {
        expect(pluginEngine.priceOf(model, tokens)).toEqual(core.priceOf(model, tokens))
        expect(pluginEngine.coldWriteUsd(model, tokens)).toBe(core.coldWriteUsd(model, tokens))
        expect(pluginEngine.warmTurnUsd(model, tokens)).toBe(core.warmTurnUsd(model, tokens))
        expect(pluginEngine.breakEvenPings(model, tokens)).toBe(core.breakEvenPings(model, tokens))
      }
    }
    expect(pluginEngine.normalizeUsage({ input: 5, cache: { read: 100, write: 7 } })).toEqual(core.normalizeUsage({ input: 5, cache: { read: 100, write: 7 } }))
  })

  test("identical snapshots, events, cards and ping outcomes across a full scenario", () => {
    const run = (Engine: typeof core | typeof pluginEngine) => {
      const out: unknown[] = []
      const t = new Engine.CacheTaxTracker({ ttlMs: HOUR })
      const snap = (now: number) => out.push({ snap: t.snapshot(now), card: t.statusCard(now) })
      t.recordUsage(START, usage({ costUsd: 0.25 }))
      snap(START + 30 * MIN)
      out.push(t.tick(START + 58 * MIN), t.tick(START + 59 * MIN), t.tick(START + 60 * MIN))
      snap(START + 60 * MIN)
      out.push(t.beforeSend(START + 2 * HOUR), t.beforeSend(START + 2 * HOUR))
      t.recordUsage(START + 2 * HOUR, usage({ cacheRead: 0, cacheWrite: 200_502, costUsd: 4.0 }))
      t.recordSessionTotals({ costUsd: 5.5, tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 200_000, write: 200_000 } } })
      snap(START + 2 * HOUR + 50 * MIN)
      out.push(t.tick(START + 2 * HOUR + 50 * MIN))
      const token = t.beginPing(START + 2 * HOUR + 50 * MIN)
      out.push(t.recordPingResult(START + 2 * HOUR + 50 * MIN + 800, token, { ok: true, usage: { input: 2, output: 1, cacheRead: 200_000, cacheWrite: 0 } }))
      snap(START + 2 * HOUR + 51 * MIN)
      t.arm(START + 2 * HOUR + 51 * MIN, { windowMs: 6 * HOUR, everyMs: 5 * MIN })
      out.push(t.tick(START + 2 * HOUR + 56 * MIN), t.tick(START + 2 * HOUR + 57 * MIN))
      const bad = t.beginPing(START + 2 * HOUR + 57 * MIN, { force: true })
      out.push(t.recordPingResult(START + 2 * HOUR + 57 * MIN, bad, { ok: true, usage: { cacheRead: 0, cacheWrite: 180_000 } }))
      snap(START + 2 * HOUR + 58 * MIN)
      t.noteCompaction()
      snap(START + 2 * HOUR + 58 * MIN)
      t.recordUsage(START + 3 * HOUR, usage({ cacheRead: 0, cacheWrite: 150_000 }))
      snap(START + 3 * HOUR)
      t.setAlways(true, START + 3 * HOUR)
      t.recordUsage(START + 4 * HOUR, usage())
      snap(START + 4 * HOUR)
      t.disarm({ forgetAlways: true })
      snap(START + 4 * HOUR)
      t.clear()
      snap(START + 4 * HOUR)
      return out
    }
    expect(run(pluginEngine)).toEqual(run(core))
  })

  test("default 5m TTL behaviour matches", () => {
    const run = (Engine: typeof core | typeof pluginEngine) => {
      const t = new Engine.CacheTaxTracker()
      t.recordUsage(START, usage({ model: "claude-sonnet-5" }))
      return {
        wakes: [START, START + 4 * MIN, START + 250_000, START + 5 * MIN].map((now) => t.nextWakeAt(now)),
        ticks: [START + 4 * MIN, START + 250_000, START + 5 * MIN].map((now) => t.tick(now)),
        card: t.statusCard(START + 30_000),
        snap: t.snapshot(START + 5 * MIN),
      }
    }
    expect(run(pluginEngine)).toEqual(run(core))
  })
})
