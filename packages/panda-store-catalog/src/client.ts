// High-level Panda Store catalog client: fresh cache -> network (+ conditional revalidation) ->
// expired cache -> built-in fallback. `load()` never throws; the result says where the data came
// from and why a fallback happened.

import { rm } from "node:fs/promises"
import { CACHE_VERSION, DEFAULT_CACHE_TTL_MS, readCatalogCache, writeCatalogCache, type CatalogCacheRead } from "./cache"
import { FALLBACK_CATALOG } from "./fallback"
import { CATALOG_URL, CatalogFetchError, fetchCommunityCatalog, type CatalogFetchOptions, type FetchLike } from "./fetch"
import { installPlanFor, type InstallPlanOptions } from "./install"
import { defaultCachePath, defaultReposDir } from "./paths"
import { catalogFacets, filterCatalog, findCatalogMod, queryCatalog, searchCatalog } from "./query"
import type {
  CatalogCacheEntry,
  CatalogFacets,
  CatalogLoadResult,
  CatalogMod,
  CatalogPage,
  CatalogQuery,
  CatalogSnapshot,
  InstallAction,
} from "./types"
import { errorMessage } from "./util"

/** How long a failed refresh (stale cache or fallback result) is remembered in memory. */
export const DEFAULT_FAILURE_COOLDOWN_MS = 60_000

export interface PandaStoreCatalogOptions {
  readonly url?: string
  /** Injectable fetch implementation; defaults to globalThis.fetch. */
  readonly fetch?: FetchLike
  /** Owner-local JSON cache path; defaults to defaultCachePath(). Pass null to disable disk caching. */
  readonly cachePath?: string | null
  /** Freshness window in milliseconds (default 6 hours). */
  readonly cacheTtlMs?: number
  /** In-memory cooldown after a refresh failure (default 60 s). */
  readonly failureCooldownMs?: number
  readonly now?: () => number
  readonly timeoutMs?: number
  readonly retries?: number
  readonly retryDelayMs?: number
  readonly chunkBytes?: number
  readonly userAgent?: string
  readonly maxBytes?: number
  /** Folder install plans clone into; defaults to defaultReposDir(). */
  readonly reposDir?: string
  /** CLI prefix for claude-plugin commands, default ["opencode"]. */
  readonly cli?: readonly string[]
  /** Overrides the built-in fallback snapshot (mainly for tests/embedders). */
  readonly fallback?: CatalogSnapshot
  readonly log?: (message: string) => void
}

export interface CatalogLoadOptions {
  /** Skip fresh cache and in-memory memoization and contact the network (cache is still used if the request fails). */
  readonly force?: boolean
}

function snapshotOf(entry: CatalogCacheEntry): CatalogSnapshot {
  return {
    generatedAt: entry.generatedAt,
    claudeVersion: entry.claudeVersion,
    repoCount: entry.repoCount,
    mods: entry.mods,
  }
}

export class PandaStoreCatalog {
  readonly url: string
  readonly cachePath: string | null
  readonly cacheTtlMs: number
  readonly failureCooldownMs: number
  readonly reposDir: string
  readonly cli: readonly string[] | undefined
  private readonly options: PandaStoreCatalogOptions
  private readonly now: () => number
  private readonly fallback: CatalogSnapshot
  private readonly log: ((message: string) => void) | undefined
  private last: CatalogLoadResult | null = null
  private lastValidUntil = 0

  constructor(options: PandaStoreCatalogOptions = {}) {
    this.options = options
    this.url = options.url?.trim() || CATALOG_URL
    this.cachePath =
      options.cachePath === null || options.cachePath === "" ? null : (options.cachePath ?? defaultCachePath())
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.failureCooldownMs = Math.max(0, options.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS)
    this.now = options.now ?? Date.now
    this.reposDir = options.reposDir ?? defaultReposDir()
    this.cli = options.cli && options.cli.length > 0 ? [...options.cli] : undefined
    this.fallback = options.fallback ?? FALLBACK_CATALOG
    this.log = options.log
  }

  /**
   * Loads the catalog:
   * 1. fresh disk cache (unless `force`) -> source "cache"
   * 2. network with ETag/Last-Modified revalidation -> source "network" (304 reuses cached mods)
   * 3. expired cache when the network fails -> source "stale-cache" with a warning
   * 4. built-in starter catalog when there is no cache -> source "fallback" with a warning
   * Never throws.
   */
  async load(options: CatalogLoadOptions = {}): Promise<CatalogLoadResult> {
    const force = options.force === true
    const now = this.now()
    if (!force && this.last && now < this.lastValidUntil) return this.last

    const cached = this.cachePath ? await readCatalogCache(this.cachePath, { ttlMs: this.cacheTtlMs, now }) : null
    if (cached?.fresh && !force) {
      const result = this.cacheResult(cached, null)
      this.remember(result, now)
      return result
    }

    try {
      const { entry } = await this.fetchRemote(cached?.entry ?? null)
      const cacheWritten = await this.persist(entry)
      const result: CatalogLoadResult = {
        ...snapshotOf(entry),
        fetchedAt: entry.fetchedAt,
        source: "network",
        stale: false,
        ageMs: 0,
        cachePath: this.cachePath,
        cacheWritten,
        warning: null,
        upstreamUrl: entry.upstreamUrl || this.url,
      }
      this.remember(result, now)
      return result
    } catch (error) {
      const why = errorMessage(error)
      this.log?.(`panda-store-catalog: refresh failed: ${why}`)
      if (cached) {
        const result = this.cacheResult(cached, why)
        this.remember(result, now)
        return result
      }
      const result = this.fallbackResult(now, why)
      this.remember(result, now)
      return result
    }
  }

