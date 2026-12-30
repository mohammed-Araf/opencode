// Claude Code plugin / marketplace compatibility adapter.
// Reads `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, and discovers the
// commands, agents, skills, MCP servers and hooks a Claude plugin ships. OpenCode's registries
// consume the normalized descriptors; the plugin files stay unchanged.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

export interface ClaudePluginManifest {
  readonly name?: string
  readonly version?: string
  readonly description?: string
  readonly author?: { readonly name?: string; readonly email?: string } | string
  readonly homepage?: string
  readonly repository?: string
  readonly license?: string
  readonly commands?: string | readonly string[]
  readonly agents?: string | readonly string[]
  readonly skills?: string | readonly string[]
  readonly hooks?: string | Record<string, unknown>
  readonly mcpServers?: Record<string, unknown>
}

export interface ClaudeMarketplaceEntry {
  readonly name: string
  readonly source: string | { readonly source: string; readonly repo?: string; readonly path?: string; readonly url?: string }
  readonly description?: string
  readonly version?: string
}

export interface ClaudeMarketplace {
  readonly name: string
  readonly owner?: { readonly name?: string; readonly email?: string }
  readonly metadata?: { readonly description?: string; readonly version?: string }
  readonly plugins: readonly ClaudeMarketplaceEntry[]
}

export interface ClaudeComponent {
  readonly kind: "command" | "agent" | "skill"
  readonly name: string
  readonly description: string
  readonly file: string
  readonly content: string
}

export interface ClaudePluginDescriptor {
  readonly directory: string
  readonly manifest: ClaudePluginManifest
  readonly name: string
  readonly version?: string
  readonly commands: readonly ClaudeComponent[]
  readonly agents: readonly ClaudeComponent[]
  readonly skills: readonly ClaudeComponent[]
  readonly mcpServers: Readonly<Record<string, unknown>>
  readonly hooks: unknown
}

export class ClaudeCompatError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = "ClaudeCompatError"
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new ClaudeCompatError("invalid_json", `Cannot parse JSON at ${file}: ${String(error)}`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function parsePluginManifest(value: unknown): ClaudePluginManifest {
  if (!isRecord(value)) throw new ClaudeCompatError("invalid_manifest", "Plugin manifest must be a JSON object")
  const name = value.name
  if (name !== undefined && typeof name !== "string") throw new ClaudeCompatError("invalid_manifest", "Plugin name must be a string")
  return value as ClaudePluginManifest
}

export function parseMarketplace(value: unknown): ClaudeMarketplace {
  if (!isRecord(value)) throw new ClaudeCompatError("invalid_marketplace", "Marketplace manifest must be a JSON object")
  if (typeof value.name !== "string" || value.name.trim() === "") {
    throw new ClaudeCompatError("invalid_marketplace", "Marketplace requires a non-empty name")
  }
  if (!Array.isArray(value.plugins)) throw new ClaudeCompatError("invalid_marketplace", "Marketplace requires a plugins array")
  const plugins: ClaudeMarketplaceEntry[] = []
  for (const item of value.plugins) {
    if (!isRecord(item) || typeof item.name !== "string" || item.name.trim() === "") {
      throw new ClaudeCompatError("invalid_marketplace", "Every marketplace plugin needs a non-empty name")
    }
    const source = item.source
    if (typeof source !== "string" && !isRecord(source)) {
      throw new ClaudeCompatError("invalid_marketplace", `Plugin ${item.name} is missing a source`)
    }
    plugins.push({
      name: item.name,
      source: source as ClaudeMarketplaceEntry["source"],
      ...(typeof item.description === "string" ? { description: item.description } : {}),
      ...(typeof item.version === "string" ? { version: item.version } : {}),
    })
  }
  return {
    name: value.name,
    ...(isRecord(value.owner) ? { owner: value.owner as ClaudeMarketplace["owner"] } : {}),
    ...(isRecord(value.metadata) ? { metadata: value.metadata as ClaudeMarketplace["metadata"] } : {}),
    plugins,
  }
}

function parseFrontmatter(text: string): { data: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) return { data: {}, body: text }
  const data: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!pair) continue
    let val = pair[2].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
    data[pair[1]] = val
  }
  return { data, body: match[2] }
}

function markdownComponents(dir: string, kind: "command" | "agent"): ClaudeComponent[] {
  if (!existsSync(dir)) return []
  const out: ClaudeComponent[] = []
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.endsWith(".md")) continue
    const file = path.join(dir, entry)
    if (!statSync(file).isFile()) continue
    const content = readFileSync(file, "utf8")
    const parsed = parseFrontmatter(content)
    const name = parsed.data.name || entry.replace(/\.md$/, "")
    const description = parsed.data.description || firstLine(parsed.body)
    out.push({ kind, name, description, file, content: parsed.body.trim() })
  }
  return out
}

