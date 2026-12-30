import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import {
  createClaudeModRuntime,
  createClaudeRuntimeHost,
  defaultUserConfig,
  loadClaudeFunctionMod,
  loadClaudeRuntimeSnapshot,
  readClaudeCodeInstalledPlugins,
} from "../src/index"

// These tests exercise the real Claude Code mods installed under ~/.claude on this machine. They are
// read-only (plugin modules load through Bun; classic command hooks are not executed) and document
// which mods are loaded vs runnable. When no installed mods exist, a placeholder test passes.

const configDir = path.join(homedir(), ".claude")
const installed = existsSync(path.join(configDir, "plugins", "installed_plugins.json"))
  ? readClaudeCodeInstalledPlugins(configDir).filter((record) => record.exists)
  : []
const hasRealMods = installed.length > 0
const realTest = hasRealMods ? test : test.skip

const FUNCTION_MODS: Readonly<Record<string, { readonly commands: readonly string[]; readonly tools: readonly string[]; readonly abovePrompt: boolean }>> = {
  "savvy-progress": {
    commands: ["agents-info"],
    tools: ["progress", "step"],
    abovePrompt: true,
  },
  "cache-tax": {
    commands: ["keepwarm", "cache-tax"],
    tools: [],
    abovePrompt: true,
  },
  filetree: {
    commands: ["filetree"],
    tools: [],
    abovePrompt: false,
  },
  skins: {
    commands: ["skin"],
    tools: ["design"],
    abovePrompt: true,
  },
}

function makeRuntime(plugin: Awaited<ReturnType<typeof loadClaudeRuntimeSnapshot>>["plugins"][number]) {
  const moduleRef = plugin.modules[0]
  if (!moduleRef) throw new Error(`${plugin.name} has no function-hook module`)
  return loadClaudeFunctionMod(plugin, moduleRef, { userConfig: defaultUserConfig(plugin.userConfig) }).then((mod) =>
    createClaudeModRuntime(mod, {
      engineOptions: {
        manualTimers: true,
        now: 1_000_000,
        cwd: process.cwd(),
        sessionID: "S1",
        model: "claude-sonnet-5",
        contextTokens: 120_000,
        contextWindow: 200_000,
        env: { LANG: "en_US.UTF-8", NO_COLOR: "1", HOME: homedir() },
      },
    }),
  )
}

