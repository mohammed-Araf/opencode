import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  defaultUserConfig,
  loadClaudePlugin,
  loadClaudeRuntimeSnapshot,
  loadClaudeStatusLineSources,
  loadInstalledClaudePlugins,
  readClaudeCodeInstalledPlugins,
  resolveClaudeStatusLine,
} from "../src/loader"

function write(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function tempDir(prefix: string) {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function makeClassicPlugin(root: string) {
  write(
    path.join(root, ".claude-plugin", "plugin.json"),
    JSON.stringify({
      name: "classic-demo",
      version: "1.4.0",
      description: "Classic Claude plugin fixture",
      statusLine: { type: "command", command: "plugin-status.sh", padding: 1 },
      userConfig: {
        language: { type: "string", default: "auto", options: ["auto", "en", "ru"] },
        autoOpen: { type: "string", default: "savvy" },
      },
      mcpServers: { manifest: { command: "mcp-a" } },
    }),
  )
  write(
    path.join(root, "commands", "greet.md"),
    ["---", "description: Greet someone", "argument-hint: <name>", "allowed-tools: Read, Write", "---", "", "Hello $ARGUMENTS!"].join("\n"),
  )
  write(
    path.join(root, "hooks", "hooks.json"),
    JSON.stringify({
      description: "classic hooks",
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh", timeout: 5 }] }],
        SessionStart: [
          {
            matcher: "startup|resume|clear|compact",
            hooks: [{ type: "command", command: "node hooks/always-on.mjs", statusMessage: "Checking flag..." }],
          },
        ],
      },
    }),
  )
  write(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { shared: { url: "https://mcp.example" } } }))
}

function makeFunctionPlugin(root: string) {
  write(
    path.join(root, ".claude-plugin", "plugin.json"),
    JSON.stringify({
      name: "function-demo",
      version: "0.5.0",
      description: "Function-hook Claude plugin fixture",
      keywords: ["mod", "function-hooks"],
    }),
  )
  write(path.join(root, "hooks", "hooks.json"), JSON.stringify({ description: "function hooks", modules: ["./register.tsx"] }))
  write(path.join(root, "hooks", "register.tsx"), "export const register = () => {}\n")
  write(
    path.join(root, "commands", "report.md"),
    ["---", "description: Write a report", "---", "", "Report on $1 with $2"].join("\n"),
  )
  write(
    path.join(root, "settings.json"),
    JSON.stringify({ statusLine: { type: "command", command: "plugin-settings-status.sh" } }),
  )
}

