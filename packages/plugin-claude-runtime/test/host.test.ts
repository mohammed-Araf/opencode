import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createOpenCodeEventHook, createOpenCodeHookBridge } from "../src/bridge"
import type { ClaudeCommandHookSpec, CommandHookRunResult } from "../src/hooks"
import { createClaudeRuntimeHost, loadClaudeRuntimeHost, modResultToOutcome } from "../src/host"
import { loadClaudePlugin } from "../src/loader"

function write(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

const MODULE_SOURCE = `
export const register = (on, options) => {
  on("session.start", async ($, e, next) => {
    const started = await next(e)
    $.ui.log("session started")
    return started
  })
  on("classic.SessionStart", async ($, e) => ({ classic: e.source }))
  on("prompt.submit", async ($, e, next) => {
    if (String(e.text).includes("secret")) return { drop: "secret blocked" }
    return next(e)
  })
  on("tool.call", { tool: "Dangerous" }, async () => ({ deny: "dangerous tool" }))
  on("tool.call", { tool: "Rewrite" }, async ($, e, next) => {
    const result = await next({ ...e, changed: false })
    return { ...result, updatedInput: { changed: true } }
  })
  on("turn.complete", async ($, e) => ({ deny: "keep working" }))
  on("command.run", { command: "hello" }, async ($, e) => ({ text: "hi " + (e.args ?? "") }))
  on("ui.render", { component: "AbovePrompt" }, async ($, e) => $.ui.resolve(e).Text({ children: ["above"] }))
}
`

function makeFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "claude-host-"))
  const configDir = path.join(root, "claude-home")
  const projectDir = path.join(root, "project")
  const classicDir = path.join(root, "classic")
  const functionDir = path.join(root, "function")

  write(
    path.join(classicDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "classic-fixture", version: "1.0.0" }),
  )
  write(
    path.join(classicDir, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "guard.sh" },
              { type: "command", command: "stop-hook.sh" },
            ],
          },
        ],
        PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "after.sh" }] }],
        PostToolUseFailure: [{ matcher: "Bash", hooks: [{ type: "command", command: "fail.sh" }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "prompt.sh" }] }],
        SessionStart: [{ matcher: "startup|resume", hooks: [{ type: "command", command: "start.sh" }] }],
        Stop: [{ hooks: [{ type: "command", command: "stop.sh" }] }],
        PreCompact: [{ hooks: [{ type: "command", command: "compact.sh" }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: "end.sh" }] }],
        PermissionRequest: [{ matcher: "bash", hooks: [{ type: "command", command: "permission.sh" }] }],
      },
    }),
  )

  write(
    path.join(functionDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "function-fixture", version: "0.2.0", userConfig: { theme: { default: "noir" } } }),
  )
  write(path.join(functionDir, "hooks", "hooks.json"), JSON.stringify({ modules: ["./register.tsx"] }))
  write(path.join(functionDir, "hooks", "register.tsx"), MODULE_SOURCE)
  write(path.join(functionDir, "commands", "greet.md"), "---\ndescription: Greet\n---\nHello $ARGUMENTS")
  write(path.join(configDir, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "user-status.sh" } }))
  write(
    path.join(projectDir, ".claude", "settings.json"),
    JSON.stringify({ statusLine: { type: "command", command: "project-status.sh" } }),
  )

  const pluginDirs = [classicDir, functionDir]
  return {
    root,
    configDir,
    projectDir,
    classicDir,
    functionDir,
    pluginDirs,
    plugins: pluginDirs.map((directory) => loadClaudePlugin(directory)),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function runResult(stdout: string, options: { exitCode?: number; stderr?: string } = {}): CommandHookRunResult {
  return {
    exitCode: options.exitCode ?? 0,
    signal: null,
    stdout,
    stderr: options.stderr ?? "",
    timedOut: false,
    durationMs: 1,
  }
}

describe("Claude runtime host", () => {
  test("runs classic hooks and function-hook mods, merges outcomes and records results", async () => {
    const fixture = makeFixture()
    try {
      const calls: { command: string; tool?: string; prompt?: string }[] = []
      const commandRunner = async (spec: ClaudeCommandHookSpec, input: Record<string, unknown>): Promise<CommandHookRunResult> => {
        const tool = typeof input.tool_name === "string" ? input.tool_name : undefined
        const prompt = typeof input.prompt === "string" ? input.prompt : undefined
        calls.push({ command: spec.command, ...(tool !== undefined ? { tool } : {}), ...(prompt !== undefined ? { prompt } : {}) })
        switch (spec.command) {
          case "guard.sh":
            if (JSON.stringify(input.tool_input).includes("rm -rf")) {
              return runResult(
                JSON.stringify({
                  hookSpecificOutput: {
                    hookEventName: "PreToolUse",
                    permissionDecision: "deny",
                    permissionDecisionReason: "rm -rf is blocked",
                  },
                }),
              )
            }
            return runResult(
              JSON.stringify({
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "allow",
                  updatedInput: { command: "npm test -- --run" },
                  additionalContext: "classic context",
                },
              }),
            )
          case "stop-hook.sh":
            return runResult(JSON.stringify({ systemMessage: "classic note" }))
          case "after.sh":
            return runResult(
              JSON.stringify({
                hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: { text: "replaced" } },
              }),
            )
          case "fail.sh":
            return runResult("", { exitCode: 1, stderr: "hook crashed" })
          case "prompt.sh":
            return runResult(
              JSON.stringify({
                hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "prompt context" },
              }),
            )
          case "start.sh":
            return runResult(
              JSON.stringify({
                hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "loaded session rules" },
              }),
            )
          case "stop.sh":
            return runResult("", { exitCode: 2, stderr: "run the tests first" })
          case "permission.sh":
            return runResult("{not json")
          case "compact.sh":
            return runResult(JSON.stringify({ continue: true }))
          case "end.sh":
            return runResult("bye")
          default:
            return runResult("")
        }
      }

      const host = await createClaudeRuntimeHost(fixture.plugins, {
        configDir: fixture.configDir,
        projectDir: fixture.projectDir,
        commandRunner,
        engineOptions: {
          manualTimers: true,
          now: 1000,
          cwd: fixture.projectDir,
          sessionID: "ses_host",
          env: { LANG: "en_US.UTF-8" },
        },
      })
      expect(host.mods.map((mod) => [mod.plugin, mod.status])).toEqual([["function-fixture", "registered"]])
      expect(host.runtimes).toHaveLength(1)
      expect(host.modRuntime("function-fixture")).toBeDefined()
      expect(host.modRuntime("missing")).toBeUndefined()
      expect(host.warnings).toEqual([])

      // Classic allow + updatedInput + mod pass-through -> allow wins.
      const allow = await host.handleClaudeEvent(
        "PreToolUse",
        { tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "call_1" },
        { sessionID: "ses_host", cwd: fixture.projectDir },
      )
      expect(allow.classic.map((item) => [item.plugin, item.command])).toEqual([
        ["classic-fixture", "guard.sh"],
        ["classic-fixture", "stop-hook.sh"],
      ])
      expect(allow.classic[0]?.output).toMatchObject({ permissionDecision: "allow", updatedInput: { command: "npm test -- --run" } })
      expect(allow.mods).toHaveLength(1)
      expect(allow.outcome).toEqual({
        effect: "allow",
        continue: true,
        updatedInput: { command: "npm test -- --run" },
        additionalContext: "classic context",
        systemMessage: "classic note",
      })

      // Classic deny wins and carries the reason.
      const denied = await host.handleClaudeEvent("PreToolUse", { tool_name: "Bash", tool_input: { command: "rm -rf /" } })
      expect(denied.outcome).toMatchObject({ effect: "deny", continue: false, reason: "rm -rf is blocked" })

      // Mod deny for a tool the classic matcher ignores.
      const modDenied = await host.handleClaudeEvent("PreToolUse", { tool_name: "Dangerous", tool_input: {} })
      expect(modDenied.classic).toEqual([])
      expect(modDenied.mods[0]?.results[0]?.result).toEqual({ deny: "dangerous tool" })
      expect(modDenied.outcome).toMatchObject({ effect: "deny", continue: false, reason: "dangerous tool" })

      // Mod updatedInput becomes an allow with updatedInput.
      const rewritten = await host.handleClaudeEvent("PreToolUse", { tool_name: "Rewrite", tool_input: { changed: false } })
      expect(rewritten.outcome).toMatchObject({ effect: "allow", continue: true, updatedInput: { changed: true } })

      // UserPromptSubmit: mod blocks "secret"; otherwise classic context applies.
      const secret = await host.handleClaudeEvent("UserPromptSubmit", { prompt: "my secret" })
      expect(secret.mods[0]?.results[0]?.result).toEqual({ drop: "secret blocked" })
      expect(secret.outcome).toMatchObject({ effect: "block", continue: false, reason: "secret blocked" })
      const promptOk = await host.handleClaudeEvent("UserPromptSubmit", { prompt: "hello" })
      expect(promptOk.outcome).toMatchObject({ effect: "continue", continue: true, additionalContext: "prompt context" })

      // SessionStart dispatches both session.start and classic.SessionStart into the mod.
      const started = await host.handleClaudeEvent("SessionStart", { source: "startup" }, { sessionID: "ses_host" })
      expect(started.mods[0]?.results.map((entry) => entry.event)).toEqual(["session.start", "classic.SessionStart"])
      expect(started.mods[0]?.results[1]?.result).toEqual({ classic: "startup" })
      expect(started.outcome).toMatchObject({ effect: "continue", continue: true, additionalContext: "loaded session rules" })

      // Stop: classic exit 2 blocks; the mod's deny also blocks.
      const stopped = await host.handleClaudeEvent("Stop", { stop_hook_active: false }, { sessionID: "ses_host" })
      expect(stopped.classic[0]?.output).toMatchObject({ exitCode: 2, blocked: true, reason: "run the tests first" })
      expect(stopped.mods[0]?.results[0]?.result).toEqual({ deny: "keep working" })
      expect(stopped.outcome).toMatchObject({ effect: "block", continue: false, reason: "run the tests first" })

      // PostToolUse: classic updatedOutput flows into the outcome; mods are not re-dispatched.
      const postOk = await host.handleClaudeEvent("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "c1", tool_response: {} })
      expect(postOk.outcome).toMatchObject({ effect: "continue", continue: true, updatedOutput: { text: "replaced" } })
      expect(postOk.mods[0]?.results).toEqual([])
      const postFailed = await host.handleClaudeEvent("PostToolUseFailure", { tool_name: "Bash", tool_input: {}, error: "boom" })
      expect(postFailed.classic[0]?.output).toMatchObject({ exitCode: 1, error: "hook command exited with code 1", continue: true })

      // Unsupported/malformed classic output yields an error but does not block.
      const permission = await host.handleClaudeEvent("PermissionRequest", { tool_name: "bash", tool_input: {} })
      expect(permission.outcome).toMatchObject({ effect: "continue", continue: true, error: "hook output is not valid JSON" })

      // Mods never run for SessionEnd/PreCompact beyond their registered events.
      const compact = await host.handleClaudeEvent("PreCompact", { trigger: "auto" }, { sessionID: "ses_host" })
      expect(compact.mods[0]?.results.map((entry) => entry.event)).toEqual(["session.compact"])
      const ended = await host.handleClaudeEvent("SessionEnd", { reason: "logout" }, { sessionID: "ses_host" })
      expect(ended.mods[0]?.results.map((entry) => entry.event)).toEqual(["session.end"])
      expect(ended.outcome.effect).toBe("continue")

      // Engine command.run and renderUi on the mod runtime.
      const runtime = host.modRuntime("function-fixture")!
      expect(await runtime.engine.command.run({ command: "hello", args: "world" })).toEqual({ text: "hi world" })
      expect(await runtime.renderUi("AbovePrompt")).toEqual({ type: "Text", props: { children: ["above"] } })

      // Classic hook invocation passed the payload context (session/cwd) and env-free fields.
      expect(calls.some((call) => call.command === "guard.sh" && call.tool === "Bash")).toBe(true)
      expect(calls.some((call) => call.command === "prompt.sh" && call.prompt === "hello")).toBe(true)
    } finally {
      fixture.cleanup()
    }
  })

  test("respects runClassicHooks=false and reports mod load failures as warnings", async () => {
    const fixture = makeFixture()
    try {
      write(path.join(fixture.functionDir, "hooks", "hooks.json"), JSON.stringify({ modules: ["./register.tsx", "./missing.tsx"] }))
      const plugins = [loadClaudePlugin(fixture.classicDir), loadClaudePlugin(fixture.functionDir)]
      const host = await createClaudeRuntimeHost(plugins, {
        runClassicHooks: false,
        engineOptions: { manualTimers: true, now: 1 },
      })
      const result = await host.handleClaudeEvent("Stop", {}, { sessionID: "s1" })
      expect(result.classic).toEqual([])
      expect(result.outputs).toEqual([])
      expect(host.mods.map((mod) => [mod.raw, mod.status])).toEqual([
        ["./register.tsx", "registered"],
        ["./missing.tsx", "missing"],
      ])
      expect(host.warnings.some((warning) => warning.includes("./missing.tsx") && warning.includes("missing"))).toBe(true)
      // Mod still runs even though classic hooks are disabled.
      expect(result.mods[0]?.results[0]?.result).toEqual({ deny: "keep working" })
      expect(result.outcome).toMatchObject({ effect: "block", continue: false, reason: "keep working" })
    } finally {
      fixture.cleanup()
    }
  })

  test("loads a host from disk and resolves statusLine + usage helpers", async () => {
    const fixture = makeFixture()
    try {
      const host = await loadClaudeRuntimeHost({
        configDir: fixture.configDir,
        projectDir: fixture.projectDir,
        pluginDirectories: fixture.pluginDirs,
        runClassicHooks: false,
        engineOptions: { manualTimers: true, now: 1 },
      })
      expect(host.plugins.map((plugin) => plugin.name)).toEqual(["classic-fixture", "function-fixture"])
      expect(host.statusLineSources.map((source) => [source.scope, source.config.command])).toEqual([
        ["user", "user-status.sh"],
        ["project", "project-status.sh"],
      ])
      expect(host.statusLine?.config.command).toBe("project-status.sh")
      expect(host.warnings).toEqual([])

      const usage = host.statusLineUsage({
        limits: { workspace: { id: "wrk_host" }, budgets: [] },
        session: { tokens: { input: 1000, output: 500 } },
        contextLimit: 10000,
      })
      expect(usage.goUrl).toBe("https://opencode.ai/console/wrk_host/go")
      expect(usage.session.totalTokens).toBe(1500)
      expect(usage.context).toMatchObject({ measured: 1500, limit: 10000, percent: 15, source: "session-tokens" })
      expect(host.renderStatusLine({ session: { tokens: { input: 1000, output: 500 } } })).toBe(
        "$0 · 1.5k tok · https://opencode.ai/console",
      )
    } finally {
      fixture.cleanup()
    }
  })

  test("surfaces command hook timeouts and runner errors in the outcome", async () => {
    const fixture = makeFixture()
    try {
      const host = await createClaudeRuntimeHost([loadClaudePlugin(fixture.classicDir)], {
        commandRunner: async () => ({
          exitCode: null,
          signal: "SIGKILL",
          stdout: "",
          stderr: "",
          timedOut: true,
          durationMs: 25,
          error: "hook timed out after 25ms",
        }),
        engineOptions: { manualTimers: true, now: 1 },
      })
      const result = await host.handleClaudeEvent("PreToolUse", { tool_name: "Bash", tool_input: { command: "sleep" } })
      expect(result.classic[0]?.output).toMatchObject({
        exitCode: 124,
        blocked: false,
        continue: true,
        error: "hook timed out after 25ms",
      })
      expect(result.outcome).toMatchObject({ effect: "continue", continue: true, error: "hook timed out after 25ms" })
    } finally {
      fixture.cleanup()
    }
  })

  test("modResultToOutcome maps drop/deny/block/updates and ignores plain results", () => {
    expect(modResultToOutcome("UserPromptSubmit", [{ event: "prompt.submit", result: { drop: "blocked" } }])).toEqual({
      effect: "block",
      continue: false,
      reason: "blocked",
    })
    expect(modResultToOutcome("PreToolUse", [{ event: "tool.call", result: { deny: "no" } }])).toEqual({
      effect: "deny",
      continue: false,
      reason: "no",
    })
    expect(modResultToOutcome("Stop", [{ event: "turn.complete", result: { block: true } }])).toEqual({
      effect: "block",
      continue: false,
      reason: "blocked by mod",
    })
    expect(modResultToOutcome("PreToolUse", [{ event: "tool.call", result: { updatedInput: { a: 1 } } }])).toEqual({
      effect: "allow",
      continue: true,
      updatedInput: { a: 1 },
    })
    expect(modResultToOutcome("PostToolUse", [{ event: "tool.call", result: { updatedOutput: "x" } }])).toEqual({
      effect: "continue",
      continue: true,
      updatedOutput: "x",
    })
    expect(modResultToOutcome("PreToolUse", [{ event: "tool.call", result: { result: "ok: Tasks 1/2" } }])).toBeUndefined()
    expect(modResultToOutcome("Stop", [{ event: "turn.complete", result: { text: "done" } }])).toBeUndefined()
    expect(modResultToOutcome("Stop", [{ event: "turn.complete", result: { continue: false } }])).toEqual({
      effect: "continue",
      continue: false,
    })
    expect(modResultToOutcome("Stop", [])).toBeUndefined()
  })
})

