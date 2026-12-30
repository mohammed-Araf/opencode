import { describe, expect, test } from "bun:test"
import { contextGauge, contextUsageFromTokens, normalizeContextUsage } from "../src"
import contextFixture from "./fixtures/context-usage.json"
import sessionFixture from "./fixtures/session-usage.json"

describe("panda usage context usage", () => {
  test("normalizes a SessionContextUsage.Info payload", () => {
    expect(normalizeContextUsage(contextFixture)).toEqual({
      sessionID: "ses_panda_usage",
      measured: 72000,
      limit: 200000,
      percent: 36,
      remaining: 128000,
      remainingPercent: 64,
      level: "ok",
      throughSeq: 42,
      compacted: false,
      compactionCount: 1,
      estimatedTotal: 76500,
      compactionTrigger: 180000,
      untilCompaction: 108000,
      reserve: 16000,
      lastOutput: 1400,
      lastReasoning: 600,
      model: { id: "gpt-6-astra", providerID: "opencode" },
      cache: {
        last: { input: 8000, cacheRead: 56000, cacheWrite: 2000, hitPercent: 85 },
        session: { input: 24000, cacheRead: 168000, cacheWrite: 8000, hitPercent: 84 },
        misses: 2,
      },
      media: { count: 1, bytes: 204800 },
      buckets: [
        { id: "baseline", tokens: 12000, count: 1, percent: 16.7 },
        { id: "agents", tokens: 9000, count: 2, percent: 12.5 },
        { id: "mcp", tokens: 3000, count: 1, percent: 4.2 },
        { id: "chat", tokens: 42000, count: 12, percent: 58.3 },
        { id: "reasoning", tokens: 6000, count: 8, percent: 8.3 },
      ],
      stepCount: 2,
    })
  })

  test("normalizes a minimal window payload with empty defaults", () => {
    expect(normalizeContextUsage({ window: { measured: 500, limit: 1000 } })).toEqual({
      measured: 500,
      limit: 1000,
      percent: 50,
      remaining: 500,
      remainingPercent: 50,
      level: "ok",
      throughSeq: 0,
      compacted: false,
      compactionCount: 0,
      estimatedTotal: 0,
      cache: {
        last: { input: 0, cacheRead: 0, cacheWrite: 0 },
        session: { input: 0, cacheRead: 0, cacheWrite: 0 },
        misses: 0,
      },
      media: { count: 0, bytes: 0 },
      buckets: [],
      stepCount: 0,
    })
  })

  test("rejects payloads without a measured window", () => {
    expect(normalizeContextUsage(null)).toBeUndefined()
    expect(normalizeContextUsage({})).toBeUndefined()
    expect(normalizeContextUsage({ window: {} })).toBeUndefined()
    expect(normalizeContextUsage({ window: { measured: Number.NaN, limit: 1000 } })).toBeUndefined()
    expect(normalizeContextUsage({ window: { measured: 100 } })).toBeUndefined()
  })

  test("levels context fullness and clamps overflowing measurements", () => {
    const gauge = (measured: number, limit = 200000) => contextGauge(measured, limit)
    expect(gauge(0)).toMatchObject({ percent: 0, remaining: 200000, remainingPercent: 100, level: "ok" })
    expect(gauge(149000)).toMatchObject({ percent: 74.5, remaining: 51000, level: "ok" })
    expect(gauge(150000)).toMatchObject({ percent: 75, remaining: 50000, remainingPercent: 25, level: "high" })
    expect(gauge(180000)).toMatchObject({ percent: 90, remaining: 20000, remainingPercent: 10, level: "critical" })
    expect(gauge(200000)).toMatchObject({ percent: 100, remaining: 0, remainingPercent: 0, level: "full" })
    expect(gauge(250000)).toMatchObject({ percent: 100, remaining: 0, remainingPercent: 0, level: "full" })
    expect(gauge(10, 0)).toEqual({
      measured: 10,
      limit: 0,
      percent: 0,
      remaining: 0,
      remainingPercent: 100,
      level: "ok",
    })
    expect(gauge(-5, 100)).toEqual({
      measured: 0,
      limit: 100,
      percent: 0,
      remaining: 100,
      remainingPercent: 100,
      level: "ok",
    })
  })

  test("offers a token-based fallback gauge", () => {
    const gauge = contextUsageFromTokens(sessionFixture.tokens, 200000)
    expect({
      measured: gauge.measured,
      limit: gauge.limit,
      percent: gauge.percent,
      remaining: gauge.remaining,
      remainingPercent: gauge.remainingPercent,
      level: gauge.level,
    }).toEqual({
      measured: 70300,
      limit: 200000,
      percent: 35.2,
      remaining: 129700,
      remainingPercent: 64.9,
      level: "ok",
    })
    expect(gauge.tokens.total).toBe(70300)
  })
})
