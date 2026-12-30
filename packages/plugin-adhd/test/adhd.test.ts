import { describe, expect, it } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  alwaysOnState,
  describeMode,
  injectionText,
  isStopPhrase,
  parseCommand,
  parseOptions,
  resolveFlagPath,
  resolveMode,
  sessionValue,
} from "../src/adhd.js"
import {
  alwaysOnHeader,
  alwaysOnInjection,
  alwaysOnOptionHeader,
  loadRuleset,
  sessionHeader,
  sessionRuleset,
  stripFrontmatter,
  FLAG_FILE,
  OFF_VALUE,
  SKILL_PATH,
} from "../src/ruleset.js"

describe("ruleset", () => {
  it("ships the canonical skill body without frontmatter", () => {
    const ruleset = loadRuleset()
    expect(ruleset).toBeString()
    expect(ruleset).not.toContain("---")
    expect(ruleset).not.toContain("disable-model-invocation")
    expect(ruleset).not.toContain("name: i-have-adhd")
    expect(ruleset!.startsWith("# i-have-adhd")).toBe(true)
    expect(ruleset).toContain("## Persistence")
    expect(ruleset).toContain("These rules apply to every response for the rest of the session")
    for (const rule of [
      "### 1. Lead with the next action",
      "### 2. Number multi-step tasks",
      "### 3. End with one concrete next action",
      "### 4. Suppress tangents",
      "### 5. Restate state every turn",
      "### 6. Give specific time estimates",
      "### 7. Make completed work visible",
      "### 8. Matter-of-fact tone for errors",
      "### 9. Cap lists to 5 items",
      "### 10. No preamble, no recap, no closing pleasantries",
      "## When to break the rules",
      "## Pre-send check",
    ]) {
      expect(ruleset).toContain(rule)
    }
  })

  it("matches the packaged SKILL.md after stripping frontmatter", async () => {
    const raw = await readFile(SKILL_PATH, "utf8")
    expect(loadRuleset(SKILL_PATH)).toBe(stripFrontmatter(raw))
  })

  it("strips YAML frontmatter with trailing whitespace and trailing newlines", () => {
    expect(stripFrontmatter("---   \nname: fixture\n--- \t\nFixture body.\n")).toBe("Fixture body.")
    expect(stripFrontmatter("---\r\nname: fixture\r\n---\r\n\r\nBody.\r\n\r\n")).toBe("Body.")
    expect(stripFrontmatter("No frontmatter.\n\n")).toBe("No frontmatter.")
  })

  it("keeps the content when frontmatter is unclosed", () => {
    const raw = "---\nname: fixture\nFixture body, fence never closed.\n"
    expect(stripFrontmatter(raw)).toBe(raw.replace(/(?:\r?\n)+$/, ""))
  })

  it("returns undefined when the skill file is missing or empty", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "adhd-skill-"))
    try {
      expect(loadRuleset(path.join(dir, "missing.md"))).toBeUndefined()
      const empty = path.join(dir, "empty.md")
      await writeFile(empty, "---\nname: x\n---\n\n")
      expect(loadRuleset(empty)).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("builds the always-on and session texts", () => {
    const ruleset = "RULES"
    const flag = "/tmp/config/opencode/.i-have-adhd-always"
    const flagHeader = alwaysOnHeader(flag)
    expect(flagHeader).toContain("ADHD MODE ACTIVE (always-on)")
    expect(flagHeader).toContain(flag)
    expect(flagHeader).toContain('"stop adhd mode" or "normal mode"')
    expect(alwaysOnInjection(ruleset, { flagPath: flag, source: "flag" })).toBe(`${flagHeader}\n\nRULES`)
    const optionHeader = alwaysOnOptionHeader()
    expect(optionHeader).toContain("alwaysOn option")
    expect(alwaysOnInjection(ruleset, { flagPath: flag, source: "option" })).toBe(`${optionHeader}\n\nRULES`)
    expect(sessionHeader()).toContain("ADHD MODE ACTIVE (session)")
    expect(sessionRuleset(ruleset)).toBe(`${sessionHeader()}\n\nRULES`)
    expect(sessionValue(ruleset)).toBe(sessionRuleset(ruleset))
  })
})