describe("Claude plugin runtime loader", () => {
  test("loads a classic plugin: manifest, commands, hooks, MCP servers, statusLine and userConfig", () => {
    const { root, cleanup } = tempDir("claude-loader-")
    const pluginDir = path.join(root, "classic")
    makeClassicPlugin(pluginDir)
    try {
      const plugin = loadClaudePlugin(pluginDir)
      expect(plugin.name).toBe("classic-demo")
      expect(plugin.version).toBe("1.4.0")
      expect(plugin.description).toBe("Classic Claude plugin fixture")
      expect(plugin.hookKind).toBe("classic")
      expect(plugin.modules).toEqual([])
      expect(plugin.warnings).toEqual([])
      expect(plugin.manifestFile).toBe(path.join(pluginDir, ".claude-plugin", "plugin.json"))
      expect(plugin.commands.map((command) => [command.name, command.description, command.argumentHint])).toEqual([
        ["greet", "Greet someone", "<name>"],
      ])
      expect(plugin.commands[0]?.template).toBe("Hello $ARGUMENTS!")
      expect(plugin.commands[0]?.allowedTools).toEqual(["Read", "Write"])
      expect(plugin.hooks.classic).toHaveLength(2)
      expect(plugin.hooks.events.PreToolUse?.[0]?.matcher).toBe("Bash")
      expect(plugin.hooks.events.SessionStart?.[0]?.hooks[0]).toMatchObject({
        type: "command",
        command: "node hooks/always-on.mjs",
        statusMessage: "Checking flag...",
      })
      expect(plugin.hooksFile).toBe(path.join(pluginDir, "hooks", "hooks.json"))
      expect(plugin.mcpServers).toEqual({ manifest: { command: "mcp-a" }, shared: { url: "https://mcp.example" } })
      expect(plugin.statusLine).toMatchObject({ type: "command", command: "plugin-status.sh", padding: 1 })
      expect(plugin.statusLineFile).toBe(plugin.manifestFile)
      expect(defaultUserConfig(plugin.userConfig)).toEqual({ language: "auto", autoOpen: "savvy" })
    } finally {
      cleanup()
    }
  })

  test("loads a function-hook plugin: modules resolved relative to hooks/, commands and settings statusLine", () => {
    const { root, cleanup } = tempDir("claude-loader-")
    const pluginDir = path.join(root, "function")
    makeFunctionPlugin(pluginDir)
    try {
      const plugin = loadClaudePlugin(pluginDir)
      expect(plugin.name).toBe("function-demo")
      expect(plugin.hookKind).toBe("function-modules")
      expect(plugin.hooks.modules).toEqual(["./register.tsx"])
      expect(plugin.modules).toEqual([
        {
          raw: "./register.tsx",
          resolved: path.join(pluginDir, "hooks", "register.tsx"),
          exists: true,
        },
      ])
      expect(plugin.commands.map((command) => command.name)).toEqual(["report"])
      expect(plugin.statusLine).toMatchObject({ type: "command", command: "plugin-settings-status.sh" })
      expect(plugin.statusLineFile).toBe(path.join(pluginDir, "settings.json"))
      expect(plugin.warnings).toEqual([])
    } finally {
      cleanup()
    }
  })

  test("falls back to root plugin.json and reports malformed manifests and missing modules as warnings", () => {
    const { root, cleanup } = tempDir("claude-loader-")
    const rootManifest = path.join(root, "root-manifest")
    write(path.join(rootManifest, "plugin.json"), JSON.stringify({ name: "root-only", version: "0.1.0" }))
    write(path.join(rootManifest, "commands", "one.md"), "Do $ARGUMENTS")
    const broken = path.join(root, "broken")
    write(path.join(broken, "plugin.json"), "{ not json")
    const missingModule = path.join(root, "missing-module")
    write(path.join(missingModule, "plugin.json"), JSON.stringify({ name: "missing-mod", modules: [] }))
    write(path.join(missingModule, "hooks", "hooks.json"), JSON.stringify({ modules: ["./nope.tsx"] }))
    try {
      const rootOnly = loadClaudePlugin(rootManifest)
      expect(rootOnly.name).toBe("root-only")
      expect(rootOnly.commands.map((command) => command.name)).toEqual(["one"])
      expect(rootOnly.warnings).toEqual([])

      const brokenPlugin = loadClaudePlugin(broken)
      expect(brokenPlugin.name).toBe("broken")
      expect(brokenPlugin.warnings.some((warning) => warning.includes("cannot parse JSON"))).toBe(true)

      const missing = loadClaudePlugin(missingModule)
      expect(missing.hookKind).toBe("function-modules")
      expect(missing.modules[0]).toMatchObject({ raw: "./nope.tsx", exists: false })
      expect(missing.warnings).toContain("function-hook module not found: ./nope.tsx")

      const absent = loadClaudePlugin(path.join(root, "does-not-exist"))
      expect(absent.warnings[0]).toContain("plugin directory not found")
    } finally {
      cleanup()
    }
  })
})

describe("installed Claude Code plugin discovery", () => {
  function makeConfig(root: string) {
    const configDir = path.join(root, "claude-home")
    const pluginA = path.join(root, "cache", "market-a", "alpha", "1.0.0")
    const pluginB = path.join(root, "cache", "market-b", "beta", "2.1.0")
    write(path.join(pluginA, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "alpha", version: "1.0.0" }))
    write(path.join(pluginB, "hooks", "hooks.json"), JSON.stringify({ modules: ["./register.tsx"] }))
    write(path.join(pluginB, "hooks", "register.tsx"), "export const register = () => {}")
    write(
      path.join(configDir, "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "alpha@market-a": [{ scope: "user", installPath: pluginA, version: "1.0.0" }],
          "beta@market-b": [{ scope: "user", installPath: pluginB, version: "2.1.0" }],
          "ghost@market-a": [{ scope: "user", installPath: path.join(root, "missing"), version: "1.0.0" }],
        },
      }),
    )
    write(
      path.join(configDir, "settings.json"),
      JSON.stringify({
        enabledPlugins: { "alpha@market-a": true, "beta@market-b": false, "ghost@market-a": true },
        env: { SECRET_TOKEN: "must-not-leak" },
      }),
    )
    return { configDir, pluginA, pluginB }
  }

  test("reads installed_plugins.json with enabledPlugins state", () => {
    const { root, cleanup } = tempDir("claude-installed-")
    const { configDir, pluginA, pluginB } = makeConfig(root)
    try {
      const records = readClaudeCodeInstalledPlugins(configDir)
      expect(records.map((record) => [record.key, record.name, record.marketplace, record.enabled, record.exists])).toEqual([
        ["alpha@market-a", "alpha", "market-a", true, true],
        ["beta@market-b", "beta", "market-b", false, true],
        ["ghost@market-a", "ghost", "market-a", true, false],
      ])
      expect(records.find((record) => record.key === "beta@market-b")?.installPath).toBe(pluginB)
      expect(records.find((record) => record.key === "alpha@market-a")?.installPath).toBe(pluginA)
      expect(JSON.stringify(records)).not.toContain("must-not-leak")

      const enabled = loadInstalledClaudePlugins(configDir)
      expect(enabled.map((plugin) => plugin.name)).toEqual(["alpha"])
      const all = loadInstalledClaudePlugins(configDir, { includeDisabled: true })
      expect(all.map((plugin) => plugin.name)).toEqual(["alpha", "beta"])
      expect(all.find((plugin) => plugin.name === "beta")?.hookKind).toBe("function-modules")
    } finally {
      cleanup()
    }
  })

  test("falls back to scanning plugins/cache when installed_plugins.json is absent", () => {
    const { root, cleanup } = tempDir("claude-installed-")
    const configDir = path.join(root, "claude-home")
    const older = path.join(configDir, "plugins", "cache", "market-a", "alpha", "1.0.0")
    const newer = path.join(configDir, "plugins", "cache", "market-a", "alpha", "1.10.0")
    write(path.join(older, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "alpha", version: "1.0.0" }))
    write(path.join(newer, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "alpha", version: "1.10.0" }))
    try {
      const records = readClaudeCodeInstalledPlugins(configDir)
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ key: "alpha@market-a", version: "1.10.0", installPath: newer, enabled: undefined })
    } finally {
      cleanup()
    }
  })
})

