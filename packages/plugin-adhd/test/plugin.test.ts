import { describe, expect, it } from "bun:test"
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { CommandDefinition, CommandInvocation } from "@opencode/plugin/effect/command"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Host } from "@opencode/plugin/host"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import plugin, { COMMAND_NAME, ENTRY_KEY, OFF_VALUE, PLUGIN_ID } from "../src/index.js"
import { alwaysOnInjection, loadRuleset, sessionRuleset, SKILL_PATH } from "../src/ruleset.js"

const sessionID = Session.ID.make("ses_adhd_test")
const ruleset = loadRuleset()!

type AnyEvent = Record<string, any>

interface Harness {
  options: Record<string, unknown>
  entries: Map<string, Map<string, unknown>>
  commands: Map<string, CommandDefinition>
  hooks: Map<string, (event: AnyEvent) => Effect.Effect<void, unknown>>
  prompts: Array<Record<string, unknown>>
  synthetics: Array<Record<string, unknown>>
  failEntries: { value: boolean }
  readEntries(session?: string): Record<string, unknown>
  hasEntry(key?: string, session?: string): boolean
  contextEvent(overrides?: Partial<Record<string, unknown>>): AnyEvent
  runContext(overrides?: Partial<Record<string, unknown>>): Promise<AnyEvent>
  runPrompt(text: string): Promise<void>
  runCommand(text: string): Promise<void>
  runCommandRaw(input: Partial<CommandInvocation>): Promise<void>
}

