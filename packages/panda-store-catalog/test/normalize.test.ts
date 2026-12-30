import { describe, expect, test } from "bun:test"
import fixture from "./fixtures/upstream-sample.json"
import {
  ACCESS_LEVELS,
  DESCRIPTION_MAX_LENGTH,
  MOD_CATEGORIES,
  accessLabel,
  accessLevelInfo,
  deriveCategory,
  deriveInstallSpec,
  isCatalogMod,
  marketplaceDirectoryFromPath,
  normalizeCatalogPayload,
  normalizeDescription,
  normalizeMod,
  normalizeRepo,
  normalizeValidateStatus,
  sanitizeRelativePath,
} from "../src"

const snapshot = normalizeCatalogPayload(fixture)
const mod = (id: string) => snapshot.mods.find((item) => item.id === id)

describe("normalizeCatalogPayload", () => {
  test("keeps only active kind=mod records, deduplicated by id", () => {
    expect(snapshot.generatedAt).toBe("2026-12-28T09:47:24.983Z")
    expect(snapshot.claudeVersion).toBe("2.1.358")
    expect(snapshot.repoCount).toBe(321)
    expect(snapshot.mods.map((item) => item.id)).toEqual([
      "acme/pane-kit:mods/status-bar",
      "nested/repo:tools/nested-mod",
      "acme/plugin-only:mods/direct",
      "acme/failed-market:plugin",
      "acme/blocked:mods/x",
      "acme/traversal:../escape",
      "acme/display:board",
      "acme/one:first",
      "acme/categorized:custom",
    ])
    expect(snapshot.mods.find((item) => item.id === "acme/one:first")?.name).toBe("first-mod")
    const ids = snapshot.mods.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    // Archived, builtin/catalog/fixture kinds, missing fields, bad repo slugs and non-objects are skipped.
    expect(mod("acme/old:old-mod")).toBeUndefined()
    expect(mod("anthropics/claude-code:mods/agents-md")).toBeUndefined()
    expect(mod("acme/category:builtin")).toBeUndefined()
    expect(mod("acme/fixture:fixture")).toBeUndefined()
    expect(normalizeCatalogPayload({ mods: [] }).mods).toEqual([])
    expect(normalizeCatalogPayload(null)).toEqual({ generatedAt: "", claudeVersion: "", repoCount: 0, mods: [] })
    expect(normalizeCatalogPayload({ generated: "x" })).toEqual({ generatedAt: "", claudeVersion: "", repoCount: 0, mods: [] })
    expect(normalizeCatalogPayload({ generated: " x ", claudeVersion: "2.1", repos: 3, mods: [] })).toEqual({
      generatedAt: "x",
      claudeVersion: "2.1",
      repoCount: 3,
      mods: [],
    })
    expect(normalizeMod("not a record")).toBeNull()
  })

  test("normalizes a root-marketplace mod with permission metadata", () => {
    const item = mod("acme/pane-kit:mods/status-bar")!
    expect(item.name).toBe("status-bar")
    expect(item.description).toBe("Shows a compact status band above the prompt.")
    expect(item.author).toBe("Ada Lovelace")
    expect(item.category).toBe("interface")
    expect(item.stars).toBe(120)
    expect(item.createdAt).toBe("2026-05-01T00:00:00Z")
    expect(item.updatedAt).toBe("2026-06-01T00:00:00Z")
    expect(item.validate).toBe("passed")
    expect(item.tags).toEqual([])
    expect(item.permissions).toEqual({
      level: 1,
      levelName: "reads",
      badge: "Reads",
      labels: ["reads files", "reads env vars", "also uses $.api.custom"],
      sees: ["every prompt"],
      draws: ["Pane", "AbovePrompt"],
      known: true,
    })
    expect(item.repo).toBe("acme/pane-kit")
    expect(item.source).toEqual({
      kind: "github",
      url: "https://github.com/acme/pane-kit/tree/main/mods/status-bar",
      homepage: "https://example.com/pane-kit",
      path: "mods/status-bar",
      commit: "abc123def456",
      branch: "main",
      license: "MIT",
    })
    expect(item.install).toEqual({
      installable: true,
      method: "marketplace",
      repo: "acme/pane-kit",
      cloneUrl: "https://github.com/acme/pane-kit.git",
      directory: "",
      pluginName: "status-bar",
      marketplaceName: "pane-kit",
      marketplaceFailed: false,
    })
    expect(item.marketplace).toBe("pane-kit")
  })

  test("maps a nested marketplace to its directory and falls back to the repo owner as author", () => {
    const item = mod("nested/repo:tools/nested-mod")!
    expect(item.author).toBe("nested")
    expect(item.description).toBe("Nested marketplace mod")
    expect(item.category).toBe("mcp")
    expect(item.validate).toBe("warnings")
    expect(item.permissions.level).toBe(3)
    expect(item.permissions.badge).toBe("Network")
    expect(item.install).toEqual({
      installable: true,
      method: "marketplace",
      repo: "nested/repo",
      cloneUrl: "https://github.com/nested/repo.git",
      directory: "tools",
      pluginName: "nested-mod",
      marketplaceName: "nested-mk",
      marketplaceFailed: false,
    })
    expect(item.marketplace).toBe("nested-mk")
    // Missing url falls back to the GitHub tree URL for the repo.
    expect(item.source.url).toBe("https://github.com/nested/repo")
    expect(item.source.homepage).toBeNull()
    expect(item.source.commit).toBeNull()
  })

  test("derives a direct plugin install when there is no marketplace", () => {
    const item = mod("acme/plugin-only:mods/direct")!
    expect(item.category).toBe("automation")
    expect(item.install).toEqual({
      installable: true,
      method: "plugin",
      repo: "acme/plugin-only",
      cloneUrl: "https://github.com/acme/plugin-only.git",
      directory: "mods/direct",
      pluginName: null,
      marketplaceName: null,
      marketplaceFailed: false,
    })
    expect(item.marketplace).toBeNull()
  })

  test("falls back to a plugin install when every marketplace failed, and flags it", () => {
    const item = mod("acme/failed-market:plugin")!
    expect(item.validate).toBe("failed")
    expect(item.install.method).toBe("plugin")
    expect(item.install.installable).toBe(true)
    expect(item.install.directory).toBe("plugin")
    expect(item.install.marketplaceFailed).toBe(true)
    expect(item.marketplace).toBeNull()
  })

  test("marks mods without a usable marketplace or manifest as not installable", () => {
    const blocked = mod("acme/blocked:mods/x")!
    expect(blocked.install.installable).toBe(false)
    expect(blocked.install.method).toBe("none")
    expect(blocked.install.marketplaceFailed).toBe(true)
    expect(blocked.install.cloneUrl).toBe("https://github.com/acme/blocked.git")
    expect(blocked.marketplace).toBeNull()
    // Unknown reach metadata defaults to level 2 and is flagged unknown, like hellosverre/mod-store.
    expect(blocked.permissions).toEqual({
      level: 2,
      levelName: "unknown",
      badge: "Writes & runs",
      labels: [],
      sees: [],
      draws: [],
      known: false,
    })
    expect(blocked.category).toBe("general")
    expect(blocked.validate).toBe("unknown")

    const unsafe = mod("acme/traversal:../escape")!
    expect(unsafe.install.installable).toBe(false)
    expect(unsafe.install.method).toBe("none")
  })

  test("display-only mods are categorized as display and long descriptions are trimmed", () => {
    const item = mod("acme/display:board")!
    expect(item.category).toBe("display")
    expect(item.permissions.level).toBe(0)
    expect(item.permissions.badge).toBe("Display only")
    expect(item.description.length).toBe(DESCRIPTION_MAX_LENGTH)
    expect(item.description.endsWith("…")).toBe(true)
    expect(item.description).not.toContain("\n")
    expect(item.install.method).toBe("marketplace")
    expect(item.install.pluginName).toBe("calm-board")
    expect(item.marketplace).toBe("calm")
  })

  test("a root plugin directory normalizes to an empty install directory", () => {
    const item = mod("acme/one:first")!
    expect(item.source.path).toBe(".")
    expect(item.category).toBe("insight")
    expect(item.install.method).toBe("plugin")
    expect(item.install.directory).toBe("")
    expect(item.marketplace).toBeNull()
  })

  test("keeps an explicit category and merges tags with keywords", () => {
    const item = mod("acme/categorized:custom")!
    expect(item.category).toBe("productivity")
    expect(item.tags).toEqual(["git", "review", "diff"])
    expect(item.author).toBe("Grace Hopper")
    expect(item.validate).toBe("warnings")
    expect(item.install.method).toBe("plugin")
    expect(item.install.directory).toBe("custom")
  })
})

