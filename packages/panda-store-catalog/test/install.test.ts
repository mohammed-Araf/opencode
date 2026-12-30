import { describe, expect, test } from "bun:test"
import path from "node:path"
import {
  CLONE_TIMEOUT_MS,
  FALLBACK_MODS,
  INSTALL_TIMEOUT_MS,
  checkoutDirName,
  defaultReposDir,
  installPlanFor,
  listInstalledArgv,
  normalizeCatalogPayload,
  shellQuote,
  uninstallPlanFor,
  type CatalogMod,
} from "../src"
import fixture from "./fixtures/upstream-sample.json"

const snapshot = normalizeCatalogPayload(fixture)
const mod = (id: string) => snapshot.mods.find((item) => item.id === id) as CatalogMod

describe("installPlanFor", () => {
  test("root marketplace: clone the repo then install the named plugin with claude-plugin", () => {
    const statusBar = mod("acme/pane-kit:mods/status-bar")
    const plan = installPlanFor(statusBar, {
      reposDir: "/cache/repos",
      cli: ["bun", "run", "packages/cli/src/index.ts"],
    })!
    expect(plan).not.toBeNull()
    expect(plan.kind).toBe("marketplace-install")
    expect(plan.repo).toBe("acme/pane-kit")
    expect(plan.cloneUrl).toBe("https://github.com/acme/pane-kit.git")
    expect(plan.checkoutDir).toBe("/cache/repos/marketplace-acme-pane-kit")
    expect(plan.targetPath).toBe("/cache/repos/marketplace-acme-pane-kit")
    expect(plan.pluginName).toBe("status-bar")
    expect(plan.steps).toEqual([
      {
        id: "clone",
        description: "Shallow-clone acme/pane-kit",
        argv: [
          "git",
          "clone",
          "--depth",
          "1",
          "--",
          "https://github.com/acme/pane-kit.git",
          "/cache/repos/marketplace-acme-pane-kit",
        ],
        timeoutMs: CLONE_TIMEOUT_MS,
      },
      {
        id: "install",
        description: 'Install plugin "status-bar" from the checkout\'s marketplace with claude-plugin',
        argv: [
          "bun",
          "run",
          "packages/cli/src/index.ts",
          "claude-plugin",
          "install",
          "/cache/repos/marketplace-acme-pane-kit",
          "status-bar",
        ],
        timeoutMs: INSTALL_TIMEOUT_MS,
      },
    ])
    expect(plan.preview).toBe(
      "git clone --depth 1 -- https://github.com/acme/pane-kit.git /cache/repos/marketplace-acme-pane-kit && " +
        "bun run packages/cli/src/index.ts claude-plugin install /cache/repos/marketplace-acme-pane-kit status-bar",
    )
    expect(plan.uninstall).toEqual({
      name: "status-bar",
      argv: ["bun", "run", "packages/cli/src/index.ts", "claude-plugin", "uninstall", "status-bar"],
    })
    expect(plan.summary).toContain("acme/pane-kit")
  })

  test("nested marketplace: install from the marketplace subdirectory", () => {
    const plan = installPlanFor(mod("nested/repo:tools/nested-mod"), { reposDir: "/cache/repos" })!
    expect(plan.kind).toBe("marketplace-install")
    expect(plan.checkoutDir).toBe("/cache/repos/marketplace-nested-repo")
    expect(plan.targetPath).toBe(path.join("/cache/repos/marketplace-nested-repo", "tools"))
    expect(plan.pluginName).toBe("nested-mod")
    expect(plan.steps[1]!.argv).toEqual([
      "opencode",
      "claude-plugin",
      "install",
      "/cache/repos/marketplace-nested-repo/tools",
      "nested-mod",
    ])
    expect(plan.preview).toBe(
      "git clone --depth 1 -- https://github.com/nested/repo.git /cache/repos/marketplace-nested-repo && " +
        "opencode claude-plugin install /cache/repos/marketplace-nested-repo/tools nested-mod",
    )
  })

  test("direct plugin: install the plugin directory without a plugin name argument", () => {
    const plan = installPlanFor(mod("acme/plugin-only:mods/direct"), { reposDir: "/cache/repos" })!
    expect(plan.kind).toBe("plugin-install")
    expect(plan.checkoutDir).toBe("/cache/repos/plugin-acme-plugin-only")
    expect(plan.targetPath).toBe("/cache/repos/plugin-acme-plugin-only/mods/direct")
    expect(plan.pluginName).toBeNull()
    expect(plan.steps[1]!.argv).toEqual([
      "opencode",
      "claude-plugin",
      "install",
      "/cache/repos/plugin-acme-plugin-only/mods/direct",
    ])
    expect(plan.uninstall.argv).toEqual(["opencode", "claude-plugin", "uninstall", "direct-mod"])
    expect(plan.summary).toContain("mods/direct")
  })

  test("root plugin directory installs the checkout itself", () => {
    const plan = installPlanFor(mod("acme/one:first"), { reposDir: "/cache/repos" })!
    expect(plan.kind).toBe("plugin-install")
    expect(plan.checkoutDir).toBe("/cache/repos/plugin-acme-one")
    expect(plan.targetPath).toBe(plan.checkoutDir)
    expect(plan.steps[1]!.argv).toEqual(["opencode", "claude-plugin", "install", "/cache/repos/plugin-acme-one"])
    expect(plan.summary).toContain("repo root")
  })

  test("failed-marketplace fallback uses the plugin directory", () => {
    const plan = installPlanFor(mod("acme/failed-market:plugin"), { reposDir: "/cache/repos" })!
    expect(plan.kind).toBe("plugin-install")
    expect(plan.checkoutDir).toBe("/cache/repos/plugin-acme-failed-market")
    expect(plan.targetPath).toBe("/cache/repos/plugin-acme-failed-market/plugin")
    expect(plan.steps[1]!.argv).toEqual([
      "opencode",
      "claude-plugin",
      "install",
      "/cache/repos/plugin-acme-failed-market/plugin",
    ])
    expect(plan.uninstall.name).toBe("legacy-plugin")
  })

  test("not-installable mods have no plan", () => {
    expect(installPlanFor(mod("acme/blocked:mods/x"))).toBeNull()
    expect(installPlanFor(mod("acme/traversal:../escape"))).toBeNull()
  })

  test("defaults: opencode CLI, owner-local repos folder, custom checkout names", () => {
    const plan = installPlanFor(mod("acme/pane-kit:mods/status-bar"))!
    expect(plan.checkoutDir).toBe(path.join(defaultReposDir(), "marketplace-acme-pane-kit"))
    expect(plan.steps[1]!.argv[0]).toBe("opencode")
    expect(installPlanFor(mod("acme/pane-kit:mods/status-bar"), { cli: [] })!.steps[1]!.argv[0]).toBe("opencode")

    const custom = installPlanFor(mod("acme/pane-kit:mods/status-bar"), {
      reposDir: "/cache/repos",
      checkoutName: "my custom/name",
    })!
    expect(custom.checkoutDir).toBe("/cache/repos/my-custom-name")
    expect(custom.targetPath).toBe("/cache/repos/my-custom-name")
    expect(custom.pluginName).toBe("status-bar")

    expect(checkoutDirName({ method: "marketplace", repo: "Owner/My.Repo_1" })).toBe("marketplace-Owner-My.Repo_1")
    expect(checkoutDirName({ method: "plugin", repo: "a b/c@d" })).toBe("plugin-a-b-c-d")
  })

  test("shell previews quote paths with spaces or quotes", () => {
    const plan = installPlanFor(mod("acme/pane-kit:mods/status-bar"), { reposDir: "/tmp/My Repos/it's" })!
    expect(plan.preview).toContain("'/tmp/My Repos/it'\\''s/marketplace-acme-pane-kit'")
    expect(shellQuote("")).toBe("''")
    expect(shellQuote("plain/path-1")).toBe("plain/path-1")
    expect(shellQuote("a b")).toBe("'a b'")
    expect(shellQuote("it's")).toBe("'it'\\''s'")

    expect(uninstallPlanFor("a b")).toEqual({
      name: "a b",
      argv: ["opencode", "claude-plugin", "uninstall", "a b"],
      preview: "opencode claude-plugin uninstall 'a b'",
    })
    expect(uninstallPlanFor("status-bar", { cli: ["bun", "run", "cli.ts"] }).preview).toBe(
      "bun run cli.ts claude-plugin uninstall status-bar",
    )
    expect(listInstalledArgv()).toEqual(["opencode", "claude-plugin", "list"])
    expect(listInstalledArgv({ cli: ["opencode-dev"] })).toEqual(["opencode-dev", "claude-plugin", "list"])
  })
})

