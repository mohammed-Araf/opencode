import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  createFacadeEngine,
  createUiElementTable,
  atom,
  h,
  lastFacadeStatus,
  memberOf,
  read,
  setFacadeSession,
  update,
} from "../src/facade"
import { loadClaudePlugin } from "../src/loader"
import {
  createClaudeModRuntime,
  defaultFunctionHookResult,
  extractUiExpectations,
  loadClaudeFunctionMod,
  matchesFunctionHookMatcher,
  modUiRegionForComponent,
} from "../src/modules"

const MODULE_SOURCE = `
import { atom, memberOf, read, update, h } from "claude-code"

const count = atom({ plugin: "fixture", key: "count" }, 0)
const scoped = memberOf(count, { requestId: "scoped" })

export const register = (on, options) => {
  on("session.start", async ($, e, next) => {
    const started = await next(e)
    await update($, count, (n) => n + 1)
    await update($, scoped, (n) => n + 10)
    $.ui.log("started:" + options.mode)
    return { ...started, counted: await read($, count), scoped: await read($, scoped), ticket: options.ticket }
  })
  on("classic.SessionStart", async ($, e) => ({ classic: e.source ?? "none" }))
  on("tool.call", { tool: /^Write$/ }, async ($, e, next) => {
    const result = await next({ ...e, rewritten: true })
    return { ...result, seenTool: e.tool, sawRewrite: result.terminalSawRewrite === true }
  })
  on("tool.call", { tool: ["Read", "Grep"] }, async ($, e) => ({ deny: "read-only " + e.tool }))
  on("tool.call", { tool: "Dangerous" }, async ($, e, next) => {
    try {
      await next(e)
    } catch {
      // handler errors on downstream must not mask this deny
    }
    return { deny: "dangerous tool" }
  })
  on("prompt.submit", async ($, e, next) => {
    if (String(e.text).includes("secret")) return { drop: "secret blocked" }
    return next({ ...e, text: e.text + " [seen]" })
  })
  on("command.run", { command: "hello" }, async ($, e) => {
    await $.command.register({ name: "extra", description: "Extra command" })
    const ui = $.ui.resolve({ surface: "terminal", component: "AbovePrompt" })
    const tree = h("Box", null, h("Text", { color: "red" }, "hi"))
    return { text: "hello " + (e.args ?? "") + ":" + tree.props.children.props.children + ":" + ("Svg" in ui) }
  })
  on("turn.step", async function* ($, e, next) {
    const result = yield* next(e)
    return { ...result, advanced: true }
  })
  on("turn.complete", async ($, e, next) => {
    const result = await next(e)
    return { ...result, completed: true }
  })
  on("ui.render", { component: "AbovePrompt" }, async ($, e) => {
    const ui = $.ui.resolve(e)
    return ui.Text({ children: ["status:" + e.props.bodyColumns] })
  })
  on("boom", async () => {
    throw new Error("handler exploded")
  })
  on("echo.identity", async ($, e) => ({ sum: e.a + e.b }))
}
`

