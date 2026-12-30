// Loads Claude Code plugin definitions (manifest, commands, classic hooks, function-hook modules,
// plugin statusLine and userConfig) from a plugin directory, installed plugins in `~/.claude`, and
// statusLine settings from user / project settings files. Tolerant: malformed pieces become warnings.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { loadClaudeCommands, type ClaudeCommand } from "./commands"
import {
  hooksKind,
  parseHooksConfig,
  resolveHookModules,
  type ClaudeModuleRef,
  type ParsedHooksConfig,
} from "./hooks"
import {
  parseStatusLineConfig,
  statusLineFromSettings,
  type ClaudeStatusLineConfig,
} from "./statusline"

export interface ClaudeRuntimeManifest {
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
  readonly statusLine?: unknown
  readonly userConfig?: Record<string, unknown>
  readonly [key: string]: unknown
}

export interface LoadedClaudePlugin {
  readonly directory: string
  readonly name: string
  readonly version?: string
  readonly description?: string
  readonly manifest: ClaudeRuntimeManifest
  readonly manifestFile?: string
  readonly commands: readonly ClaudeCommand[]
  readonly hooks: ParsedHooksConfig
  readonly hooksFile?: string
  readonly hookKind: "none" | "classic" | "function-modules" | "both"
  readonly modules: readonly ClaudeModuleRef[]
  readonly statusLine?: ClaudeStatusLineConfig
  readonly statusLineFile?: string
  readonly userConfig: Readonly<Record<string, unknown>>
  readonly mcpServers: Readonly<Record<string, unknown>>
  readonly warnings: readonly string[]
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function readJsonTolerant(file: string, warnings: string[]): unknown | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown
  } catch (error) {
    warnings.push(`cannot parse JSON at ${file}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

function resolveCommands(root: string, manifest: ClaudeRuntimeManifest, warnings: string[]): ClaudeCommand[] {
  const raw = manifest.commands
  const sources =
    typeof raw === "string" && raw.trim() !== ""
      ? [raw]
      : Array.isArray(raw) && raw.length > 0
        ? raw.filter((item): item is string => typeof item === "string" && item.trim() !== "")
        : ["commands"]
  const byFile = new Map<string, ClaudeCommand>()
  for (const source of sources) {
    const resolved = path.resolve(root, source)
    if (!existsSync(resolved)) {
      if (raw !== undefined) warnings.push(`commands path not found: ${source}`)
      continue
    }
    const baseDir = statSync(resolved).isDirectory() ? resolved : path.dirname(resolved)
    for (const command of loadClaudeCommands(resolved, baseDir)) {
      byFile.set(command.file, command)
    }
  }
  return [...byFile.values()].sort((left, right) => left.name.localeCompare(right.name))
}

function loadManifest(root: string, warnings: string[]): { manifest: ClaudeRuntimeManifest; manifestFile?: string } {
  const candidates = [path.join(root, ".claude-plugin", "plugin.json"), path.join(root, "plugin.json")]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    const parsed = readJsonTolerant(file, warnings)
    if (parsed === undefined) return { manifest: {}, manifestFile: file }
    const value = record(parsed)
    if (!value) {
      warnings.push(`plugin manifest must be a JSON object: ${file}`)
      return { manifest: {}, manifestFile: file }
    }
    return { manifest: value as ClaudeRuntimeManifest, manifestFile: file }
  }
  return { manifest: {} }
}

interface HooksLoadResult {
  readonly config: ParsedHooksConfig
  readonly hooksFile?: string
  readonly baseDir: string
  readonly warnings: readonly string[]
}

function loadHooksConfig(root: string, manifest: ClaudeRuntimeManifest, warnings: string[]): HooksLoadResult {
  const hooksFile = path.join(root, "hooks", "hooks.json")
  const fromFile = (file: string, baseDir: string): HooksLoadResult => {
    const parsed = readJsonTolerant(file, warnings)
    if (parsed === undefined) {
      return { config: parseHooksConfig({}), hooksFile: file, baseDir, warnings: [] }
    }
    const config = parseHooksConfig(parsed)
    return { config, hooksFile: file, baseDir, warnings: config.warnings.map((item) => `${file}: ${item}`) }
  }
  if (existsSync(hooksFile)) return fromFile(hooksFile, path.dirname(hooksFile))
  if (typeof manifest.hooks === "string" && manifest.hooks.trim() !== "") {
    const resolved = path.resolve(root, manifest.hooks)
    if (existsSync(resolved)) return fromFile(resolved, path.dirname(resolved))
    warnings.push(`manifest hooks file not found: ${manifest.hooks}`)
    return { config: parseHooksConfig({}), baseDir: root, warnings: [] }
  }
  if (record(manifest.hooks)) {
    const config = parseHooksConfig(manifest.hooks)
    return { config, baseDir: root, warnings: config.warnings.map((item) => `manifest hooks: ${item}`) }
  }
  return { config: parseHooksConfig({}), baseDir: root, warnings: [] }
}

function loadPluginStatusLine(
  root: string,
  manifest: ClaudeRuntimeManifest,
  manifestFile: string | undefined,
  warnings: string[],
): { statusLine?: ClaudeStatusLineConfig; statusLineFile?: string } {
  if (manifest.statusLine !== undefined) {
    const parsed = parseStatusLineConfig(manifest.statusLine)
    for (const error of parsed.errors) warnings.push(`manifest statusLine: ${error}`)
    if (parsed.config && manifestFile) return { statusLine: parsed.config, statusLineFile: manifestFile }
  }
  const settingsFile = path.join(root, "settings.json")
  if (!existsSync(settingsFile)) return {}
  const settings = readJsonTolerant(settingsFile, warnings)
  if (settings === undefined) return {}
  const parsed = statusLineFromSettings(settings)
  for (const error of parsed.errors) warnings.push(`${settingsFile}: ${error}`)
  if (parsed.config) return { statusLine: parsed.config, statusLineFile: settingsFile }
  return {}
}

/** Loads one Claude plugin directory: manifest, commands, classic hooks, function modules, statusLine. */
export function loadClaudePlugin(directory: string): LoadedClaudePlugin {
  const root = path.resolve(directory)
  const warnings: string[] = []
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return {
      directory: root,
      name: path.basename(root),
      manifest: {},
      commands: [],
      hooks: parseHooksConfig({}),
      hookKind: "none",
      modules: [],
      userConfig: {},
      mcpServers: {},
      warnings: [`plugin directory not found: ${root}`],
    }
  }
  const { manifest, manifestFile } = loadManifest(root, warnings)
  const commands = resolveCommands(root, manifest, warnings)
  const hooksResult = loadHooksConfig(root, manifest, warnings)
  warnings.push(...hooksResult.warnings)
  const modules = resolveHookModules(hooksResult.config.modules, hooksResult.baseDir)
  for (const mod of modules) {
    if (!mod.exists) warnings.push(`function-hook module not found: ${mod.raw}`)
  }
  const statusLine = loadPluginStatusLine(root, manifest, manifestFile, warnings)

  let mcpServers: Record<string, unknown> = record(manifest.mcpServers) ? { ...manifest.mcpServers } : {}
  const mcpFile = path.join(root, ".mcp.json")
  if (existsSync(mcpFile)) {
    const parsed = readJsonTolerant(mcpFile, warnings)
    const mcpRecord = record(parsed)
    if (mcpRecord && record(mcpRecord.mcpServers)) mcpServers = { ...mcpServers, ...(mcpRecord.mcpServers as Record<string, unknown>) }
  }

  const name = typeof manifest.name === "string" && manifest.name.trim() !== "" ? manifest.name : path.basename(root)
  return {
    directory: root,
    name,
    ...(typeof manifest.version === "string" ? { version: manifest.version } : {}),
    ...(typeof manifest.description === "string" ? { description: manifest.description } : {}),
    manifest,
    ...(manifestFile !== undefined ? { manifestFile } : {}),
    commands,
    hooks: hooksResult.config,
    ...(hooksResult.hooksFile !== undefined ? { hooksFile: hooksResult.hooksFile } : {}),
    hookKind: hooksKind(hooksResult.config),
    modules,
    ...(statusLine.statusLine ? { statusLine: statusLine.statusLine } : {}),
    ...(statusLine.statusLineFile !== undefined ? { statusLineFile: statusLine.statusLineFile } : {}),
    userConfig: record(manifest.userConfig) ?? {},
    mcpServers,
    warnings,
  }
}

/** Default option values from a manifest's `userConfig` (`{ key: { default } }`). */
export function defaultUserConfig(userConfig: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  const options: Record<string, unknown> = {}
  if (!userConfig) return options
  for (const [key, raw] of Object.entries(userConfig)) {
    const value = record(raw)
    if (value && "default" in value) options[key] = value.default
  }
  return options
}

// ---------------------------------------------------------------------------
// Installed Claude Code plugins (~/.claude/plugins)

export interface ClaudeInstalledPluginRecord {
  /** `name@marketplace` key used in `installed_plugins.json` and `enabledPlugins`. */
  readonly key: string
  readonly name: string
  readonly marketplace: string
  readonly version?: string
  readonly scope?: string
  readonly installPath: string
  readonly exists: boolean
  readonly enabled: boolean | undefined
}

function parsePluginKey(key: string): { name: string; marketplace: string } {
  const at = key.lastIndexOf("@")
  if (at <= 0) return { name: key, marketplace: "" }
  return { name: key.slice(0, at), marketplace: key.slice(at + 1) }
}

function enabledPluginsFromSettings(settingsFile: string): Record<string, boolean> {
  if (!existsSync(settingsFile)) return {}
  try {
    const parsed = record(JSON.parse(readFileSync(settingsFile, "utf8")))
    const enabled = record(parsed?.enabledPlugins)
    if (!enabled) return {}
    const result: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(enabled)) {
      if (typeof value === "boolean") result[key] = value
    }
    return result
  } catch {
    return {}
  }
}

function compareVersions(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true })
}

function scanPluginCache(configDir: string): ClaudeInstalledPluginRecord[] {
  const cacheDir = path.join(configDir, "plugins", "cache")
  if (!existsSync(cacheDir)) return []
  const records: ClaudeInstalledPluginRecord[] = []
  for (const marketplace of readdirSync(cacheDir).sort()) {
    const marketplaceDir = path.join(cacheDir, marketplace)
    if (!statSync(marketplaceDir).isDirectory()) continue
    for (const plugin of readdirSync(marketplaceDir).sort()) {
      const pluginDir = path.join(marketplaceDir, plugin)
      if (!statSync(pluginDir).isDirectory()) continue
      const versions = readdirSync(pluginDir)
        .filter((entry) => statSync(path.join(pluginDir, entry)).isDirectory())
        .sort(compareVersions)
      const version = versions[versions.length - 1]
      if (!version) continue
      const installPath = path.join(pluginDir, version)
      const looksLikePlugin =
        existsSync(path.join(installPath, ".claude-plugin", "plugin.json")) ||
        existsSync(path.join(installPath, "hooks", "hooks.json")) ||
        existsSync(path.join(installPath, "commands"))
      if (!looksLikePlugin) continue
      records.push({
        key: `${plugin}@${marketplace}`,
        name: plugin,
        marketplace,
        version,
        installPath,
        exists: true,
        enabled: undefined,
      })
    }
  }
  return records
}

/**
 * Reads `~/.claude/plugins/installed_plugins.json` (v1 and v2 shapes) joined with `enabledPlugins`
 * from the user settings. Falls back to scanning `plugins/cache/<marketplace>/<plugin>/<version>`
 * when the installed-plugins file is absent. Only enabledPlugins booleans are read from settings.
 */
export function readClaudeCodeInstalledPlugins(configDir: string): ClaudeInstalledPluginRecord[] {
  const root = path.resolve(configDir)
  const enabled = enabledPluginsFromSettings(path.join(root, "settings.json"))
  const installedFile = path.join(root, "plugins", "installed_plugins.json")
  const records: ClaudeInstalledPluginRecord[] = []
  if (existsSync(installedFile)) {
    try {
      const parsed = record(JSON.parse(readFileSync(installedFile, "utf8")))
      const plugins = record(parsed?.plugins)
      if (plugins) {
        for (const [key, raw] of Object.entries(plugins)) {
          const { name, marketplace } = parsePluginKey(key)
          const entries = Array.isArray(raw) ? raw : record(raw) ? [raw] : []
          for (const entry of entries) {
            const value = record(entry)
            if (!value || typeof value.installPath !== "string" || value.installPath.trim() === "") continue
            const installPath = path.resolve(root, value.installPath)
            records.push({
              key,
              name: typeof value.name === "string" ? value.name : name,
              marketplace,
              ...(typeof value.version === "string" ? { version: value.version } : {}),
              ...(typeof value.scope === "string" ? { scope: value.scope } : {}),
              installPath,
              exists: existsSync(installPath),
              enabled: typeof enabled[key] === "boolean" ? enabled[key] : undefined,
            })
          }
        }
      }
    } catch {
      // Fall through to the cache scan below.
    }
  }
  if (records.length === 0) {
    const scanned = scanPluginCache(root)
    return scanned.map((item) => ({
      ...item,
      enabled: typeof enabled[item.key] === "boolean" ? enabled[item.key] : undefined,
    }))
  }
  return records.sort((left, right) => left.key.localeCompare(right.key) || left.installPath.localeCompare(right.installPath))
}

export interface LoadInstalledPluginsOptions {
  /** Keep plugins disabled in `enabledPlugins` (default: false, disabled ones are skipped). */
  readonly includeDisabled?: boolean
}

/** Loads installed (and, unless included, enabled) Claude Code plugins from a config dir. */
export function loadInstalledClaudePlugins(configDir: string, options: LoadInstalledPluginsOptions = {}): LoadedClaudePlugin[] {
  const records = readClaudeCodeInstalledPlugins(configDir)
  const seen = new Set<string>()
  const loaded: LoadedClaudePlugin[] = []
  for (const item of records) {
    if (!item.exists) continue
    if (item.enabled === false && !options.includeDisabled) continue
    if (seen.has(item.installPath)) continue
    seen.add(item.installPath)
    const plugin = loadClaudePlugin(item.installPath)
    // Hooks-only plugins without a manifest keep the name from installed_plugins.json / the cache folder.
    loaded.push(
      plugin.manifest.name === undefined && typeof item.name === "string" && item.name !== ""
        ? { ...plugin, name: item.name }
        : plugin,
    )
  }
  return loaded
}

// ---------------------------------------------------------------------------
// Status line sources

export type ClaudeSettingsScope = "user" | "project" | "project-local"

export interface ClaudeStatusLineSource {
  readonly scope: ClaudeSettingsScope | "plugin"
  readonly plugin?: string
  readonly file: string
  readonly config: ClaudeStatusLineConfig
}

export interface StatusLineSourcesResult {
  readonly sources: readonly ClaudeStatusLineSource[]
  readonly warnings: readonly string[]
}

export interface StatusLineSourceOptions {
  readonly configDir?: string
  readonly projectDir?: string
  readonly plugins?: readonly LoadedClaudePlugin[]
  readonly extraSettingsFiles?: readonly string[]
}

/**
 * Collects statusLine definitions in increasing precedence: plugin manifests/settings first, then
 * user settings, project settings and project-local settings, then any extra settings files.
 */
export function loadClaudeStatusLineSources(options: StatusLineSourceOptions): StatusLineSourcesResult {
  const sources: ClaudeStatusLineSource[] = []
  const warnings: string[] = []
  for (const plugin of options.plugins ?? []) {
    if (plugin.statusLine) {
      sources.push({
        scope: "plugin",
        plugin: plugin.name,
        file: plugin.statusLineFile ?? plugin.directory,
        config: plugin.statusLine,
      })
    }
  }
  const addSettings = (file: string, scope: ClaudeSettingsScope) => {
    if (!existsSync(file)) return
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"))
    } catch (error) {
      warnings.push(`cannot parse settings at ${file}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const result = statusLineFromSettings(parsed)
    for (const error of result.errors) warnings.push(`${file}: ${error}`)
    if (result.config) sources.push({ scope, file, config: result.config })
  }
  if (options.configDir) addSettings(path.join(options.configDir, "settings.json"), "user")
  if (options.projectDir) {
    addSettings(path.join(options.projectDir, ".claude", "settings.json"), "project")
    addSettings(path.join(options.projectDir, ".claude", "settings.local.json"), "project-local")
  }
  for (const file of options.extraSettingsFiles ?? []) addSettings(file, "project-local")
  return { sources, warnings }
}