describe("OpenCode hook bridge", () => {
  test("translates OpenCode hook calls and event-stream events into Claude events", async () => {
    const fixture = makeFixture()
    try {
      const seen: { event: string; fields: Record<string, unknown> }[] = []
      const host = await createClaudeRuntimeHost(fixture.plugins, {
        runClassicHooks: true,
        commandRunner: async (spec, input) => {
          seen.push({ event: `${spec.command}`, fields: { ...input } })
          if (spec.command === "guard.sh") {
            if (JSON.stringify(input.tool_input).includes("blocked")) {
              return runResult(
                JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "blocked by guard" } }),
              )
            }
            return runResult(
              JSON.stringify({
                hookSpecificOutput: { permissionDecision: "allow", updatedInput: { command: "npm test -- --run" } },
              }),
            )
          }
          if (spec.command === "prompt.sh") {
            return runResult(JSON.stringify({ hookSpecificOutput: { additionalContext: "prompt context" } }))
          }
          if (spec.command === "start.sh") {
            return runResult(JSON.stringify({ hookSpecificOutput: { additionalContext: "session rules" } }))
          }
          if (spec.command === "stop.sh") return runResult("", { exitCode: 2, stderr: "keep going" })
          return runResult("{}")
        },
        engineOptions: { manualTimers: true, now: 1, sessionID: "ses_bridge" },
      })
      const bridge = createOpenCodeHookBridge(host)
      expect(bridge.host).toBe(host)

      const allow = await bridge.preToolUse({
        sessionID: "ses_bridge",
        tool: "Bash",
        id: "call_1",
        input: { command: "npm test" },
        cwd: fixture.projectDir,
      })
      expect(allow.effect).toBe("allow")
      expect(seen.some((call) => call.event === "guard.sh" && call.fields.tool_name === "Bash" && call.fields.session_id === "ses_bridge")).toBe(true)

      const denied = await bridge.preToolUse({
        sessionID: "ses_bridge",
        tool: "Bash",
        id: "call_2",
        input: { command: "blocked command" },
      })
      expect(denied).toMatchObject({ effect: "deny", continue: false, reason: "blocked by guard" })

      const modDenied = await bridge.preToolUse({ sessionID: "ses_bridge", tool: "Dangerous", id: "call_3", input: {} })
      expect(modDenied).toMatchObject({ effect: "deny", continue: false, reason: "dangerous tool" })

      const postOk = await bridge.postToolUse({
        sessionID: "ses_bridge",
        tool: "Bash",
        id: "call_1",
        input: { command: "npm test" },
        status: "completed",
        result: { output: "ok" },
      })
      expect(postOk.effect).toBe("continue")
      expect(seen.some((call) => call.event === "after.sh" && call.fields.tool_response !== undefined)).toBe(true)

      const postFailed = await bridge.postToolUse({
        sessionID: "ses_bridge",
        tool: "Bash",
        id: "call_1",
        input: { command: "npm test" },
        status: "error",
        error: new Error("exit 1"),
      })
      expect(postFailed.effect).toBe("continue")
      expect(seen.some((call) => call.event === "fail.sh" && call.fields.error === "exit 1")).toBe(true)

      const prompt = await bridge.userPromptSubmit({ sessionID: "ses_bridge", prompt: "hello" })
      expect(prompt).toMatchObject({ effect: "continue", additionalContext: "prompt context" })
      const secretPrompt = await bridge.userPromptSubmit({ sessionID: "ses_bridge", prompt: "secret" })
      expect(secretPrompt).toMatchObject({ effect: "block", continue: false, reason: "secret blocked" })

      const started = await bridge.sessionStart({ sessionID: "ses_bridge", source: "startup", model: "claude-sonnet-5" })
      expect(started).toMatchObject({ effect: "continue", additionalContext: "session rules" })
      expect(seen.some((call) => call.event === "start.sh" && call.fields.session_id === "ses_bridge")).toBe(true)

      const stopped = await bridge.stop({ sessionID: "ses_bridge", lastAssistantMessage: "done" })
      expect(stopped).toMatchObject({ effect: "block", continue: false, reason: "keep going" })

      expect(await bridge.sessionEnd({ sessionID: "ses_bridge", reason: "logout" })).toMatchObject({ effect: "continue" })
      expect(await bridge.preCompact({ sessionID: "ses_bridge", trigger: "auto" })).toMatchObject({ effect: "continue" })
      expect(
        await bridge.permissionRequest({ sessionID: "ses_bridge", tool: "bash", input: { resources: ["ls"] } }),
      ).toMatchObject({ effect: "continue" })

      // Event-stream translation through mapOpenCodeEventToClaude.
      const eventResult = await bridge.handleEvent({
        type: "session.tool.called",
        data: { sessionID: "ses_bridge", id: "call_9", name: "Bash", input: { command: "blocked event" } },
      })
      expect(eventResult?.event).toBe("PreToolUse")
      expect(eventResult?.outcome).toMatchObject({ effect: "deny", reason: "blocked by guard" })
      expect(await bridge.handleEvent({ type: "session.message.delta", data: {} })).toBeUndefined()
      expect(eventResult?.payload.hook_event_name).toBe("PreToolUse")

      const eventHook = createOpenCodeEventHook(host)
      const eventStart = await eventHook({ type: "session.created", data: { sessionID: "ses_bridge" } })
      expect(eventStart?.event).toBe("SessionStart")
      expect(eventStart?.outcome.additionalContext).toBe("session rules")
    } finally {
      fixture.cleanup()
    }
  })
})