  /** Force a network refresh (`load({ force: true })`). */
  async refresh(): Promise<CatalogLoadResult> {
    return this.load({ force: true })
  }

  async getCatalog(): Promise<CatalogLoadResult> {
    return this.load()
  }

  async query(query: CatalogQuery = {}): Promise<CatalogPage> {
    const { mods } = await this.load()
    return queryCatalog(mods, query)
  }

  async filter(query: CatalogQuery = {}): Promise<readonly CatalogMod[]> {
    const { mods } = await this.load()
    return filterCatalog(mods, query)
  }

  async search(query: string): Promise<readonly CatalogMod[]> {
    const { mods } = await this.load()
    return searchCatalog(mods, query)
  }

  async facets(): Promise<CatalogFacets> {
    const { mods } = await this.load()
    return catalogFacets(mods)
  }

  async getMod(idOrName: string): Promise<CatalogMod | null> {
    const { mods } = await this.load()
    return findCatalogMod(mods, idOrName)
  }

  /** Install plan for a mod found by id (or name), using the client's default CLI and repos folder. */
  async installPlan(idOrName: string, options: InstallPlanOptions = {}): Promise<InstallAction | null> {
    const mod = await this.getMod(idOrName)
    if (!mod) return null
    return installPlanFor(mod, {
      cli: options.cli ?? this.cli,
      reposDir: options.reposDir ?? this.reposDir,
      checkoutName: options.checkoutName,
    })
  }

  /** Removes the owner-local cache file and clears the in-memory copy. */
  async clearCache(): Promise<void> {
    this.last = null
    this.lastValidUntil = 0
    if (!this.cachePath) return
    try {
      await rm(this.cachePath, { force: true })
    } catch (error) {
      this.log?.(`panda-store-catalog: could not remove cache ${this.cachePath}: ${errorMessage(error)}`)
    }
  }

  private async fetchRemote(cached: CatalogCacheEntry | null): Promise<{ entry: CatalogCacheEntry }> {
    const fetchOptions: CatalogFetchOptions = {
      url: this.url,
      fetch: this.options.fetch,
      timeoutMs: this.options.timeoutMs,
      retries: this.options.retries,
      retryDelayMs: this.options.retryDelayMs,
      chunkBytes: this.options.chunkBytes,
      userAgent: this.options.userAgent,
      maxBytes: this.options.maxBytes,
      etag: cached?.etag ?? null,
      lastModified: cached?.lastModified ?? null,
    }
    const fetched = await fetchCommunityCatalog(fetchOptions)
    if (fetched.notModified) {
      if (!cached) {
        throw new CatalogFetchError("invalid", "The catalog answered 304 Not Modified but there is no cached catalog to reuse")
      }
      return {
        entry: {
          ...cached,
          fetchedAt: this.now(),
          etag: fetched.etag ?? cached.etag,
          lastModified: fetched.lastModified ?? cached.lastModified,
        },
      }
    }
    return {
      entry: {
        version: CACHE_VERSION,
        fetchedAt: this.now(),
        generatedAt: fetched.generatedAt,
        claudeVersion: fetched.claudeVersion,
        repoCount: fetched.repoCount,
        upstreamUrl: this.url,
        etag: fetched.etag,
        lastModified: fetched.lastModified,
        mods: fetched.mods,
      },
    }
  }

  private cacheResult(cached: CatalogCacheRead, refreshError: string | null): CatalogLoadResult {
    return {
      ...snapshotOf(cached.entry),
      fetchedAt: cached.entry.fetchedAt,
      source: cached.fresh ? "cache" : "stale-cache",
      stale: !cached.fresh,
      ageMs: cached.ageMs,
      cachePath: this.cachePath,
      cacheWritten: false,
      warning:
        refreshError === null
          ? null
          : `Couldn't refresh the catalog (${refreshError}); using the ${cached.fresh ? "cached" : "stale cached"} copy.`,
      upstreamUrl: cached.entry.upstreamUrl || this.url,
    }
  }

  private fallbackResult(now: number, why: string): CatalogLoadResult {
    return {
      generatedAt: this.fallback.generatedAt,
      claudeVersion: this.fallback.claudeVersion,
      repoCount: this.fallback.repoCount,
      mods: this.fallback.mods,
      fetchedAt: now,
      source: "fallback",
      stale: true,
      ageMs: null,
      cachePath: this.cachePath,
      cacheWritten: false,
      warning: `The catalog server could not be reached (${why}); showing the built-in starter catalog.`,
      upstreamUrl: this.url,
    }
  }

  private remember(result: CatalogLoadResult, now: number): void {
    this.last = result
    if (result.source === "network" || (result.source === "cache" && result.warning === null)) {
      this.lastValidUntil = result.fetchedAt + this.cacheTtlMs
    } else {
      this.lastValidUntil = now + this.failureCooldownMs
    }
  }

  private async persist(entry: CatalogCacheEntry): Promise<boolean> {
    if (!this.cachePath) return false
    try {
      await writeCatalogCache(this.cachePath, entry)
      return true
    } catch (error) {
      this.log?.(`panda-store-catalog: could not write cache ${this.cachePath}: ${errorMessage(error)}`)
      return false
    }
  }
}

export function createPandaStoreCatalog(options: PandaStoreCatalogOptions = {}): PandaStoreCatalog {
  return new PandaStoreCatalog(options)
}
