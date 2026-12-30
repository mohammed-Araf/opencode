import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildClaudeHookInput } from "../src/events"
import {
  compileClaudeMatcher,
  hooksKind,
  matcherValueForEvent,
  matchesClaudeMatcher,
  matchesClassicHookEntry,
  parseHooksConfig,
  resolveHookModules,
  runCommandHook,
} from "../src/hooks"

describe("hooks.json parsing", () => {
  test("parses classic nested hooks with matchers, commands, timeout and statusMessage", () => {
    const parsed = parseHooksConfig({
      description: "classic hooks",
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "check-bash.sh", timeout: 12, statusMessage: "checking..." },
              { type: "command", command: "audit.sh", once: true },
            ],
          },
          { matcher: "Write|Edit", hooks: [{ type: "prompt", prompt: "review" }] },
        ],
        SessionStart: [{ matcher: "startup|resume", hooks: [{ type: "command", command: "inject.sh" }] }],
      },
    })
    expect(parsed.description).toBe("classic hooks")
    expect(parsed.modules).toEqual([])
    expect(parsed.unknownEvents).toEqual([])
    expect(parsed.warnings).toEqual(['hooks.PreToolUse[1].hooks[0]: unsupported hook type "prompt"'])
    expect(parsed.classic).toHaveLength(3)
    const bash = parsed.events.PreToolUse?.[0]
    expect(bash?.matcher).toBe("Bash")
    expect(bash?.hooks).toHaveLength(2)
    expect(bash?.hooks[0]).toMatchObject({
      type: "command",
      command: "check-bash.sh",
      timeoutSeconds: 12,
      statusMessage: "checking...",
    })
    expect(bash?.hooks[1]).toMatchObject({ type: "command", command: "audit.sh", once: true })
    const unsupported = parsed.events.PreToolUse?.[1]?.hooks[0]
    expect(unsupported).toMatchObject({ type: "unsupported", originalType: "prompt" })
    expect(parsed.warnings.join("\n")).toContain('unsupported hook type "prompt"')
    expect(parsed.events.SessionStart?.[0]?.matcher).toBe("startup|resume")
    expect(parsed.events.SessionStart?.[0]?.canonicalEvent).toBe("SessionStart")
    expect(hooksKind(parsed)).toBe("classic")
  })

  test("parses function-hook modules and configs that declare classic hooks and modules together", () => {
    const modulesOnly = parseHooksConfig({
      description: "cache-tax (Mod)",
      modules: ["./register.ts", "./extra/register.tsx"],
    })
    expect(modulesOnly.modules).toEqual(["./register.ts", "./extra/register.tsx"])
    expect(modulesOnly.classic).toEqual([])
    expect(modulesOnly.warnings).toEqual([])
    expect(hooksKind(modulesOnly)).toBe("function-modules")

    const both = parseHooksConfig({
      modules: ["./register.tsx"],
      hooks: {
        session_start: [{ matcher: "startup", hooks: [{ command: "echo hi" }] }],
      },
    })
    expect(both.modules).toEqual(["./register.tsx"])
    expect(both.events.SessionStart?.[0]?.matcher).toBe("startup")
    expect(both.events.SessionStart?.[0]?.hooks[0]).toMatchObject({ type: "command", command: "echo hi" })
    expect(hooksKind(both)).toBe("both")
    expect(hooksKind(parseHooksConfig({}))).toBe("none")
  })

  test("tolerates top-level event maps, bare hooks, unknown events and malformed values", () => {
    const topLevel = parseHooksConfig({
      PreToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: "log.sh" }] }],
    })
    expect(topLevel.events.PreToolUse?.[0]?.matcher).toBe("Read")

    const bare = parseHooksConfig({
      hooks: {
        PostToolUse: [{ type: "command", command: "after.sh" }],
      },
    })
    expect(bare.events.PostToolUse?.[0]?.hooks[0]).toMatchObject({ type: "command", command: "after.sh" })
    expect(bare.events.PostToolUse?.[0]?.matcher).toBeUndefined()

    const malformed = parseHooksConfig({
      modules: [42, ""],
      hooks: {
        NotAnEvent: [{ hooks: [{ type: "command", command: "x" }] }],
        Stop: "nope",
        SessionEnd: [{ hooks: [{ type: "command", command: "  " }, null] }],
      },
    })
    expect(malformed.modules).toEqual([])
    expect(malformed.unknownEvents).toEqual(["NotAnEvent"])
    expect(malformed.warnings).toEqual(
      expect.arrayContaining([
        "hooks.modules[0]: expected a non-empty string path",
        "hooks.modules[1]: expected a non-empty string path",
        "hooks.NotAnEvent: unknown Claude hook event",
        "hooks.Stop: expected an array of hook entries",
        "hooks.SessionEnd[0].hooks[0]: command hook requires a non-empty command",
        "hooks.SessionEnd[0].hooks[1]: hook entry must be an object",
      ]),
    )
    expect(parseHooksConfig("nope").warnings).toEqual(["hooks config must be a JSON object"])
    expect(parseHooksConfig(null).classic).toEqual([])
  })

  test("resolves module paths relative to the hooks directory", () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-hooks-"))
    try {
      const hooksDir = path.join(root, "hooks")
      mkdirSync(hooksDir, { recursive: true })
      writeFileSync(path.join(hooksDir, "register.tsx"), "export const register = () => {}")
      writeFileSync(path.join(root, "root-module.ts"), "export const register = () => {}")
      const refs = resolveHookModules(["./register.tsx", "./missing.ts", "../root-module"], hooksDir)
      expect(refs[0]).toMatchObject({ raw: "./register.tsx", resolved: path.join(hooksDir, "register.tsx"), exists: true })
      expect(refs[1]).toMatchObject({ exists: false })
      // Extensionless references resolve to .ts/.tsx/.js candidates.
      const extensionless = resolveHookModules(["../root-module"], hooksDir)
      expect(extensionless[0]).toMatchObject({ resolved: path.join(root, "root-module.ts"), exists: true })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("Claude hook matchers", () => {
  test("matches whole tool names and case-sensitive patterns", () => {
    expect(matchesClaudeMatcher(undefined, "Bash")).toBe(true)
    expect(matchesClaudeMatcher("", "Bash")).toBe(true)
    expect(matchesClaudeMatcher("*", "Bash")).toBe(true)
    expect(matchesClaudeMatcher("Edit", "Edit")).toBe(true)
    expect(matchesClaudeMatcher("Edit", "MultiEdit")).toBe(false)
    expect(matchesClaudeMatcher("Edit|Write", "Write")).toBe(true)
    expect(matchesClaudeMatcher("mcp__savvy-progress__.*", "mcp__savvy-progress__progress")).toBe(true)
    expect(matchesClaudeMatcher("edit", "Edit")).toBe(false)
    expect(matchesClaudeMatcher("Edit", undefined)).toBe(false)
    expect(matchesClaudeMatcher("[invalid", "[invalid")).toBe(true)
    expect(matchesClaudeMatcher("[invalid", "other")).toBe(false)
    expect(compileClaudeMatcher("[invalid")).toBeUndefined()
  })

  test("selects matcher fields per event and applies entries", () => {
    expect(matcherValueForEvent("PreToolUse", { tool_name: "Bash" })).toBe("Bash")
    expect(matcherValueForEvent("SessionStart", { source: "resume" })).toBe("resume")
    expect(matcherValueForEvent("SessionEnd", { reason: "logout" })).toBe("logout")
    expect(matcherValueForEvent("PreCompact", { trigger: "auto" })).toBe("auto")
    expect(matcherValueForEvent("Notification", { notification_type: "permission_prompt" })).toBe("permission_prompt")
    expect(matcherValueForEvent("SubagentStart", { agent_type: "explore" })).toBe("explore")
    expect(matcherValueForEvent("UserPromptSubmit", { prompt: "hi" })).toBeUndefined()

    const [sessionEntry] = parseHooksConfig({
      hooks: {
        SessionStart: [{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "node hook.mjs" }] }],
      },
    }).events.SessionStart!
    expect(sessionEntry).toBeDefined()
    expect(matchesClassicHookEntry(sessionEntry!, "SessionStart", { source: "startup" })).toBe(true)
    expect(matchesClassicHookEntry(sessionEntry!, "SessionStart", { source: "other" })).toBe(false)
    expect(matchesClassicHookEntry(sessionEntry!, "PreToolUse", { tool_name: "Bash" })).toBe(false)

    const [stopEntry] = parseHooksConfig({
      hooks: { Stop: [{ matcher: "ignored", hooks: [{ type: "command", command: "x.sh" }] }] },
    }).events.Stop!
    // Stop has no matcher field in Claude Code, so its matcher is ignored.
    expect(matchesClassicHookEntry(stopEntry!, "Stop", { stop_hook_active: false })).toBe(true)
  })
})

