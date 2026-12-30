import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ClaudeCompatError } from "../src/index"
import { uninstallClaudePlugin } from "../src/install"
import {
  installClaudePluginFromMarketplace,
  installClaudePluginFromPath,
  isClaudeMarketplace,
  isClaudePluginDirectory,
  listInstalledClaudePlugins,
} from "../src/operations"

function writePlugin(dir: string, name: string, version = "1.0.0", body = "Do the thing.") {
  mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true })
  mkdirSync(path.join(dir, "commands"), { recursive: true })
  mkdirSync(path.join(dir, "skills", "review"), { recursive: true })
  writeFileSync(
    path.join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name, version, mcpServers: { mcp: { command: "demo-mcp" } } }),
  )
  writeFileSync(path.join(dir, "commands", "run.md"), `---\ndescription: Run ${name}\n---\n${body}`)
  writeFileSync(path.join(dir, "skills", "review", "SKILL.md"), `---\nname: review\ndescription: Review\n---\n${body}`)
}

function makeMarketplace(plugins: string[]) {
  const root = mkdtempSync(path.join(tmpdir(), "claude-ops-"))
  const marketplace = path.join(root, "marketplace")
  mkdirSync(path.join(marketplace, ".claude-plugin"), { recursive: true })
  for (const name of plugins) writePlugin(path.join(marketplace, "plugins", name), name)
  writeFileSync(
    path.join(marketplace, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: "local-market",
      plugins: plugins.map((name) => ({ name, source: `./plugins/${name}` })),
    }),
  )
  return { root, marketplace, config: path.join(root, "config") }
}

