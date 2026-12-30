import { describe, expect, test } from "bun:test"
import {
  breakEvenPings,
  coldWriteUsd,
  estimateUsageUsd,
  fmtDuration,
  fmtShort,
  fmtTok,
  fmtUsd,
  parseDuration,
  pingUsd,
  priceOf,
  warmTurnUsd,
} from "../src"

describe("format helpers", () => {
  test("durations match Cache Tax 2.3.1", () => {
    expect(parseDuration("6h")).toBe(6 * 60 * 60_000)
    expect(parseDuration("90m")).toBe(90 * 60_000)
    expect(parseDuration("2h30m")).toBe(150 * 60_000)
    expect(parseDuration(" 45m ")).toBe(45 * 60_000)
    expect(parseDuration("soon")).toBeNull()
    expect(parseDuration("")).toBeNull()
    expect(parseDuration("0m")).toBe(0)
    expect(fmtDuration(150 * 60_000)).toBe("2h30m")
    expect(fmtDuration(7 * 60_000)).toBe("7m")
    expect(fmtDuration((15 * 24 + 9) * 60 * 60_000)).toBe("15d 9h")
    expect(fmtDuration(-5)).toBe("0m")
  })

  test("compact countdowns", () => {
    expect(fmtShort(250_000)).toBe("4m")
    expect(fmtShort(60_000)).toBe("1m")
    expect(fmtShort(59_001)).toBe("1m")
    expect(fmtShort(42_000)).toBe("42s")
    expect(fmtShort(0)).toBe("0s")
    expect(fmtShort(90 * 60_000)).toBe("1h30m")
    expect(fmtShort(120 * 60_000)).toBe("2h")
  })

  test("money and tokens", () => {
    expect(fmtUsd(null)).toBe("n/a")
    expect(fmtUsd(0)).toBe("$0.00")
    expect(fmtUsd(4.01004)).toBe("$4.01")
    expect(fmtUsd(123.4)).toBe("$123")
    expect(fmtTok(950)).toBe("950")
    expect(fmtTok(1200)).toBe("1k")
    expect(fmtTok(200_000)).toBe("200k")
    expect(fmtTok(1_250_000)).toBe("1.3M")
    expect(fmtTok(0)).toBe("0")
  })
})

describe("pricing table (ported from Cache Tax 2.3.1)", () => {
  for (const [model, cold, warmTurn, pings] of [
    ["claude-opus-5-5", "1.60", "0.04", 40],
    ["claude-opus-5", "2.00", "0.10", 20],
    ["claude-sonnet-5-5", "0.80", "0.02", 40],
    ["claude-haiku-5-5", "0.20", "0.01", 20],
    ["claude-mythos-5-1", "4.00", "0.05", 80],
    ["claude-fable-5-1", "4.00", "0.05", 80],
    ["claude-opus-4-1-20250805", "6.00", "0.30", 20],
    ["claude-opus-4-20250514", "6.00", "0.30", 20],
    ["claude-opus-4@20250514", "6.00", "0.30", 20],
    ["claude-opus-4-1@20250805", "6.00", "0.30", 20],
    ["anthropic.claude-opus-4-1-20250805-v1:0", "6.00", "0.30", 20],
    ["claude-opus-4-1", "6.00", "0.30", 20],
    ["claude-opus-4-5-20251101", "2.00", "0.10", 20],
    ["claude-opus-4-5@20251101", "2.00", "0.10", 20],
    ["anthropic.claude-opus-4-5-20251101-v1:0", "2.00", "0.10", 20],
    ["claude-opus-4-8", "2.00", "0.10", 20],
    ["claude-3-5-haiku-20241022", "0.32", "0.02", 20],
    ["Claude Haiku 3.5", "0.32", "0.02", 20],
    ["claude-sonnet-4-5", "1.20", "0.06", 20],
  ] as const) {
    test(`${model} at 200k tokens is priced from its own row`, () => {
      expect(fmtUsd(coldWriteUsd(model, 200_000))).toBe(`$${cold}`)
      expect(fmtUsd(warmTurnUsd(model, 200_000))).toBe(`$${warmTurn}`)
      expect(breakEvenPings(model, 200_000)).toBe(pings)
    })
  }

  test("Haiku 5.5 uses the long-prompt tier strictly over 100k tokens", () => {
    expect(priceOf("claude-haiku-5-5", 100_000)).toEqual([0.01, 0.2, 0.5])
    expect(priceOf("claude-haiku-5-5", 100_001)).toEqual([0.05, 1, 2.5])
    expect(fmtUsd(coldWriteUsd("claude-haiku-5-5", 100_000))).toBe("$0.02")
    expect(fmtUsd(warmTurnUsd("claude-haiku-5-5", 100_000))).toBe("$0.00")
    expect(fmtUsd(coldWriteUsd("claude-haiku-5-5", 100_500))).toBe("$0.10")
    expect(breakEvenPings("claude-haiku-5-5", 200_000)).toBe(20)
    expect(breakEvenPings("claude-haiku-5-5", 100_000)).toBe(20)
  })

  test("unknown or missing models have no price estimate", () => {
    expect(priceOf(null, 200_000)).toBeNull()
    expect(priceOf("some-local-model", 200_000)).toBeNull()
    expect(coldWriteUsd("some-local-model", 200_000)).toBeNull()
    expect(warmTurnUsd("some-local-model", 200_000)).toBeNull()
    expect(breakEvenPings("some-local-model", 200_000)).toBeNull()
    expect(breakEvenPings("claude-fable-5-1", 0)).toBeNull()
  })

  test("usage cost includes cache read/write, uncached input at half the write rate, output and reasoning", () => {
    const price = priceOf("claude-fable-5-1", 200_000)
    expect(price).not.toBeNull()
    const u = { input: 1_000, output: 2_000, reasoning: 500, cacheRead: 100_000, cacheWrite: 4_000 }
    const expected = (100_000 * 0.25 + 4_000 * 20 + 1_000 * 10 + 2_500 * 50) / 1e6
    expect(estimateUsageUsd(u, price!)).toBeCloseTo(expected, 12)
    expect(pingUsd(u, price!)).toBeCloseTo(expected, 12)
    expect(estimateUsageUsd({ cache: { read: 100_000, write: 4_000 } }, price!)).toBeCloseTo((100_000 * 0.25 + 4_000 * 20) / 1e6, 12)
  })
})