describe("classic command hook runner", () => {
  test("sends the hook JSON on stdin, exposes plugin env, and parses JSON stdout", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-runner-"))
    try {
      const script = path.join(root, "hook.mjs")
      writeFileSync(
        script,
        `let input = ""
process.stdin.on("data", (chunk) => (input += chunk))
process.stdin.on("end", () => {
  const payload = JSON.parse(input)
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: payload.hook_event_name,
      additionalContext: [process.env.CLAUDE_PLUGIN_ROOT, process.env.CLAUDE_PROJECT_DIR, payload.tool_name, payload.tool_input.command].join("|"),
    },
  }))
})
`,
      )
      const payload = buildClaudeHookInput("PreToolUse", { tool_name: "Bash", tool_input: { command: "pwd" } }, { sessionID: "s1", cwd: root })
      const run = await runCommandHook(
        { type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`, raw: {} },
        payload,
        { pluginRoot: "/plugin/root", projectDir: root, cwd: root, env: { EXTRA: "1" } },
      )
      expect(run.exitCode).toBe(0)
      expect(run.timedOut).toBe(false)
      expect(run.stderr).toBe("")
      const parsed = JSON.parse(run.stdout)
      expect(parsed.hookSpecificOutput.additionalContext).toBe(`/plugin/root|${root}|Bash|pwd`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("reports exit code 2 blocking errors, timeouts and spawn failures without rejecting", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-runner-"))
    try {
      const blocking = path.join(root, "block.mjs")
      writeFileSync(blocking, `process.stderr.write("blocked by fixture\\n"); process.exit(2)`)
      const payload = buildClaudeHookInput("UserPromptSubmit", { prompt: "hi" })
      const failed = await runCommandHook(`${JSON.stringify(process.execPath)} ${JSON.stringify(blocking)}`, payload)
      expect(failed.exitCode).toBe(2)
      expect(failed.stderr.trim()).toBe("blocked by fixture")

      const slow = path.join(root, "slow.mjs")
      writeFileSync(slow, `setTimeout(() => process.stdout.write("late"), 2000)`)
      const timedOut = await runCommandHook(`${JSON.stringify(process.execPath)} ${JSON.stringify(slow)}`, payload, { timeoutMs: 60 })
      expect(timedOut.timedOut).toBe(true)
      expect(timedOut.error).toContain("timed out")

      const missing = await runCommandHook("definitely-not-a-real-command-xyz", payload)
      expect(missing.exitCode).not.toBe(0)
      expect(missing.timedOut).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
