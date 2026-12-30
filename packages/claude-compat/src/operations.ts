// High-level Claude plugin operations shared by the CLI and the agent tool surface.
// A source path may be either a single Claude plugin directory or a local Claude marketplace
// directory (`.claude-plugin/marketplace.json`) whose selected plugin is installed.

import { existsSync, statSync } from "node:fs"
import path from "node:path"
import {
  ClaudeCompatError,
  discoverClaudePlugin,
  planLocalMarketplaceInstall,
  readClaudeMarketplace,
  type ClaudeMarketplaceEntry,
} from "./index.js"
import { installClaudePlugin, readInstalledClaudePlugins, type InstalledClaudePlugin } from "./install.js"

const PLUGIN_MARKERS = [".claude-plugin/plugin.json", ".mcp.json", "commands", "agents", "skills", "hooks"]

function isDirectory(directory: string): boolean {
  return existsSync(directory) && statSync(directory).isDirectory()
}

/** Whether `directory` contains a Claude marketplace manifest (`.claude-plugin/marketplace.json` or `marketplace.json`). */
export function isClaudeMarketplace(directory: string): boolean {
  const root = path.resolve(directory)
  if (!isDirectory(root)) return false
  return (
    existsSync(path.join(root, ".claude-plugin", "marketplace.json")) || existsSync(path.join(root, "marketplace.json"))
  )
}

/** Whether `directory` looks like a Claude plugin (a manifest or at least one component directory). */
export function isClaudePluginDirectory(directory: string): boolean {
  const root = path.resolve(directory)
  if (!isDirectory(root)) return false
  return PLUGIN_MARKERS.some((marker) => existsSync(path.join(root, marker)))
}

/**
 * Install a Claude plugin from a local directory into OpenCode's global config directory.
 *
 * When `source` is a marketplace directory, `pluginName` selects the entry; if the marketplace
 * has exactly one plugin the name may be omitted. When `source` is a plugin directory, the
 * optional `pluginName` must match the plugin's manifest/discovered name.
 */
export function installClaudePluginFromPath(
  source: string,
  configDir: string,
  pluginName?: string,
): InstalledClaudePlugin {
  const root = path.resolve(source)
  if (!isDirectory(root)) {
    throw new ClaudeCompatError("not_found", `Claude plugin or marketplace directory not found: ${root}`)
  }

  if (isClaudeMarketplace(root)) {
    const marketplace = readClaudeMarketplace(root)
    let entry: ClaudeMarketplaceEntry | undefined
    if (pluginName) {
      entry = marketplace.plugins.find((item) => item.name === pluginName)
    } else if (marketplace.plugins.length === 1) {
      entry = marketplace.plugins[0]
    } else if (marketplace.plugins.length === 0) {
      throw new ClaudeCompatError("plugin_not_found", `Marketplace ${marketplace.name} contains no plugins`)
    } else {
      throw new ClaudeCompatError(
        "plugin_required",
        `Marketplace ${marketplace.name} contains multiple plugins (${marketplace.plugins.map((item) => item.name).join(", ")}); pass the plugin name`,
      )
    }
    if (!entry) {
      throw new ClaudeCompatError(
        "plugin_not_found",
        `Plugin not found in marketplace ${marketplace.name}: ${pluginName}`,
      )
    }
    const plan = planLocalMarketplaceInstall(root, entry.name)
    return installClaudePlugin(plan.directory, configDir, { marketplace: plan.marketplace.name })
  }

  if (!isClaudePluginDirectory(root)) {
    throw new ClaudeCompatError("not_a_plugin", `Not a Claude plugin or marketplace directory: ${root}`)
  }
  const descriptor = discoverClaudePlugin(root)
  if (pluginName && pluginName !== descriptor.name) {
    throw new ClaudeCompatError(
      "plugin_not_found",
      `Plugin ${pluginName} not found at ${root}; found ${descriptor.name}`,
    )
  }
  return installClaudePlugin(root, configDir)
}

/** Install one named plugin from a local Claude marketplace directory. */
export function installClaudePluginFromMarketplace(
  marketplaceDirectory: string,
  pluginName: string,
  configDir: string,
): InstalledClaudePlugin {
  const root = path.resolve(marketplaceDirectory)
  if (!isClaudeMarketplace(root)) {
    throw new ClaudeCompatError("not_a_marketplace", `No Claude marketplace manifest found under ${root}`)
  }
  return installClaudePluginFromPath(root, configDir, pluginName)
}

/** Installed Claude plugins, sorted by display name. */
export function listInstalledClaudePlugins(configDir: string): InstalledClaudePlugin[] {
  return Object.values(readInstalledClaudePlugins(configDir).plugins).sort((left, right) =>
    left.name.localeCompare(right.name),
  )
}