async function activate(options: Record<string, unknown> = {}): Promise<Harness> {
  const entries = new Map<string, Map<string, unknown>>()
  const commands = new Map<string, CommandDefinition>()
  const hooks = new Map<string, (event: AnyEvent) => Effect.Effect<void, unknown>>()
  const prompts: Array<Record<string, unknown>> = []
  const synthetics: Array<Record<string, unknown>> = []
  const failEntries = { value: false }

  const fake = {
    options,
    command: {
      transform: (callback: (editor: { add: (definition: CommandDefinition) => void }) => void) =>
        Effect.sync(() => {
          callback({ add: (definition) => commands.set(definition.name, definition) })
          return { dispose: Effect.void }
        }),
    },
    session: {
      hook: (name: string, callback: (event: AnyEvent) => Effect.Effect<void, unknown>) =>
        Effect.sync(() => {
          hooks.set(name, callback)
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
      instructions: {
        entry: {
          list: ({ sessionID: id }: { sessionID: string }) =>
            failEntries.value
              ? Effect.fail(new Error("entries unavailable"))
              : Effect.succeed(
                  [...(entries.get(id) ?? new Map<string, unknown>()).entries()].map(([key, value]) => ({
                    key,
                    value,
                  })),
                ),
          put: ({ sessionID: id, key, value }: { sessionID: string; key: string; value: unknown }) =>
            Effect.sync(() => {
              const map = entries.get(id) ?? new Map<string, unknown>()
              map.set(key, value)
              entries.set(id, map)
            }),
          remove: ({ sessionID: id, key }: { sessionID: string; key: string }) =>
            Effect.sync(() => {
              entries.get(id)?.delete(key)
            }),
        },
      },
    },
  }

  await Effect.runPromise(Effect.scoped(plugin.effect(fake as unknown as Context)))

  const readEntries = (session: string = sessionID) =>
    Object.fromEntries(entries.get(session) ?? new Map<string, unknown>())
  const contextEvent = (overrides: Partial<Record<string, unknown>> = {}) => ({
    sessionID,
    model: { providerID: "test", id: "model" },
    agent: "build",
    system: [] as Array<{ type: string; text: string }>,
    messages: [] as unknown[],
    tools: { read: { description: "Read", input: {} } },
    options: {},
    ...overrides,
  })
  const runContext = async (overrides: Partial<Record<string, unknown>> = {}) => {
    const event = contextEvent(overrides)
    const hook = hooks.get("context")
    if (!hook) throw new Error("context hook not registered")
    await Effect.runPromise(hook(event))
    return event
  }
  const runPrompt = async (text: string) => {
    const hook = hooks.get("prompt")
    if (!hook) throw new Error("prompt hook not registered")
    await Effect.runPromise(
      hook({
        sessionID,
        messageID: "msg_test",
        prompt: { text },
        delivery: "steer",
      }),
    )
  }
  const runCommandRaw = async (input: Partial<CommandInvocation>) => {
    const definition = commands.get(COMMAND_NAME)
    if (!definition) throw new Error("command not registered")
    const invocation: CommandInvocation = {
      sessionID,
      prompt: { text: "" },
      delivery: "steer",
      ...input,
    }
    await Effect.runPromise(definition.execute(invocation) as Effect.Effect<void, never, never>)
  }
  const runCommand = (text: string) => runCommandRaw({ prompt: { text } })

  return {
    options,
    entries,
    commands,
    hooks,
    prompts,
    synthetics,
    failEntries,
    readEntries,
    hasEntry: (key = ENTRY_KEY, session = sessionID) => entries.get(session)?.has(key) ?? false,
    contextEvent,
    runContext,
    runPrompt,
    runCommand,
    runCommandRaw,
  }
}

async function tempFlag(content = "") {
  const dir = await mkdtemp(path.join(tmpdir(), "adhd-plugin-"))
  const flag = path.join(dir, ".i-have-adhd-always")
  if (content !== undefined) await writeFile(flag, content)
  return {
    dir,
    flag,
    missing: path.join(dir, "missing-flag"),
    async cleanup() {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

describe("plugin registration", () => {
  it("registers the i-have-adhd command and only the context and prompt hooks", async () => {
    const h = await activate({ flagPath: "/nonexistent/adhd-flag" })
    expect(plugin.id).toBe(PLUGIN_ID)
    expect([...h.commands.keys()]).toEqual([COMMAND_NAME])
    expect([...h.hooks.keys()].sort()).toEqual(["context", "prompt"])
    const description = h.commands.get(COMMAND_NAME)!.description!
    expect(description).toContain("ADHD")
    expect(description).toContain("off")
    expect(description).toContain("toggle")
  })

  it("ships a resolvable server entrypoint", () => {
    const directory = fileURLToPath(new URL("..", import.meta.url))
    const resolved = Host.resolve({ directory })
    expect(resolved.server).toBeString()
    expect(fileURLToPath(resolved.server!)).toBe(path.join(directory, "src", "index.ts"))
    expect(SKILL_PATH).toBe(path.join(directory, "skill", "SKILL.md"))
  })
})

describe("always-on injection", () => {
  it("is off by default (no flag, no option) and leaves requests untouched", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.missing })
      const tools = { read: { description: "Read", input: {} } }
      const messages = [{ id: "m1" }]
      const event = await h.runContext({ tools, messages })
      expect(event.system).toEqual([])
      expect(event.tools).toBe(tools)
      expect(event.messages).toBe(messages)
      expect(event.options).toEqual({})
    } finally {
      await temp.cleanup()
    }
  })

  it("injects the full ruleset as a system part when the opt-in flag exists", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.flag })
      const existing = { type: "text", text: "existing system prompt" }
      const tools = { read: { description: "Read", input: {} } }
      const messages = [{ id: "m1" }]
      const event = await h.runContext({ system: [existing], tools, messages })

      expect(event.system).toHaveLength(2)
      expect(event.system[0]).toBe(existing)
      const injected = event.system[1]!
      expect(injected.type).toBe("text")
      expect(injected.text).toBe(alwaysOnInjection(ruleset, { flagPath: temp.flag, source: "flag" }))
      expect(injected.text.startsWith("ADHD MODE ACTIVE (always-on).")).toBe(true)
      expect(injected.text).toContain("Working memory is small")
      expect(injected.text).toContain("### 1. Lead with the next action")
      expect(injected.text).toContain(`delete ${temp.flag} to turn always-on off for good.`)
      // Other tools and the rest of the request are untouched.
      expect(event.tools).toBe(tools)
      expect(event.tools).toEqual({ read: { description: "Read", input: {} } })
      expect(event.messages).toBe(messages)
      expect(event.options).toEqual({})
    } finally {
      await temp.cleanup()
    }
  })

  it("stops injecting on the next request after the flag is deleted", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.flag })
      const first = await h.runContext()
      expect(first.system).toHaveLength(1)
      await unlink(temp.flag)
      const second = await h.runContext()
      expect(second.system).toEqual([])
    } finally {
      await temp.cleanup()
    }
  })

  it("lets the alwaysOn plugin option override the flag", async () => {
    const temp = await tempFlag()
    try {
      const forcedOff = await activate({ flagPath: temp.flag, alwaysOn: false })
      const offEvent = await forcedOff.runContext()
      expect(offEvent.system).toEqual([])

      const forcedOn = await activate({ flagPath: temp.missing, alwaysOn: true })
      const onEvent = await forcedOn.runContext()
      expect(onEvent.system).toHaveLength(1)
      expect(onEvent.system[0]!.text.startsWith("ADHD MODE ACTIVE (always-on).")).toBe(true)
      expect(onEvent.system[0]!.text).toContain("alwaysOn option")
      expect(onEvent.system[0]!.text).toContain(ruleset)
    } finally {
      await temp.cleanup()
    }
  })

  it("does not inject when the session already carries the ruleset or an OFF entry", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.flag })
      await h.runCommand("on")
      const sessionOn = await h.runContext()
      expect(sessionOn.system).toEqual([])
      expect(h.readEntries()[ENTRY_KEY]).toBe(sessionRuleset(ruleset))

      await h.runCommand("off")
      expect(h.readEntries()[ENTRY_KEY]).toBe(OFF_VALUE)
      const sessionOff = await h.runContext()
      expect(sessionOff.system).toEqual([])
    } finally {
      await temp.cleanup()
    }
  })
})

