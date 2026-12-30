// Shared types for the Panda Store community catalog. Everything is plain data so it can cross
// the backend -> Store UI boundary as JSON.

export type AccessLevel = 0 | 1 | 2 | 3

export type ValidateStatus = "passed" | "warnings" | "failed" | "unknown"

export type InstallMethod = "marketplace" | "plugin" | "none"

export type CatalogSource = "network" | "cache" | "stale-cache" | "fallback"

export type CatalogFilter = "all" | "installable" | "safe" | "pane" | "band"

export type CatalogSort = "stars" | "new" | "name"

/** Permission metadata derived from the catalog's `reach`, `sees` and `draws` fields. */
export interface ModPermissions {
  /** 0 displays only, 1 reads, 2 writes or runs, 3 network. Unknown upstream data defaults to 2. */
  readonly level: AccessLevel
  /** Upstream tier name, e.g. "draws and remembers", "reads", "writes or runs", "network". */
  readonly levelName: string
  /** Short UI badge: "Display only" | "Reads" | "Writes & runs" | "Network". */
  readonly badge: string
  /** Access labels; upstream `other: $.api` entries are reworded to "also uses $.api". */
  readonly labels: readonly string[]
  /** What the mod can observe, e.g. "every prompt", "Read calls". */
  readonly sees: readonly string[]
  /** Where the mod shows up, e.g. "Pane", "AbovePrompt". */
  readonly draws: readonly string[]
  /** False when the catalog shipped no reach level; `level` then defaults to 2. */
  readonly known: boolean
}

export interface ModSource {
  readonly kind: "github"
  /** Mod link (usually the GitHub tree URL for the mod's directory). */
  readonly url: string
  readonly homepage: string | null
  /** Mod directory inside the repo; "." is the repo root. */
  readonly path: string
  readonly commit: string | null
  readonly branch: string | null
  readonly license: string | null
}

/**
 * How a mod is installed with our `claude-plugin` CLI. Both variants start by shallow-cloning the
 * GitHub repo; `claude-plugin install` then receives `<checkout>/<directory>` and, for marketplace
 * entries, the plugin name as the second argument.
 */
export interface CatalogInstallSpec {
  readonly installable: boolean
  readonly method: InstallMethod
  readonly repo: string
  /** HTTPS clone URL (`https://github.com/<repo>.git`) when `repo` is a valid GitHub slug. */
  readonly cloneUrl: string | null
  /** Directory inside the checkout passed to `claude-plugin install`; "" is the repo root. */
  readonly directory: string
  /** Plugin name argument for marketplace installs; null for direct plugin installs. */
  readonly pluginName: string | null
  /** Marketplace name reported by the catalog, when `method === "marketplace"`. */
  readonly marketplaceName: string | null
  /** True when the catalog lists only failed marketplaces and we fall back to a plugin install. */
  readonly marketplaceFailed: boolean
}

/** One active community Claude mod, normalized from the mods.aidojo.si catalog. */
export interface CatalogMod {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly author: string
  /**
   * Derived facet: the upstream catalog currently ships `category: null` for every record, so the
   * client derives one of MOD_CATEGORIES (or keeps an explicit non-empty category / tags).
   */
  readonly category: string
  readonly permissions: ModPermissions
  readonly repo: string
  readonly source: ModSource
  readonly install: CatalogInstallSpec
  readonly stars: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly validate: ValidateStatus
  readonly tags: readonly string[]
  /** Marketplace name when `install.method === "marketplace"`, else null. */
  readonly marketplace: string | null
}

/** Catalog contents without cache/fetch metadata. */
export interface CatalogSnapshot {
  readonly generatedAt: string
  readonly claudeVersion: string
  /** Number of GitHub repositories the upstream catalog indexed (`repos` in mods.json). */
  readonly repoCount: number
  readonly mods: readonly CatalogMod[]
}

