import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { discoverClaudePlugin, type ClaudePluginDescriptor } from "./index.js"

export interface InstalledClaudePlugin {
  readonly name: string
  readonly version?: string
  readonly directory: string
  readonly files: readonly string[]
  readonly mcpServers: readonly string[]
  /** Name of the local Claude marketplace the plugin was installed from, when it came from one. */
  readonly marketplace?: string
}

interface State {
  readonly version: 1
  readonly plugins: Record<string, InstalledClaudePlugin>
}

const STATE_FILE = "claude-plugins.json"

function statePath(configDir: string) {
  return path.join(configDir, "claude-plugins", STATE_FILE)
}

export function readInstalledClaudePlugins(configDir: string): State {
  const file = statePath(configDir)
  if (!existsSync(file)) return { version: 1, plugins: {} }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as State
    if (parsed?.version !== 1 || typeof parsed.plugins !== "object" || parsed.plugins === null) return { version: 1, plugins: {} }
    return parsed
  } catch {
    return { version: 1, plugins: {} }
  }
}

function saveState(configDir: string, state: State) {
  const file = statePath(configDir)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(state, null, 2) + "\n")
}

function slug(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "plugin"
}

function mcpToOpenCode(server: unknown): Record<string, unknown> | undefined {
  if (server === null || typeof server !== "object" || Array.isArray(server)) return undefined
  const raw = server as Record<string, unknown>
  if (typeof raw.url === "string") {
    return {
      type: "remote",
      url: raw.url,
      ...(raw.headers !== undefined ? { headers: raw.headers } : {}),
    }
  }
  if (typeof raw.command === "string") {
    const args = Array.isArray(raw.args) ? raw.args.filter((item): item is string => typeof item === "string") : []
    return {
      type: "local",
      command: [raw.command, ...args],
      ...(raw.env !== undefined ? { environment: raw.env } : {}),
    }
  }
  return undefined
}

function copySkillDir(descriptor: ClaudePluginDescriptor, skillFile: string, targetDir: string) {
  const sourceDir = path.dirname(skillFile)
  cpSync(sourceDir, targetDir, { recursive: true, force: true })
}

function writeMarkdownIfChanged(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content.endsWith("\n") ? content : content + "\n")
}

function yamlValue(value: string) {
  return JSON.stringify(value)
}

function readOpenCodeConfig(configDir: string): Record<string, unknown> {
  const file = path.join(configDir, "opencode.json")
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    return {}
  } catch {
    throw new Error(`Cannot parse ${file}; refusing to modify it`)
  }
}

function mergeMcpConfig(configDir: string, pluginSlug: string, servers: Record<string, unknown>) {
  const file = path.join(configDir, "opencode.json")
  const config = readOpenCodeConfig(configDir)
  const mcp = (config.mcp && typeof config.mcp === "object" && !Array.isArray(config.mcp) ? config.mcp : {}) as Record<string, unknown>
  const existing = (mcp.servers && typeof mcp.servers === "object" && !Array.isArray(mcp.servers) ? mcp.servers : {}) as Record<string, unknown>
  const added: string[] = []
  for (const [rawName, server] of Object.entries(servers)) {
    const converted = mcpToOpenCode(server)
    if (!converted) continue
    const name = `${pluginSlug}--${slug(rawName)}`
    existing[name] = converted
    added.push(name)
  }
  if (added.length > 0) {
    mcp.servers = existing
    config.mcp = mcp
    mkdirSync(configDir, { recursive: true })
    writeFileSync(file, JSON.stringify(config, null, 2) + "\n")
  }
  return added
}

/**
 * Install a Claude plugin into OpenCode's global config as native OpenCode files:
 * skills -> skills/<slug>-<skill>/SKILL.md, commands -> commands/<slug>-<name>.md,
 * agents -> agents/<slug>-<name>.md, MCP servers -> opencode.json mcp.servers.
 * Plugin source files are left untouched.
 */
export function installClaudePlugin(
  pluginDirectory: string,
  configDir: string,
  options: { readonly marketplace?: string } = {},
): InstalledClaudePlugin {
  const descriptor = discoverClaudePlugin(pluginDirectory)
  const slugName = slug(descriptor.name)
  const state = readInstalledClaudePlugins(configDir)
  const previous = state.plugins[slugName]
  // Validate the existing config before removing anything so a malformed opencode.json leaves the previous install intact.
  readOpenCodeConfig(configDir)
  // Remove the old install before writing the new one so an upgrade neither keeps stale files nor deletes the
  // freshly written files that share paths with the previous version.
  if (previous) removeInstalledFiles(configDir, previous)
  const files: string[] = []
  const skillsDir = path.join(configDir, "skills")
  const commandsDir = path.join(configDir, "commands")
  const agentsDir = path.join(configDir, "agents")
  for (const skill of descriptor.skills) {
    const target = path.join(skillsDir, `${slugName}-${slug(skill.name)}`)
    copySkillDir(descriptor, skill.file, target)
    files.push(path.relative(configDir, target))
  }
  for (const command of descriptor.commands) {
    if (existsSync(path.join(command.file, ".."))) {
      const target = path.join(commandsDir, `${slugName}-${slug(command.name)}.md`)
      const content = `---\ndescription: ${yamlValue(command.description)}\n---\n\n${command.content}\n`
      writeMarkdownIfChanged(target, content)
      files.push(path.relative(configDir, target))
    }
  }
  for (const agent of descriptor.agents) {
    const target = path.join(agentsDir, `${slugName}-${slug(agent.name)}.md`)
    const content = `---\nname: ${yamlValue(`${slugName}-${slug(agent.name)}`)}\ndescription: ${yamlValue(agent.description)}\nmode: subagent\n---\n\n${agent.content}\n`
    writeMarkdownIfChanged(target, content)
    files.push(path.relative(configDir, target))
  }
  const mcpServers = mergeMcpConfig(configDir, slugName, descriptor.mcpServers)
  const installed: InstalledClaudePlugin = {
    name: descriptor.name,
    ...(descriptor.version ? { version: descriptor.version } : {}),
    directory: path.resolve(pluginDirectory),
    files,
    mcpServers,
    ...(options.marketplace ? { marketplace: options.marketplace } : {}),
  }
  saveState(configDir, { version: 1, plugins: { ...state.plugins, [slugName]: installed } })
  return installed
}

function removeInstalledFiles(configDir: string, installed: InstalledClaudePlugin) {
  for (const rel of installed.files) {
    const target = path.join(configDir, rel)
    try {
      if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup; state update still proceeds.
    }
  }
  if (installed.mcpServers.length > 0) {
    const file = path.join(configDir, "opencode.json")
    if (!existsSync(file)) return
    try {
      const config = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>
      const servers = config?.mcp?.servers
      if (servers && typeof servers === "object") {
        for (const name of installed.mcpServers) delete servers[name]
        writeFileSync(file, JSON.stringify(config, null, 2) + "\n")
      }
    } catch {
      // Leave config untouched if unreadable.
    }
  }
}

export function uninstallClaudePlugin(name: string, configDir: string): boolean {
  const state = readInstalledClaudePlugins(configDir)
  const slugName = slug(name)
  const entry = state.plugins[slugName] ?? Object.values(state.plugins).find((item) => item.name === name)
  if (!entry) return false
  removeInstalledFiles(configDir, entry)
  const plugins = { ...state.plugins }
  delete plugins[slugName]
  for (const [key, value] of Object.entries(plugins)) {
    if (value.name === name) delete plugins[key]
  }
  saveState(configDir, { version: 1, plugins })
  return true
}
