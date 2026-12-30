import { describe, expect, test } from "bun:test"
import {
  DEFAULT_CONSOLE_BASE,
  dashboardUrlFromLimits,
  dashboardUrlFromWorkspace,
  goDashboardUrl,
  normalizeConsoleBase,
  usageDashboardUrl,
} from "../src"
import limitsFixture from "./fixtures/usage-limits.json"

describe("panda usage dashboard URLs", () => {
  test("normalizes Console base URLs", () => {
    expect(normalizeConsoleBase()).toBe(DEFAULT_CONSOLE_BASE)
    expect(normalizeConsoleBase("")).toBe(DEFAULT_CONSOLE_BASE)
    expect(normalizeConsoleBase("https://dev.opencode.ai/console/")).toBe("https://dev.opencode.ai/console")
    expect(normalizeConsoleBase("https://console.opencode.ai/")).toBe(DEFAULT_CONSOLE_BASE)
    expect(normalizeConsoleBase("https://console.opencode.ai/wrk_1")).toBe("https://opencode.ai/console/wrk_1")
    expect(normalizeConsoleBase("http://localhost:3000/")).toBe("http://localhost:3000")
    expect(normalizeConsoleBase("https://dev.opencode.ai/console?x=1#top")).toBe("https://dev.opencode.ai/console")
    expect(normalizeConsoleBase("not a url")).toBe(DEFAULT_CONSOLE_BASE)
    expect(normalizeConsoleBase("javascript:alert(1)")).toBe(DEFAULT_CONSOLE_BASE)
  })

  test("builds workspace overview and Go links", () => {
    expect(usageDashboardUrl("wrk_anomaly")).toBe("https://opencode.ai/console/wrk_anomaly/activity/overview")
    expect(goDashboardUrl("wrk_anomaly")).toBe("https://opencode.ai/console/wrk_anomaly/go")
    expect(usageDashboardUrl("wrk anomaly", { baseUrl: "https://dev.opencode.ai/console/" })).toBe(
      "https://dev.opencode.ai/console/wrk%20anomaly/activity/overview",
    )
    expect(usageDashboardUrl()).toBe(DEFAULT_CONSOLE_BASE)
    expect(goDashboardUrl("  ")).toBe(DEFAULT_CONSOLE_BASE)
  })

  test("prefers a workspace's explicit usageURL and falls back to its id", () => {
    expect(dashboardUrlFromWorkspace(limitsFixture.workspace)).toBe(
      "https://dev.opencode.ai/console/wrk_anomaly/activity/overview",
    )
    expect(dashboardUrlFromWorkspace({ id: "wrk_1", usageURL: "javascript:alert(1)" })).toBe(
      "https://opencode.ai/console/wrk_1/activity/overview",
    )
    expect(dashboardUrlFromWorkspace({ id: "wrk_1", usageURL: "/relative" }, { baseUrl: "https://console.test" })).toBe(
      "https://console.test/wrk_1/activity/overview",
    )
    expect(dashboardUrlFromWorkspace({ usageURL: "http://localhost:4000/usage" })).toBe(
      "http://localhost:4000/usage",
    )
    expect(dashboardUrlFromWorkspace(null)).toBe(DEFAULT_CONSOLE_BASE)
    expect(dashboardUrlFromWorkspace({})).toBe(DEFAULT_CONSOLE_BASE)
  })

  test("resolves dashboard URLs from limits payloads and envelopes", () => {
    expect(dashboardUrlFromLimits(limitsFixture)).toBe(
      "https://dev.opencode.ai/console/wrk_anomaly/activity/overview",
    )
    expect(dashboardUrlFromLimits({ data: limitsFixture })).toBe(
      "https://dev.opencode.ai/console/wrk_anomaly/activity/overview",
    )
    expect(
      dashboardUrlFromLimits(
        { data: { workspace: { id: "wrk_2" }, budgets: [] } },
        { baseUrl: "https://console.test" },
      ),
    ).toBe("https://console.test/wrk_2/activity/overview")
    expect(dashboardUrlFromLimits({ data: null })).toBe(DEFAULT_CONSOLE_BASE)
  })
})
