import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { CommandDefinition, CommandInvocation } from "@opencode/plugin/effect/command"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { Session } from "@opencode/schema/session"
import { Session as SessionSchema } from "@opencode/schema/session"
import { Effect, Exit, Logger, Queue, Stream } from "effect"
import { Tool } from "@opencode/schema/tool"
import plugin, { PLUGIN_ID, parseClaudeRuntimePluginOptions } from "../src/plugin"

const sessionID = SessionSchema.ID.make("ses_claude_plugin_test")

const CLASSIC_HOOK_SCRIPT = `let input = ""
process.stdin.on("data", (chunk) => (input += chunk))
process.stdin.on("end", () => {
  const payload = JSON.parse(input)
  const send = (value) => process.stdout.write(JSON.stringify(value))
  switch (payload.hook_event_name) {
    case "PreToolUse": {
      const command = String(payload.tool_input && payload.tool_input.command || "")
      if (command.includes("rm")) {
        return send({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "classic denied rm" } })
      }
      if (command.includes("rewrite")) {
        return send({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "rewritten-by-classic" }, additionalContext: "classic pre context" } })
      }
      return send({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } })
    }
    case "PostToolUse":
      return send({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: "classic replaced output", additionalContext: "classic post context" } })
    case "UserPromptSubmit":
      return send({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "classic prompt context" } })
    case "PermissionRequest":
      return send({ hookSpecificOutput: { hookEventName: "PermissionRequest", permissionDecision: "deny", permissionDecisionReason: "classic permission denied" } })
    default:
      return send({})
  }
})
`

const MODULE_SOURCE = `
import { atom, read, update } from "claude-code"

const events = atom({ plugin: "fixture-plugin", key: "events" }, [])

export const register = (on, options) => {
  on("session.start", async ($, e, next) => {
    const started = await next(e)
    await $.command.register({ name: "modcmd", description: "Mod command", argumentHint: "[text]" })
    await update($, events, (list) => [...list, "start:" + e.source])
    return started
  })
  on("classic.SessionStart", async ($, e) => {
    await update($, events, (list) => [...list, "classic:" + e.source])
    return {}
  })
  on("command.run", { command: "modcmd" }, async ($, e) => {
    await update($, events, (list) => [...list, "cmd:" + (e.args ?? "")])
    const list = await read($, events)
    return { text: "mod says " + (e.args ?? "") + " events=" + JSON.stringify(list) }
  })
  on("tool.call", { tool: "Dangerous" }, async () => ({ deny: "mod denied Dangerous" }))
  on("tool.call", { tool: "RewriteMod" }, async ($, e, next) => {
    await next(e)
    return { updatedInput: { replaced: true } }
  })
  on("tool.call", { tool: "Crash" }, async () => {
    throw new Error("mod tool crash")
  })
  on("prompt.submit", async ($, e, next) => {
    const text = String(e.text ?? "")
    if (text.includes("modblock")) return { drop: "blocked by mod" }
    if (text.includes("modcontext")) return { text, additionalContext: "mod prompt context" }
    return next(e)
  })
  on("turn.complete", async ($, e, next) => {
    if (e.stopHookActive) return next(e)
    return { deny: "keep working from mod" }
  })
  on("session.end", async ($, e) => {
    await update($, events, (list) => [...list, "end:" + e.reason])
    return {}
  })
}
`

interface Fixture {
  readonly root: string
  readonly configDir: string
  readonly projectDir: string
  readonly offPluginDir: string
  cleanup(): void
}

