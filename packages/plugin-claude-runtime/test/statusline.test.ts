import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  parseStatusLineConfig,
  parseStatusLineOutput,
  runStatusLineCommand,
  statusLineFromSettings,
  stripTerminalCodes,
} from "../src/statusline"

describe("statusLine configuration parsing", () => {
  test("accepts command statusLine configs and optional padding", () => {
    const parsed = parseStatusLineConfig({
      type: "command",
      command: "~/.claude/statusline.sh",
      padding: 2.4,
      extra: "kept in raw",
    })
    expect(parsed.errors).toEqual([])
    expect(parsed.config).toMatchObject({
      type: "command",
      command: "~/.claude/statusline.sh",
      padding: 2,
    })
    expect(parsed.config?.raw.extra).toBe("kept in raw")

    const minimal = parseStatusLineConfig({ type: "command", command: "bun statusline.ts" })
    expect(minimal.config).toEqual({ type: "command", command: "bun statusline.ts", raw: { type: "command", command: "bun statusline.ts" } })
  })

  test("rejects malformed or unsupported statusLine definitions", () => {
    expect(parseStatusLineConfig(undefined).errors).toEqual(["statusLine must be an object"])
    expect(parseStatusLineConfig("echo hi").errors).toEqual(["statusLine must be an object"])
    expect(parseStatusLineConfig({ type: "script", command: "x" }).errors).toEqual(['unsupported statusLine type "script"'])
    const empty = parseStatusLineConfig({ type: "command", command: "   " })
    expect(empty.config).toBeUndefined()
    expect(empty.errors).toEqual(["statusLine.command must be a non-empty string"])
    const badPadding = parseStatusLineConfig({ type: "command", command: "echo ok", padding: -1 })
    expect(badPadding.config).toBeUndefined()
    expect(badPadding.errors).toEqual(["statusLine.padding must be a non-negative number"])
    expect(parseStatusLineConfig({ command: "echo ok" }).errors).toEqual(['unsupported statusLine type (missing)'])
  })

  test("extracts statusLine from settings without erroring when absent", () => {
    expect(statusLineFromSettings({})).toEqual({ errors: [] })
    expect(statusLineFromSettings({ theme: "dark" })).toEqual({ errors: [] })
    expect(statusLineFromSettings({ statusLine: { type: "command", command: "render.sh" } }).config).toMatchObject({
      type: "command",
      command: "render.sh",
    })
    expect(statusLineFromSettings({ statusLine: { type: "command", command: "" } }).errors).toEqual([
      "statusLine.command must be a non-empty string",
    ])
    expect(statusLineFromSettings(null).errors).toEqual(["settings must be a JSON object"])
  })
})

describe("statusLine output parsing", () => {
  test("parses SGR styles, resets and plain text", () => {
    const parsed = parseStatusLineOutput("\x1b[1;31mGo 42%\x1b[0m · \x1b[2mdim\x1b[22m \x1b[32;1mok\x1b[0m")
    expect(parsed.hasAnsi).toBe(true)
    expect(parsed.plain).toBe("Go 42% · dim ok")
    expect(parsed.lines).toEqual(["Go 42% · dim ok"])
    expect(parsed.segments).toEqual([
      { text: "Go 42%", fg: "red", bold: true },
      { text: " · " },
      { text: "dim", dim: true },
      { text: " " },
      { text: "ok", fg: "green", bold: true },
    ])
    expect(parsed.links).toEqual([])
  })

  test("parses 256-color, truecolor, background and underline codes", () => {
    const parsed = parseStatusLineOutput(
      "\x1b[38;5;196mA\x1b[39m\x1b[38;2;255;0;128mB\x1b[0m\x1b[44mC\x1b[49m\x1b[4mD\x1b[24m",
    )
    expect(parsed.plain).toBe("ABCD")
    expect(parsed.segments).toEqual([
      { text: "A", fg: "ansi256(196)" },
      { text: "B", fg: "#ff0080" },
      { text: "C", bg: "blue" },
      { text: "D", underline: true },
    ])
  })

  test("parses OSC 8 hyperlinks with BEL and ST terminators", () => {
    const bel = parseStatusLineOutput(
      "go: \x1b]8;;https://opencode.ai/console/wrk_1/go\x07dashboard\x1b]8;;\x07!",
    )
    expect(bel.plain).toBe("go: dashboard!")
    expect(bel.links).toEqual([{ text: "dashboard", url: "https://opencode.ai/console/wrk_1/go" }])
    expect(bel.segments).toEqual([
      { text: "go: " },
      { text: "dashboard", href: "https://opencode.ai/console/wrk_1/go" },
      { text: "!" },
    ])

    const st = parseStatusLineOutput("\x1b]8;id=1;https://example.test/usage\x1b\\usage\x1b]8;;\x1b\\")
    expect(st.plain).toBe("usage")
    expect(st.links).toEqual([{ text: "usage", url: "https://example.test/usage" }])
    expect(st.hasAnsi).toBe(true)
  })

  test("keeps the first line as plain, splits lines and strips terminal codes", () => {
    const plain = parseStatusLineOutput("plain status line\n")
    expect(plain.hasAnsi).toBe(false)
    expect(plain.plain).toBe("plain status line")
    expect(plain.segments).toEqual([{ text: "plain status line" }])

    const multi = parseStatusLineOutput("line one  \n\nline two\r\nline three\x1b[0m\n")
    expect(multi.lines).toEqual(["line one", "line two", "line three"])
    expect(multi.plain).toBe("line one")
    expect(stripTerminalCodes("\x1b[31mred\x1b[0m\nsecond")).toBe("red\nsecond")
  })

  test("runs a statusLine command with the Claude JSON payload on stdin and parses its output", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-statusline-"))
    try {
      const script = path.join(root, "statusline.mjs")
      writeFileSync(
        script,
        `let input = ""
process.stdin.on("data", (chunk) => (input += chunk))
process.stdin.on("end", () => {
  const payload = JSON.parse(input)
  process.stdout.write("\\x1b[1;32m" + payload.model.display_name + "\\x1b[0m · ctx " + payload.context.used_percentage + "%\\n")
})
`,
      )
      const config = parseStatusLineConfig({
        type: "command",
        command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
      }).config!
      const result = await runStatusLineCommand(config, {
        hook_event_name: "Status",
        model: { id: "claude-sonnet-5", display_name: "Sonnet 5" },
        context: { used_percentage: 36 },
      })
      expect(result.exitCode).toBe(0)
      expect(result.timedOut).toBe(false)
      expect(result.output.plain).toBe("Sonnet 5 · ctx 36%")
      expect(result.output.segments[0]).toEqual({ text: "Sonnet 5", fg: "green", bold: true })

      const failing = await runStatusLineCommand(
        parseStatusLineConfig({ type: "command", command: "exit 3" }).config!,
        "{}",
      )
      expect(failing.exitCode).toBe(3)
      expect(failing.output.plain).toBe("")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
