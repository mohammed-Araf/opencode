import { afterAll, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  CACHE_VERSION,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_FAILURE_COOLDOWN_MS,
  FALLBACK_CATALOG,
  PandaStoreCatalog,
  buildCacheEntry,
  createPandaStoreCatalog,
  normalizeCatalogPayload,
  readCatalogCache,
  writeCatalogCache,
  type CatalogCacheEntry,
} from "../src"
import fixture from "./fixtures/upstream-sample.json"
import { forbiddenFetch, jsonResponse, mockFetch } from "./helpers"

const snapshot = normalizeCatalogPayload(fixture)
const T0 = 1_000_000
const TTL = 1_000
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "panda-store-client-test-"))
  tempDirs.push(dir)
  return dir
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

function cacheEntry(overrides: Partial<CatalogCacheEntry> = {}): CatalogCacheEntry {
  return {
    ...buildCacheEntry(snapshot, {
      fetchedAt: T0,
      etag: '"etag-1"',
      lastModified: "Mon, 28 Dec 2026 09:47:24 GMT",
    }),
    ...overrides,
  }
}

describe("PandaStoreCatalog load chain", () => {
  test("network -> owner-local cache -> memoized within TTL", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "catalog.json")
    let now = T0
    const mock = mockFetch(() => jsonResponse(fixture, 200, { etag: '"etag-1"', "last-modified": "LM-1" }))
    const client = createPandaStoreCatalog({
      cachePath,
      cacheTtlMs: TTL,
      fetch: mock.fetch,
      now: () => now,
      retries: 0,
      chunkBytes: 0,
    })
    const result = await client.load()
    expect(result.source).toBe("network")
    expect(result.stale).toBe(false)
    expect(result.warning).toBeNull()
    expect(result.ageMs).toBe(0)
    expect(result.cacheWritten).toBe(true)
    expect(result.cachePath).toBe(cachePath)
    expect(result.fetchedAt).toBe(T0)
    expect(result.upstreamUrl).toBe("https://mods.aidojo.si/mods.json")
    expect(result.mods).toHaveLength(9)
    expect(result.generatedAt).toBe("2026-12-28T09:47:24.983Z")
    expect(result.claudeVersion).toBe("2.1.358")
    expect(result.repoCount).toBe(321)
    expect(mock.calls).toHaveLength(1)
    expect(mock.calls[0]!.headers["user-agent"]).toContain("opencode-panda-store-catalog/")
    expect(mock.calls[0]!.headers["range"]).toBeUndefined()

    const cached = await readCatalogCache(cachePath, { now, ttlMs: TTL })
    expect(cached).not.toBeNull()
    expect(cached!.fresh).toBe(true)
    expect(cached!.entry.version).toBe(CACHE_VERSION)
    expect(cached!.entry.fetchedAt).toBe(T0)
    expect(cached!.entry.etag).toBe('"etag-1"')
    expect(cached!.entry.lastModified).toBe("LM-1")
    expect(cached!.entry.upstreamUrl).toBe("https://mods.aidojo.si/mods.json")
    expect(cached!.entry.mods).toEqual(result.mods)

    // Inside the TTL the result is memoized: no second network request, even without the cache file.
    now = T0 + TTL - 1
    expect(await client.load()).toBe(result)
    expect(mock.calls).toHaveLength(1)
    await rm(cachePath)
    expect(await client.load()).toBe(result)
    expect(mock.calls).toHaveLength(1)
    expect(DEFAULT_CACHE_TTL_MS).toBe(6 * 60 * 60 * 1000)
    expect(DEFAULT_FAILURE_COOLDOWN_MS).toBe(60_000)
  })

  test("a fresh disk cache is served without any network request", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "catalog.json")
    await writeCatalogCache(cachePath, cacheEntry())
    const now = T0 + 400
    const client = createPandaStoreCatalog({
      cachePath,
      cacheTtlMs: TTL,
      fetch: forbiddenFetch(),
      now: () => now,
    })
    const result = await client.load()
    expect(result.source).toBe("cache")
    expect(result.stale).toBe(false)
    expect(result.warning).toBeNull()
    expect(result.ageMs).toBe(400)
    expect(result.fetchedAt).toBe(T0)
    expect(result.cacheWritten).toBe(false)
    expect(result.cachePath).toBe(cachePath)
    expect(result.mods).toHaveLength(9)
    expect(result.mods).toEqual(snapshot.mods)
  })

  test("an expired cache revalidates with If-None-Match/If-Modified-Since and stores the fresh catalog", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "catalog.json")
    await writeCatalogCache(cachePath, cacheEntry())
    const now = T0 + TTL + 5
    const mock = mockFetch((call) => {
      expect(call.headers["if-none-match"]).toBe('"etag-1"')
      expect(call.headers["if-modified-since"]).toBe("Mon, 28 Dec 2026 09:47:24 GMT")
      expect(call.headers["range"]).toBeUndefined()
      return jsonResponse({ ...fixture, generated: "2026-12-29T00:00:00Z" }, 200, { etag: '"etag-2"' })
    })
    const client = createPandaStoreCatalog({
      cachePath,
      cacheTtlMs: TTL,
      fetch: mock.fetch,
      now: () => now,
      chunkBytes: 0,
      retries: 0,
    })
    const result = await client.load()
    expect(result.source).toBe("network")
    expect(result.stale).toBe(false)
    expect(result.cacheWritten).toBe(true)
    expect(result.fetchedAt).toBe(now)
    expect(result.generatedAt).toBe("2026-12-29T00:00:00Z")
    expect(mock.calls).toHaveLength(1)

    const cached = await readCatalogCache(cachePath, { now, ttlMs: TTL })
    expect(cached!.fresh).toBe(true)
    expect(cached!.entry.fetchedAt).toBe(now)
    expect(cached!.entry.etag).toBe('"etag-2"')
    expect(cached!.entry.lastModified).toBeNull()
    expect(cached!.entry.generatedAt).toBe("2026-12-29T00:00:00Z")
  })

  test("a 304 Not Modified answer reuses cached mods and only bumps fetchedAt", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "catalog.json")
    await writeCatalogCache(cachePath, cacheEntry())
    let now = T0 + TTL + 10
    const mock = mockFetch((call) => {
      if (call.headers["if-none-match"] === '"etag-1"') {
        return new Response(null, { status: 304, headers: { etag: '"etag-1"' } })
      }
      return new Response("unexpected", { status: 500 })
    })
    const client = createPandaStoreCatalog({
      cachePath,
      cacheTtlMs: TTL,
      fetch: mock.fetch,
      now: () => now,
      retries: 0,
    })
    const result = await client.load()
    expect(result.source).toBe("network")
    expect(result.stale).toBe(false)
    expect(result.warning).toBeNull()
    expect(result.fetchedAt).toBe(now)
    expect(result.cacheWritten).toBe(true)
    expect(result.generatedAt).toBe(snapshot.generatedAt)
    expect(result.mods).toEqual(snapshot.mods)
    expect(mock.calls).toHaveLength(1)

    const cached = await readCatalogCache(cachePath, { now, ttlMs: TTL })
    expect(cached!.fresh).toBe(true)
    expect(cached!.entry.fetchedAt).toBe(now)
    expect(cached!.entry.etag).toBe('"etag-1"')
    expect(cached!.entry.lastModified).toBe("Mon, 28 Dec 2026 09:47:24 GMT")

    now += 10
    expect(await client.load()).toBe(result)
    expect(mock.calls).toHaveLength(1)
  })

  test("stale cache + network failure returns the stale copy, then retries after the cooldown", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "catalog.json")
    await writeCatalogCache(cachePath, cacheEntry())
    let now = T0 + TTL + 500
    let fail = true
    const mock = mockFetch(() => {
      if (fail) return Promise.reject(new TypeError("offline"))
      return jsonResponse(fixture)
    })
    const client = createPandaStoreCatalog({
      cachePath,
      cacheTtlMs: TTL,
      fetch: mock.fetch,
      now: () => now,
      failureCooldownMs: 60_000,
      retries: 0,
      chunkBytes: 0,
    })
    const result = await client.load()
    expect(result.source).toBe("stale-cache")
    expect(result.stale).toBe(true)
    expect(result.warning).toContain("offline")
    expect(result.warning).toContain("stale cached copy")
    expect(result.ageMs).toBe(TTL + 500)
    expect(result.fetchedAt).toBe(T0)
    expect(result.cacheWritten).toBe(false)
    expect(result.mods).toHaveLength(9)
    expect(mock.calls).toHaveLength(1)

    // Within the failure cooldown the stale result is reused without hitting the network again.
    now += 59_999
    expect(await client.load()).toBe(result)
    expect(mock.calls).toHaveLength(1)

    // After the cooldown the next load retries and replaces the cache.
    fail = false
    now += 2
    const refreshed = await client.load()
    expect(refreshed.source).toBe("network")
    expect(refreshed.cacheWritten).toBe(true)
    expect(refreshed.fetchedAt).toBe(now)
    expect(mock.calls).toHaveLength(2)
    const cached = await readCatalogCache(cachePath, { now, ttlMs: TTL })
    expect(cached!.fresh).toBe(true)
    expect(cached!.entry.fetchedAt).toBe(now)
  })

  test("a forced refresh that fails keeps a still-fresh cache without marking it stale", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "catalog.json")
    await writeCatalogCache(cachePath, cacheEntry())
    const now = T0 + 10
    const mock = mockFetch(() => Promise.reject(new TypeError("DNS down")))
    const client = createPandaStoreCatalog({
      cachePath,
      cacheTtlMs: TTL,
      fetch: mock.fetch,
      now: () => now,
      failureCooldownMs: 5_000,
      retries: 0,
    })
    const result = await client.load({ force: true })
    expect(result.source).toBe("cache")
    expect(result.stale).toBe(false)
    expect(result.warning).toContain("Couldn't refresh")
    expect(result.warning).toContain("DNS down")
    expect(result.warning).toContain("cached copy")
    expect(result.ageMs).toBe(10)
    expect(result.fetchedAt).toBe(T0)
    expect(result.cacheWritten).toBe(false)
    expect(result.mods).toHaveLength(9)
    expect(mock.calls).toHaveLength(1)
  })

  test("refresh() bypasses a fresh cache and writes the new copy", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "catalog.json")
    await writeCatalogCache(cachePath, cacheEntry())
    const now = T0 + 10
    const mock = mockFetch(() => jsonResponse({ ...fixture, generated: "2026-12-30T00:00:00Z" }))
    const client = createPandaStoreCatalog({ cachePath, cacheTtlMs: TTL, fetch: mock.fetch, now: () => now, chunkBytes: 0, retries: 0 })
    const result = await client.refresh()
    expect(result.source).toBe("network")
    expect(result.generatedAt).toBe("2026-12-30T00:00:00Z")
    expect(result.fetchedAt).toBe(now)
    expect(result.cacheWritten).toBe(true)
    expect(mock.calls).toHaveLength(1)
    const cached = await readCatalogCache(cachePath, { now, ttlMs: TTL })
    expect(cached!.entry.generatedAt).toBe("2026-12-30T00:00:00Z")
  })

  test("no cache + network failure falls back to the built-in starter catalog, then recovers", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "catalog.json")
    let now = T0
    let fail = true
    const mock = mockFetch(() => {
      if (fail) return Promise.reject(new TypeError("ENOTFOUND"))
      return jsonResponse(fixture)
    })
    const logs: string[] = []
    const client = new PandaStoreCatalog({
      cachePath,
      cacheTtlMs: TTL,
      fetch: mock.fetch,
      now: () => now,
      failureCooldownMs: 1_000,
      retries: 0,
      chunkBytes: 0,
      log: (message) => logs.push(message),
    })
    const result = await client.load()
    expect(result.source).toBe("fallback")
    expect(result.stale).toBe(true)
    expect(result.ageMs).toBeNull()
    expect(result.warning).toContain("built-in starter catalog")
    expect(result.warning).toContain("ENOTFOUND")
    expect(result.mods).toEqual(FALLBACK_CATALOG.mods)
    expect(result.mods).toHaveLength(8)
    expect(result.generatedAt).toBe(FALLBACK_CATALOG.generatedAt)
    expect(result.fetchedAt).toBe(T0)
    expect(result.cacheWritten).toBe(false)
    expect(result.cachePath).toBe(cachePath)
    expect(existsSync(cachePath)).toBe(false)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain("refresh failed")
    expect(mock.calls).toHaveLength(1)

    // The fallback catalog is searchable and memoized during the failure cooldown.
    const found = await client.search("mod-store")
    expect(found.map((item) => item.name)).toContain("mod-store")
    expect(mock.calls).toHaveLength(1)
    now += 999
    expect(await client.load()).toBe(result)
    expect(mock.calls).toHaveLength(1)

    now += 1
    fail = false
    const recovered = await client.load()
    expect(recovered.source).toBe("network")
    expect(recovered.cacheWritten).toBe(true)
    expect(recovered.mods).toHaveLength(9)
    expect(mock.calls).toHaveLength(2)
    expect(existsSync(cachePath)).toBe(true)
  })

  test("a corrupt cache file is ignored and overwritten by the next successful fetch", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "catalog.json")
    await writeFile(cachePath, "{broken")
    const failing = createPandaStoreCatalog({
      cachePath,
      fetch: mockFetch(() => Promise.reject(new TypeError("offline"))).fetch,
      now: () => T0,
      retries: 0,
    })
    expect((await failing.load()).source).toBe("fallback")

    const working = createPandaStoreCatalog({
      cachePath,
      fetch: mockFetch(() => jsonResponse(fixture)).fetch,
      now: () => T0,
      retries: 0,
      chunkBytes: 0,
    })
    const result = await working.load()
    expect(result.source).toBe("network")
    expect(result.cacheWritten).toBe(true)
    const cached = await readCatalogCache(cachePath, { now: T0, ttlMs: TTL })
    expect(cached!.entry.mods).toHaveLength(9)
  })

  test("a 304 without any cached catalog degrades to the fallback", async () => {
    const mock = mockFetch(() => new Response(null, { status: 304, headers: { etag: '"x"' } }))
    const client = createPandaStoreCatalog({ cachePath: null, fetch: mock.fetch, now: () => T0, retries: 0 })
    const result = await client.load()
    expect(result.source).toBe("fallback")
    expect(result.warning).toContain("304")
    expect(mock.calls).toHaveLength(1)
  })

  test("cachePath: null disables disk caching but keeps the in-memory TTL", async () => {
    let now = T0
    const mock = mockFetch(() => jsonResponse(fixture))
    const client = createPandaStoreCatalog({
      cachePath: null,
      cacheTtlMs: TTL,
      fetch: mock.fetch,
      now: () => now,
      chunkBytes: 0,
      retries: 0,
    })
    const first = await client.load()
    expect(first.source).toBe("network")
    expect(first.cacheWritten).toBe(false)
    expect(first.cachePath).toBeNull()
    expect(await client.load()).toBe(first)
    expect(mock.calls).toHaveLength(1)
    now = T0 + TTL
    const second = await client.load()
    expect(second).not.toBe(first)
    expect(second.source).toBe("network")
    expect(second.fetchedAt).toBe(now)
    expect(mock.calls).toHaveLength(2)
  })

  test("a cache write failure does not fail the load", async () => {
    const dir = await tempDir()
    const blocker = path.join(dir, "blocker")
    await writeFile(blocker, "not a directory")
    const cachePath = path.join(blocker, "catalog.json")
    const logs: string[] = []
    const mock = mockFetch(() => jsonResponse(fixture))
    const client = createPandaStoreCatalog({
      cachePath,
      fetch: mock.fetch,
      now: () => T0,
      chunkBytes: 0,
      retries: 0,
      log: (message) => logs.push(message),
    })
    const result = await client.load()
    expect(result.source).toBe("network")
    expect(result.cacheWritten).toBe(false)
    expect(result.warning).toBeNull()
    expect(result.mods).toHaveLength(9)
    expect(logs.some((message) => message.includes("could not write cache"))).toBe(true)
  })

  test("clearCache removes the file and forgets the memoized result", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "catalog.json")
    let fail = false
    const mock = mockFetch(() => {
      if (fail) return Promise.reject(new TypeError("offline after clear"))
      return jsonResponse(fixture)
    })
    const client = createPandaStoreCatalog({
      cachePath,
      fetch: mock.fetch,
      now: () => T0,
      chunkBytes: 0,
      retries: 0,
    })
    expect((await client.load()).source).toBe("network")
    expect(existsSync(cachePath)).toBe(true)
    fail = true
    await client.clearCache()
    expect(existsSync(cachePath)).toBe(false)
    const result = await client.load()
    expect(result.source).toBe("fallback")
    expect(mock.calls).toHaveLength(2)
  })
})

