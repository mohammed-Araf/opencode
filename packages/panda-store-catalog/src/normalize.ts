// Normalizes raw mods.aidojo.si records into CatalogMod entries: filters out non-mods, archived
// records and duplicates, derives permission metadata and the install spec understood by our
// `claude-plugin` CLI.

import type {
  AccessLevel,
  CatalogInstallSpec,
  CatalogMod,
  CatalogSnapshot,
  ModPermissions,
  ModSource,
  ValidateStatus,
} from "./types"
import { collapseWhitespace, finiteNumber, isNonEmptyString, isRecord, trimmed, uniqueStrings } from "./util"

export const DESCRIPTION_MAX_LENGTH = 280

/** Permission tiers, least to most access, mirroring the hellosverre/mod-store badges. */
export const ACCESS_LEVELS = [
  { level: 0, name: "draws and remembers", badge: "Display only" },
  { level: 1, name: "reads", badge: "Reads" },
  { level: 2, name: "writes or runs", badge: "Writes & runs" },
  { level: 3, name: "network", badge: "Network" },
] as const

export type AccessLevelInfo = (typeof ACCESS_LEVELS)[number]

/** Derived categories, in the order the Store UI should show them. */
export const MOD_CATEGORIES = ["display", "interface", "network", "automation", "insight", "mcp", "general"] as const

export type ModCategory = (typeof MOD_CATEGORIES)[number]

const ACCESS_LEVEL_SET = new Set<number>([0, 1, 2, 3])
const INSTALL_METHOD_SET = new Set<string>(["marketplace", "plugin", "none"])
const VALIDATE_SET = new Set<string>(["passed", "warnings", "failed", "unknown"])
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** Tier info for a level; anything outside 0..3 falls back to 2 (writes or runs). */
export function accessLevelInfo(level: number): AccessLevelInfo {
  const index = Number.isInteger(level) && level >= 0 && level <= 3 ? (level as AccessLevel) : 2
  return ACCESS_LEVELS[index]
}

/**
 * The catalog files APIs it has no grade for under `other: $.api`. They are kept, reworded, so a
 * mod that spawns processes never reads as "display only".
 */
export function accessLabel(label: string): string {
  const text = label.trim()
  if (!text.startsWith("other:")) return text
  const rest = text.slice("other:".length).trim()
  return rest === "" ? "also uses an unlisted API" : `also uses ${rest}`
}

/** Normalizes a `owner/name` GitHub repo slug; returns "" when it is not a safe slug. */
export function normalizeRepo(value: unknown): string {
  const text = trimmed(value).replace(/\.git$/i, "")
  if (!REPO_PATTERN.test(text)) return ""
  const [owner, name] = text.split("/")
  if (!owner || !name || owner === "." || owner === ".." || name === "." || name === "..") return ""
  return `${owner}/${name}`
}

/**
 * Validates a path relative to a repo checkout. Returns "" for the repo root ("." or empty),
 * null for absolute or traversing paths. Backslashes are treated as separators.
 */
export function sanitizeRelativePath(value: unknown): string | null {
  let text = trimmed(value).replace(/\\/g, "/")
  if (text === "" || text === ".") return ""
  while (text.startsWith("./")) text = text.slice(2)
  text = text.replace(/\/+$/g, "")
  if (text === "" || text === ".") return ""
  if (text.startsWith("/") || /^[A-Za-z]:/.test(text)) return null
  const segments = text.split("/")
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null
  return segments.join("/")
}

/**
 * Maps a catalog marketplace manifest path to the directory a claude-plugin marketplace install
 * needs: "" when the manifest is at the repo root, else the folder holding the manifest.
 */
export function marketplaceDirectoryFromPath(value: unknown): string | null {
  const text = trimmed(value).replace(/\\/g, "/").replace(/^\.\//, "")
  let directory: string
  if (text === "marketplace.json" || text === ".claude-plugin/marketplace.json") directory = ""
  else if (text.endsWith("/.claude-plugin/marketplace.json")) directory = text.slice(0, -"/.claude-plugin/marketplace.json".length)
  else if (text.endsWith("/marketplace.json")) directory = text.slice(0, -"/marketplace.json".length)
  else return null
  return sanitizeRelativePath(directory)
}

interface MarketplaceChoice {
  readonly directory: string
  readonly name: string | null
}

interface MarketplaceSelection {
  readonly choice: MarketplaceChoice | null
  readonly failed: boolean
}

/** Picks the marketplace to install from: a non-failed root manifest first, then the shallowest nested one. */
export function selectMarketplace(raw: unknown): MarketplaceSelection {
  const entries = Array.isArray(raw) ? raw : []
  const usable: MarketplaceChoice[] = []
  let failed = false
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    const status = trimmed(entry.status).toLowerCase()
    if (status === "failed") {
      failed = true
      continue
    }
    const directory = marketplaceDirectoryFromPath(entry.path)
    if (directory === null) continue
    usable.push({ directory, name: trimmed(entry.name) || null })
  }
  const first = usable[0]
  if (!first) return { choice: null, failed }
  // Root ("") wins; otherwise the shallowest folder wins; ties keep catalog order.
  const depth = (choice: MarketplaceChoice) => (choice.directory === "" ? 0 : choice.directory.split("/").length)
  let choice = first
  for (const candidate of usable.slice(1)) {
    if (depth(candidate) < depth(choice)) choice = candidate
  }
  return { choice, failed }
}