describe("Claude plugin operations", () => {
  test("detects plugin and marketplace directories", () => {
    const { root, marketplace } = makeMarketplace(["alpha"])
    try {
      expect(isClaudeMarketplace(marketplace)).toBe(true)
      expect(isClaudePluginDirectory(marketplace)).toBe(false)
      expect(isClaudePluginDirectory(path.join(marketplace, "plugins", "alpha"))).toBe(true)
      expect(isClaudePluginDirectory(path.join(root, "missing"))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("installs a plugin from a marketplace by name and records its marketplace", () => {
    const { root, marketplace, config } = makeMarketplace(["alpha", "beta"])
    try {
      const installed = installClaudePluginFromMarketplace(marketplace, "beta", config)
      expect(installed.name).toBe("beta")
      expect(installed.version).toBe("1.0.0")
      expect(installed.marketplace).toBe("local-market")
      expect(existsSync(path.join(config, "commands", "beta-run.md"))).toBe(true)
      expect(existsSync(path.join(config, "skills", "beta-review", "SKILL.md"))).toBe(true)
      expect(readFileSync(path.join(config, "opencode.json"), "utf8")).toContain("beta--mcp")

      const listed = listInstalledClaudePlugins(config)
      expect(listed.map((plugin) => [plugin.name, plugin.marketplace])).toEqual([["beta", "local-market"]])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("requires a plugin name when a marketplace has several plugins and supports the only one otherwise", () => {
    const multi = makeMarketplace(["alpha", "beta"])
    const single = makeMarketplace(["solo"])
    try {
      expect(() => installClaudePluginFromPath(multi.marketplace, multi.config)).toThrow(ClaudeCompatError)
      expect(() => installClaudePluginFromPath(multi.marketplace, multi.config)).toThrow(/multiple plugins/)
      expect(() => installClaudePluginFromPath(multi.marketplace, multi.config, "missing")).toThrow(
        /Plugin not found in marketplace/,
      )

      const installed = installClaudePluginFromPath(single.marketplace, single.config)
      expect(installed.name).toBe("solo")
      expect(installed.marketplace).toBe("local-market")
    } finally {
      rmSync(multi.root, { recursive: true, force: true })
      rmSync(single.root, { recursive: true, force: true })
    }
  })

  test("installs a plugin directory directly and rejects unrelated directories", () => {
    const { root, marketplace, config } = makeMarketplace(["alpha"])
    const empty = path.join(root, "empty")
    mkdirSync(empty)
    try {
      const pluginDirectory = path.join(marketplace, "plugins", "alpha")
      const installed = installClaudePluginFromPath(pluginDirectory, config)
      expect(installed.name).toBe("alpha")
      expect(installed.marketplace).toBeUndefined()
      expect(existsSync(path.join(config, "commands", "alpha-run.md"))).toBe(true)

      expect(() => installClaudePluginFromPath(empty, config)).toThrow(/Not a Claude plugin or marketplace/)
      expect(() => installClaudePluginFromPath(path.join(root, "nope"), config)).toThrow(/not found/)
      expect(() => installClaudePluginFromPath(pluginDirectory, config, "other")).toThrow(/found alpha/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("reinstalling upgrades files in place without deleting the fresh install", () => {
    const { root, config } = makeMarketplace(["alpha"])
    const pluginDirectory = path.join(root, "marketplace", "plugins", "alpha")
    try {
      installClaudePluginFromPath(pluginDirectory, config)
      writeFileSync(path.join(pluginDirectory, "commands", "run.md"), "---\ndescription: Run v2\n---\nSecond body")
      writeFileSync(path.join(pluginDirectory, "commands", "extra.md"), "---\ndescription: Extra\n---\nExtra body")
      writePlugin(pluginDirectory, "alpha", "2.0.0", "Second body")

      const reinstalled = installClaudePluginFromPath(pluginDirectory, config)
      expect(reinstalled.version).toBe("2.0.0")
      expect(readFileSync(path.join(config, "commands", "alpha-run.md"), "utf8")).toContain("Second body")
      expect(existsSync(path.join(config, "commands", "alpha-extra.md"))).toBe(true)
      expect(existsSync(path.join(config, "skills", "alpha-review", "SKILL.md"))).toBe(true)
      expect(listInstalledClaudePlugins(config)).toHaveLength(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("installs an MCP-only plugin into a fresh config directory", () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-ops-"))
    const plugin = path.join(root, "plugin")
    const config = path.join(root, "missing", "config")
    try {
      mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true })
      writeFileSync(
        path.join(plugin, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "mcp-only", mcpServers: { remote: { url: "https://mcp.example" } } }),
      )
      const installed = installClaudePluginFromPath(plugin, config)
      expect(installed.mcpServers).toEqual(["mcp-only--remote"])
      const opencode = JSON.parse(readFileSync(path.join(config, "opencode.json"), "utf8"))
      expect(opencode.mcp.servers["mcp-only--remote"]).toEqual({ type: "remote", url: "https://mcp.example" })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("leaves the previous install intact when opencode.json cannot be parsed", () => {
    const { root, config } = makeMarketplace(["alpha"])
    const pluginDirectory = path.join(root, "marketplace", "plugins", "alpha")
    try {
      installClaudePluginFromPath(pluginDirectory, config)
      writeFileSync(path.join(config, "opencode.json"), "{ not json")
      expect(() => installClaudePluginFromPath(pluginDirectory, config)).toThrow(/Cannot parse/)
      expect(existsSync(path.join(config, "commands", "alpha-run.md"))).toBe(true)
      expect(listInstalledClaudePlugins(config).map((plugin) => plugin.name)).toEqual(["alpha"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("reinstalling drops MCP servers that the new version no longer declares", () => {
    const { root, config } = makeMarketplace(["alpha"])
    const pluginDirectory = path.join(root, "marketplace", "plugins", "alpha")
    try {
      installClaudePluginFromPath(pluginDirectory, config)
      writePlugin(pluginDirectory, "alpha", "2.0.0")
      writeFileSync(
        path.join(pluginDirectory, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "alpha", version: "2.0.0" }),
      )
      const reinstalled = installClaudePluginFromPath(pluginDirectory, config)
      expect(reinstalled.mcpServers).toEqual([])
      const opencode = JSON.parse(readFileSync(path.join(config, "opencode.json"), "utf8"))
      expect(opencode.mcp?.servers ?? {}).toEqual({})
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("uninstall removes a marketplace-installed plugin and keeps config tidy", () => {
    const { root, marketplace, config } = makeMarketplace(["alpha"])
    try {
      installClaudePluginFromMarketplace(marketplace, "alpha", config)
      expect(uninstallClaudePlugin("alpha", config)).toBe(true)
      expect(listInstalledClaudePlugins(config)).toEqual([])
      expect(existsSync(path.join(config, "commands", "alpha-run.md"))).toBe(false)
      expect(existsSync(path.join(config, "skills", "alpha-review"))).toBe(false)
      const opencode = JSON.parse(readFileSync(path.join(config, "opencode.json"), "utf8"))
      expect(opencode.mcp?.servers ?? {}).toEqual({})
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
