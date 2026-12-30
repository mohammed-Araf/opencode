// Search, filter, sort and pagination over normalized catalog entries. Pure and synchronous so the
// Store UI can call it on every keystroke after loading the catalog once.

import { MOD_CATEGORIES } from "./normalize"
import type {
  CatalogFacet,
  CatalogFacets,
  CatalogFilter,
  CatalogMod,
  CatalogPage,
  CatalogQuery,
  CatalogSort,
} from "./types"
import { clamp } from "./util"

export const CATALOG_FILTERS = ["all", "installable", "safe", "pane", "band"] as const
export const CATALOG_SORTS = ["stars", "new", "name"] as const
export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 100

/** Lowercased search words (whitespace separated). */
export function searchWords(query: string | undefined): string[] {
  return String(query ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
}

/** Lowercased haystack a mod is searched by. */
export function searchText(mod: CatalogMod): string {
  return [
    mod.name,
    mod.description,
    mod.author,
    mod.repo,
    mod.category,
    mod.tags.join(" "),
    mod.marketplace ?? "",
    mod.permissions.levelName,
    mod.permissions.labels.join(" "),
    mod.permissions.sees.join(" "),
    mod.permissions.draws.join(" "),
  ]
    .join(" ")
    .toLowerCase()
}

function normalizeFilter(filter: unknown): CatalogFilter {
  return filter === "installable" || filter === "safe" || filter === "pane" || filter === "band" ? filter : "all"
}

function normalizeSort(sort: unknown): CatalogSort {
  return sort === "new" || sort === "name" ? sort : "stars"
}

function matchesFilter(mod: CatalogMod, filter: CatalogFilter): boolean {
  switch (filter) {
    case "installable":
      return mod.install.installable
    case "safe":
      return mod.permissions.level === 0
    case "pane":
      return mod.permissions.draws.includes("Pane")
    case "band":
      return mod.permissions.draws.includes("AbovePrompt")
    default:
      return true
  }
}

function compareStars(left: CatalogMod, right: CatalogMod): number {
  return right.stars - left.stars || left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
}

function compareNew(left: CatalogMod, right: CatalogMod): number {
  return right.createdAt.localeCompare(left.createdAt) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
}

function compareName(left: CatalogMod, right: CatalogMod): number {
  return left.name.localeCompare(right.name) || left.repo.localeCompare(right.repo) || left.id.localeCompare(right.id)
}

/**
 * Orders mods for the "stars" sort. Stars belong to a repo, not a mod, so one big repo with dozens
 * of mods would otherwise fill every page: take each repo's best mod first, then each one's
 * second, and so on (the same fairness rule hellosverre/mod-store uses).
 */
function sortByStarsFairly(mods: CatalogMod[]): CatalogMod[] {
  const sorted = mods.slice().sort(compareStars)
  const seen = new Map<string, number>()
  const turn = new Map<CatalogMod, number>()
  for (const mod of sorted) {
    const count = seen.get(mod.repo) ?? 0
    seen.set(mod.repo, count + 1)
    turn.set(mod, count)
  }
  return sorted.sort((left, right) => (turn.get(left) ?? 0) - (turn.get(right) ?? 0) || compareStars(left, right))
}

/** Applies search words, filter, category/level/star constraints and sort. Returns a new array. */
export function filterCatalog(mods: readonly CatalogMod[], query: CatalogQuery = {}): CatalogMod[] {
  const words = searchWords(query.query)
  const filter = normalizeFilter(query.filter)
  const sort = normalizeSort(query.sort)
  const category = query.category?.trim().toLowerCase() ?? ""
  const maxLevel = typeof query.maxLevel === "number" && Number.isFinite(query.maxLevel) ? query.maxLevel : null
  const minStars = typeof query.minStars === "number" && Number.isFinite(query.minStars) ? query.minStars : null

  const kept: CatalogMod[] = []
  for (const mod of mods) {
    if (!matchesFilter(mod, filter)) continue
    if (category !== "" && category !== "all" && mod.category.toLowerCase() !== category) continue
    if (maxLevel !== null && mod.permissions.level > maxLevel) continue
    if (minStars !== null && mod.stars < minStars) continue
    if (words.length > 0) {
      const haystack = searchText(mod)
      if (!words.every((word) => haystack.includes(word))) continue
    }
    kept.push(mod)
  }

  if (sort === "new") return kept.sort(compareNew)
  if (sort === "name") return kept.sort(compareName)
  return sortByStarsFairly(kept)
}

/** Clamps a zero-based page index and page size and slices `items`. */
export function paginateCatalog(items: readonly CatalogMod[], page = 0, pageSize = DEFAULT_PAGE_SIZE): CatalogPage {
  const requested = Number.isFinite(pageSize) && pageSize > 0 ? Math.trunc(pageSize) : DEFAULT_PAGE_SIZE
  const size = clamp(requested, 1, MAX_PAGE_SIZE)
  const total = items.length
  const pages = Math.max(1, Math.ceil(total / size))
  const requestedPage = Number.isFinite(page) ? Math.trunc(page) : 0
  const current = clamp(requestedPage, 0, pages - 1)
  const start = current * size
  const sliced = items.slice(start, start + size)
  return {
    items: sliced,
    total,
    page: current,
    pageSize: size,
    pages,
    from: total === 0 ? 0 : start + 1,
    to: Math.min(total, start + size),
  }
}

/** Filters, sorts and paginates in one call. */
export function queryCatalog(mods: readonly CatalogMod[], query: CatalogQuery = {}): CatalogPage {
  return paginateCatalog(filterCatalog(mods, query), query.page ?? 0, query.pageSize ?? DEFAULT_PAGE_SIZE)
}

/** Search-only convenience: all mods matching every word, in default (stars) order. */
export function searchCatalog(mods: readonly CatalogMod[], query: string): CatalogMod[] {
  return filterCatalog(mods, { query })
}

/** Finds a mod by exact id first, then case-insensitive id or name (highest stars wins ties). */
export function findCatalogMod(mods: readonly CatalogMod[], idOrName: string): CatalogMod | null {
  const key = idOrName.trim()
  if (key === "") return null
  const byId = mods.find((mod) => mod.id === key)
  if (byId) return byId
  const lower = key.toLowerCase()
  const matches = mods.filter((mod) => mod.id.toLowerCase() === lower || mod.name.toLowerCase() === lower)
  if (matches.length === 0) return null
  return matches.slice().sort(compareStars)[0] ?? null
}

/** Counts used to render Store filter chips (categories, access levels and quick filters). */
export function catalogFacets(mods: readonly CatalogMod[]): CatalogFacets {
  const categories = new Map<string, number>()
  const levels = new Map<string, number>()
  const filters: Record<CatalogFilter, number> = { all: 0, installable: 0, safe: 0, pane: 0, band: 0 }
  for (const mod of mods) {
    filters.all += 1
    if (mod.install.installable) filters.installable += 1
    if (mod.permissions.level === 0) filters.safe += 1
    if (mod.permissions.draws.includes("Pane")) filters.pane += 1
    if (mod.permissions.draws.includes("AbovePrompt")) filters.band += 1
    categories.set(mod.category, (categories.get(mod.category) ?? 0) + 1)
    const level = String(mod.permissions.level)
    levels.set(level, (levels.get(level) ?? 0) + 1)
  }
  const categoryOrder = new Map<string, number>(MOD_CATEGORIES.map((value, index) => [value, index]))
  const categoryFacets: CatalogFacet[] = [...categories.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort(
      (left, right) =>
        (categoryOrder.get(left.value) ?? MOD_CATEGORIES.length) - (categoryOrder.get(right.value) ?? MOD_CATEGORIES.length) ||
        left.value.localeCompare(right.value),
    )
  const levelFacets: CatalogFacet[] = ["0", "1", "2", "3"].map((value) => ({ value, count: levels.get(value) ?? 0 }))
  return { total: mods.length, categories: categoryFacets, levels: levelFacets, filters }
}