describe("options and flag", () => {
  it("parses only supported option values", () => {
    expect(parseOptions(undefined)).toEqual({})
    expect(parseOptions({})).toEqual({})
    expect(parseOptions({ alwaysOn: true, flagPath: "/x/flag", other: 1 })).toEqual({
      alwaysOn: true,
      flagPath: "/x/flag",
    })
    expect(parseOptions({ alwaysOn: "yes", flagPath: "" })).toEqual({})
  })

  it("resolves the flag path like OpenCode's config directory", () => {
    const home = "/home/tester"
    expect(resolveFlagPath({}, {}, home)).toBe(path.join(home, ".config", "opencode", FLAG_FILE))
    expect(resolveFlagPath({}, { XDG_CONFIG_HOME: "/xdg" }, home)).toBe(path.join("/xdg", "opencode", FLAG_FILE))
    expect(resolveFlagPath({}, { XDG_CONFIG_HOME: "/xdg", OPENCODE_CONFIG_DIR: "/custom" }, home)).toBe(
      path.join("/custom", FLAG_FILE),
    )
    expect(resolveFlagPath({ flagPath: "/explicit/flag" }, { OPENCODE_CONFIG_DIR: "/custom" }, home)).toBe(
      "/explicit/flag",
    )
  })

  it("is off by default and on only with the flag or an explicit option", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "adhd-flag-"))
    try {
      const flag = path.join(dir, FLAG_FILE)
      expect(alwaysOnState({ flagPath: flag })).toMatchObject({ active: false, source: "none", flagPath: flag })
      await writeFile(flag, "")
      expect(alwaysOnState({ flagPath: flag })).toMatchObject({ active: true, source: "flag", flagPath: flag })
      expect(alwaysOnState({ alwaysOn: true, flagPath: flag })).toMatchObject({ active: true, source: "option" })
      expect(alwaysOnState({ alwaysOn: true, flagPath: path.join(dir, "missing") })).toMatchObject({
        active: true,
        source: "option",
      })
      expect(alwaysOnState({ alwaysOn: false, flagPath: flag })).toMatchObject({ active: false, source: "none" })
      expect(alwaysOnState({ flagPath: flag }, {}, dir, () => false)).toMatchObject({ active: false, source: "none" })
      expect(
        alwaysOnState({ flagPath: flag }, {}, dir, () => {
          throw new Error("permission denied")
        }),
      ).toMatchObject({ active: false, source: "none" })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("renders the always-on injection for the active source", () => {
    const ruleset = "RULES"
    const flag = "/x/flag"
    expect(injectionText({ active: true, source: "flag", flagPath: flag }, ruleset)).toBe(
      alwaysOnInjection(ruleset, { flagPath: flag, source: "flag" }),
    )
    expect(injectionText({ active: true, source: "option", flagPath: flag }, ruleset)).toBe(
      alwaysOnInjection(ruleset, { flagPath: flag, source: "option" }),
    )
  })
})

describe("mode resolution", () => {
  it("follows the flag when no session entry exists", () => {
    expect(resolveMode(undefined, false)).toBe("off")
    expect(resolveMode(undefined, true)).toBe("always-on")
    expect(resolveMode("", true)).toBe("always-on")
    expect(resolveMode({ enabled: true }, true)).toBe("always-on")
  })

  it("lets a session entry override the flag", () => {
    expect(resolveMode(sessionRuleset("R"), false)).toBe("session")
    expect(resolveMode(sessionRuleset("R"), true)).toBe("session")
    expect(resolveMode(OFF_VALUE, false)).toBe("off")
    expect(resolveMode(OFF_VALUE, true)).toBe("off")
  })

  it("describes each mode for status notices", () => {
    const flag = "/x/flag"
    expect(describeMode("always-on", { active: true, source: "flag", flagPath: flag })).toContain(flag)
    expect(describeMode("always-on", { active: true, source: "option", flagPath: flag })).toContain("plugin option")
    expect(describeMode("session", { active: false, source: "none", flagPath: flag })).toBe(
      "ADHD mode is on for this session.",
    )
    expect(describeMode("off", { active: false, source: "none", flagPath: flag })).toBe("ADHD mode is off.")
  })
})

describe("stop phrases and command parsing", () => {
  it("recognizes explicit stop phrases only", () => {
    for (const phrase of [
      "stop adhd mode",
      "  Stop ADHD Mode. ",
      "normal mode",
      "NORMAL MODE!",
      "disable adhd mode",
      "turn off adhd mode",
    ]) {
      expect(isStopPhrase(phrase)).toBe(true)
    }
    for (const phrase of [
      "",
      "normal",
      "normal mode please",
      "don't stop adhd mode",
      "explain stop adhd mode",
      "adhd",
    ]) {
      expect(isStopPhrase(phrase)).toBe(false)
    }
  })

  it("parses control words and free text", () => {
    expect(parseCommand("")).toEqual({ kind: "on" })
    expect(parseCommand("  on ")).toEqual({ kind: "on" })
    expect(parseCommand("OFF")).toEqual({ kind: "off" })
    expect(parseCommand("normal mode")).toEqual({ kind: "off" })
    expect(parseCommand("stop adhd mode")).toEqual({ kind: "off" })
    expect(parseCommand("Toggle")).toEqual({ kind: "toggle" })
    expect(parseCommand("status")).toEqual({ kind: "status" })
    expect(parseCommand(" explain this bug ")).toEqual({ kind: "prompt", text: "explain this bug" })
    expect(parseCommand("on something")).toEqual({ kind: "prompt", text: "on something" })
  })
})