function write(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function makeFixture(): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), "claude-plugin-"))
  const configDir = path.join(root, "claude-home")
  const projectDir = path.join(root, "project")
  const fixtureDir = path.join(root, "plugins", "fixture-plugin")
  const offPluginDir = path.join(root, "plugins", "off-plugin")
  mkdirSync(projectDir, { recursive: true })

  const scriptPath = path.join(fixtureDir, "hooks", "classic.mjs")
  write(scriptPath, CLASSIC_HOOK_SCRIPT)
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`
  write(
    path.join(fixtureDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({
      name: "fixture-plugin",
      version: "1.0.0",
      description: "Claude plugin fixture for the builtin runtime plugin",
    }),
  )
  write(
    path.join(fixtureDir, "commands", "greet.md"),
    ["---", "description: Greet from Claude", "argument-hint: <name>", "---", "", "Hello $ARGUMENTS from $1!"].join("\n"),
  )
  write(
    path.join(fixtureDir, "hooks", "hooks.json"),
    JSON.stringify({
      modules: ["./register.tsx"],
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }],
        PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command }] }],
        PermissionRequest: [{ matcher: "bash", hooks: [{ type: "command", command }] }],
      },
    }),
  )
  write(path.join(fixtureDir, "hooks", "register.tsx"), MODULE_SOURCE)

  write(
    path.join(offPluginDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "off-plugin", version: "0.1.0" }),
  )
  write(path.join(offPluginDir, "commands", "off.md"), "---\ndescription: Off command\n---\n\nOff $ARGUMENTS")

  write(
    path.join(configDir, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "fixture-plugin@test": [{ scope: "user", installPath: fixtureDir, version: "1.0.0" }],
        "off-plugin@test": [{ scope: "user", installPath: offPluginDir, version: "0.1.0" }],
      },
    }),
  )
  write(
    path.join(configDir, "settings.json"),
    JSON.stringify({
      enabledPlugins: { "fixture-plugin@test": true, "off-plugin@test": false },
      statusLine: { type: "command", command: "status.sh" },
    }),
  )

  return {
    root,
    configDir,
    projectDir,
    offPluginDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

type HookEffect = (event: Record<string, unknown>) => Effect.Effect<void, unknown>

interface Harness {
  readonly ctx: Record<string, unknown>
  readonly commands: Map<string, CommandDefinition>
  readonly hooks: {
    readonly tool: Map<string, HookEffect>
    readonly session: Map<string, HookEffect>
    readonly permission: Map<string, HookEffect>
  }
  readonly prompts: Array<Record<string, unknown>>
  readonly synthetics: Array<Record<string, unknown>>
  readonly reloads: { value: number }
  readonly subscribedTypes: { value: readonly string[] | undefined }
  executeCommand(name: string, text: string, id?: Session.ID): Effect.Effect<void, unknown>
  runPrompt(text: string, id?: Session.ID): Effect.Effect<void, unknown>
  runContext(id?: Session.ID): Effect.Effect<{ system: Array<{ type: string; text: string }> }, unknown>
  runIdle(id?: Session.ID): Effect.Effect<void, unknown>
  runToolBefore(event: Record<string, unknown>): Effect.Effect<Record<string, unknown>, unknown>
  runToolAfter(event: Record<string, unknown>): Effect.Effect<Record<string, unknown>, unknown>
  runPermission(event: Record<string, unknown>): Effect.Effect<Record<string, unknown>, unknown>
  offer(event: { type: string; data?: Record<string, unknown> }): Effect.Effect<void, unknown>
  waitUntil(predicate: () => boolean): Effect.Effect<void, unknown>
  logs(): Effect.Effect<string, unknown>
}

function makeHarness(
  queue: Queue.Queue<{ type: string; data?: Record<string, unknown> }>,
  setup: {
    readonly configDir: string
    readonly projectDir: string
    readonly options?: Record<string, unknown>
    readonly capturedLogs?: string[]
  },
): Harness {
  const commands = new Map<string, CommandDefinition>()
  const transforms: Array<(editor: { add: (definition: CommandDefinition) => void }) => void> = []
  const hooks = {
    tool: new Map<string, HookEffect>(),
    session: new Map<string, HookEffect>(),
    permission: new Map<string, HookEffect>(),
  }
  const prompts: Array<Record<string, unknown>> = []
  const synthetics: Array<Record<string, unknown>> = []
  const capturedLogs = setup.capturedLogs ?? []
  const reloads = { value: 0 }
  const subscribedTypes: { value: readonly string[] | undefined } = { value: undefined }
  const add = (definition: CommandDefinition) => {
    commands.set(definition.name, definition)
  }

  const ctx: Record<string, unknown> = {
    options: setup.options ?? {},
    location: { directory: setup.projectDir },
    command: {
      transform: (callback: (editor: { add: (definition: CommandDefinition) => void }) => void) =>
        Effect.sync(() => {
          transforms.push(callback)
          callback({ add })
          return { dispose: Effect.void }
        }),
      reload: () =>
        Effect.sync(() => {
          reloads.value += 1
          commands.clear()
          for (const callback of transforms) callback({ add })
        }),
      list: () => Effect.succeed([...commands.values()].map((definition) => ({ name: definition.name }))),
    },
    tool: {
      hook: (name: string, callback: HookEffect) =>
        Effect.sync(() => {
          hooks.tool.set(name, callback)
          return { dispose: Effect.void }
        }),
    },
    session: {
      hook: (name: string, callback: HookEffect) =>
        Effect.sync(() => {
          hooks.session.set(name, callback)
          return { dispose: Effect.void }
        }),
      prompt: (input: Record<string, unknown>) =>
        Effect.sync(() => {
          prompts.push(input)
        }),
      synthetic: (input: Record<string, unknown>) =>
        Effect.sync(() => {
          synthetics.push(input)
        }),
    },
    permission: {
      hook: (name: string, callback: HookEffect) =>
        Effect.sync(() => {
          hooks.permission.set(name, callback)
          return { dispose: Effect.void }
        }),
    },
    event: {
      subscribe: (input?: { types?: readonly string[] }) => {
        subscribedTypes.value = input?.types
        return Stream.fromQueue(queue)
      },
    },
  }

  const hook = (map: Map<string, HookEffect>, name: string): HookEffect => {
    const callback = map.get(name)
    if (!callback) throw new Error(`${name} hook not registered`)
    return callback
  }

  return {
    ctx,
    commands,
    hooks,
    prompts,
    synthetics,
    reloads,
    subscribedTypes,
    executeCommand: (name, text, id = sessionID) =>
      Effect.gen(function* () {
        const definition = commands.get(name)
        if (!definition) throw new Error(`command ${name} not registered`)
        const invocation: CommandInvocation = {
          sessionID: id,
          prompt: { text },
          delivery: "steer",
        }
        yield* definition.execute(invocation) as Effect.Effect<void, unknown>
      }),
    runPrompt: (text, id = sessionID) =>
      hook(hooks.session, "prompt")({
        sessionID: id,
        messageID: "msg_test",
        prompt: { text },
        delivery: "steer",
      }),
    runContext: (id = sessionID) =>
      Effect.gen(function* () {
        const event = { sessionID: id, system: [] as Array<{ type: string; text: string }> }
        yield* hook(hooks.session, "context")(event)
        return event
      }),
    runIdle: (id = sessionID) => hook(hooks.session, "experimental.idle")({ sessionID: id, background: [] }),
    runToolBefore: (event) =>
      Effect.gen(function* () {
        const hookEvent: Record<string, unknown> = {
          sessionID,
          agent: "build",
          messageID: "msg_test",
          id: "call_1",
          codemode: false,
          ...event,
        }
        yield* hook(hooks.tool, "execute.before")(hookEvent)
        return hookEvent
      }),
    runToolAfter: (event) =>
      Effect.gen(function* () {
        const hookEvent: Record<string, unknown> = {
          sessionID,
          agent: "build",
          messageID: "msg_test",
          id: "call_1",
          codemode: false,
          ...event,
        }
        yield* hook(hooks.tool, "execute.after")(hookEvent)
        return hookEvent
      }),
    runPermission: (event) =>
      Effect.gen(function* () {
        const evaluation: Record<string, unknown> = {
          sessionID,
          action: "bash",
          resources: ["ls"],
          metadata: {},
          effect: "ask",
          ...event,
        }
        yield* hook(hooks.permission, "evaluate")(evaluation)
        return evaluation
      }),
    offer: (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
    waitUntil: (predicate) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < 200; attempt++) {
          if (predicate()) return
          yield* Effect.sleep("10 millis")
        }
      }),
    logs: () => Effect.sync(() => capturedLogs.join("\n")),
  }
}

async function withPlugin<A>(
  fixture: Fixture,
  options: Record<string, unknown> | undefined,
  body: (harness: Harness) => Effect.Effect<A, unknown>,
): Promise<A> {
  const capturedLogs: string[] = []
  const logger = Logger.make((entry) => {
    const value = entry as unknown as { message?: unknown }
    const message = value.message
    capturedLogs.push(typeof message === "string" ? message : JSON.stringify(message))
  })
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<{ type: string; data?: Record<string, unknown> }>()
        const harness = makeHarness(queue, {
          configDir: fixture.configDir,
          projectDir: fixture.projectDir,
          capturedLogs,
          options: { configDir: fixture.configDir, projectDir: fixture.projectDir, ...(options ?? {}) },
        })
        yield* plugin.effect(harness.ctx as unknown as Context)
        return yield* body(harness)
      }),
    ).pipe(Effect.provide(Logger.layer([logger]))),
  )
}

describe("Claude runtime plugin options", () => {
  test("defaults to ~/.claude with classic shell hooks disabled and mods enabled", () => {
    const options = parseClaudeRuntimePluginOptions({}, {}, "/home/tester")
    expect(options).toEqual({
      configDir: "/home/tester/.claude",
      runClassicHooks: false,
      loadMods: true,
      includeDisabled: false,
      maxStopContinuations: 3,
    })
    expect(plugin.id).toBe(PLUGIN_ID)
  })

  test("reads environment flags and lets explicit options win", () => {
    const env = {
      CLAUDE_CONFIG_DIR: "/custom/claude",
      OPENCODE_CLAUDE_RUN_HOOKS: "1",
      OPENCODE_CLAUDE_DISABLE_MODS: "true",
      OPENCODE_CLAUDE_INCLUDE_DISABLED: "1",
    }
    expect(parseClaudeRuntimePluginOptions(undefined, env, "/home/tester")).toEqual({
      configDir: "/custom/claude",
      runClassicHooks: true,
      loadMods: false,
      includeDisabled: true,
      maxStopContinuations: 3,
    })
    expect(
      parseClaudeRuntimePluginOptions(
        { configDir: "/opt/claude", projectDir: "/work", runClassicHooks: false, loadMods: true, includeDisabled: false, maxStopContinuations: 7.9 },
        env,
        "/home/tester",
      ),
    ).toEqual({
      configDir: "/opt/claude",
      projectDir: "/work",
      runClassicHooks: false,
      loadMods: true,
      includeDisabled: false,
      maxStopContinuations: 7,
    })
  })
})

describe("Claude runtime builtin Effect plugin", () => {
  test("does not fail when the Claude config directory is missing and keeps hooks callable", async () => {
    const fixture = makeFixture()
    const missing = path.join(fixture.root, "no-claude-here")
    try {
      await withPlugin({ ...fixture, configDir: missing }, undefined, (h) =>
        Effect.gen(function* () {
          expect(h.commands.size).toBe(0)
          expect([...h.hooks.tool.keys()].sort()).toEqual(["execute.after", "execute.before"])
          expect([...h.hooks.session.keys()].sort()).toEqual(["context", "experimental.idle", "prompt"])
          expect([...h.hooks.permission.keys()]).toEqual(["evaluate"])
          expect(h.subscribedTypes.value).toEqual([
            "session.created",
            "session.compaction.started",
            "session.execution.interrupted",
            "session.deleted",
          ])

          yield* h.runPrompt("hello", SessionSchema.ID.make("ses_missing"))
          expect(h.prompts).toEqual([])
          expect(h.synthetics).toEqual([])
          const context = yield* h.runContext(SessionSchema.ID.make("ses_missing"))
          expect(context.system).toEqual([])
          yield* h.runIdle(SessionSchema.ID.make("ses_missing"))
          expect(h.synthetics).toEqual([])
          const exit = yield* Effect.exit(
            h.runToolBefore({ tool: "bash", input: { command: "echo hi" } }),
          )
          expect(Exit.isSuccess(exit)).toBe(true)
          const evaluation = yield* h.runPermission({ effect: "ask" })
          expect(evaluation.effect).toBe("ask")
        }),
      )
    } finally {
      fixture.cleanup()
    }
  })

  test("projects markdown commands, exposes mod commands after session start, and executes both", async () => {
    const fixture = makeFixture()
    try {
      await withPlugin(fixture, undefined, (h) =>
        Effect.gen(function* () {
          // Only markdown commands are known before a session starts; mod commands need session.start.
          expect([...h.commands.keys()].sort()).toEqual(["fixture-plugin:greet"])
          const greet = h.commands.get("fixture-plugin:greet")!
          expect(greet.description).toBe("Greet from Claude")
          yield* h.executeCommand("fixture-plugin:greet", "Ada")
          expect(h.prompts).toEqual([
            {
              text: "Hello Ada from Ada!",
              sessionID,
              delivery: "steer",
            },
          ])

          // The first prompt initializes the session, runs mod session.start, and reloads mod commands.
          yield* h.runPrompt("hello")
          expect(h.reloads.value).toBeGreaterThan(0)
          expect([...h.commands.keys()].sort()).toEqual(["fixture-plugin:greet", "modcmd"])
          expect(h.commands.get("modcmd")?.description).toBe("Mod command — args: [text]")

          yield* h.executeCommand("modcmd", "arg one")
          expect(h.synthetics).toHaveLength(1)
          expect(h.synthetics[0]).toMatchObject({
            sessionID,
            text: 'mod says arg one events=["start:startup","classic:startup","cmd:arg one"]',
            description: "/modcmd",
            resume: false,
            metadata: { source: "claude-runtime", plugin: "fixture-plugin", command: "modcmd" },
          })
          // Calling the prompt again does not re-run session.start.
          yield* h.runPrompt("again")
          yield* h.executeCommand("modcmd", "second")
          expect(String(h.synthetics[1]?.text)).toContain('["start:startup","classic:startup","cmd:arg one","cmd:second"]')
        }),
      )
    } finally {
      fixture.cleanup()
    }
  })

  test("excludes disabled plugins unless includeDisabled is set", async () => {
    const fixture = makeFixture()
    try {
      await withPlugin(fixture, { includeDisabled: true }, (h) =>
        Effect.sync(() => {
          expect([...h.commands.keys()].sort()).toEqual(["fixture-plugin:greet", "off-plugin:off"])
        }),
      )
      await withPlugin(fixture, undefined, (h) =>
        Effect.sync(() => {
          expect([...h.commands.keys()].sort()).toEqual(["fixture-plugin:greet"])
        }),
      )
    } finally {
      fixture.cleanup()
    }
  })

  test("bridges tool.execute.before / execute.after with mods and safe classic-hook defaults", async () => {
    const fixture = makeFixture()
    try {
      await withPlugin(fixture, undefined, (h) =>
        Effect.gen(function* () {
          // Mod deny rejects the tool call with Tool.Error.
          const denied = yield* Effect.exit(h.runToolBefore({ tool: "Dangerous", input: {} }))
          expect(Exit.isFailure(denied)).toBe(true)
          if (Exit.isFailure(denied)) {
            const error = denied.cause.reasons[0]
            expect(String(error)).toContain("mod denied Dangerous")
          }

          // Mod updatedInput rewrites the input; classic rewrite hook is disabled by default.
          const rewrite = yield* h.runToolBefore({ tool: "RewriteMod", input: { original: true } })
          expect(rewrite.input).toEqual({ replaced: true })
          const bash = yield* h.runToolBefore({ tool: "Bash", input: { command: "rewrite me" } })
          expect(bash.input).toEqual({ command: "rewrite me" })
          // Classic denied rm is NOT active by default.
          const classicOff = yield* Effect.exit(h.runToolBefore({ tool: "Bash", input: { command: "rm -rf /" } }))
          expect(Exit.isSuccess(classicOff)).toBe(true)

          // A throwing mod handler is swallowed and logged.
          const crash = yield* Effect.exit(h.runToolBefore({ tool: "Crash", input: {} }))
          expect(Exit.isSuccess(crash)).toBe(true)
          const logs = yield* h.logs()
          expect(logs).toContain("mod handler failed")
          expect(logs).toContain("mod tool crash")

          // execute.after completed: no mods, stage stays unchanged with classic disabled.
          const result = { output: { ok: true }, content: "old output", metadata: { bytes: 10 } }
          const afterEvent = yield* h.runToolAfter({
            status: "completed",
            tool: "Bash",
            input: { command: "ls" },
            result,
          })
          expect(afterEvent.result).toEqual({ output: { ok: true }, content: "old output", metadata: { bytes: 10 } })

          // execute.after error without classic hooks leaves the error alone.
          const error = new Tool.Error({ message: "boom" })
          const failureEvent = yield* h.runToolAfter({ status: "error", tool: "Bash", input: {}, error })
          expect(error.message).toBe("boom")
          expect((failureEvent.error as Tool.Error).message).toBe("boom")
        }),
      )
    } finally {
      fixture.cleanup()
    }
  })

  test("executes classic PreToolUse/PostToolUse/PermissionRequest hooks when runClassicHooks is enabled", async () => {
    const fixture = makeFixture()
    try {
      await withPlugin(fixture, { runClassicHooks: true }, (h) =>
        Effect.gen(function* () {
          // Classic deny blocks Bash rm with the classic reason.
          const denied = yield* Effect.exit(h.runToolBefore({ tool: "Bash", input: { command: "rm -rf /" } }))
          expect(Exit.isFailure(denied)).toBe(true)
          if (Exit.isFailure(denied)) {
            const failure = denied.cause.reasons[0]
            expect(String(failure)).toContain("classic denied rm")
            expect(String(failure)).toContain("Tool.Error")
          }

          // Classic updatedInput + additionalContext reach the tool event and the next model context.
          const rewritten = yield* h.runToolBefore({ tool: "Bash", input: { command: "rewrite me" } })
          expect(rewritten.input).toEqual({ command: "rewritten-by-classic" })
          const context = yield* h.runContext()
          expect(context.system).toEqual([{ type: "text", text: "Claude hook context:\n\nclassic pre context" }])

          // Classic PostToolUse replaces output and appends context.
          const afterEvent = yield* h.runToolAfter({
            status: "completed",
            tool: "Bash",
            input: { command: "ls" },
            result: { output: { ok: true }, content: "old output", metadata: { bytes: 10 } },
          })
          const afterResult = afterEvent.result as { content?: unknown }
          expect(afterResult.content).toEqual([
            { type: "text", text: "classic replaced output" },
            { type: "text", text: "classic post context" },
          ])

          // Classic PostToolUseFailure appends hook context to the error message.
          const errorEvent = yield* h.runToolAfter({
            status: "error",
            tool: "Bash",
            input: {},
            error: new Tool.Error({ message: "original failure" }),
          })
          expect((errorEvent.error as Tool.Error).message).toContain("original failure")

          // Classic PermissionRequest deny overrides the OpenCode permission effect.
          const deniedPermission = yield* h.runPermission({ action: "bash", resources: ["ls"], effect: "ask" })
          expect(deniedPermission.effect).toBe("deny")
          expect(deniedPermission.message).toBe("classic permission denied")
          // Non-matching action keeps the original effect.
          const untouched = yield* h.runPermission({ action: "read", resources: ["file"], effect: "allow" })
          expect(untouched.effect).toBe("allow")
        }),
      )
    } finally {
      fixture.cleanup()
    }
  })

  test("bridges session.prompt UserPromptSubmit context/block and Stop hook continuations", async () => {
    const fixture = makeFixture()
    try {
      await withPlugin(fixture, undefined, (h) =>
        Effect.gen(function* () {
          // Mod additionalContext is queued and injected on the next context hook.
          yield* h.runPrompt("modcontext hello")
          const context = yield* h.runContext()
          expect(context.system).toEqual([{ type: "text", text: "Claude hook context:\n\nmod prompt context" }])
          expect((yield* h.runContext()).system).toEqual([])

          // Mod drop is logged and surfaced as a synthetic notice without failing the prompt hook.
          yield* h.runPrompt("modblock this")
          const notice = h.synthetics.find((item) => item.metadata && (item.metadata as Record<string, unknown>).blocked === true)
          expect(notice).toMatchObject({
            sessionID,
            text: "Claude hook blocked this prompt: blocked by mod",
            description: "Claude hook notice",
            resume: false,
          })
          const logs = yield* h.logs()
          expect(logs).toContain("UserPromptSubmit hook blocked a prompt")

          // Stop hook: first idle admits a synthetic continuation with the reason, second pass sees stopHookActive.
          const before = h.synthetics.length
          yield* h.runIdle()
          expect(h.synthetics).toHaveLength(before + 1)
          expect(h.synthetics[h.synthetics.length - 1]).toMatchObject({
            sessionID,
            text: "keep working from mod",
            description: "Claude Stop hook",
            metadata: { source: "claude-runtime", hook: "Stop" },
          })
          yield* h.runIdle()
          expect(h.synthetics).toHaveLength(before + 1)
          // A new user prompt resets the continuation counter.
          yield* h.runPrompt("fresh prompt")
          yield* h.runIdle()
          expect(h.synthetics).toHaveLength(before + 2)
        }),
      )
    } finally {
      fixture.cleanup()
    }
  })

  test("bridges session events from the event stream into the host", async () => {
    const fixture = makeFixture()
    try {
      await withPlugin(fixture, undefined, (h) =>
        Effect.gen(function* () {
          // session.created initializes the mod and exposes its command without any prompt.
          yield* h.offer({ type: "session.created", data: { sessionID } })
          yield* h.waitUntil(() => h.commands.has("modcmd"))
          expect(h.commands.has("modcmd")).toBe(true)
          yield* h.executeCommand("modcmd", "first")
          const firstText = String(h.synthetics[0]?.text)
          expect(firstText).toContain('["start:startup","classic:startup","cmd:first"]')

          // compaction event reaches the mod as session.compact (cache-tax etc. rely on it; fixture ignores it)
          yield* h.offer({ type: "session.compaction.started", data: { sessionID, reason: "auto" } })
          yield* Effect.sleep("30 millis")

          // interruption ends the session in the host; a later command re-initializes it.
          yield* h.offer({ type: "session.execution.interrupted", data: { sessionID, reason: "shutdown" } })
          yield* Effect.sleep("50 millis")
          yield* h.executeCommand("modcmd", "second")
          const secondText = String(h.synthetics[h.synthetics.length - 1]?.text)
          expect(secondText).toContain("end:shutdown")
          expect(secondText).toContain('"start:startup","classic:startup","cmd:first"')
        }),
      )
    } finally {
      fixture.cleanup()
    }
  })
})
