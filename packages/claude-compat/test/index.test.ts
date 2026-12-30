import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  ClaudeCompatError,
  discoverClaudePlugin,
  parseMarketplace,
  planLocalMarketplaceInstall,
  readClaudeMarketplace,
} from "../src/index"

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "claude-compat-"))
  const plugin = path.join(root, "plugins", "demo")
  mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true })
  mkdirSync(path.join(plugin, "commands"), { recursive: true })
  mkdirSync(path.join(plugin, "agents"), { recursive: true })
  mkdirSync(path.join(plugin, "skills", "review"), { recursive: true })
  writeFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({
    name: "demo-plugin",
    version: "1.2.3",
    description: "Demo Claude plugin",
    mcpServers: { local: { command: "demo-mcp" } },
  }))
  writeFileSync(path.join(plugin, "commands", "hello.md"), "---\ndescription: Say hello\n---\nSay hello to $ARGUMENTS")
  writeFileSync(path.join(plugin, "agents", "helper.md"), "---\nname: helper\ndescription: Helps\n---\nBe helpful.")
  writeFileSync(path.join(plugin, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review code\n---\nReview carefully.")
  writeFileSync(path.join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { shared: { url: "https://mcp.example" } } }))
  mkdirSync(path.join(plugin, "hooks"), { recursive: true })
  writeFileSync(path.join(plugin, "hooks", "hooks.json"), JSON.stringify({ PreToolUse: [] }))
  mkdirSync(path.join(root, ".claude-plugin"), { recursive: true })
  writeFileSync(path.join(root, ".claude-plugin", "marketplace.json"), JSON.stringify({
    name: "demo-market",
    plugins: [{ name: "demo-plugin", source: "./plugins/demo", description: "Demo" }],
  }))
  return { root, plugin }
}

describe("Claude plugin compatibility", () => {
  test("discovers commands, agents, skills, MCP servers and hooks unchanged", () => {
    const { root, plugin } = fixture()
    try {
      const descriptor = discoverClaudePlugin(plugin)
      expect(descriptor.name).toBe("demo-plugin")
      expect(descriptor.version).toBe("1.2.3")
      expect(descriptor.commands.map((c) => [c.name, c.description])).toEqual([["hello", "Say hello"]])
      expect(descriptor.commands[0].content).toBe("Say hello to $ARGUMENTS")
      expect(descriptor.agents.map((c) => c.name)).toEqual(["helper"])
      expect(descriptor.skills.map((c) => c.name)).toEqual(["review"])
      expect(Object.keys(descriptor.mcpServers).sort()).toEqual(["local", "shared"])
      expect(descriptor.hooks).toEqual({ PreToolUse: [] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("parses marketplace and plans a local plugin install", () => {
    const { root } = fixture()
    try {
      const market = readClaudeMarketplace(root)
      expect(market.name).toBe("demo-market")
      const plan = planLocalMarketplaceInstall(root, "demo-plugin")
      expect(plan.directory).toBe(path.join(root, "plugins", "demo"))
      expect(() => planLocalMarketplaceInstall(root, "missing")).toThrow(ClaudeCompatError)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("rejects malformed marketplace manifests", () => {
    expect(() => parseMarketplace(null)).toThrow(ClaudeCompatError)
    expect(() => parseMarketplace({ name: "x", plugins: [{ source: "./a" }] })).toThrow(ClaudeCompatError)
  })
})
