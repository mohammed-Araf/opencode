import { describe, expect, test } from "bun:test"
import {
  DEFAULT_CONSOLE_BASE,
  GO_METER_IDS,
  budgetSpendForModel,
  normalizeBudget,
  normalizeBudgets,
  normalizeGo,
  normalizeGoMeter,
  normalizeUsageLimits,
} from "../src"
import rawConsoleBudgets from "./fixtures/raw-console-budgets.json"
import rawGoUsage from "./fixtures/raw-go-usage.json"
import limitsFixture from "./fixtures/usage-limits.json"

const limits = normalizeUsageLimits(limitsFixture)
if (!limits.signedIn) throw new Error("expected signed-in usage limits fixture")

describe("panda usage Go allowance", () => {
  test("normalizes rolling, weekly and monthly meters shortest window first", () => {
    expect(limits.workspace).toEqual({
      id: "wrk_anomaly",
      name: "Anomaly",
      usageURL: "https://dev.opencode.ai/console/wrk_anomaly/activity/overview",
    })
    expect(limits.dashboardUrl).toBe("https://dev.opencode.ai/console/wrk_anomaly/activity/overview")
    expect(limits.go?.meters.map((meter) => meter.id)).toEqual([...GO_METER_IDS])
    expect(limits.go?.rolling).toEqual({
      id: "rolling",
      label: "Rolling",
      window: "5-hour",
      percent: 42,
      remainingPercent: 58,
      limited: false,
      resetsAt: 1792861200000,
      level: "ok",
    })
    expect(limits.go?.weekly).toMatchObject({
      id: "weekly",
      label: "Weekly",
      window: "weekly",
      percent: 18,
      limited: false,
      resetsAt: 1792861200000,
      level: "ok",
    })
    expect(limits.go?.monthly).toMatchObject({
      id: "monthly",
      label: "Monthly",
      window: "monthly",
      percent: 100,
      remainingPercent: 0,
      limited: true,
      resetsAt: 1795539600000,
      level: "limited",
    })
    expect(limits.go?.limited).toBe(true)
    expect(limits.go?.maxPercent).toBe(100)
    expect(limits.go?.summary).toEqual({ kind: "limited", resetsAt: 1795539600000 })
  })

  test("accepts the raw Go usage endpoint shape identically to the schema shape", () => {
    expect(normalizeGo(rawGoUsage)).toEqual(normalizeGo(limitsFixture.go))
    expect(normalizeGo(rawGoUsage)?.summary).toEqual({ kind: "limited", resetsAt: 1795539600000 })
  })

  test("summarizes Go by max percent or latest limited reset", () => {
    const meter = (percent: number, limited = false, resetsAt = 1000) => ({ percent, limited, resetsAt })
    const limited = normalizeGo({
      rolling: meter(20, true, 1000),
      weekly: meter(55),
      monthly: meter(30, true, 9000),
    })
    expect(limited?.summary).toEqual({ kind: "limited", resetsAt: 9000 })
    expect(limited?.limited).toBe(true)
    expect(limited?.maxPercent).toBe(55)

    const used = normalizeGo({ rolling: meter(20), weekly: meter(55), monthly: meter(30) })
    expect(used?.summary).toEqual({ kind: "used", percent: 55 })
    expect(used?.limited).toBe(false)

    expect(normalizeGo({ rolling: meter(20), weekly: meter(55) })).toBeUndefined()
    expect(normalizeGo(null)).toBeUndefined()
    expect(normalizeGo({})).toBeUndefined()
  })

  test("clamps percent, parses reset dates and levels meters", () => {
    expect(normalizeGoMeter("weekly", { percent: 85, limited: false, resetsAt: "2026-10-24T17:00:00.000Z" })).toMatchObject({
      percent: 85,
      remainingPercent: 15,
      limited: false,
      resetsAt: 1792861200000,
      level: "high",
    })
    const clamped = normalizeGoMeter("rolling", { percent: 140, status: "ok", resetsAt: 1000 })
    expect(clamped).toMatchObject({ percent: 100, remainingPercent: 0, limited: false, level: "limited" })
    expect(normalizeGoMeter("monthly", { percent: -5, limited: false, resetsAt: 1000 })).toMatchObject({
      percent: 0,
      remainingPercent: 100,
      level: "ok",
    })
    expect(normalizeGoMeter("monthly", { percent: 10, limited: false })).toBeUndefined()
    expect(normalizeGoMeter("monthly", { percent: 10, resetsAt: 1000 })).toBeUndefined()
    expect(normalizeGoMeter("monthly", { percent: 10, limited: false, resetsAt: "not a date" })).toBeUndefined()
  })
})

