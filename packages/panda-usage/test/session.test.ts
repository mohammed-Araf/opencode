import { describe, expect, test } from "bun:test"
import { cacheHitPercent, estimateCost, normalizeSessionUsage, normalizeTokenUsage } from "../src"
import sessionFixture from "./fixtures/session-usage.json"
import tieredFixture from "./fixtures/session-usage-tiered.json"

describe("panda usage token usage and cost", () => {
  test("normalizes token usage and derives totals", () => {
    expect(normalizeTokenUsage(sessionFixture.tokens)).toEqual({
      input: 12000,
      output: 3400,
      reasoning: 900,
      cache: { read: 48000, write: 6000 },
      total: 70300,
      prompt: 66000,
      generated: 4300,
    })
    expect(normalizeTokenUsage()).toEqual({
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
      total: 0,
      prompt: 0,
      generated: 0,
    })
    expect(
      normalizeTokenUsage({ input: -5, output: Number.NaN, reasoning: 2.4, cache: { read: 3.6, write: -1 } }),
    ).toEqual({
      input: 0,
      output: 0,
      reasoning: 2,
      cache: { read: 4, write: 0 },
      total: 6,
      prompt: 4,
      generated: 2,
    })
  })

  test("computes prompt cache hit percent", () => {
    expect(cacheHitPercent(sessionFixture.tokens)).toBe(73)
    expect(cacheHitPercent({ input: 100, output: 0, reasoning: 0, cache: { read: 99900, write: 0 } })).toBe(99.9)
    expect(cacheHitPercent({ input: 0, output: 10, reasoning: 0, cache: { read: 0, write: 0 } })).toBeUndefined()
    expect(cacheHitPercent(undefined)).toBeUndefined()
  })

  test("estimates catalog cost with cache pricing and output plus reasoning", () => {
    expect(estimateCost(sessionFixture.costs, sessionFixture.tokens, sessionFixture.contextTokens)).toBeCloseTo(
      0.687,
      10,
    )
    expect(estimateCost(sessionFixture.costs, sessionFixture.tokens)).toBeCloseTo(0.687, 10)
    expect(estimateCost([], sessionFixture.tokens)).toBe(0)
    expect(estimateCost(undefined, sessionFixture.tokens)).toBe(0)
    expect(estimateCost(sessionFixture.costs, { input: 1_000_000 })).toBeCloseTo(15, 10)
    expect(estimateCost(sessionFixture.costs, { output: 1_000_000 })).toBeCloseTo(75, 10)
  })

  test("selects the matching context price tier", () => {
    expect(estimateCost(tieredFixture.costs, tieredFixture.tokens, tieredFixture.contextTokens)).toBeCloseTo(1.3725, 10)
    // Without the 310K context measurement, prompt tokens are 300K and still cross the 200K tier.
    expect(estimateCost(tieredFixture.costs, tieredFixture.tokens)).toBeCloseTo(1.3725, 10)
    // A smaller context keeps the base tier.
    expect(estimateCost(tieredFixture.costs, tieredFixture.tokens, 150000)).toBeCloseTo(0.705, 10)
    // Context exactly at the tier size stays on the base tier (strictly greater than the tier size).
    expect(estimateCost(tieredFixture.costs, tieredFixture.tokens, 200000)).toBeCloseTo(0.705, 10)
  })

  test("normalizes per-session usage with estimated cost", () => {
    expect(normalizeSessionUsage(sessionFixture)).toEqual({
      tokens: {
        input: 12000,
        output: 3400,
        reasoning: 900,
        cache: { read: 48000, write: 6000 },
        total: 70300,
        prompt: 66000,
        generated: 4300,
      },
      totalTokens: 70300,
      estimatedCost: 0.687,
      costSource: "catalog",
      cacheHitPercent: 73,
    })
  })

  test("provider-reported cost wins, including zero", () => {
    expect(normalizeSessionUsage({ ...sessionFixture, reportedCost: 1.25 })).toMatchObject({
      estimatedCost: 1.25,
      costSource: "provider",
    })
    expect(normalizeSessionUsage({ ...sessionFixture, reportedCost: 0 })).toMatchObject({
      estimatedCost: 0,
      costSource: "provider",
    })
    // A negative reported cost is ignored and falls back to catalog pricing.
    expect(normalizeSessionUsage({ ...sessionFixture, reportedCost: -1 })).toMatchObject({
      estimatedCost: 0.687,
      costSource: "catalog",
    })
    expect(normalizeSessionUsage({ tokens: sessionFixture.tokens })).toMatchObject({
      estimatedCost: 0,
      costSource: "none",
    })
    expect(normalizeSessionUsage()).toMatchObject({ totalTokens: 0, estimatedCost: 0, costSource: "none" })
  })

  test("passes contextTokens to catalog tier selection", () => {
    expect(normalizeSessionUsage({ ...tieredFixture, contextTokens: 150000 }).estimatedCost).toBeCloseTo(0.705, 10)
  })
})