describe("normalize helper functions", () => {
  test("access levels and labels", () => {
    expect(ACCESS_LEVELS.map((entry) => entry.badge)).toEqual(["Display only", "Reads", "Writes & runs", "Network"])
    expect(accessLevelInfo(0)).toEqual({ level: 0, name: "draws and remembers", badge: "Display only" })
    expect(accessLevelInfo(3)).toEqual({ level: 3, name: "network", badge: "Network" })
    expect(accessLevelInfo(99)).toEqual({ level: 2, name: "writes or runs", badge: "Writes & runs" })
    expect(accessLevelInfo(-1).badge).toBe("Writes & runs")
    expect(accessLabel("reads files")).toBe("reads files")
    expect(accessLabel("other: $.mods.hello")).toBe("also uses $.mods.hello")
    expect(accessLabel("other:   ")).toBe("also uses an unlisted API")
  })

  test("repo slug validation", () => {
    expect(normalizeRepo("Owner/Repo")).toBe("Owner/Repo")
    expect(normalizeRepo("  owner/repo.git ")).toBe("owner/repo")
    expect(normalizeRepo("../evil")).toBe("")
    expect(normalizeRepo("owner/..")).toBe("")
    expect(normalizeRepo("owner/repo/extra")).toBe("")
    expect(normalizeRepo("https://github.com/owner/repo")).toBe("")
    expect(normalizeRepo("")).toBe("")
    expect(normalizeRepo(null)).toBe("")
  })

  test("relative path safety", () => {
    expect(sanitizeRelativePath(".")).toBe("")
    expect(sanitizeRelativePath("")).toBe("")
    expect(sanitizeRelativePath("./plugins/foo/")).toBe("plugins/foo")
    expect(sanitizeRelativePath("plugins\\foo")).toBe("plugins/foo")
    expect(sanitizeRelativePath("plugins//foo")).toBeNull()
    expect(sanitizeRelativePath("/absolute")).toBeNull()
    expect(sanitizeRelativePath("../escape")).toBeNull()
    expect(sanitizeRelativePath("a/../b")).toBeNull()
    expect(sanitizeRelativePath("C:\\temp")).toBeNull()
  })

  test("marketplace manifest paths map to install directories", () => {
    expect(marketplaceDirectoryFromPath(".claude-plugin/marketplace.json")).toBe("")
    expect(marketplaceDirectoryFromPath("marketplace.json")).toBe("")
    expect(marketplaceDirectoryFromPath("./.claude-plugin/marketplace.json")).toBe("")
    expect(marketplaceDirectoryFromPath("tools/.claude-plugin/marketplace.json")).toBe("tools")
    expect(marketplaceDirectoryFromPath("tools/claude/marketplace.json")).toBe("tools/claude")
    expect(marketplaceDirectoryFromPath("tools/plugin.json")).toBeNull()
    expect(marketplaceDirectoryFromPath("../.claude-plugin/marketplace.json")).toBeNull()
    expect(marketplaceDirectoryFromPath(null)).toBeNull()
  })

  test("description and validate normalization", () => {
    expect(normalizeDescription("  a\n\t b  ")).toBe("a b")
    expect(normalizeDescription(null)).toBe("")
    expect(normalizeDescription(123)).toBe("")
    const long = "word ".repeat(100)
    const cut = normalizeDescription(long)
    expect(cut.length).toBe(DESCRIPTION_MAX_LENGTH)
    expect(cut.endsWith("…")).toBe(true)
    expect(normalizeValidateStatus("PASSED")).toBe("passed")
    expect(normalizeValidateStatus("warnings")).toBe("warnings")
    expect(normalizeValidateStatus("failed")).toBe("failed")
    expect(normalizeValidateStatus("weird")).toBe("unknown")
    expect(normalizeValidateStatus(null)).toBe("unknown")
  })

  test("deriveCategory follows the documented priority", () => {
    expect(deriveCategory({ explicit: "custom", level: 0, labels: [], draws: [] })).toBe("custom")
    expect(deriveCategory({ level: 3, labels: ["MCP servers", "network"], draws: ["Pane", "AbovePrompt"] })).toBe("mcp")
    expect(deriveCategory({ level: 0, labels: ["draws"], draws: ["Pane"] })).toBe("display")
    expect(deriveCategory({ level: 2, labels: ["writes files"], draws: ["Pane"] })).toBe("interface")
    expect(deriveCategory({ level: 3, labels: ["network", "runs processes"], draws: [] })).toBe("network")
    expect(deriveCategory({ level: 2, labels: ["runs processes"], draws: [] })).toBe("automation")
    expect(deriveCategory({ level: 2, labels: ["drives Claude"], draws: [] })).toBe("automation")
    expect(deriveCategory({ level: 1, labels: ["reads files"], draws: [] })).toBe("insight")
    expect(deriveCategory({ level: 1, labels: ["reads the transcript"], draws: [] })).toBe("insight")
    expect(deriveCategory({ level: 1, labels: ["draws"], draws: ["ToolUse"] })).toBe("interface")
    expect(deriveCategory({ level: 2, labels: ["persists state"], draws: [] })).toBe("general")
    expect(MOD_CATEGORIES).toContain("automation")
  })

  test("deriveInstallSpec prefers a root marketplace and handles failures", () => {
    const nestedFirst = deriveInstallSpec({
      repo: "acme/kit",
      name: "mod-a",
      hasManifest: true,
      path: "mods/a",
      marketplaces: [
        { path: "tools/.claude-plugin/marketplace.json", name: "nested", status: "passed" },
        { path: ".claude-plugin/marketplace.json", name: "root", status: "warnings" },
      ],
    })
    expect(nestedFirst.method).toBe("marketplace")
    expect(nestedFirst.directory).toBe("")
    expect(nestedFirst.marketplaceName).toBe("root")
    expect(nestedFirst.marketplaceFailed).toBe(false)

    const shallowest = deriveInstallSpec({
      repo: "acme/kit",
      name: "mod-b",
      hasManifest: true,
      path: "mods/b",
      marketplaces: [
        { path: "deep/nested/.claude-plugin/marketplace.json", name: "deep", status: "passed" },
        { path: "tools/.claude-plugin/marketplace.json", name: "tools", status: "passed" },
      ],
    })
    expect(shallowest.directory).toBe("tools")
    expect(shallowest.pluginName).toBe("mod-b")

    const failedOnly = deriveInstallSpec({
      repo: "acme/kit",
      name: "mod-c",
      hasManifest: true,
      path: "mods/c",
      marketplaces: [{ path: ".claude-plugin/marketplace.json", name: "broken", status: "failed" }],
    })
    expect(failedOnly.method).toBe("plugin")
    expect(failedOnly.directory).toBe("mods/c")
    expect(failedOnly.marketplaceFailed).toBe(true)

    const nothing = deriveInstallSpec({ repo: "acme/kit", name: "mod-d", hasManifest: false, path: "mods/d", marketplaces: [] })
    expect(nothing.installable).toBe(false)
    expect(nothing.method).toBe("none")
    expect(nothing.marketplaceFailed).toBe(false)

    const badRepo = deriveInstallSpec({ repo: "not a repo", name: "mod-e", hasManifest: true, path: "." })
    expect(badRepo).toEqual({
      installable: false,
      method: "none",
      repo: "",
      cloneUrl: null,
      directory: "",
      pluginName: null,
      marketplaceName: null,
      marketplaceFailed: false,
    })
  })
})

describe("isCatalogMod cache guard", () => {
  test("accepts normalized mods and rejects tampered entries", () => {
    for (const item of snapshot.mods) expect(isCatalogMod(item)).toBe(true)
    const valid = snapshot.mods[0]!
    expect(isCatalogMod(null)).toBe(false)
    expect(isCatalogMod({})).toBe(false)
    expect(isCatalogMod({ ...valid, stars: -1 })).toBe(false)
    expect(isCatalogMod({ ...valid, validate: "maybe" })).toBe(false)
    expect(isCatalogMod({ ...valid, permissions: { ...valid.permissions, level: 9 } })).toBe(false)
    expect(isCatalogMod({ ...valid, permissions: { ...valid.permissions, labels: [1] } })).toBe(false)
    expect(isCatalogMod({ ...valid, source: { ...valid.source, kind: "gitlab" } })).toBe(false)
    expect(isCatalogMod({ ...valid, install: { ...valid.install, method: "tarball" } })).toBe(false)
    expect(isCatalogMod({ ...valid, install: { ...valid.install, pluginName: 7 } })).toBe(false)
  })
})