describe("built-in fallback catalog plans", () => {
  test("every fallback mod maps to a valid claude-plugin install plan", () => {
    expect(FALLBACK_MODS.length).toBe(8)
    const reposDir = "/cache/repos"
    const plans = Object.fromEntries(FALLBACK_MODS.map((item) => [item.name, installPlanFor(item, { reposDir })]))
    for (const item of FALLBACK_MODS) {
      const plan = plans[item.name]
      expect(plan).not.toBeNull()
      expect(plan!.steps.map((step) => step.id)).toEqual(["clone", "install"])
      expect(plan!.steps[0]!.argv[0]).toBe("git")
      expect(plan!.steps[0]!.argv).toContain("--depth")
      expect(plan!.steps[1]!.argv.slice(1, 3)).toEqual(["claude-plugin", "install"])
      expect(plan!.uninstall.name).toBe(item.name)
      if (item.install.method === "marketplace") {
        expect(plan!.kind).toBe("marketplace-install")
        expect(plan!.steps[1]!.argv.at(-2)).toBe(plan!.targetPath)
        expect(plan!.steps[1]!.argv.at(-1)).toBe(item.name)
      } else {
        expect(plan!.kind).toBe("plugin-install")
        expect(plan!.steps[1]!.argv.at(-1)).toBe(plan!.targetPath)
        expect(plan!.pluginName).toBeNull()
      }
    }

    const store = plans["mod-store"]!
    expect(store.kind).toBe("marketplace-install")
    expect(store.checkoutDir).toBe("/cache/repos/marketplace-hellosverre-mod-store")
    expect(store.preview).toContain("git clone --depth 1 -- https://github.com/hellosverre/mod-store.git")

    const textless = plans["textless"]!
    expect(textless.checkoutDir).toBe("/cache/repos/marketplace-HeyCubit-effortless")
    expect(textless.targetPath).toBe(path.join("/cache/repos/marketplace-HeyCubit-effortless", "textless"))
    expect(textless.pluginName).toBe("textless")

    const goals = plans["ruflo-goals"]!
    expect(goals.kind).toBe("marketplace-install")
    expect(goals.pluginName).toBe("ruflo-goals")
    expect(goals.targetPath).toBe("/cache/repos/marketplace-ruvnet-ruflo")

    const team = plans["ruflo-ai-team"]!
    expect(team.kind).toBe("plugin-install")
    expect(team.targetPath).toBe(path.join("/cache/repos/plugin-ruvnet-ruflo", "plugins", "ruflo-ai-team"))

    const ripple = plans["ripple"]!
    expect(ripple.kind).toBe("plugin-install")
    expect(ripple.targetPath).toBe(path.join("/cache/repos/plugin-PBJ-2-clauderipple", "packages", "mod"))

    // loop-detective and model-effort-band share one marketplace checkout.
    expect(plans["loop-detective"]!.checkoutDir).toBe("/cache/repos/marketplace-YeonwooSung-my-claude-code-mods")
    expect(plans["model-effort-band"]!.checkoutDir).toBe(plans["loop-detective"]!.checkoutDir)
    expect(plans["hal-shell-mode-auto-suggest"]!.kind).toBe("marketplace-install")
  })
})