export interface DeriveInstallInput {
  readonly repo: unknown
  readonly name: string
  readonly hasManifest?: unknown
  readonly path?: unknown
  readonly marketplaces?: unknown
}

/**
 * Derives the install spec:
 * - `marketplace`: the repo has a usable `.claude-plugin/marketplace.json`; install with
 *   `claude-plugin install <checkout>/<directory> <name>`.
 * - `plugin`: no usable marketplace, but the mod directory has a plugin manifest; install with
 *   `claude-plugin install <checkout>/<directory>`.
 * - `none`: not installable through claude-plugin.
 */
export function deriveInstallSpec(input: DeriveInstallInput): CatalogInstallSpec {
  const repo = normalizeRepo(input.repo)
  if (repo === "") {
    return {
      installable: false,
      method: "none",
      repo: "",
      cloneUrl: null,
      directory: "",
      pluginName: null,
      marketplaceName: null,
      marketplaceFailed: false,
    }
  }
  const cloneUrl = `https://github.com/${repo}.git`
  const marketplaces = selectMarketplace(input.marketplaces)
  if (marketplaces.choice) {
    return {
      installable: true,
      method: "marketplace",
      repo,
      cloneUrl,
      directory: marketplaces.choice.directory,
      pluginName: input.name,
      marketplaceName: marketplaces.choice.name,
      marketplaceFailed: false,
    }
  }
  const directory = sanitizeRelativePath(input.path)
  if (input.hasManifest === true && directory !== null) {
    return {
      installable: true,
      method: "plugin",
      repo,
      cloneUrl,
      directory,
      pluginName: null,
      marketplaceName: null,
      marketplaceFailed: marketplaces.failed,
    }
  }
  return {
    installable: false,
    method: "none",
    repo,
    cloneUrl,
    directory: "",
    pluginName: null,
    marketplaceName: null,
    marketplaceFailed: marketplaces.failed,
  }
}

export function normalizeValidateStatus(value: unknown): ValidateStatus {
  const text = trimmed(value).toLowerCase()
  return text === "passed" || text === "warnings" || text === "failed" ? text : "unknown"
}

export function normalizeDescription(value: unknown): string {
  const text = collapseWhitespace(typeof value === "string" ? value : "")
  if (text.length <= DESCRIPTION_MAX_LENGTH) return text
  return `${text.slice(0, DESCRIPTION_MAX_LENGTH - 1).trimEnd()}…`
}

export function deriveCategory(input: {
  readonly explicit?: unknown
  readonly level: AccessLevel
  readonly labels: readonly string[]
  readonly draws: readonly string[]
}): string {
  const explicit = trimmed(input.explicit)
  if (explicit !== "") return explicit
  const labels = new Set(input.labels)
  const draws = new Set(input.draws)
  if (labels.has("MCP servers")) return "mcp"
  if (input.level === 0) return "display"
  if (draws.has("Pane") || draws.has("AbovePrompt")) return "interface"
  if (labels.has("network")) return "network"
  if (labels.has("runs processes") || labels.has("writes files") || labels.has("drives Claude")) return "automation"
  if (
    labels.has("reads files") ||
    labels.has("reads the transcript") ||
    labels.has("reads settings") ||
    labels.has("reads env vars") ||
    labels.has("reads the prompt box") ||
    labels.has("reads mod state")
  ) {
    return "insight"
  }
  if (labels.has("draws") || draws.size > 0) return "interface"
  return "general"
}

function normalizePermissions(record: Record<string, unknown>): ModPermissions {
  const reach = isRecord(record.reach) ? record.reach : null
  const rawLevel = reach && reach.level !== null && reach.level !== undefined ? Number(reach.level) : Number.NaN
  const known = Number.isInteger(rawLevel) && rawLevel >= 0 && rawLevel <= 3
  const level = (known ? rawLevel : 2) as AccessLevel
  const info = ACCESS_LEVELS[level]
  const levelName = trimmed(reach?.name) || (known ? info.name : "unknown")
  const labels: string[] = []
  for (const raw of Array.isArray(reach?.labels) ? reach.labels : []) {
    if (typeof raw !== "string") continue
    const label = accessLabel(raw)
    if (label !== "" && !labels.includes(label)) labels.push(label)
  }
  return {
    level,
    levelName,
    badge: info.badge,
    labels,
    sees: uniqueStrings(record.sees),
    draws: uniqueStrings(record.draws),
    known,
  }
}