function makeFixturePlugin(mode: "registered" | "missing-register" | "throws" = "registered") {
  const root = mkdtempSync(path.join(tmpdir(), "claude-mod-"))
  const pluginDir = path.join(root, "plugin")
  const hooksDir = path.join(pluginDir, "hooks")
  mkdirSync(hooksDir, { recursive: true })
  mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true })
  writeFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "fixture-mod", version: "0.1.0" }))
  writeFileSync(path.join(hooksDir, "hooks.json"), JSON.stringify({ modules: ["./register.tsx"] }))
  const source =
    mode === "missing-register"
      ? "export const somethingElse = 1\n"
      : mode === "throws"
        ? "export const register = () => { throw new Error('register exploded') }\n"
        : MODULE_SOURCE
  writeFileSync(path.join(hooksDir, "register.tsx"), source)
  return { root, pluginDir, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

describe("claude-code facade atoms and JSX", () => {
  test("atom, memberOf, read and update share state with $.state", async () => {
    const engine = createFacadeEngine({ plugin: "fixture", manualTimers: true, now: 10 })
    const count = atom({ plugin: "fixture", key: "count" }, 0)
    expect(await read(engine, count)).toBe(0)
    expect(await update(engine, count, 2)).toBe(2)
    expect(await update(engine, count, (previous) => previous + 3)).toBe(5)
    expect(await read(engine, count)).toBe(5)

    const scoped = memberOf(count, { requestId: "r1" })
    expect(await read(engine, scoped)).toBe(0)
    await update(engine, scoped, 11)
    expect(await read(engine, scoped)).toBe(11)
    expect(await read(engine, count)).toBe(5)

    // Plain meta objects and $.state address the same map.
    const meta = { plugin: "fixture", key: "plain" } as const
    await update(engine, meta, () => ["a"])
    expect(await engine.state.get(meta)).toEqual({ value: ["a"] })
    await engine.state.set(meta, ["b"])
    expect(await read(engine, meta)).toEqual(["b"])
    await engine.state.set("string-key", { ok: true })
    expect(await engine.state.get("string-key")).toEqual({ value: { ok: true } })
  })

  test("h builds element trees, calls builder components and flattens fragments", () => {
    const Box = (props: Readonly<Record<string, unknown>> = {}) => ({ type: "Box", props: { ...props } })
    const Text = (props: Readonly<Record<string, unknown>> = {}) => ({ type: "Text", props: { ...props } })
    expect(h(Box, { gap: 1 }, h(Text, null, "hi"), h(Text, null, "there"))).toEqual({
      type: "Box",
      props: {
        gap: 1,
        children: [
          { type: "Text", props: { children: "hi" } },
          { type: "Text", props: { children: "there" } },
        ],
      },
    })
    expect(h("Box", { a: 1 })).toEqual({ type: "Box", props: { a: 1 } })
  })
})

describe("facade engine", () => {
  test("manual clock supports now, after, every, sleep, advance and cancel", async () => {
    const engine = createFacadeEngine({ manualTimers: true, now: 1000 })
    expect(await engine.clock.now()).toBe(1000)
    const fired: string[] = []
    engine.clock.after(100, () => fired.push("after"))
    const every = engine.clock.every(50, () => fired.push("every"))
    let slept = false
    const sleeping = engine.clock.sleep(30).then(() => {
      slept = true
    })
    await engine.clock.advance(160)
    expect(fired).toEqual(["every", "after", "every", "every"])
    expect(slept).toBe(true)
    await sleeping
    expect(await engine.clock.now()).toBe(1160)
    every.cancel()
    await engine.clock.advance(200)
    expect(fired).toHaveLength(4)
    expect(await engine.clock.now()).toBe(1360)
  })

  test("real-timer mode evaluates a dynamic clock on each call", async () => {
    const ticks = [100, 200]
    const engine = createFacadeEngine({ startedAt: 0, now: () => ticks.shift() ?? 300 })
    expect(await engine.clock.now()).toBe(100)
    expect(await engine.clock.now()).toBe(200)
    await engine.clock.advance(1)
  })

  test("exposes store, env, config, settings, session and session mutation", async () => {
    const engine = createFacadeEngine({
      manualTimers: true,
      now: 500,
      pluginRoot: "/plugin",
      cwd: "/work",
      sessionID: "ses_1",
      model: "claude-sonnet-5",
      contextTokens: 1000,
      contextWindow: 200000,
      theme: "light",
      env: { FOO: "bar" },
      settings: { language: "en" },
    })
    await engine.store.set("k", { a: 1 })
    expect(await engine.store.get("k")).toEqual({ a: 1 })
    expect(await engine.store.keys()).toEqual(["k"])
    await engine.store.delete("k")
    expect(await engine.store.get("k")).toBeUndefined()
    expect(await engine.env.get("FOO")).toBe("bar")
    expect(await engine.env.get("MISSING_ENV_VALUE")).toBeUndefined()
    expect(await engine.config.list()).toEqual([
      {
        key: "theme",
        label: "Theme",
        kind: "choice",
        value: "light",
        provider: { plugin: "engine", tier: "core" },
        isLocked: false,
      },
    ])
    expect(await engine.settings.read()).toEqual({ language: "en" })
    expect(engine.plugin.root).toBe("/plugin")
    expect(await engine.session.id()).toBe("ses_1")
    expect(await engine.session.cwd()).toBe("/work")
    expect(await engine.session.model()).toBe("claude-sonnet-5")
    expect(await engine.session.usage()).toEqual({
      startedAt: 500,
      context: { window: 200000, tokens: 1000 },
      rateLimits: [],
    })
    expect(await engine.session.surfaces()).toEqual(["terminal"])
    setFacadeSession(engine, { id: "ses_2", contextTokens: 2000, surface: "desktop" })
    expect(await engine.session.id()).toBe("ses_2")
    expect(await engine.session.surfaces()).toEqual(["desktop"])
    expect((await engine.session.usage()).context.tokens).toBe(2000)
  })

  test("resolves UI element tables per surface and records UI interactions", async () => {
    const engine = createFacadeEngine({ manualTimers: true, now: 1 })
    const terminal = createUiElementTable("terminal")
    expect("Svg" in terminal).toBe(false)
    expect(terminal.Image({ source: "png" })).toEqual({ type: "Image", props: { source: "png" } })
    expect(terminal.Box({ flexDirection: "column" })).toEqual({ type: "Box", props: { flexDirection: "column" } })
    expect("Custom" in terminal).toBe(false)
    expect(typeof terminal.Custom).toBe("function")

    const desktop = engine.ui.resolve({ surface: "desktop", component: "Pane" })
    expect("Svg" in desktop).toBe(true)
    expect(engine.resolvedUIs).toEqual([{ surface: "desktop", component: "Pane" }])

    await engine.ui.log("message", { to: "debug" })
    await engine.ui.status("keepwarm 6h00m left")
    await engine.ui.status(undefined)
    expect(lastFacadeStatus(engine)).toBeUndefined()
    await engine.ui.invalidate("ui.render")
    await engine.ui.toast("toast!")
    expect(await engine.ui.copy({ text: "x" })).toEqual({ isCopied: false })
    expect(await engine.ui.open({ id: "pane-1", title: "Pane" })).toEqual({ value: { isPlaced: true } })
    expect(await engine.ui.panes()).toEqual([{ id: "pane-1", title: "Pane", isShown: true }])
    expect(await engine.ui.close({ id: "pane-1" })).toEqual({ value: undefined })
    expect(await engine.ui.panes()).toEqual([])
    await engine.ui.focus({ component: "Pane" })
    await engine.ui.scroll({ offset: 3 })
    await engine.ui.message({ text: "hi" })
    await engine.ui.blit({})
    expect(engine.logs.map((entry) => `${entry.surface}.${entry.name}`)).toEqual([
      "ui.log",
      "ui.status",
      "ui.status",
      "ui.invalidate",
      "ui.toast",
      "ui.copy",
      "ui.open",
      "ui.close",
      "ui.focus",
      "ui.scroll",
      "ui.message",
      "ui.blit",
    ])
  })

  test("registers tools and commands, delegates command.run, and logs stubs for other surfaces", async () => {
    const engine = createFacadeEngine({ manualTimers: true, now: 1 })
    expect(await engine.tool.register({ name: "progress", description: "Report progress", inputSchema: { type: "object" } })).toEqual({
      value: { name: "progress" },
    })
    expect((await engine.tool.list()).map((tool) => tool.name)).toEqual(["progress"])
    expect(
      await engine.command.register({ name: "keepwarm", description: "Keep warm", argumentHint: "[6h | off]", immediate: true }),
    ).toEqual({ value: { command: "keepwarm", name: "keepwarm" } })
    expect(await engine.command.list()).toEqual([
      { name: "keepwarm", description: "Keep warm", argumentHint: "[6h | off]", source: "plugin" },
    ])
    engine.onCommandRun = async (input) => ({ text: `ran ${JSON.stringify(input)}` })
    expect(await engine.command.run({ command: "keepwarm", args: "90m" })).toEqual({
      text: 'ran {"command":"keepwarm","args":"90m"}',
    })
    expect(await engine.model.fork({ prompt: "warm" })).toBeNull()
    expect(await engine.process.run(["git", "status"])).toMatchObject({ exitCode: 127, stdout: "", timedOut: false })
    expect(await engine.process.spawn(["git"])).toBeNull()
    await expect(engine.http.fetch("https://example.test")).rejects.toThrow("http.fetch is not available")

    const space = engine as unknown as {
      agent: { run(name: string): Promise<unknown>; status: { get(): Promise<unknown> } }
    }
    expect(await space.agent.run("x")).toEqual({ value: undefined })
    expect(await space.agent.status.get()).toEqual({ value: undefined })
    const unknownLogs = engine.logs.filter((entry) => entry.surface === "unknown")
    expect(unknownLogs.map((entry) => entry.name)).toEqual(["agent.run", "agent.status.get"])
    expect(engine.logs.some((entry) => entry.surface === "model" && entry.name === "fork")).toBe(true)
  })

  test("reads, stats and lists real files through fs", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-fs-"))
    try {
      mkdirSync(path.join(root, "sub"))
      writeFileSync(path.join(root, "a.txt"), "hello")
      writeFileSync(path.join(root, "sub", "b.txt"), "world")
      const engine = createFacadeEngine({ manualTimers: true, now: 1 })
      expect(await engine.fs.read(path.join(root, "a.txt"))).toBe("hello")
      await expect(engine.fs.read(path.join(root, "missing.txt"))).rejects.toThrow()
      expect(await engine.fs.stat(path.join(root, "a.txt"))).toMatchObject({ kind: "file", isFile: true, size: 5 })
      expect(await engine.fs.stat(path.join(root, "sub"))).toMatchObject({ kind: "dir", isDirectory: true })
      const entries = await engine.fs.list(root)
      expect(entries.map((entry) => [entry.name, entry.kind])).toEqual([
        ["a.txt", "file"],
        ["sub", "dir"],
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("function-hook module loading and dispatch", () => {
  test("loads a register module, records subscriptions/UI expectations and calls register(on, options)", async () => {
    const fixture = makeFixturePlugin()
    try {
      const plugin = loadClaudePlugin(fixture.pluginDir)
      expect(plugin.hookKind).toBe("function-modules")
      const mod = await loadClaudeFunctionMod(plugin, plugin.modules[0]!, {
        userConfig: { mode: "custom", ticket: 7 },
      })
      expect(mod.status).toBe("registered")
      expect(mod.error).toBeUndefined()
      expect(mod.registrations.map((registration) => registration.event)).toEqual([
        "session.start",
        "classic.SessionStart",
        "tool.call",
        "tool.call",
        "tool.call",
        "prompt.submit",
        "command.run",
        "turn.step",
        "turn.complete",
        "ui.render",
        "boom",
        "echo.identity",
      ])
      expect(mod.uiExpectations).toEqual([
        {
          event: "ui.render",
          kind: "render",
          component: "AbovePrompt",
          region: "above-prompt",
          matcher: { component: "AbovePrompt" },
        },
      ])
      expect(modUiRegionForComponent("Pane")).toBe("pane")
      expect(modUiRegionForComponent("ToolResult")).toBe("transcript")
      expect(modUiRegionForComponent("Spinner")).toBe("footer")
      expect(modUiRegionForComponent("AskUserQuestion")).toBe("dialog")
      expect(modUiRegionForComponent("StatusBar")).toBe("statusline")
      expect(modUiRegionForComponent("SomethingElse")).toBe("other")
      expect(extractUiExpectations(mod.registrations)).toHaveLength(1)
    } finally {
      fixture.cleanup()
    }
  })

  test("reports missing, unsupported and failing register modules cleanly", async () => {
    const noRegister = makeFixturePlugin("missing-register")
    const throws = makeFixturePlugin("throws")
    try {
      const pluginA = loadClaudePlugin(noRegister.pluginDir)
      const modA = await loadClaudeFunctionMod(pluginA, pluginA.modules[0]!)
      expect(modA.status).toBe("no-register")
      expect(modA.error).toContain("neither register")
      const modMissing = await loadClaudeFunctionMod(pluginA, { raw: "./gone.tsx", resolved: "/gone.tsx", exists: false })
      expect(modMissing.status).toBe("missing")

      const pluginB = loadClaudePlugin(throws.pluginDir)
      const modB = await loadClaudeFunctionMod(pluginB, pluginB.modules[0]!)
      expect(modB.status).toBe("error")
      expect(modB.error).toContain("register exploded")
    } finally {
      noRegister.cleanup()
      throws.cleanup()
    }
  })

  test("dispatches matchers, next chains, generator handlers, commands and render events", async () => {
    const fixture = makeFixturePlugin()
    try {
      const plugin = loadClaudePlugin(fixture.pluginDir)
      const mod = await loadClaudeFunctionMod(plugin, plugin.modules[0]!, {
        userConfig: { mode: "custom", ticket: 7 },
      })
      const runtime = createClaudeModRuntime(mod, {
        engineOptions: { manualTimers: true, now: 1000, cwd: "/work", sessionID: "ses_1" },
      })
      const started = await runtime.dispatch("session.start", { source: "startup", cwd: "/work", surface: "terminal" })
      expect(started).toEqual({ cwd: "/work", counted: 1, scoped: 10, ticket: 7 })
      expect(runtime.engine.logs).toContainEqual({ surface: "ui", name: "log", args: ["started:custom", undefined] })
      // Atom state persists across dispatches.
      expect(await runtime.dispatch("session.start", {})).toMatchObject({ counted: 2, scoped: 20 })
      expect(await runtime.dispatch("classic.SessionStart", { source: "resume" })).toEqual({ classic: "resume" })

      // Regex matcher: the handler receives the original tool and can rewrite the payload passed to next.
      expect(
        await runtime.dispatch(
          "tool.call",
          { tool: "Write" },
          { terminal: (payload) => ({ terminalSawRewrite: payload.rewritten === true, isError: false }) },
        ),
      ).toEqual({
        terminalSawRewrite: true,
        isError: false,
        seenTool: "Write",
        sawRewrite: true,
      })
      // Array matcher and deny result.
      expect(await runtime.dispatch("tool.call", { tool: "Read" })).toEqual({ deny: "read-only Read" })
      expect(await runtime.dispatch("tool.call", { tool: "Bash" })).toEqual({ isError: false })
      // `next` inside a try/catch in a plain async handler still reaches the terminal fallback.
      expect(await runtime.dispatch("tool.call", { tool: "Dangerous" })).toEqual({ deny: "dangerous tool" })

      // Prompt chain: the handler blocks "secret", otherwise forwards the rewritten payload to the terminal.
      expect(await runtime.dispatch("prompt.submit", { text: "my secret" })).toEqual({ drop: "secret blocked" })
      expect(await runtime.dispatch("prompt.submit", { text: "hello" })).toEqual({ text: "hello [seen]" })

      // Command handler registers a command and resolves UI elements.
      expect(
        await runtime.dispatch("command.run", {
          command: "hello",
          args: "ada",
          origin: { kind: "composer" },
          presentation: { isFullscreen: false, columns: 80 },
        }),
      ).toEqual({ text: "hello ada:hi:false" })
      expect([...runtime.engine.commands.keys()]).toContain("extra")

      // Async generator handlers can `yield* next(e)` and see the downstream result.
      expect(await runtime.dispatch("turn.step", { turnId: "t1", index: 0 })).toMatchObject({
        turnId: "t1",
        index: 0,
        stopReason: "end_turn",
        advanced: true,
      })
      expect(await runtime.dispatch("turn.complete", { answer: "done" })).toEqual({ text: "done", completed: true })

      // ui.render through the runtime helper.
      expect(await runtime.renderUi("AbovePrompt", { bodyColumns: 120 }, { surface: "terminal" })).toEqual({
        type: "Text",
        props: { children: ["status:120"] },
      })
      // Once from the command handler's $.ui.resolve, once from the ui.render handler.
      expect(runtime.engine.resolvedUIs).toEqual([
        { surface: "terminal", component: "AbovePrompt" },
        { surface: "terminal", component: "AbovePrompt" },
      ])

      // A throwing handler is recorded, never thrown to the host.
      await expect(runtime.dispatch("echo.identity", { a: 2, b: 3 })).resolves.toEqual({ sum: 5 })
      expect(await runtime.dispatch("boom", {})).toBeUndefined()
      expect(runtime.errors).toEqual([
        { event: "boom", plugin: "fixture-mod", module: mod.module, message: "handler exploded" },
      ])
      await expect(runtime.dispatch("boom", {}, { throwOnError: true })).rejects.toThrow("handler exploded")
      expect(runtime.errors).toHaveLength(2)

      // command.run invoked through the engine delegates back into the registry.
      expect(await runtime.engine.command.run({ command: "hello", args: "engine" })).toEqual({
        text: "hello engine:hi:false",
      })
    } finally {
      fixture.cleanup()
    }
  })

  test("matches matcher objects and maps Claude events into function-hook events", async () => {
    expect(matchesFunctionHookMatcher(undefined, { tool: "Bash" })).toBe(true)
    expect(matchesFunctionHookMatcher({ tool: /^Grep$/ }, { tool: "Grep" })).toBe(true)
    expect(matchesFunctionHookMatcher({ tool: /^Grep$/ }, { tool: "Read" })).toBe(false)
    expect(matchesFunctionHookMatcher({ component: "Pane", requestId: "filetree" }, { component: "Pane", requestId: "filetree" })).toBe(true)
    expect(matchesFunctionHookMatcher({ source: ["clear", "resume"] }, { source: "clear" })).toBe(true)
    expect(matchesFunctionHookMatcher({ source: ["clear", "resume"] }, { source: "startup" })).toBe(false)
    expect(defaultFunctionHookResult("ui.render", {})).toEqual({ type: "engine", props: {} })

    const fixture = makeFixturePlugin()
    try {
      const plugin = loadClaudePlugin(fixture.pluginDir)
      const mod = await loadClaudeFunctionMod(plugin, plugin.modules[0]!, { userConfig: { mode: "custom" } })
      const runtime = createClaudeModRuntime(mod, {
        engineOptions: { manualTimers: true, now: 1000, cwd: "/work", sessionID: "ses_1" },
      })
      const sessionEvents = await runtime.dispatchClaudeEvent("SessionStart", {
        source: "resume",
        cwd: "/work",
        session_id: "ses_1",
      })
      expect(sessionEvents.map((entry) => entry.event)).toEqual(["session.start", "classic.SessionStart"])
      expect(sessionEvents[0]?.result).toMatchObject({ cwd: "/work", counted: 1 })
      expect(sessionEvents[1]?.result).toEqual({ classic: "resume" })

      const pre = await runtime.dispatchClaudeEvent("PreToolUse", {
        tool_name: "Read",
        tool_input: { file_path: "/a.ts" },
        tool_use_id: "call_1",
      })
      expect(pre).toEqual([{ event: "tool.call", result: { deny: "read-only Read" } }])
      expect(await runtime.dispatchClaudeEvent("PostToolUse", { tool_name: "Read" })).toEqual([])
      const prompt = await runtime.dispatchClaudeEvent("UserPromptSubmit", { prompt: "my secret" })
      expect(prompt).toEqual([{ event: "prompt.submit", result: { drop: "secret blocked" } }])
      const stop = await runtime.dispatchClaudeEvent("Stop", { last_assistant_message: "done" })
      expect(stop).toEqual([{ event: "turn.complete", result: { text: "done", completed: true } }])
      const compact = await runtime.dispatchClaudeEvent("PreCompact", { trigger: "auto" })
      expect(compact.map((entry) => entry.event)).toEqual(["session.compact"])
      const end = await runtime.dispatchClaudeEvent("SessionEnd", { reason: "other", session_id: "ses_1" })
      expect(end.map((entry) => entry.event)).toEqual(["session.end"])
      expect(await runtime.dispatchClaudeEvent("Status", {})).toEqual([])
    } finally {
      fixture.cleanup()
    }
  })
})