describe("/i-have-adhd command", () => {
  it("turns the session on and shows a notice without prompting the model", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.missing })
      await h.runCommand("")
      expect(h.readEntries()[ENTRY_KEY]).toBe(sessionRuleset(ruleset))
      expect(h.readEntries()[ENTRY_KEY]).toContain("ADHD MODE ACTIVE (session).")
      expect(h.prompts).toEqual([])
      expect(h.synthetics).toHaveLength(1)
      expect(h.synthetics[0]).toMatchObject({
        sessionID,
        text: "ADHD mode is on for this session.",
        description: "ADHD mode is on for this session.",
        resume: false,
      })
      const event = await h.runContext()
      expect(event.system).toEqual([])
    } finally {
      await temp.cleanup()
    }
  })

  it("turns off without a flag by removing the entry, and with a flag by storing OFF", async () => {
    const temp = await tempFlag()
    try {
      const plain = await activate({ flagPath: temp.missing })
      await plain.runCommand("on")
      expect(plain.hasEntry()).toBe(true)
      await plain.runCommand("off")
      expect(plain.hasEntry()).toBe(false)
      expect(plain.synthetics.at(-1)).toMatchObject({ text: "ADHD mode is off for this session." })
      expect((await plain.runContext()).system).toEqual([])

      const flagged = await activate({ flagPath: temp.flag })
      await flagged.runCommand("off")
      expect(flagged.readEntries()[ENTRY_KEY]).toBe(OFF_VALUE)
      expect((await flagged.runContext()).system).toEqual([])
      await flagged.runCommand("on")
      expect(flagged.readEntries()[ENTRY_KEY]).toBe(sessionRuleset(ruleset))
      expect((await flagged.runContext()).system).toEqual([])
    } finally {
      await temp.cleanup()
    }
  })

  it("toggles on and off and reports status", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.flag })
      await h.runCommand("status")
      expect(h.synthetics.at(-1)!.text).toBe(`ADHD mode is on (always-on flag: ${temp.flag}).`)
      expect(h.hasEntry()).toBe(false)

      await h.runCommand("toggle")
      expect(h.readEntries()[ENTRY_KEY]).toBe(OFF_VALUE)
      expect(h.synthetics.at(-1)!.text).toBe("ADHD mode is off for this session.")
      await h.runCommand("status")
      expect(h.synthetics.at(-1)!.text).toBe("ADHD mode is off.")

      await h.runCommand("toggle")
      expect(h.readEntries()[ENTRY_KEY]).toBe(sessionRuleset(ruleset))
      expect(h.synthetics.at(-1)!.text).toBe("ADHD mode is on for this session.")
      await h.runCommand("status")
      expect(h.synthetics.at(-1)!.text).toBe("ADHD mode is on for this session.")

      await h.runCommand("toggle")
      expect(h.readEntries()[ENTRY_KEY]).toBe(OFF_VALUE)
    } finally {
      await temp.cleanup()
    }
  })

  it("reports status when off and when forced on by option", async () => {
    const temp = await tempFlag()
    try {
      const plain = await activate({ flagPath: temp.missing })
      await plain.runCommand("status")
      expect(plain.synthetics.at(-1)!.text).toBe("ADHD mode is off.")

      const option = await activate({ flagPath: temp.missing, alwaysOn: true })
      await option.runCommand("status")
      expect(option.synthetics.at(-1)!.text).toBe("ADHD mode is on (always-on via plugin option).")
    } finally {
      await temp.cleanup()
    }
  })

  it("forwards free text as a prompt after enabling the session", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.missing })
      const files = [{ mime: "text/plain", name: "a.txt", data: "x" }]
      await h.runCommandRaw({
        prompt: { text: "explain this bug", files: files as never },
        delivery: "queue",
      })
      expect(h.readEntries()[ENTRY_KEY]).toBe(sessionRuleset(ruleset))
      expect(h.prompts).toHaveLength(1)
      expect(h.prompts[0]).toEqual({
        sessionID,
        text: "explain this bug",
        files,
        delivery: "queue",
      })
      expect(h.synthetics).toEqual([])
    } finally {
      await temp.cleanup()
    }
  })
})