describe("installed Claude Code mods (real machine)", () => {
  realTest("discovers installed plugins and parses classic hooks + function-hook modules", () => {
    const snapshot = loadClaudeRuntimeSnapshot({ configDir, includeSettingsStatusLine: true })
    const names = snapshot.plugins.map((plugin) => plugin.name)
    for (const record of installed) {
      const base = record.name
      expect(names.some((name) => name === base || name.startsWith(`${base}@`))).toBe(true)
    }
    const byName = new Map(snapshot.plugins.map((plugin) => [plugin.name, plugin]))

    const adhd = byName.get("i-have-adhd")
    expect(adhd).toBeDefined()
    expect(adhd?.hookKind).toBe("classic")
    const sessionStart = adhd?.hooks.events.SessionStart?.[0]
    expect(sessionStart?.matcher).toBe("startup|resume|clear|compact")
    expect(sessionStart?.hooks[0]).toMatchObject({ type: "command" })
    if (sessionStart?.hooks[0]?.type === "command") {
      expect(sessionStart.hooks[0].command).toContain("always-on.mjs")
      expect(sessionStart.hooks[0].statusMessage).toBe("Checking i-have-adhd always-on flag...")
    }

    for (const name of Object.keys(FUNCTION_MODS)) {
      const plugin = byName.get(name)
      expect(plugin).toBeDefined()
      expect(plugin?.hookKind).toBe("function-modules")
      expect(plugin?.hooks.modules[0]).toBe(name === "cache-tax" ? "./register.ts" : "./register.tsx")
      expect(plugin?.modules[0]?.exists).toBe(true)
      expect(plugin?.commands).toEqual([])
      expect(plugin?.userConfig).toBeDefined()
    }
  })

  realTest("loads and registers every function-hook mod and maps its UI expectations", async () => {
    const snapshot = loadClaudeRuntimeSnapshot({ configDir })
    const loaded = new Map<string, Awaited<ReturnType<typeof loadClaudeFunctionMod>>>()
    for (const plugin of snapshot.plugins) {
      if (plugin.hookKind !== "function-modules") continue
      const mod = await loadClaudeFunctionMod(plugin, plugin.modules[0]!, {
        userConfig: defaultUserConfig(plugin.userConfig),
      })
      loaded.set(plugin.name, mod)
      expect(mod.status).toBe("registered")
      expect(mod.error).toBeUndefined()
      expect(mod.registrations.length).toBeGreaterThan(5)
      expect(mod.uiExpectations.some((expectation) => expectation.event === "ui.render")).toBe(true)
    }
    expect([...loaded.keys()].sort()).toEqual(["cache-tax", "filetree", "savvy-progress", "skins"])

    // Documented UI expectations per mod.
    const savvy = loaded.get("savvy-progress")!
    expect(savvy.uiExpectations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "ui.render", component: "AbovePrompt", region: "above-prompt" }),
        expect.objectContaining({ event: "ui.render", component: "Pane", requestId: "savvy-agents", region: "pane" }),
      ]),
    )
    const exactSizes = Object.fromEntries([...loaded.entries()].map(([name, mod]) => [name, mod.uiExpectations.length]))
    expect(exactSizes).toEqual({ "savvy-progress": 2, "cache-tax": 1, filetree: 4, skins: 15 })

    const cacheTax = loaded.get("cache-tax")!
    expect(cacheTax.registrations.map((registration) => registration.event)).toEqual([
      "config.set",
      "ui.render",
      "session.start",
      "session.end",
      "classic.SessionStart",
      "command.run",
      "command.run",
      "prompt.submit",
      "turn.step",
      "turn.complete",
      "session.compact",
    ])
    const filetree = loaded.get("filetree")!
    expect(filetree.registrations.some((registration) => registration.event === "ui.render" && (registration.matcher?.requestId as string) === "filetree")).toBe(true)
    const skins = loaded.get("skins")!
    expect(skins.registrations.some((registration) => registration.event === "classic.SessionStart")).toBe(true)
    expect(skins.uiExpectations.some((expectation) => expectation.component === "AbovePrompt")).toBe(true)
  })

  realTest("runs session.start/commands/UI for every function-hook mod through the facade", async () => {
    const snapshot = loadClaudeRuntimeSnapshot({ configDir })
    const results: Record<string, { commands: string[]; tools: string[]; errors: number }> = {}
    for (const plugin of snapshot.plugins) {
      const expected = FUNCTION_MODS[plugin.name]
      if (!expected) continue
      const runtime = await makeRuntime(plugin)
      const started = await runtime.dispatch("session.start", {
        source: "startup",
        cwd: process.cwd(),
        surface: "terminal",
        isInteractive: true,
      })
      expect(started).toMatchObject({ cwd: process.cwd() })
      expect([...runtime.engine.commands.keys()].sort()).toEqual([...expected.commands].sort())
      expect([...runtime.engine.tools.keys()].sort()).toEqual([...expected.tools].sort())
      expect(runtime.errors).toEqual([])

      // UI render handlers execute without throwing: AbovePrompt mods draw something, others return the engine placeholder.
      const above = await runtime.renderUi("AbovePrompt", { bodyColumns: 100 }, { surface: "terminal" })
      if (expected.abovePrompt) expect(above).toBeDefined()
      else expect(above).toEqual({ type: "engine", props: {} })

      results[plugin.name] = {
        commands: [...runtime.engine.commands.keys()],
        tools: [...runtime.engine.tools.keys()],
        errors: runtime.errors.length,
      }
    }
    expect(results["savvy-progress"]).toEqual({ commands: ["agents-info"], tools: ["progress", "step"], errors: 0 })
    expect(results["cache-tax"]).toEqual({ commands: ["keepwarm", "cache-tax"], tools: [], errors: 0 })
    expect(results.filetree).toEqual({ commands: ["filetree"], tools: [], errors: 0 })
    expect(results.skins).toEqual({ commands: ["skin"], tools: ["design"], errors: 0 })
  })

  realTest("runs real mod workflows: cache-tax commands, savvy progress tool, filetree and skins commands", async () => {
    const snapshot = loadClaudeRuntimeSnapshot({ configDir })
    const byName = new Map(snapshot.plugins.map((plugin) => [plugin.name, plugin]))

    // cache-tax: session seating, /keepwarm, /cache-tax card, prompt guard, turn.complete.
    const cacheTax = await makeRuntime(byName.get("cache-tax")!)
    const presentation = { isFullscreen: false, columns: 80 }
    const origin = { kind: "composer" }
    await cacheTax.dispatch("session.start", {
      source: "startup",
      cwd: process.cwd(),
      surface: "terminal",
      isInteractive: true,
    })
    const card = (await cacheTax.dispatch("command.run", { command: "cache-tax", args: "", origin, presentation })) as { text: string }
    expect(card.text).toContain("context     120,000 tokens")
    expect(card.text).toContain("session     0 cold writes paid")
    const armed = (await cacheTax.dispatch("command.run", { command: "keepwarm", args: "3h", origin, presentation })) as { text: string }
    expect(armed.text).toContain("keepwarm on for 3h00m")
    // Status text is written for non-band surfaces and the AbovePrompt band draws for terminal surfaces.
    expect(cacheTax.engine.statusHistory.length).toBeGreaterThan(0)
    const band = await cacheTax.renderUi("AbovePrompt", { bodyColumns: 80 }, { surface: "terminal" })
    expect(band).toMatchObject({ type: "Box" })
    const prompt = (await cacheTax.dispatch("prompt.submit", { text: "hello", wait: false, origin })) as { text?: string; drop?: string }
    expect(prompt.drop).toBeUndefined()
    const complete = (await cacheTax.dispatch("turn.complete", {
      answer: "ok",
      durationMs: 1000,
      isAborted: false,
      turnId: "t1",
      reason: "answer",
      usage: {
        input_tokens: 2000,
        output_tokens: 200,
        cache_read_input_tokens: 100_000,
        cache_creation_input_tokens: 500,
        model: "claude-sonnet-5",
      },
    })) as { text: string }
    expect(complete.text).toBe("ok")
    expect(cacheTax.errors).toEqual([])
    // The model ping timer is armed through clock.after; advancing the manual clock records a fork attempt
    // (model.fork is a safe null stub, so the window stops with a status instead of crashing).
    await cacheTax.engine.clock.advance(50 * 60 * 1000)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(cacheTax.engine.logs.some((entry) => entry.surface === "model" && entry.name === "fork")).toBe(true)
    expect(cacheTax.errors).toEqual([])

    // savvy-progress: progress/step tool calls, agents panel command, ui.render terminal + desktop.
    const savvy = await makeRuntime(byName.get("savvy-progress")!)
    await savvy.dispatch("session.start", { source: "startup", cwd: process.cwd(), surface: "terminal", isInteractive: true })
    const reported = await savvy.dispatch("tool.call", {
      tool: "mcp__savvy-progress__progress",
      title: "Ship the feature",
      total: 2,
      done: 1,
      phase: "delegate",
      tasks: [
        { title: "Write parser", tier: "careful" },
        { title: "Wire CLI", tier: "light", after: [1] },
      ],
    })
    expect(reported).toEqual({ result: "ok: Tasks 1/2" })
    const denied = await savvy.dispatch("tool.call", {
      tool: "mcp__savvy-progress__progress",
      title: "from worker",
      agentId: "agent-1",
    })
    expect(denied).toEqual({ result: "ignored: only the main session reports the flow" })
    // Reporting a plan opens the agents pane; /agents-info toggles it, `/agents-info open` brings it forward.
    expect([...savvy.engine.panes.keys()]).toEqual(["savvy-agents"])
    const toggled = (await savvy.dispatch("command.run", { command: "agents-info", args: "", origin, presentation })) as { text: string }
    expect(toggled.text).toBe("Agents panel closed.")
    expect([...savvy.engine.panes.keys()]).toEqual([])
    const opened = (await savvy.dispatch("command.run", { command: "agents-info", args: "open", origin, presentation })) as { text: string }
    expect(opened.text).toBe("Agents panel opened.")
    expect([...savvy.engine.panes.keys()]).toEqual(["savvy-agents"])
    const giveaway = await savvy.renderUi("AbovePrompt", { bodyColumns: 100 }, { surface: "terminal" })
    expect(giveaway).toBeDefined()
    expect(JSON.stringify(giveaway)).toContain("Ship the feature")
    const desktop = await savvy.renderUi("AbovePrompt", { bodyColumns: 100 }, { surface: "desktop" })
    expect(desktop).toBeDefined()
    expect(savvy.errors).toEqual([])

    // filetree: /filetree command and Pane render.
    const filetree = await makeRuntime(byName.get("filetree")!)
    await filetree.dispatch("session.start", { source: "startup", cwd: process.cwd(), surface: "terminal", isInteractive: true })
    const treeCommand = (await filetree.dispatch("command.run", {
      command: "filetree",
      args: "",
      origin,
      presentation: { isFullscreen: true, columns: 140 },
    })) as { text: string }
    expect(treeCommand.text).toContain("File tree on")
    const pane = await filetree.renderUi("Pane", { bodyColumns: 90 }, { surface: "terminal", requestId: "filetree" })
    expect(pane).toBeDefined()
    expect(filetree.errors).toEqual([])

    // skins: /skin list command and AbovePrompt render.
    const skins = await makeRuntime(byName.get("skins")!)
    await skins.dispatch("session.start", { source: "startup", cwd: process.cwd(), surface: "terminal", isInteractive: true })
    const list = (await skins.dispatch("command.run", { command: "skin", args: "list", origin, presentation })) as { text: string }
    expect(list.text).toContain("Skins · now: noir")
    const skinsBand = await skins.renderUi("AbovePrompt", { bodyColumns: 100 }, { surface: "terminal" })
    expect(skinsBand).toBeDefined()
    expect(skins.errors).toEqual([])
  })

  realTest("host loads all real plugins, keeps classic hooks parse-only, and renders statusLine usage", async () => {
    const host = await createClaudeRuntimeHost(
      loadClaudeRuntimeSnapshot({ configDir }).plugins,
      {
        runClassicHooks: false,
        engineOptions: { manualTimers: true, now: 1_000_000, sessionID: "S_host", cwd: process.cwd() },
      },
    )
    expect(host.mods.filter((mod) => mod.status === "registered").length).toBe(4)
    expect(host.warnings).toEqual([])
    // SessionStart reaches all four mods (cache-tax, filetree, savvy-progress, skins) without classic hooks running.
    const result = await host.handleClaudeEvent("SessionStart", { source: "startup" }, { sessionID: "S_host" })
    expect(result.classic).toEqual([])
    expect(result.mods.length).toBe(4)
    expect(result.mods.every((mod) => mod.errors.length === 0)).toBe(true)
    expect(result.outcome.effect).toBe("continue")
    // i-have-adhd's classic SessionStart hook is defined but not executed when runClassicHooks is false.
    const adhd = host.plugins.find((plugin) => plugin.name === "i-have-adhd")
    expect(adhd?.hooks.events.SessionStart?.length).toBe(1)

    const usage = host.statusLineUsage({
      limits: {
        workspace: { id: "wrk_real" },
        go: {
          rolling: { percent: 10, limited: false, resetsAt: 1_792_861_200_000 },
          weekly: { percent: 20, limited: false, resetsAt: 1_792_861_200_000 },
          monthly: { percent: 30, limited: false, resetsAt: 1_795_539_600_000 },
        },
        budgets: [],
      },
      session: { tokens: { input: 1000, output: 500 } },
      contextLimit: 10000,
    })
    expect(usage.goUrl).toBe("https://opencode.ai/console/wrk_real/go")
    expect(host.renderStatusLine({ session: { tokens: { input: 1000, output: 500 } } })).toContain("https://opencode.ai/console")
  })
})

if (!hasRealMods) {
  test("installed Claude Code mods (skipped: no ~/.claude/plugins/installed_plugins.json on this machine)", () => {
    expect(hasRealMods).toBe(false)
  })
}