export interface CatalogCacheEntry extends CatalogSnapshot {
  readonly version: 1
  /** Milliseconds since the Unix epoch when this catalog was fetched or revalidated. */
  readonly fetchedAt: number
  readonly upstreamUrl: string
  readonly etag: string | null
  readonly lastModified: string | null
}

export interface CatalogLoadResult extends CatalogSnapshot {
  readonly fetchedAt: number
  readonly source: CatalogSource
  /** True when the result may be out of date (expired cache or the built-in fallback). */
  readonly stale: boolean
  /** Age of the cached data in milliseconds; 0 for a fresh network load, null for the fallback. */
  readonly ageMs: number | null
  readonly cachePath: string | null
  readonly cacheWritten: boolean
  /** Explains why the network or cache was not used, when relevant. */
  readonly warning: string | null
  readonly upstreamUrl: string
}

export interface CatalogQuery {
  /** Whitespace-separated words; every word must match (case-insensitive). */
  readonly query?: string
  readonly filter?: CatalogFilter
  readonly category?: string
  readonly maxLevel?: number
  readonly minStars?: number
  readonly sort?: CatalogSort
  /** Zero-based page index (clamped to the last page). */
  readonly page?: number
  readonly pageSize?: number
}

export interface CatalogPage {
  readonly items: readonly CatalogMod[]
  readonly total: number
  readonly page: number
  readonly pageSize: number
  readonly pages: number
  /** 1-based index of the first item on the page, or 0 when there are no items. */
  readonly from: number
  /** 1-based index of the last item on the page, or 0 when there are no items. */
  readonly to: number
}

export interface CatalogFacet {
  readonly value: string
  readonly count: number
}

export interface CatalogFacets {
  readonly total: number
  readonly categories: readonly CatalogFacet[]
  readonly levels: readonly CatalogFacet[]
  readonly filters: Readonly<Record<CatalogFilter, number>>
}

export interface InstallStep {
  readonly id: "clone" | "install"
  readonly description: string
  /** Executable and arguments; `argv[0]` is the program. */
  readonly argv: readonly string[]
  readonly timeoutMs: number
}

/** Executable install plan for one mod, using `git clone` and our `claude-plugin` CLI. */
export interface InstallAction {
  readonly kind: "marketplace-install" | "plugin-install"
  readonly summary: string
  readonly repo: string
  readonly cloneUrl: string
  /** Deterministic shallow-clone checkout directory. */
  readonly checkoutDir: string
  /** Path passed to `claude-plugin install` (inside `checkoutDir`). */
  readonly targetPath: string
  /** Plugin name argument for marketplace installs; null for direct plugin installs. */
  readonly pluginName: string | null
  readonly steps: readonly InstallStep[]
  /** Copy-pasteable POSIX shell preview with the steps joined by `&&`. */
  readonly preview: string
  readonly uninstall: {
    readonly name: string
    readonly argv: readonly string[]
  }
}

/** Upstream mod record as published by mods.aidojo.si/mods.json (only the fields we read are typed). */
export interface UpstreamModRecord {
  readonly id?: unknown
  readonly name?: unknown
  readonly repo?: unknown
  readonly path?: unknown
  readonly description?: unknown
  readonly author?: unknown
  readonly url?: unknown
  readonly homepage?: unknown
  readonly kind?: unknown
  readonly archived?: unknown
  readonly hasManifest?: unknown
  readonly stars?: unknown
  readonly createdAt?: unknown
  readonly pushedAt?: unknown
  readonly defaultBranch?: unknown
  readonly license?: unknown
  readonly sourceCommit?: unknown
  readonly validate?: unknown
  readonly marketplaces?: unknown
  readonly reach?: unknown
  readonly sees?: unknown
  readonly draws?: unknown
  readonly category?: unknown
  readonly tags?: unknown
  readonly keywords?: unknown
  readonly [key: string]: unknown
}

export interface UpstreamCatalogPayload {
  readonly generated?: unknown
  readonly claudeVersion?: unknown
  readonly repos?: unknown
  readonly mods?: unknown
  readonly [key: string]: unknown
}