function skillComponents(dir: string): ClaudeComponent[] {
  if (!existsSync(dir)) return []
  const out: ClaudeComponent[] = []
  const addSkill = (folder: string, id?: string) => {
    const file = path.join(folder, "SKILL.md")
    if (!existsSync(file)) return
    const content = readFileSync(file, "utf8")
    const parsed = parseFrontmatter(content)
    out.push({
      kind: "skill",
      name: parsed.data.name || id || path.basename(folder),
      description: parsed.data.description || firstLine(parsed.body),
      file,
      content: parsed.body.trim(),
    })
  }
  for (const entry of readdirSync(dir).sort()) {
    const full = path.join(dir, entry)
    if (!statSync(full).isDirectory()) continue
    if (existsSync(path.join(full, "SKILL.md"))) addSkill(full, entry)
    else for (const nested of readdirSync(full).sort()) {
      const sub = path.join(full, nested)
      if (statSync(sub).isDirectory()) addSkill(sub, nested)
    }
  }
  return out
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "" && !line.startsWith("#")) ?? ""
}

function readManifest(dir: string): ClaudePluginManifest {
  const candidate = path.join(dir, ".claude-plugin", "plugin.json")
  if (!existsSync(candidate)) return {}
  return parsePluginManifest(readJson(candidate))
}

function resolveMaybe(root: string, raw: unknown, fallback: string): string {
  if (typeof raw === "string" && raw.trim() !== "") return path.resolve(root, raw)
  return path.join(root, fallback)
}

export function discoverClaudePlugin(directory: string): ClaudePluginDescriptor {
  const root = path.resolve(directory)
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new ClaudeCompatError("not_found", `Claude plugin directory not found: ${root}`)
  }
  const manifest = readManifest(root)
  const commandsDir = resolveMaybe(root, manifest.commands, "commands")
  const agentsDir = resolveMaybe(root, manifest.agents, "agents")
  const skillsDir = resolveMaybe(root, manifest.skills, "skills")

  const commands = markdownComponents(commandsDir, "command")
  const agents = markdownComponents(agentsDir, "agent")
  const skills = skillComponents(skillsDir)

  let mcpServers: Record<string, unknown> = {}
  if (isRecord(manifest.mcpServers)) mcpServers = { ...manifest.mcpServers }
  const mcpFile = path.join(root, ".mcp.json")
  if (existsSync(mcpFile)) {
    const parsed = readJson(mcpFile)
    if (isRecord(parsed) && isRecord(parsed.mcpServers)) mcpServers = { ...mcpServers, ...parsed.mcpServers }
  }

  let hooks: unknown = manifest.hooks
  const hooksFile = path.join(root, "hooks", "hooks.json")
  if (existsSync(hooksFile)) hooks = readJson(hooksFile)

  const name = manifest.name || path.basename(root)
  return {
    directory: root,
    manifest,
    name,
    ...(manifest.version ? { version: manifest.version } : {}),
    commands,
    agents,
    skills,
    mcpServers,
    hooks,
  }
}

export function readClaudeMarketplace(directory: string): ClaudeMarketplace {
  const root = path.resolve(directory)
  for (const candidate of [path.join(root, ".claude-plugin", "marketplace.json"), path.join(root, "marketplace.json")]) {
    if (existsSync(candidate)) return parseMarketplace(readJson(candidate))
  }
  throw new ClaudeCompatError("not_found", `No .claude-plugin/marketplace.json found under ${root}`)
}

export interface ClaudeMarketplaceInstallPlan {
  readonly marketplace: ClaudeMarketplace
  readonly plugin: ClaudeMarketplaceEntry
  readonly directory: string
}

/** Resolves an entry's relative local source path inside its marketplace checkout. */
export function planLocalMarketplaceInstall(marketplaceDir: string, pluginName: string): ClaudeMarketplaceInstallPlan {
  const root = path.resolve(marketplaceDir)
  const marketplace = readClaudeMarketplace(root)
  const plugin = marketplace.plugins.find((item) => item.name === pluginName)
  if (!plugin) throw new ClaudeCompatError("plugin_not_found", `Plugin not found in marketplace: ${pluginName}`)
  if (typeof plugin.source !== "string") {
    throw new ClaudeCompatError("unsupported_source", `Plugin ${pluginName} uses a remote marketplace source object; fetch it first`)
  }
  const directory = path.resolve(root, plugin.source)
  return { marketplace, plugin, directory }
}