/** Highest-precedence statusLine definition (the last source). */
export function resolveClaudeStatusLine(
  sources: readonly ClaudeStatusLineSource[],
): ClaudeStatusLineSource | undefined {
  return sources[sources.length - 1]
}

// ---------------------------------------------------------------------------
// Snapshot

export interface ClaudeRuntimeSnapshot {
  readonly plugins: readonly LoadedClaudePlugin[]
  readonly statusLineSources: readonly ClaudeStatusLineSource[]
  readonly statusLine?: ClaudeStatusLineSource
  readonly warnings: readonly string[]
}

export interface LoadClaudeRuntimeOptions {
  /** Claude config directory (default `~/.claude` when no explicit plugin directories are passed). */
  readonly configDir?: string
  /** Project directory whose `.claude/settings*.json` participate in statusLine resolution. */
  readonly projectDir?: string
  readonly pluginDirectories?: readonly string[]
  readonly includeInstalled?: boolean
  readonly includeDisabled?: boolean
  readonly includeSettingsStatusLine?: boolean
  readonly extraSettingsFiles?: readonly string[]
}

/** Loads installed plugins plus any explicit plugin directories and resolves statusLine sources. */
export function loadClaudeRuntimeSnapshot(options: LoadClaudeRuntimeOptions = {}): ClaudeRuntimeSnapshot {
  const warnings: string[] = []
  const pluginDirectories = [...(options.pluginDirectories ?? [])]
  const configDir =
    options.configDir ?? (pluginDirectories.length > 0 ? undefined : path.join(homedir(), ".claude"))
  if (configDir && options.includeInstalled !== false) {
    for (const recordItem of readClaudeCodeInstalledPlugins(configDir)) {
      if (!recordItem.exists) {
        warnings.push(`installed Claude plugin path not found: ${recordItem.key} (${recordItem.installPath})`)
        continue
      }
      if (recordItem.enabled === false && !options.includeDisabled) continue
      pluginDirectories.push(recordItem.installPath)
    }
  }
  const seen = new Set<string>()
  const plugins: LoadedClaudePlugin[] = []
  for (const directory of pluginDirectories) {
    const root = path.resolve(directory)
    if (!existsSync(root)) {
      warnings.push(`Claude plugin directory not found: ${root}`)
      continue
    }
    if (seen.has(root)) continue
    seen.add(root)
    const plugin = loadClaudePlugin(root)
    plugins.push(plugin)
    warnings.push(...plugin.warnings.map((item) => `${plugin.name}: ${item}`))
  }
  const statusLineResult =
    options.includeSettingsStatusLine === false
      ? { sources: [], warnings: [] }
      : loadClaudeStatusLineSources({
          ...(configDir !== undefined ? { configDir } : {}),
          ...(options.projectDir !== undefined ? { projectDir: options.projectDir } : {}),
          plugins,
          ...(options.extraSettingsFiles !== undefined ? { extraSettingsFiles: options.extraSettingsFiles } : {}),
        })
  warnings.push(...statusLineResult.warnings)
  const statusLine = resolveClaudeStatusLine(statusLineResult.sources)
  return {
    plugins,
    statusLineSources: statusLineResult.sources,
    ...(statusLine !== undefined ? { statusLine } : {}),
    warnings,
  }
}