describe("stop adhd mode / normal mode", () => {
  it("turns off a session-enabled mode when the user says stop", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.missing })
      await h.runCommand("on")
      expect(h.hasEntry()).toBe(true)
      await h.runPrompt("stop adhd mode")
      expect(h.hasEntry()).toBe(false)
      expect(h.prompts).toEqual([])
    } finally {
      await temp.cleanup()
    }
  })

  it("suppresses always-on mode for the session and survives later requests", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.flag })
      expect((await h.runContext()).system).toHaveLength(1)
      await h.runPrompt("  Normal mode. ")
      expect(h.readEntries()[ENTRY_KEY]).toBe(OFF_VALUE)
      expect((await h.runContext()).system).toEqual([])
      expect((await h.runContext()).system).toEqual([])
    } finally {
      await temp.cleanup()
    }
  })

  it("ignores unrelated prompts and does nothing when already off", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.missing })
      await h.runCommand("on")
      await h.runPrompt("please explain why stop adhd mode is written here")
      expect(h.readEntries()[ENTRY_KEY]).toBe(sessionRuleset(ruleset))

      const off = await activate({ flagPath: temp.missing })
      await off.runPrompt("normal mode")
      expect(off.hasEntry()).toBe(false)
      expect(off.readEntries()).toEqual({})
    } finally {
      await temp.cleanup()
    }
  })

  it("does not create an OFF entry when always-on is disabled by option", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.flag, alwaysOn: false })
      await h.runPrompt("normal mode")
      expect(h.hasEntry()).toBe(false)
      expect((await h.runContext()).system).toEqual([])
    } finally {
      await temp.cleanup()
    }
  })
})

describe("failure safety", () => {
  it("never breaks a request or prompt when the instruction store fails", async () => {
    const temp = await tempFlag()
    try {
      const h = await activate({ flagPath: temp.flag })
      h.failEntries.value = true
      const event = await h.runContext()
      expect(event.system).toEqual([])
      await h.runPrompt("stop adhd mode")
      expect(h.hasEntry()).toBe(false)
    } finally {
      await temp.cleanup()
    }
  })
})