describe("statusLine sources and runtime snapshot", () => {
  test("orders plugin, user, project and project-local statusLine sources by precedence", () => {
    const { root, cleanup } = tempDir("claude-statusline-")
    const configDir = path.join(root, "home")
    const projectDir = path.join(root, "project")
    const pluginDir = path.join(root, "plugin")
    makeFunctionPlugin(pluginDir)
    write(path.join(configDir, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "user.sh" } }))
    write(path.join(projectDir, ".claude", "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "project.sh" } }))
    write(
      path.join(projectDir, ".claude", "settings.local.json"),
      JSON.stringify({ statusLine: { type: "command", command: "project-local.sh", padding: 3 } }),
    )
    try {
      const plugin = loadClaudePlugin(pluginDir)
      const result = loadClaudeStatusLineSources({ configDir, projectDir, plugins: [plugin] })
      expect(result.warnings).toEqual([])
      expect(result.sources.map((source) => [source.scope, source.config.command])).toEqual([
        ["plugin", "plugin-settings-status.sh"],
        ["user", "user.sh"],
        ["project", "project.sh"],
        ["project-local", "project-local.sh"],
      ])
      expect(resolveClaudeStatusLine(result.sources)).toMatchObject({
        scope: "project-local",
        config: { command: "project-local.sh", padding: 3 },
      })

      // Without the local file the project file wins; plugin statusLine remains the last resort.
      rmSync(path.join(projectDir, ".claude", "settings.local.json"))
      const withoutLocal = loadClaudeStatusLineSources({ configDir, projectDir, plugins: [plugin] })
      expect(resolveClaudeStatusLine(withoutLocal.sources)?.config.command).toBe("project.sh")
      const pluginOnly = loadClaudeStatusLineSources({ plugins: [plugin] })
      expect(resolveClaudeStatusLine(pluginOnly.sources)).toMatchObject({ scope: "plugin", plugin: "function-demo" })
    } finally {
      cleanup()
    }
  })

  test("reports malformed settings JSON and invalid statusLine values as warnings", () => {
    const { root, cleanup } = tempDir("claude-statusline-")
    const configDir = path.join(root, "home")
    write(path.join(configDir, "settings.json"), "{ nope")
    const extra = path.join(root, "extra.json")
    write(extra, JSON.stringify({ statusLine: { type: "command", command: "" } }))
    try {
      const result = loadClaudeStatusLineSources({ configDir, extraSettingsFiles: [extra] })
      expect(result.sources).toEqual([])
      expect(result.warnings.some((warning) => warning.includes("cannot parse settings"))).toBe(true)
      expect(result.warnings.some((warning) => warning.includes("statusLine.command must be a non-empty string"))).toBe(true)
    } finally {
      cleanup()
    }
  })

  test("loads a snapshot with explicit plugin directories, installed plugins and settings statusLine", () => {
    const { root, cleanup } = tempDir("claude-snapshot-")
    const configDir = path.join(root, "home")
    const projectDir = path.join(root, "project")
    const installedDir = path.join(root, "installed", "gamma")
    const extraDir = path.join(root, "extra-plugin")
    makeClassicPlugin(extraDir)
    write(path.join(installedDir, "plugin.json"), JSON.stringify({ name: "gamma", version: "0.1.0" }))
    write(
      path.join(configDir, "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "gamma@market": [{ installPath: installedDir }] } }),
    )
    write(path.join(configDir, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "user-status.sh" } }))
    try {
      const snapshot = loadClaudeRuntimeSnapshot({ configDir, projectDir, pluginDirectories: [extraDir] })
      expect(snapshot.plugins.map((plugin) => plugin.name)).toEqual(["classic-demo", "gamma"])
      expect(snapshot.statusLineSources.map((source) => [source.scope, source.config.command])).toEqual([
        ["plugin", "plugin-status.sh"],
        ["user", "user-status.sh"],
      ])
      expect(snapshot.statusLine?.scope).toBe("user")
      expect(snapshot.warnings).toEqual([])
    } finally {
      cleanup()
    }
  })
})
