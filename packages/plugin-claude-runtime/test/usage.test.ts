import { describe, expect, test } from "bun:test"
import { stripTerminalCodes } from "../src/statusline"
import {
  createClaudeStatusLineInput,
  formatStatusLineTokens,
  formatStatusLineUsd,
  normalizeStatusLineUsage,
  renderClaudeStatusLineInput,
  renderStatusLineUsage,
  statusLineUsageSegments,
} from "../src/usage"
import type { ContextUsageInput } from "@opencode/panda-usage"

const sessionFixture = {
  tokens: {
    input: 12000,
    output: 3400,
    reasoning: 900,
    cache: { read: 48000, write: 6000 },
  },
  contextTokens: 66000,
  costs: [{ input: 15, output: 75, cache: { read: 1.5, write: 18.75 } }],
}

const contextFixture = {
  sessionID: "ses_panda",
  throughSeq: 42,
  compacted: false,
  compactionCount: 1,
  estimatedTotal: 76500,
  window: { measured: 72000, limit: 200000, compactionTrigger: 180000, reserve: 16000, lastOutput: 1400, lastReasoning: 600 },
  cache: {
    last: { input: 8000, cacheRead: 56000, cacheWrite: 2000 },
    session: { input: 24000, cacheRead: 168000, cacheWrite: 8000 },
    misses: 2,
  },
  media: { count: 1, bytes: 204800 },
  buckets: [{ id: "chat", tokens: 42000, count: 12 }],
  steps: [{ seq: 1 }, { seq: 2 }],
} satisfies ContextUsageInput

const limitsFixture = {
  workspace: {
    id: "wrk_panda",
    name: "Panda Workspace",
    usageURL: "https://dev.opencode.ai/console/wrk_panda/activity/overview",
  },
  go: {
    rolling: { percent: 42, limited: false, resetsAt: 1792861200000 },
    weekly: { percent: 85, limited: false, resetsAt: 1792861200000 },
    monthly: { percent: 100, limited: true, resetsAt: 1795539600000 },
  },
  budgets: [
    {
      id: "rule_astra",
      limit: 20,
      spent: 15,
      scope: "each",
      per: "model",
      coverage: "models",
      models: [{ providerID: "opencode", modelID: "gpt-6-astra", name: "GPT-6 Astra", spent: 15 }],
      vendors: ["OpenAI"],
      inputPriceAtLeast: 3,
      picked: false,
      shared: false,
      resetsAt: 1793491200000,
    },
    {
      id: "rule_team",
      limit: 500,
      spent: 487.5,
      scope: "combined",
      per: "set",
      coverage: "all",
      models: [],
      vendors: [],
      picked: false,
      shared: true,
      resetsAt: 1793491200000,
    },
  ],
}

