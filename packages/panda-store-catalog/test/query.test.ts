import { describe, expect, test } from "bun:test"
import {
  ACCESS_LEVELS,
  CATALOG_FILTERS,
  CATALOG_SORTS,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  catalogFacets,
  filterCatalog,
  findCatalogMod,
  paginateCatalog,
  queryCatalog,
  searchCatalog,
  searchText,
  searchWords,
  type AccessLevel,
  type CatalogInstallSpec,
  type CatalogMod,
  type ModPermissions,
} from "../src"
import { makeMod } from "./helpers"

function perms(level: AccessLevel, draws: string[] = [], labels: string[] = []): ModPermissions {
  const info = ACCESS_LEVELS[level]
  return { level, levelName: info.name, badge: info.badge, labels, sees: [], draws, known: true }
}

function installSpec(repo: string, method: "marketplace" | "plugin" = "marketplace", directory = ""): CatalogInstallSpec {
  return {
    installable: true,
    method,
    repo,
    cloneUrl: `https://github.com/${repo}.git`,
    directory,
    pluginName: method === "marketplace" ? "plugin" : null,
    marketplaceName: method === "marketplace" ? "marketplace" : null,
    marketplaceFailed: false,
  }
}

const mods: CatalogMod[] = [
  makeMod({
    id: "repoA/one:a",
    name: "alpha-pane",
    repo: "repoA/one",
    description: "Pane that shows build status",
    author: "Ada",
    category: "interface",
    stars: 100,
    createdAt: "2026-05-01T00:00:00Z",
    permissions: perms(2, ["Pane"], ["writes files"]),
    install: installSpec("repoA/one"),
    marketplace: "marketplace",
  }),
  makeMod({
    id: "repoA/one:b",
    name: "beta-band",
    repo: "repoA/one",
    description: "Band above the prompt",
    author: "Ada",
    category: "display",
    stars: 100,
    createdAt: "2026-06-01T00:00:00Z",
    permissions: perms(0, ["AbovePrompt"], ["draws"]),
    install: installSpec("repoA/one"),
    marketplace: "marketplace",
  }),
  makeMod({
    id: "repoA/two:c",
    name: "gamma-safe",
    repo: "repoA/two",
    description: "Draws only, never installs",
    category: "display",
    stars: 80,
    createdAt: "2026-04-01T00:00:00Z",
    permissions: perms(0, [], ["draws"]),
  }),
  makeMod({
    id: "repoB/three:d",
    name: "delta-net",
    repo: "repoB/three",
    description: "Talks to the network",
    category: "network",
    stars: 200,
    createdAt: "2026-03-01T00:00:00Z",
    permissions: perms(3, [], ["network"]),
    install: installSpec("repoB/three"),
    marketplace: "marketplace",
  }),
  makeMod({
    id: "repoB/three:e",
    name: "epsilon-tool",
    repo: "repoB/three",
    description: "Runs local commands in a pane",
    category: "automation",
    stars: 50,
    createdAt: "2026-07-01T00:00:00Z",
    permissions: perms(2, ["Pane"], ["runs processes"]),
    install: installSpec("repoB/three", "plugin", "mods/epsilon"),
  }),
  makeMod({
    id: "repoC/four:f",
    name: "zeta-reader",
    repo: "repoC/four",
    description: "Reads git diffs and explains them",
    author: "Grace Hopper",
    category: "insight",
    stars: 10,
    createdAt: "",
    permissions: perms(1, [], ["reads files"]),
    tags: ["git", "review"],
  }),
  makeMod({
    id: "repoC/four:g",
    name: "eta-mcp",
    repo: "repoC/four",
    description: "Exposes tools over MCP",
    category: "mcp",
    stars: 30,
    createdAt: "2026-02-01T00:00:00Z",
    permissions: perms(3, [], ["MCP servers"]),
    install: installSpec("repoC/four"),
    marketplace: "marketplace",
  }),
]

const names = (items: readonly CatalogMod[]) => items.map((item) => item.name)