describe("panda usage Console budgets", () => {
  test("normalizes budgets with spend, scope, models and basis", () => {
    expect(limits.budgets).toHaveLength(2)
    expect(limits.budgets[0]).toEqual({
      id: "rule_astra",
      limit: 20,
      spent: 15,
      remaining: 5,
      percent: 75,
      reached: false,
      level: "ok",
      scope: "each",
      per: "model",
      coverage: "models",
      shared: false,
      picked: false,
      basis: "vendors",
      models: [
        { providerID: "opencode", modelID: "gpt-6-astra", name: "GPT-6 Astra", spent: 15, remaining: 5 },
        { providerID: "opencode", modelID: "claude-opus-5", name: "Claude Opus 5", spent: 4, remaining: 16 },
      ],
      vendors: ["OpenAI"],
      inputPriceAtLeast: 3,
      resetsAt: 1793491200000,
    })
    expect(limits.budgets[1]).toEqual({
      id: "rule_team",
      limit: 500,
      spent: 487.5,
      remaining: 12.5,
      percent: 97.5,
      reached: false,
      level: "high",
      scope: "combined",
      per: "set",
      coverage: "all",
      shared: true,
      picked: false,
      basis: "all",
      models: [],
      vendors: [],
      resetsAt: 1793491200000,
    })
  })

  test("accepts raw Console budget payloads", () => {
    expect(normalizeBudgets(rawConsoleBudgets)).toEqual([
      {
        id: "rule_budget_raw",
        limit: 25,
        spent: 22.5,
        remaining: 2.5,
        percent: 90,
        reached: false,
        level: "high",
        scope: "each",
        per: "model",
        coverage: "models",
        shared: false,
        picked: true,
        basis: "vendors",
        models: [
          { providerID: "opencode", modelID: "gpt-6-astra", name: "GPT-6 Astra", spent: 22.5, remaining: 2.5 },
        ],
        vendors: ["OpenAI"],
        inputPriceAtLeast: 3,
        resetsAt: 1793491200000,
      },
    ])
  })

  test("handles zero, overspent and malformed budgets", () => {
    expect(normalizeBudget({ id: "zero", limit: 0, spent: 0, resetsAt: 5 })).toMatchObject({
      percent: 100,
      reached: true,
      level: "reached",
      remaining: 0,
    })
    expect(normalizeBudget({ id: "over", limit: 10, spent: 12.5, resetsAt: 5 })).toMatchObject({
      percent: 100,
      remaining: 0,
      reached: true,
      level: "reached",
    })
    expect(normalizeBudget({ id: "bad", limit: "10", spent: 1, resetsAt: 5 })).toBeUndefined()
    expect(normalizeBudget({ limit: 10, spent: 1, resetsAt: 5 })).toBeUndefined()
    expect(normalizeBudgets("nope")).toEqual([])
    expect(
      normalizeBudgets([null, { id: "ok", limit: 10, spent: 1, resetsAt: "2026-11-01T00:00:00.000Z" }]),
    ).toHaveLength(1)
  })

  test("computes per-model spend for a budget", () => {
    const astra = budgetSpendForModel(limits.budgets[0]!, { providerID: "opencode", modelID: "gpt-6-astra" })
    expect(astra).toMatchObject({
      spent: 15,
      limit: 20,
      remaining: 5,
      percent: 75,
      reached: false,
      level: "ok",
      model: { name: "GPT-6 Astra" },
    })
    expect(budgetSpendForModel(limits.budgets[0]!, { providerID: "opencode", modelID: "claude-opus-5" })).toMatchObject({
      spent: 4,
      remaining: 16,
      percent: 20,
    })
    const unmatched = budgetSpendForModel(limits.budgets[0]!, { providerID: "openai", modelID: "gpt-5" })
    expect(unmatched).toMatchObject({ spent: 15, remaining: 5, percent: 75 })
    expect(unmatched.model).toBeUndefined()
    // A set budget counts its own spend for every model.
    expect(
      budgetSpendForModel(limits.budgets[1]!, { providerID: "opencode", modelID: "gpt-6-astra" }),
    ).toMatchObject({ spent: 487.5, limit: 500, remaining: 12.5, percent: 97.5, level: "high" })
  })
})

describe("panda usage limits view", () => {
  test("normalizes a server envelope with location data", () => {
    const enveloped = normalizeUsageLimits({
      location: { directory: "/tmp/project" },
      data: limitsFixture,
    })
    expect(enveloped).toEqual(limits)
  })

  test("reports signed out for null payloads", () => {
    for (const empty of [null, undefined, { data: null }, { location: {}, data: null }]) {
      expect(normalizeUsageLimits(empty)).toEqual({
        signedIn: false,
        dashboardUrl: DEFAULT_CONSOLE_BASE,
        budgets: [],
      })
    }
  })

  test("builds a dashboard URL from the workspace id when usageURL is absent", () => {
    expect(
      normalizeUsageLimits({ workspace: { id: "wrk_only" }, budgets: [], go: "nope" }),
    ).toEqual({
      signedIn: true,
      workspace: { id: "wrk_only", usageURL: "https://opencode.ai/console/wrk_only/activity/overview" },
      dashboardUrl: "https://opencode.ai/console/wrk_only/activity/overview",
      budgets: [],
    })
    const custom = normalizeUsageLimits(
      { workspace: { id: "wrk_1" }, budgets: [] },
      { baseUrl: "https://console.test/" },
    )
    expect(custom.dashboardUrl).toBe("https://console.test/wrk_1/activity/overview")
  })
})
