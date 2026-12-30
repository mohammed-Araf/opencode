// Maps a normalized catalog entry to executable install actions understood by our `claude-plugin`
// CLI (packages/cli): shallow-clone the GitHub repo, then
//   marketplace: claude-plugin install <checkout>/<marketplace dir> <plugin name>
//   plugin:      claude-plugin install <checkout>/<plugin dir>
// The package only produces plans (argv arrays + a shell preview); the Store UI/backend runs them.

import path from "node:path"
import { defaultReposDir } from "./paths"
import type { CatalogInstallSpec, CatalogMod, InstallAction, InstallStep } from "./types"
import { formatArgv } from "./util"

export const DEFAULT_CLI = ["opencode"] as const
export const CLONE_DEPTH = 1
export const CLONE_TIMEOUT_MS = 180_000
export const INSTALL_TIMEOUT_MS = 90_000
export const UNINSTALL_TIMEOUT_MS = 60_000

export interface InstallPlanOptions {
  /** CLI prefix used for the `claude-plugin` commands, default `["opencode"]`. */
  readonly cli?: readonly string[]
  /** Folder cloned repos are checked out under; default `<Panda Store data dir>/repos`. */
  readonly reposDir?: string
  /** Overrides the deterministic checkout folder name. */
  readonly checkoutName?: string
}

export interface UninstallPlan {
  readonly name: string
  readonly argv: readonly string[]
  readonly preview: string
}

function sanitizeCheckoutSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "")
}

/** Deterministic folder name for a mod's shallow clone, e.g. `marketplace-hellosverre-mod-store`. */
export function checkoutDirName(install: Pick<CatalogInstallSpec, "method" | "repo">): string {
  const repo = install.repo
    .split("/")
    .map(sanitizeCheckoutSegment)
    .filter((part) => part !== "")
    .join("-")
  return `${install.method}-${repo || "repo"}`
}

function cliPrefix(cli: readonly string[] | undefined): string[] {
  if (!cli || cli.length === 0) return [...DEFAULT_CLI]
  const cleaned = cli.filter((part) => typeof part === "string" && part !== "")
  return cleaned.length > 0 ? cleaned : [...DEFAULT_CLI]
}

/** `opencode claude-plugin uninstall <name>` (or with a custom CLI prefix). */
export function uninstallPlanFor(name: string, options: { readonly cli?: readonly string[] } = {}): UninstallPlan {
  const argv = [...cliPrefix(options.cli), "claude-plugin", "uninstall", name]
  return { name, argv, preview: formatArgv(argv) }
}

/** `opencode claude-plugin list` — lets the Store UI mark installed mods. */
export function listInstalledArgv(options: { readonly cli?: readonly string[] } = {}): string[] {
  return [...cliPrefix(options.cli), "claude-plugin", "list"]
}

/**
 * Builds the clone + `claude-plugin install` plan for a catalog mod, or null when the mod cannot
 * be installed through claude-plugin. `mod` may be a full CatalogMod or just `{name, install}`.
 */
export function installPlanFor(
  mod: Pick<CatalogMod, "name"> & { readonly install: CatalogInstallSpec },
  options: InstallPlanOptions = {},
): InstallAction | null {
  const spec = mod.install
  if (!spec.installable || spec.method === "none" || !spec.cloneUrl) return null

  const cli = cliPrefix(options.cli)
  const reposDir = options.reposDir ?? defaultReposDir()
  const folder = sanitizeCheckoutSegment(options.checkoutName ?? checkoutDirName(spec)) || checkoutDirName(spec)
  const checkoutDir = path.join(reposDir, folder)
  const targetPath = spec.directory === "" ? checkoutDir : path.join(checkoutDir, ...spec.directory.split("/"))
  const marketplace = spec.method === "marketplace"
  const pluginName = marketplace ? (spec.pluginName ?? mod.name) : null
  const repo = spec.repo

  const cloneArgv = ["git", "clone", "--depth", String(CLONE_DEPTH), "--", spec.cloneUrl, checkoutDir]
  const installArgv = marketplace
    ? [...cli, "claude-plugin", "install", targetPath, pluginName ?? mod.name]
    : [...cli, "claude-plugin", "install", targetPath]
  const steps: readonly InstallStep[] = [
    {
      id: "clone",
      description: `Shallow-clone ${repo}`,
      argv: cloneArgv,
      timeoutMs: CLONE_TIMEOUT_MS,
    },
    {
      id: "install",
      description: marketplace
        ? `Install plugin "${pluginName ?? mod.name}" from the checkout's marketplace with claude-plugin`
        : `Install the ${spec.directory === "" ? "repo root plugin" : `plugin at ${spec.directory}`} with claude-plugin`,
      argv: installArgv,
      timeoutMs: INSTALL_TIMEOUT_MS,
    },
  ]
  const uninstall = uninstallPlanFor(mod.name, { cli })
  const preview = steps.map((step) => formatArgv(step.argv)).join(" && ")

  return {
    kind: marketplace ? "marketplace-install" : "plugin-install",
    summary: marketplace
      ? `Clone ${repo} and install "${pluginName ?? mod.name}" from its Claude marketplace`
      : `Clone ${repo} and install the Claude plugin at ${spec.directory === "" ? "the repo root" : spec.directory}`,
    repo,
    cloneUrl: spec.cloneUrl,
    checkoutDir,
    targetPath,
    pluginName,
    steps,
    preview,
    uninstall: { name: uninstall.name, argv: uninstall.argv },
  }
}