/** Turns one raw upstream record into a normalized mod, or null when it should not be listed. */
export function normalizeMod(record: unknown): CatalogMod | null {
  if (!isRecord(record)) return null
  if (record.kind !== "mod" || record.archived === true) return null
  const id = trimmed(record.id)
  const name = trimmed(record.name)
  const repo = normalizeRepo(record.repo)
  if (id === "" || name === "" || repo === "") return null

  const permissions = normalizePermissions(record)
  const tags = uniqueStrings([
    ...(Array.isArray(record.tags) ? record.tags : []),
    ...(Array.isArray(record.keywords) ? record.keywords : []),
  ])
  const category = deriveCategory({
    explicit: record.category,
    level: permissions.level,
    labels: permissions.labels,
    draws: permissions.draws,
  })
  const catalogPath = trimmed(record.path) || "."
  const install = deriveInstallSpec({
    repo,
    name,
    hasManifest: record.hasManifest,
    path: catalogPath,
    marketplaces: record.marketplaces,
  })
  const source: ModSource = {
    kind: "github",
    url: trimmed(record.url) || `https://github.com/${repo}`,
    homepage: trimmed(record.homepage) || null,
    path: catalogPath,
    commit: trimmed(record.sourceCommit) || null,
    branch: trimmed(record.defaultBranch) || null,
    license: trimmed(record.license) || null,
  }
  return {
    id,
    name,
    description: normalizeDescription(record.description),
    author: trimmed(record.author) || repo.split("/")[0] || repo,
    category,
    permissions,
    repo,
    source,
    install,
    stars: Math.max(0, Math.floor(finiteNumber(record.stars, 0))),
    createdAt: trimmed(record.createdAt),
    updatedAt: trimmed(record.pushedAt),
    validate: normalizeValidateStatus(isRecord(record.validate) ? record.validate.status : record.validate),
    tags,
    marketplace: install.method === "marketplace" ? install.marketplaceName : null,
  }
}

/** Normalizes the whole upstream payload: active `kind: "mod"` records, deduplicated by id. */
export function normalizeCatalogPayload(payload: unknown): CatalogSnapshot {
  if (!isRecord(payload) || !Array.isArray(payload.mods)) {
    return { generatedAt: "", claudeVersion: "", repoCount: 0, mods: [] }
  }
  const mods: CatalogMod[] = []
  const seen = new Set<string>()
  for (const record of payload.mods) {
    const mod = normalizeMod(record)
    if (!mod || seen.has(mod.id)) continue
    seen.add(mod.id)
    mods.push(mod)
  }
  return {
    generatedAt: trimmed(payload.generated),
    claudeVersion: trimmed(payload.claudeVersion),
    repoCount: Math.max(0, Math.floor(finiteNumber(payload.repos, 0))),
    mods,
  }
}

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string")

const isStringOrNull = (value: unknown): value is string | null => value === null || typeof value === "string"

/** Structural guard used when reading cached normalized mods back from disk. */
export function isCatalogMod(value: unknown): value is CatalogMod {
  if (!isRecord(value)) return false
  if (!isNonEmptyString(value.id) || !isNonEmptyString(value.name) || !isNonEmptyString(value.repo)) return false
  if (typeof value.description !== "string" || typeof value.author !== "string" || typeof value.category !== "string") return false
  if (typeof value.stars !== "number" || !Number.isFinite(value.stars) || value.stars < 0) return false
  if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") return false
  if (typeof value.validate !== "string" || !VALIDATE_SET.has(value.validate)) return false
  if (!isStringArray(value.tags) || !isStringOrNull(value.marketplace)) return false

  const permissions = value.permissions
  if (!isRecord(permissions)) return false
  if (typeof permissions.level !== "number" || !ACCESS_LEVEL_SET.has(permissions.level)) return false
  if (typeof permissions.levelName !== "string" || typeof permissions.badge !== "string") return false
  if (!isStringArray(permissions.labels) || !isStringArray(permissions.sees) || !isStringArray(permissions.draws)) return false
  if (typeof permissions.known !== "boolean") return false

  const source = value.source
  if (!isRecord(source) || source.kind !== "github") return false
  if (typeof source.url !== "string" || typeof source.path !== "string") return false
  if (!isStringOrNull(source.homepage) || !isStringOrNull(source.commit)) return false
  if (!isStringOrNull(source.branch) || !isStringOrNull(source.license)) return false

  const install = value.install
  if (!isRecord(install)) return false
  if (typeof install.installable !== "boolean") return false
  if (typeof install.method !== "string" || !INSTALL_METHOD_SET.has(install.method)) return false
  if (typeof install.repo !== "string") return false
  if (!isStringOrNull(install.cloneUrl) || typeof install.directory !== "string") return false
  if (!isStringOrNull(install.pluginName) || !isStringOrNull(install.marketplaceName)) return false
  return typeof install.marketplaceFailed === "boolean"
}