describe("filterCatalog", () => {
  test("default sort is stars with repo round-robin fairness", () => {
    expect(names(filterCatalog(mods))).toEqual([
      "delta-net",
      "alpha-pane",
      "gamma-safe",
      "eta-mcp",
      "beta-band",
      "epsilon-tool",
      "zeta-reader",
    ])
    // An invalid sort falls back to stars; input order is not mutated.
    expect(names(filterCatalog(mods, { sort: "bogus" as never }))[0]).toBe("delta-net")
    expect(names(mods)).toEqual([
      "alpha-pane",
      "beta-band",
      "gamma-safe",
      "delta-net",
      "epsilon-tool",
      "zeta-reader",
      "eta-mcp",
    ])
  })

  test("sorts by newest and by name", () => {
    expect(names(filterCatalog(mods, { sort: "new" }))).toEqual([
      "epsilon-tool",
      "beta-band",
      "alpha-pane",
      "gamma-safe",
      "delta-net",
      "eta-mcp",
      "zeta-reader",
    ])
    expect(names(filterCatalog(mods, { sort: "name" }))).toEqual([
      "alpha-pane",
      "beta-band",
      "delta-net",
      "epsilon-tool",
      "eta-mcp",
      "gamma-safe",
      "zeta-reader",
    ])
    expect(CATALOG_SORTS).toEqual(["stars", "new", "name"])
  })

  test("quick filters match the Store chips", () => {
    expect(CATALOG_FILTERS).toEqual(["all", "installable", "safe", "pane", "band"])
    expect(names(filterCatalog(mods, { filter: "all" }))).toHaveLength(7)
    expect(names(filterCatalog(mods, { filter: "installable" }))).toEqual([
      "delta-net",
      "alpha-pane",
      "eta-mcp",
      "beta-band",
      "epsilon-tool",
    ])
    expect(names(filterCatalog(mods, { filter: "safe" }))).toEqual(["beta-band", "gamma-safe"])
    expect(names(filterCatalog(mods, { filter: "pane" }))).toEqual(["alpha-pane", "epsilon-tool"])
    expect(names(filterCatalog(mods, { filter: "band" }))).toEqual(["beta-band"])
    // Unknown filters are treated as "all".
    expect(filterCatalog(mods, { filter: "nope" as never })).toHaveLength(7)
  })

  test("filters by category, level and stars and combines them with search", () => {
    expect(names(filterCatalog(mods, { category: "display" }))).toEqual(["beta-band", "gamma-safe"])
    expect(names(filterCatalog(mods, { category: "DISPLAY" }))).toEqual(["beta-band", "gamma-safe"])
    expect(filterCatalog(mods, { category: "all" })).toHaveLength(7)
    expect(filterCatalog(mods, { category: "missing" })).toEqual([])
    expect(names(filterCatalog(mods, { maxLevel: 1 }))).toEqual(["beta-band", "gamma-safe", "zeta-reader"])
    expect(names(filterCatalog(mods, { maxLevel: 0, filter: "safe" }))).toEqual(["beta-band", "gamma-safe"])
    expect(names(filterCatalog(mods, { minStars: 100 }))).toEqual(["delta-net", "alpha-pane", "beta-band"])
    expect(names(filterCatalog(mods, { filter: "installable", category: "interface" }))).toEqual(["alpha-pane"])
    // Non-finite numeric filters are ignored.
    expect(filterCatalog(mods, { maxLevel: Number.NaN, minStars: Number.POSITIVE_INFINITY })).toHaveLength(7)
    expect(filterCatalog(mods, { maxLevel: Number.NaN, minStars: Number.NaN })).toHaveLength(7)
  })

  test("search is case-insensitive AND across words and spans name/description/author/repo/category/tags/labels", () => {
    expect(names(filterCatalog(mods, { query: "PANE" }))).toEqual(["alpha-pane", "epsilon-tool"])
    expect(names(filterCatalog(mods, { query: "  pane   automation " }))).toEqual(["epsilon-tool"])
    expect(names(filterCatalog(mods, { query: "repoc" }))).toEqual(["eta-mcp", "zeta-reader"])
    expect(names(filterCatalog(mods, { query: "grace git" }))).toEqual(["zeta-reader"])
    expect(names(filterCatalog(mods, { query: "mcp servers" }))).toEqual(["eta-mcp"])
    expect(names(filterCatalog(mods, { query: "above the prompt" }))).toEqual(["beta-band"])
    expect(filterCatalog(mods, { query: "no-such-mod" })).toEqual([])
    expect(filterCatalog(mods, { query: "" })).toHaveLength(7)
    expect(searchWords("  A  b ")).toEqual(["a", "b"])
    expect(searchWords(undefined)).toEqual([])
    expect(searchText(mods[0]!)).toContain("writes or runs")
    expect(searchText(mods[0]!)).toContain("pane")
    expect(searchText(mods[0]!)).toContain("writes files")
    expect(names(searchCatalog(mods, "pane"))).toEqual(["alpha-pane", "epsilon-tool"])
    expect(searchCatalog(mods, "")).toHaveLength(7)
  })
})

