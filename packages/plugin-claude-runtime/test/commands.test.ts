import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  expandClaudeCommand,
  loadClaudeCommands,
  parseClaudeCommandFile,
  parseClaudeFrontmatter,
  toOpenCodeCommand,
  tokenizeClaudeCommandArgs,
} from "../src/commands"

function tempTree(files: Record<string, string>): { readonly root: string; readonly cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), "claude-commands-"))
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

describe("Claude command frontmatter and files", () => {
  test("parses YAML-ish frontmatter values, lists and block scalars", () => {
    const parsed = parseClaudeFrontmatter(
      [
        "---",
        "description: Review a pull request",
        "argument-hint: [pr-number] [--fast]",
        "allowed-tools:",
        "  - Read",
        "  - Bash(git diff:*)",
        'model: "claude-sonnet-5"',
        "disable-model-invocation: true",
        "tags: [review, git]",
        "notes: >",
        "  line one",
        "  line two",
        "---",
        "",
        "Body text",
      ].join("\n"),
    )
    expect(parsed.data.description).toBe("Review a pull request")
    expect(parsed.data["argument-hint"]).toBe("[pr-number] [--fast]")
    expect(parsed.data["allowed-tools"]).toEqual(["Read", "Bash(git diff:*)"])
    expect(parsed.data.model).toBe("claude-sonnet-5")
    expect(parsed.data["disable-model-invocation"]).toBe(true)
    expect(parsed.data.tags).toEqual(["review", "git"])
    expect(parsed.data.notes).toBe("line one line two")
    expect(parsed.body).toBe("\nBody text")
    expect(parseClaudeFrontmatter("no frontmatter here").data).toEqual({})
  })

  test("parses command files: nested names, frontmatter overrides and body fallbacks", () => {
    const tree = tempTree({
      "commands/pr/review.md": [
        "---",
        "description: Review a pull request",
        "argument-hint: <pr-number>",
        "allowed-tools: Read, Write, Bash(git diff:*)",
        "model: opus",
        "disable-model-invocation: true",
        "---",
        "",
        "Review PR #$1 in depth.",
        "Second line.",
      ].join("\n"),
      "commands/deploy.md": [
        "---",
        "name: ship",
        "---",
        "# Ship it",
        "",
        "Deploy $ARGUMENTS now.",
      ].join("\n"),
      "commands/plain.md": "\nFirst paragraph description\n\nDo $ARGUMENTS",
    })
    try {
      const review = parseClaudeCommandFile(path.join(tree.root, "commands", "pr", "review.md"), path.join(tree.root, "commands"))
      expect(review).toMatchObject({
        kind: "command",
        name: "pr:review",
        description: "Review a pull request",
        relativePath: "pr/review.md",
        argumentHint: "<pr-number>",
        allowedTools: ["Read", "Write", "Bash(git diff:*)"],
        model: "opus",
        disableModelInvocation: true,
      })
      expect(review.template).toBe("Review PR #$1 in depth.\nSecond line.")

      const loaded = loadClaudeCommands(path.join(tree.root, "commands"))
      expect(loaded.map((command) => command.name)).toEqual(["plain", "pr:review", "ship"])
      const deploy = loaded.find((command) => command.relativePath === "deploy.md")
      expect(deploy?.name).toBe("ship")
      expect(deploy?.description).toBe("Deploy $ARGUMENTS now.")
      expect(deploy?.template).toBe("# Ship it\n\nDeploy $ARGUMENTS now.")
      const plain = loaded.find((command) => command.name === "plain")
      expect(plain?.description).toBe("First paragraph description")
      expect(plain?.disableModelInvocation).toBe(false)
      expect(loadClaudeCommands(path.join(tree.root, "missing"))).toEqual([])
    } finally {
      tree.cleanup()
    }
  })
})

describe("Claude command expansion and projection", () => {
  test("tokenizes quoted and escaped arguments", () => {
    expect(tokenizeClaudeCommandArgs("one two")).toEqual(["one", "two"])
    expect(tokenizeClaudeCommandArgs(`"hello world" 'single quoted' escaped\\ space`)).toEqual([
      "hello world",
      "single quoted",
      "escaped space",
    ])
    expect(tokenizeClaudeCommandArgs("  ")).toEqual([])
  })

  test("expands $ARGUMENTS, positional and indexed placeholders plus plugin root", () => {
    const template = [
      "all=[$ARGUMENTS]",
      "first=[$1] second=[$2] missing=[$3]",
      "zero=[$ARGUMENTS[0]] one=[$ARGUMENTS[1]]",
      "root=[${CLAUDE_PLUGIN_ROOT}]",
    ].join("\n")
    const expanded = expandClaudeCommand(template, `"alpha beta" gamma`, { pluginRoot: "/plugin" })
    expect(expanded).toBe(
      [
        'all=["alpha beta" gamma]',
        "first=[alpha beta] second=[gamma] missing=[]",
        "zero=[alpha beta] one=[gamma]",
        "root=[/plugin]",
      ].join("\n"),
    )
    const command = {
      kind: "command" as const,
      name: "greet",
      description: "Greet",
      file: "/commands/greet.md",
      relativePath: "greet.md",
      template: "Say hello to $ARGUMENTS",
      allowedTools: [],
      disableModelInvocation: false,
      frontmatter: {},
    }
    expect(expandClaudeCommand(command, "Ada Lovelace")).toBe("Say hello to Ada Lovelace")
    expect(expandClaudeCommand(command)).toBe("Say hello to ")
  })

  test("projects commands into OpenCode command definitions", () => {
    const command = {
      kind: "command" as const,
      name: "review",
      description: "Review a PR",
      file: "/commands/review.md",
      relativePath: "review.md",
      template: "Review $ARGUMENTS",
      argumentHint: "<pr>",
      allowedTools: ["Read"],
      model: "opus",
      disableModelInvocation: false,
      frontmatter: {},
    }
    expect(toOpenCodeCommand(command)).toEqual({
      name: "review",
      description: "Review a PR",
      template: "Review $ARGUMENTS",
      argumentHint: "<pr>",
      model: "opus",
    })
    expect(toOpenCodeCommand(command, { namespace: "demo" }).name).toBe("demo:review")
  })
})