describe("PandaStoreCatalog convenience API", () => {
  test("query, search, filter, facets, getMod and installPlan work from one loaded catalog", async () => {
    const mock = mockFetch(() => jsonResponse(fixture))
    const client = createPandaStoreCatalog({
      cachePath: null,
      fetch: mock.fetch,
      now: () => T0,
      chunkBytes: 0,
      retries: 0,
      reposDir: "/cache/repos",
      cli: ["opencode-dev"],
    })

    const page = await client.query({ filter: "pane", pageSize: 1, page: 0 })
    expect(page.total).toBe(2)
    expect(page.pages).toBe(2)
    expect(page.items.map((item) => item.name)).toEqual(["calm-board"])
    const page2 = await client.query({ filter: "pane", pageSize: 1, page: 1 })
    expect(page2.items.map((item) => item.name)).toEqual(["status-bar"])

    expect((await client.search("direct-mod")).map((item) => item.name)).toEqual(["direct-mod"])
    expect((await client.filter({ filter: "safe" })).map((item) => item.name)).toEqual(["calm-board"])
    expect((await client.filter({ category: "mcp" })).map((item) => item.name)).toEqual(["nested-mod"])

    const facets = await client.facets()
    expect(facets.total).toBe(9)
    expect(facets.filters).toEqual({ all: 9, installable: 7, safe: 1, pane: 2, band: 1 })
    expect(facets.levels).toEqual([
      { value: "0", count: 1 },
      { value: "1", count: 3 },
      { value: "2", count: 4 },
      { value: "3", count: 1 },
    ])
    expect(facets.categories).toEqual([
      { value: "display", count: 1 },
      { value: "interface", count: 1 },
      { value: "automation", count: 3 },
      { value: "insight", count: 1 },
      { value: "mcp", count: 1 },
      { value: "general", count: 1 },
      { value: "productivity", count: 1 },
    ])

    expect((await client.getMod("acme/display:board"))?.name).toBe("calm-board")
    expect((await client.getMod("status-bar"))?.id).toBe("acme/pane-kit:mods/status-bar")
    expect(await client.getMod("nope")).toBeNull()

    const plan = await client.installPlan("status-bar")
    expect(plan?.kind).toBe("marketplace-install")
    expect(plan?.checkoutDir).toBe(path.join("/cache/repos", "marketplace-acme-pane-kit"))
    expect(plan?.steps[1]!.argv).toEqual([
      "opencode-dev",
      "claude-plugin",
      "install",
      "/cache/repos/marketplace-acme-pane-kit",
      "status-bar",
    ])
    expect(plan?.uninstall.argv).toEqual(["opencode-dev", "claude-plugin", "uninstall", "status-bar"])
    expect(await client.installPlan("blocked-mod")).toBeNull()
    expect(await client.installPlan("nope")).toBeNull()
    // All convenience calls share the memoized first load.
    expect(mock.calls).toHaveLength(1)
  })
})