describe("normalized statusLine usage model (panda-usage)", () => {
  test("normalizes Go rolling/weekly/monthly meters, budgets, session cost/tokens, context and Go URL", () => {
    const usage = normalizeStatusLineUsage({
      limits: limitsFixture,
      session: sessionFixture,
      context: contextFixture,
    })
    expect(usage.signedIn).toBe(true)
    expect(usage.workspace).toEqual({
      id: "wrk_panda",
      name: "Panda Workspace",
      usageURL: "https://dev.opencode.ai/console/wrk_panda/activity/overview",
    })
    expect(usage.dashboardUrl).toBe("https://dev.opencode.ai/console/wrk_panda/activity/overview")
    expect(usage.goUrl).toBe("https://opencode.ai/console/wrk_panda/go")
    expect(usage.go?.meters.map((meter) => meter.id)).toEqual(["rolling", "weekly", "monthly"])
    expect(usage.go?.rolling).toMatchObject({ percent: 42, remainingPercent: 58, limited: false, level: "ok" })
    expect(usage.go?.weekly).toMatchObject({ percent: 85, remainingPercent: 15, limited: false, level: "high" })
    expect(usage.go?.monthly).toMatchObject({ percent: 100, limited: true, level: "limited" })
    expect(usage.go?.summary).toEqual({ kind: "limited", resetsAt: 1795539600000 })
    expect(usage.budgets).toHaveLength(2)
    expect(usage.budgets[0]).toMatchObject({ id: "rule_astra", limit: 20, spent: 15, remaining: 5, percent: 75, level: "ok" })
    expect(usage.budgets[1]).toMatchObject({ id: "rule_team", limit: 500, spent: 487.5, percent: 97.5, level: "high", scope: "combined" })
    expect(usage.session).toMatchObject({
      totalTokens: 70300,
      estimatedCost: 0.687,
      costSource: "catalog",
      cacheHitPercent: 73,
    })
    expect(usage.session.tokens).toMatchObject({
      input: 12000,
      output: 3400,
      reasoning: 900,
      cache: { read: 48000, write: 6000 },
      total: 70300,
      prompt: 66000,
      generated: 4300,
    })
    expect(usage.context).toEqual({
      measured: 72000,
      limit: 200000,
      percent: 36,
      remaining: 128000,
      remainingPercent: 64,
      level: "ok",
      source: "session-context",
      cacheHitPercent: 84,
    })
  })

  test("uses the console base URL override for Go links and supports a signed-out view", () => {
    const custom = normalizeStatusLineUsage({
      limits: { workspace: { id: "wrk_1" }, budgets: [] },
      consoleBaseUrl: "https://console.test/",
    })
    expect(custom.dashboardUrl).toBe("https://console.test/wrk_1/activity/overview")
    expect(custom.goUrl).toBe("https://console.test/wrk_1/go")
    expect(custom.budgets).toEqual([])
    expect(custom.go).toBeUndefined()
    expect(custom.context).toBeUndefined()

    const signedOut = normalizeStatusLineUsage({ limits: null, workspaceId: "wrk_fallback", session: sessionFixture })
    expect(signedOut.signedIn).toBe(false)
    expect(signedOut.workspace).toBeUndefined()
    expect(signedOut.go).toBeUndefined()
    expect(signedOut.budgets).toEqual([])
    expect(signedOut.dashboardUrl).toBe("https://opencode.ai/console/wrk_fallback/activity/overview")
    expect(signedOut.goUrl).toBe("https://opencode.ai/console/wrk_fallback/go")
  })

  test("falls back to a token context gauge and honors provider-reported cost", () => {
    const fallback = normalizeStatusLineUsage({ session: sessionFixture, contextLimit: 200000 })
    expect(fallback.context).toEqual({
      measured: 70300,
      limit: 200000,
      percent: 35.2,
      remaining: 129700,
      remainingPercent: 64.9,
      level: "ok",
      source: "session-tokens",
      cacheHitPercent: 73,
    })
    const reported = normalizeStatusLineUsage({ session: { ...sessionFixture, reportedCost: 1.25 } })
    expect(reported.session).toMatchObject({ estimatedCost: 1.25, costSource: "provider" })
    const zero = normalizeStatusLineUsage({ session: { ...sessionFixture, reportedCost: 0 } })
    expect(zero.session).toMatchObject({ estimatedCost: 0, costSource: "provider" })
  })

  test("formats tokens and USD values compactly", () => {
    expect(formatStatusLineTokens(0)).toBe("0")
    expect(formatStatusLineTokens(999)).toBe("999")
    expect(formatStatusLineTokens(1000)).toBe("1k")
    expect(formatStatusLineTokens(70300)).toBe("70.3k")
    expect(formatStatusLineTokens(1_250_000)).toBe("1.3M")
    expect(formatStatusLineUsd(0)).toBe("$0")
    expect(formatStatusLineUsd(0.0042)).toBe("$0.0042")
    expect(formatStatusLineUsd(0.687)).toBe("$0.687")
    expect(formatStatusLineUsd(15)).toBe("$15")
    expect(formatStatusLineUsd(12.5)).toBe("$12.50")
    expect(formatStatusLineUsd(123.45)).toBe("$123")
  })
})

