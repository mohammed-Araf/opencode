import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  CACHE_FILE_NAME,
  CACHE_VERSION,
  DEFAULT_CACHE_TTL_MS,
  STORE_DIR_NAME,
  buildCacheEntry,
  defaultCachePath,
  defaultReposDir,
  defaultStoreDataDir,
  normalizeCatalogPayload,
  parseCatalogCache,
  readCatalogCache,
  validateCatalogCache,
  writeCatalogCache,
} from "../src"
import fixture from "./fixtures/upstream-sample.json"

const snapshot = normalizeCatalogPayload(fixture)
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "panda-store-catalog-test-"))
  tempDirs.push(dir)
  return dir
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("owner-local paths", () => {
  test("defaults to the user's XDG data folder under opencode/panda-store", () => {
    expect(defaultStoreDataDir({ env: {}, home: "/home/ada" })).toBe("/home/ada/.local/share/opencode/panda-store")
    expect(defaultCachePath({ env: {}, home: "/home/ada" })).toBe("/home/ada/.local/share/opencode/panda-store/catalog.json")
    expect(defaultReposDir({ env: {}, home: "/home/ada" })).toBe("/home/ada/.local/share/opencode/panda-store/repos")
    expect(defaultStoreDataDir({ env: { XDG_DATA_HOME: "/xdg/data" }, home: "/home/ada" })).toBe("/xdg/data/opencode/panda-store")
    expect(defaultCachePath({ env: { XDG_DATA_HOME: "/xdg/data" }, home: "/home/ada" })).toBe(
      "/xdg/data/opencode/panda-store/catalog.json",
    )
    expect(STORE_DIR_NAME).toBe("panda-store")
    expect(CACHE_FILE_NAME).toBe("catalog.json")
  })

  test("environment overrides win", () => {
    expect(defaultStoreDataDir({ env: { PANDA_STORE_DATA_DIR: "/custom/store" }, home: "/home/ada" })).toBe("/custom/store")
    expect(defaultCachePath({ env: { PANDA_STORE_DATA_DIR: "/custom/store" }, home: "/home/ada" })).toBe("/custom/store/catalog.json")
    expect(defaultReposDir({ env: { PANDA_STORE_DATA_DIR: "/custom/store" }, home: "/home/ada" })).toBe("/custom/store/repos")
    expect(defaultCachePath({ env: { PANDA_STORE_CATALOG_CACHE: "/tmp/panda/cat.json" }, home: "/home/ada" })).toBe(
      "/tmp/panda/cat.json",
    )
    expect(defaultCachePath({ env: { PANDA_STORE_DATA_DIR: "  ", XDG_DATA_HOME: " " }, home: "/home/ada" })).toBe(
      "/home/ada/.local/share/opencode/panda-store/catalog.json",
    )
  })
})

