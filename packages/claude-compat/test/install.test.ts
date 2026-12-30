import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { installClaudePlugin, readInstalledClaudePlugins, uninstallClaudePlugin } from "../src/install"

function makePlugin() {
  const root = mkdtempSync(path.join(tmpdir(), "claude-install-"))
  const plugin = path.join(root, "plugin")
  mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true })
  mkdirSync(path.join(plugin, "commands"), { recursive: true })
  mkdirSync(path.join(plugin, "agents"), { recursive: true })
  mkdirSync(path.join(plugin, "skills", "review"), { recursive: true })
  writeFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({
    name: "Demo Plugin", version: "0.2.0", mcpServers: { fs: { command: "npx", args: ["-y", "demo-mcp"], env: { TOKEN: "x" } } },
  }))
  writeFileSync(path.join(plugin, "commands", "hello.md"), "---\ndescription: Say hello\n---\nSay hello to $ARGUMENTS")
  writeFileSync(path.join(plugin, "agents", "helper.md"), "---\nname: helper\ndescription: Helps\n---\nBe helpful.")
  writeFileSync(path.join(plugin, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review\n---\nDo review.")
  const config = path.join(root, "config")
  return { root, plugin, config }
}

describe("Claude plugin installer", () => {
  test("installs plugin into native OpenCode files", () => {
    const { root, plugin, config } = makePlugin()
    try {
      const installed = installClaudePlugin(plugin, config)
      expect(installed.name).toBe("Demo Plugin")
      expect(existsSync(path.join(config, "skills", "demo-plugin-review", "SKILL.md"))).toBe(true)
      const command = readFileSync(path.join(config, "commands", "demo-plugin-hello.md"), "utf8")
      expect(command).toContain("Say hello to $ARGUMENTS")
      expect(command).toContain('description: "Say hello"')
      expect(existsSync(path.join(config, "agents", "demo-plugin-helper.md"))).toBe(true)
      const opencode = JSON.parse(readFileSync(path.join(config, "opencode.json"), "utf8"))
      expect(opencode.mcp.servers["demo-plugin--fs"]).toEqual({ type: "local", command: ["npx", "-y", "demo-mcp"], environment: { TOKEN: "x" } })
      expect(readInstalledClaudePlugins(config).plugins["demo-plugin"].version).toBe("0.2.0")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("uninstalls and preserves unrelated OpenCode config", () => {
    const { root, plugin, config } = makePlugin()
    try {
      mkdirSync(config, { recursive: true })
      writeFileSync(path.join(config, "opencode.json"), JSON.stringify({ mcp: { servers: { existing: { type: "remote", url: "https://x" } } } }, null, 2))
      installClaudePlugin(plugin, config)
      expect(uninstallClaudePlugin("Demo Plugin", config)).toBe(true)
      expect(existsSync(path.join(config, "skills", "demo-plugin-review"))).toBe(false)
      expect(existsSync(path.join(config, "commands", "demo-plugin-hello.md"))).toBe(false)
      const opencode = JSON.parse(readFileSync(path.join(config, "opencode.json"), "utf8"))
      expect(Object.keys(opencode.mcp.servers)).toEqual(["existing"])
      expect(uninstallClaudePlugin("Demo Plugin", config)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