describe("statusLine usage rendering", () => {
  const usage = normalizeStatusLineUsage({
    limits: limitsFixture,
    session: sessionFixture,
    context: contextFixture,
  })

  test("builds ordered usage segments", () => {
    const segments = statusLineUsageSegments(usage)
    expect(segments.map((segment) => segment.id)).toEqual([
      "go.rolling",
      "go.weekly",
      "go.monthly",
      "budget.rule_astra",
      "budget.rule_team",
      "session.cost",
      "session.tokens",
      "context",
      "url",
    ])
    expect(segments[0]).toEqual({ id: "go.rolling", kind: "go", text: "Go 5h 42%", percent: 42, level: "ok" })
    expect(segments[1]).toMatchObject({ text: "Go wk 85%", level: "high" })
    expect(segments[2]).toMatchObject({ text: "Go mo 100% limited", level: "limited" })
    expect(segments[3]).toMatchObject({ text: "Budget $15/$20 75%", level: "ok" })
    expect(segments[4]).toMatchObject({ text: "Budget $487.50/$500 97.5%", level: "high" })
    expect(segments[5]).toEqual({ id: "session.cost", kind: "session", text: "$0.687" })
    expect(segments[6]).toEqual({ id: "session.tokens", kind: "session", text: "70.3k tok" })
    expect(segments[7]).toEqual({ id: "context", kind: "context", text: "ctx 36%", percent: 36, level: "ok" })
    expect(segments[8]).toEqual({
      id: "url",
      kind: "url",
      text: "https://opencode.ai/console/wrk_panda/go",
      url: "https://opencode.ai/console/wrk_panda/go",
    })
    expect(statusLineUsageSegments(usage, { includeUrl: false })).toHaveLength(8)
  })

  test("renders plain and ANSI status lines that strip to the same text", () => {
    const plain = renderStatusLineUsage(usage)
    expect(plain).toBe(
      "Go 5h 42% · Go wk 85% · Go mo 100% limited · Budget $15/$20 75% · Budget $487.50/$500 97.5% · $0.687 · 70.3k tok · ctx 36% · https://opencode.ai/console/wrk_panda/go",
    )
    const ansi = renderStatusLineUsage(usage, { ansi: true })
    expect(ansi).toContain("\x1b[32mGo 5h 42%\x1b[0m")
    expect(ansi).toContain("\x1b[33mGo wk 85%\x1b[0m")
    expect(ansi).toContain("\x1b[31mGo mo 100% limited\x1b[0m")
    expect(ansi).toContain("\x1b[34;4mhttps://opencode.ai/console/wrk_panda/go\x1b[0m")
    expect(stripTerminalCodes(ansi)).toBe(plain)
    expect(renderStatusLineUsage(usage, { includeUrl: false })).toBe(plain.split(" · https://")[0] ?? "")
  })

  test("renders signed-out usage without Go meters", () => {
    const signedOut = normalizeStatusLineUsage({ limits: null, session: sessionFixture, contextLimit: 200000 })
    expect(renderStatusLineUsage(signedOut)).toBe(
      "$0.687 · 70.3k tok · ctx 35.2% · https://opencode.ai/console",
    )
  })
})

describe("Claude Code statusLine stdin payload", () => {
  const usage = normalizeStatusLineUsage({
    limits: limitsFixture,
    session: sessionFixture,
    context: contextFixture,
  })

  test("builds the JSON payload a statusLine command receives on stdin", () => {
    const input = createClaudeStatusLineInput(usage, {
      sessionID: "ses_panda",
      transcriptPath: "/tmp/transcript.jsonl",
      cwd: "/work/project",
      model: { id: "claude-sonnet-5", displayName: "Sonnet 5" },
      version: "2.1.287",
      durationMs: 45000,
      apiDurationMs: 2300,
      linesAdded: 156,
      linesRemoved: 23,
    })
    expect(input).toEqual({
      hook_event_name: "Status",
      session_id: "ses_panda",
      transcript_path: "/tmp/transcript.jsonl",
      cwd: "/work/project",
      model: { id: "claude-sonnet-5", display_name: "Sonnet 5" },
      workspace: { current_dir: "/work/project", project_dir: "/work/project" },
      version: "2.1.287",
      output_style: { name: "default" },
      cost: {
        total_cost_usd: 0.687,
        total_duration_ms: 45000,
        total_api_duration_ms: 2300,
        total_lines_added: 156,
        total_lines_removed: 23,
      },
      context: {
        total_input_tokens: 72000,
        total_output_tokens: 4300,
        context_window_size: 200000,
        used_percentage: 36,
        remaining_percentage: 64,
      },
      exceeds_200k_tokens: false,
      opencode: {
        signedIn: true,
        dashboardUrl: "https://dev.opencode.ai/console/wrk_panda/activity/overview",
        goUrl: "https://opencode.ai/console/wrk_panda/go",
      },
    })
    expect(JSON.parse(renderClaudeStatusLineInput(usage, { cwd: "/work/project" }))).toMatchObject({
      hook_event_name: "Status",
      cwd: "/work/project",
      opencode: { goUrl: "https://opencode.ai/console/wrk_panda/go" },
    })
  })

  test("sets exceeds_200k_tokens and omits context when no gauge exists", () => {
    const large = normalizeStatusLineUsage({
      limits: limitsFixture,
      session: sessionFixture,
      context: { window: { measured: 250000, limit: 200000 } },
    })
    const largeInput = createClaudeStatusLineInput(large)
    expect(largeInput.exceeds_200k_tokens).toBe(true)
    expect(largeInput.context).toMatchObject({
      total_input_tokens: 250000,
      context_window_size: 200000,
      used_percentage: 100,
      remaining_percentage: 0,
    })
    const noContext = createClaudeStatusLineInput(normalizeStatusLineUsage({ session: sessionFixture }))
    expect(noContext.context).toBeUndefined()
    expect(noContext.exceeds_200k_tokens).toBe(false)
    expect(noContext.model).toEqual({ id: "", display_name: "" })
    expect(noContext.opencode.signedIn).toBe(false)
  })
})
