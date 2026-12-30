// Owner-local JSON cache for the normalized catalog. The file stores the catalog plus TTL
// bookkeeping (`fetchedAt`) and HTTP validators (`etag`, `lastModified`) so an expired copy can be
// revalidated with a conditional request instead of downloading the whole catalog again.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { CATALOG_URL } from "./fetch"
import { isCatalogMod } from "./normalize"
import type { CatalogCacheEntry, CatalogMod, CatalogSnapshot } from "./types"
import { asString, finiteNumber, isRecord } from "./util"

export const CACHE_VERSION = 1
/** Six hours, the same freshness window hellosverre/mod-store uses. */
export const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000

export interface ReadCatalogCacheOptions {
  /** Freshness window in milliseconds (default 6 h). */
  readonly ttlMs?: number
  /** Current time in ms since the Unix epoch (default Date.now()). */
  readonly now?: number
}

export interface CatalogCacheRead {
  readonly entry: CatalogCacheEntry
  readonly fresh: boolean
  readonly ageMs: number
}

/** Builds a cache entry from a normalized snapshot. */
export function buildCacheEntry(
  snapshot: CatalogSnapshot,
  options: {
    readonly fetchedAt: number
    readonly upstreamUrl?: string
    readonly etag?: string | null
    readonly lastModified?: string | null
  },
): CatalogCacheEntry {
  return {
    version: CACHE_VERSION,
    fetchedAt: options.fetchedAt,
    generatedAt: snapshot.generatedAt,
    claudeVersion: snapshot.claudeVersion,
    repoCount: snapshot.repoCount,
    upstreamUrl: options.upstreamUrl ?? CATALOG_URL,
    etag: options.etag ?? null,
    lastModified: options.lastModified ?? null,
    mods: snapshot.mods,
  }
}

/** Validates a parsed cache object; corrupt entries or entries with no valid mods return null. */
export function validateCatalogCache(raw: unknown, options: ReadCatalogCacheOptions = {}): CatalogCacheRead | null {
  if (!isRecord(raw) || raw.version !== CACHE_VERSION) return null
  if (typeof raw.fetchedAt !== "number" || !Number.isFinite(raw.fetchedAt) || raw.fetchedAt < 0) return null
  if (!Array.isArray(raw.mods)) return null

  const mods: CatalogMod[] = []
  const seen = new Set<string>()
  for (const item of raw.mods) {
    if (!isCatalogMod(item) || seen.has(item.id)) continue
    seen.add(item.id)
    mods.push(item)
  }
  if (mods.length === 0) return null

  const entry: CatalogCacheEntry = {
    version: CACHE_VERSION,
    fetchedAt: raw.fetchedAt,
    generatedAt: asString(raw.generatedAt),
    claudeVersion: asString(raw.claudeVersion),
    repoCount: Math.max(0, Math.floor(finiteNumber(raw.repoCount, 0))),
    upstreamUrl: asString(raw.upstreamUrl) || CATALOG_URL,
    etag: typeof raw.etag === "string" && raw.etag !== "" ? raw.etag : null,
    lastModified: typeof raw.lastModified === "string" && raw.lastModified !== "" ? raw.lastModified : null,
    mods,
  }
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS
  const ageMs = Math.max(0, now - entry.fetchedAt)
  return { entry, fresh: ageMs < ttlMs, ageMs }
}

export function parseCatalogCache(text: string, options: ReadCatalogCacheOptions = {}): CatalogCacheRead | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  return validateCatalogCache(raw, options)
}

/** Reads the cache file; a missing, unreadable, corrupt or empty cache returns null (never throws). */
export async function readCatalogCache(cachePath: string, options: ReadCatalogCacheOptions = {}): Promise<CatalogCacheRead | null> {
  let text: string
  try {
    text = await readFile(cachePath, "utf8")
  } catch {
    return null
  }
  return parseCatalogCache(text, options)
}

/** Writes the cache atomically (temp file + rename) so a crash never leaves half-written JSON. */
export async function writeCatalogCache(cachePath: string, entry: CatalogCacheEntry): Promise<void> {
  const directory = path.dirname(cachePath)
  await mkdir(directory, { recursive: true })
  const temporary = path.join(
    directory,
    `.${path.basename(cachePath)}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  )
  try {
    await writeFile(temporary, `${JSON.stringify(entry)}\n`, "utf8")
    await rename(temporary, cachePath)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}