describe("catalog cache", () => {
  test("round-trips a cache entry and applies the TTL", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "nested", "catalog.json")
    const entry = buildCacheEntry(snapshot, {
      fetchedAt: 1_000,
      upstreamUrl: "https://mods.aidojo.si/mods.json",
      etag: '"etag-1"',
      lastModified: "Mon, 28 Dec 2026 09:47:24 GMT",
    })
    expect(entry.version).toBe(CACHE_VERSION)
    await writeCatalogCache(cachePath, entry)

    const onDisk = JSON.parse(await readFile(cachePath, "utf8"))
    expect(onDisk.version).toBe(1)
    expect(onDisk.fetchedAt).toBe(1_000)
    expect(onDisk.mods).toHaveLength(9)
    // Only the cache file is left behind (no temp files).
    expect(await readdir(path.dirname(cachePath))).toEqual(["catalog.json"])

    const fresh = await readCatalogCache(cachePath, { ttlMs: 500, now: 1_499 })
    expect(fresh).not.toBeNull()
    expect(fresh!.fresh).toBe(true)
    expect(fresh!.ageMs).toBe(499)
    expect(fresh!.entry).toEqual(entry)
    expect(fresh!.entry.mods).toEqual(snapshot.mods)

    const expired = await readCatalogCache(cachePath, { ttlMs: 500, now: 1_500 })
    expect(expired!.fresh).toBe(false)
    expect(expired!.ageMs).toBe(500)

    // Default TTL is six hours; future timestamps clamp the age to zero.
    expect(DEFAULT_CACHE_TTL_MS).toBe(6 * 60 * 60 * 1000)
    expect((await readCatalogCache(cachePath, { now: 1_000 + DEFAULT_CACHE_TTL_MS - 1 }))!.fresh).toBe(true)
    expect((await readCatalogCache(cachePath, { now: 1_000 + DEFAULT_CACHE_TTL_MS }))!.fresh).toBe(false)
    expect((await readCatalogCache(cachePath, { now: 500 }))!.ageMs).toBe(0)
  })

  test("overwrites an existing cache atomically", async () => {
    const dir = await tempDir()
    const cachePath = path.join(dir, "catalog.json")
    await writeCatalogCache(cachePath, buildCacheEntry(snapshot, { fetchedAt: 100, etag: '"a"' }))
    const updated = buildCacheEntry({ ...snapshot, generatedAt: "2026-12-29T00:00:00Z", mods: snapshot.mods.slice(0, 2) }, { fetchedAt: 200, etag: '"b"' })
    await writeCatalogCache(cachePath, updated)
    const read = await readCatalogCache(cachePath, { now: 200 })
    expect(read!.entry.fetchedAt).toBe(200)
    expect(read!.entry.generatedAt).toBe("2026-12-29T00:00:00Z")
    expect(read!.entry.etag).toBe('"b"')
    expect(read!.entry.mods).toHaveLength(2)
    expect(await readdir(dir)).toEqual(["catalog.json"])
  })

  test("missing, corrupt, wrong-version and empty caches return null", async () => {
    const dir = await tempDir()
    expect(await readCatalogCache(path.join(dir, "missing.json"))).toBeNull()

    const corrupt = path.join(dir, "corrupt.json")
    await writeFile(corrupt, "{not json")
    expect(await readCatalogCache(corrupt)).toBeNull()

    const valid = buildCacheEntry(snapshot, { fetchedAt: 10 })
    expect(parseCatalogCache(JSON.stringify({ ...valid, version: 2 }))).toBeNull()
    expect(parseCatalogCache(JSON.stringify({ ...valid, fetchedAt: "soon" }))).toBeNull()
    expect(parseCatalogCache(JSON.stringify({ ...valid, fetchedAt: -5 }))).toBeNull()
    expect(parseCatalogCache(JSON.stringify({ ...valid, mods: [] }))).toBeNull()
    expect(parseCatalogCache(JSON.stringify({ ...valid, mods: "nope" }))).toBeNull()
    expect(parseCatalogCache(JSON.stringify([]))).toBeNull()
    expect(validateCatalogCache(null)).toBeNull()
  })

  test("drops invalid and duplicate mods from a cache file and fills defaults", () => {
    const valid = buildCacheEntry(snapshot, { fetchedAt: 50, etag: '"a"', lastModified: "LM" })
    const tampered = {
      ...valid,
      generatedAt: 42,
      claudeVersion: null,
      repoCount: "many",
      upstreamUrl: "",
      etag: "",
      lastModified: 7,
      mods: [{ broken: true }, snapshot.mods[0], snapshot.mods[0], { ...snapshot.mods[1], stars: -1 }, snapshot.mods[2]],
    }
    const read = validateCatalogCache(tampered, { now: 60, ttlMs: 100 })
    expect(read).not.toBeNull()
    expect(read!.entry.mods.map((item) => item.id)).toEqual([snapshot.mods[0]!.id, snapshot.mods[2]!.id])
    expect(read!.entry.generatedAt).toBe("")
    expect(read!.entry.claudeVersion).toBe("")
    expect(read!.entry.repoCount).toBe(0)
    expect(read!.entry.upstreamUrl).toBe("https://mods.aidojo.si/mods.json")
    expect(read!.entry.etag).toBeNull()
    expect(read!.entry.lastModified).toBeNull()
    expect(read!.ageMs).toBe(10)
    expect(read!.fresh).toBe(true)

    // All-invalid mods means an unusable cache.
    expect(validateCatalogCache({ ...valid, mods: [{ nope: 1 }, { id: "a" }] })).toBeNull()
  })
})