describe("pagination", () => {
  test("queryCatalog slices pages and clamps page numbers", () => {
    const first = queryCatalog(mods, { pageSize: 3 })
    expect(first.items).toHaveLength(3)
    expect(first.total).toBe(7)
    expect(first.pages).toBe(3)
    expect(first.page).toBe(0)
    expect(first.pageSize).toBe(3)
    expect(first.from).toBe(1)
    expect(first.to).toBe(3)
    expect(names(first.items)).toEqual(["delta-net", "alpha-pane", "gamma-safe"])

    const last = queryCatalog(mods, { pageSize: 3, page: 2 })
    expect(last.page).toBe(2)
    expect(last.from).toBe(7)
    expect(last.to).toBe(7)
    expect(names(last.items)).toEqual(["zeta-reader"])

    // Out-of-range pages clamp instead of returning empty pages.
    expect(queryCatalog(mods, { pageSize: 3, page: 99 }).page).toBe(2)
    expect(queryCatalog(mods, { pageSize: 3, page: -4 }).page).toBe(0)
    expect(queryCatalog(mods, { pageSize: 3, page: Number.NaN }).page).toBe(0)
  })

  test("page sizes are clamped and empty results stay well-formed", () => {
    expect(queryCatalog(mods).pageSize).toBe(DEFAULT_PAGE_SIZE)
    expect(queryCatalog(mods, { pageSize: 0 }).pageSize).toBe(DEFAULT_PAGE_SIZE)
    expect(queryCatalog(mods, { pageSize: -5 }).pageSize).toBe(DEFAULT_PAGE_SIZE)
    expect(queryCatalog(mods, { pageSize: Number.NaN }).pageSize).toBe(DEFAULT_PAGE_SIZE)
    expect(queryCatalog(mods, { pageSize: 5_000 }).pageSize).toBe(MAX_PAGE_SIZE)
    expect(queryCatalog(mods, { pageSize: 2.9 }).pageSize).toBe(2)

    const empty = queryCatalog(mods, { query: "nothing-matches" })
    expect(empty).toEqual({ items: [], total: 0, page: 0, pageSize: DEFAULT_PAGE_SIZE, pages: 1, from: 0, to: 0 })
    const page = paginateCatalog(mods.slice(0, 2), 0, 1)
    expect(page).toMatchObject({ total: 2, pages: 2, from: 1, to: 1 })
    expect(names(page.items)).toEqual(["alpha-pane"])
  })

  test("queryCatalog combines search, filters and pagination", () => {
    const page = queryCatalog(mods, { query: "pane", filter: "installable", sort: "name", pageSize: 1, page: 1 })
    expect(page.total).toBe(2)
    expect(page.pages).toBe(2)
    expect(names(page.items)).toEqual(["epsilon-tool"])
  })
})

describe("findCatalogMod and catalogFacets", () => {
  test("finds by exact id, then name or id case-insensitively, preferring more stars", () => {
    const duplicates = [
      ...mods,
      makeMod({ id: "other/repo:zeta-reader", name: "zeta-reader", repo: "other/repo", stars: 999 }),
    ]
    expect(findCatalogMod(mods, "repoC/four:f")?.name).toBe("zeta-reader")
    expect(findCatalogMod(mods, "zeta-reader")?.id).toBe("repoC/four:f")
    expect(findCatalogMod(mods, "ZETA-READER")?.id).toBe("repoC/four:f")
    expect(findCatalogMod(duplicates, "zeta-reader")?.repo).toBe("other/repo")
    expect(findCatalogMod(duplicates, "repoC/four:f")?.repo).toBe("repoC/four")
    expect(findCatalogMod(mods, "eta-mcp")?.id).toBe("repoC/four:g")
    expect(findCatalogMod(mods, "missing")).toBeNull()
    expect(findCatalogMod(mods, "")).toBeNull()
    expect(findCatalogMod(mods, "   ")).toBeNull()
    expect(findCatalogMod([], "anything")).toBeNull()
  })

  test("catalogFacets counts filters, levels and categories for UI chips", () => {
    const facets = catalogFacets(mods)
    expect(facets.total).toBe(7)
    expect(facets.filters).toEqual({ all: 7, installable: 5, safe: 2, pane: 2, band: 1 })
    expect(facets.levels).toEqual([
      { value: "0", count: 2 },
      { value: "1", count: 1 },
      { value: "2", count: 2 },
      { value: "3", count: 2 },
    ])
    expect(facets.categories).toEqual([
      { value: "display", count: 2 },
      { value: "interface", count: 1 },
      { value: "network", count: 1 },
      { value: "automation", count: 1 },
      { value: "insight", count: 1 },
      { value: "mcp", count: 1 },
    ])
    expect(catalogFacets([])).toEqual({
      total: 0,
      filters: { all: 0, installable: 0, safe: 0, pane: 0, band: 0 },
      levels: [
        { value: "0", count: 0 },
        { value: "1", count: 0 },
        { value: "2", count: 0 },
        { value: "3", count: 0 },
      ],
      categories: [],
    })
  })
})
