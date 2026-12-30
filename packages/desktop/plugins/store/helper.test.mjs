import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const helper = require("./helper.js");

describe("paths and command formatting", () => {
    test("joinPath, normalizePath, displayPath and utf8Length", () => {
        expect(helper.normalizePath("/a/b/../c/./d")).toBe("/a/c/d");
        expect(helper.normalizePath("a//b/")).toBe("a/b");
        expect(helper.joinPath("/home/u/.claude", "plugins/x")).toBe("/home/u/.claude/plugins/x");
        expect(helper.joinPath("/x", "/abs/y")).toBe("/abs/y");
        expect(helper.posixBasename("/home/u/plugin/")).toBe("plugin");
        expect(helper.posixDirname("/home/u/plugin")).toBe("/home/u");
        expect(helper.displayPath("/home/u/.claude/plugins", "/home/u")).toBe("~/.claude/plugins");
        expect(helper.displayPath("/tmp/x", "/home/u")).toBe("/tmp/x");
        expect(helper.utf8Length("abc")).toBe(3);
        expect(helper.utf8Length("héllo")).toBe(6);
        expect(helper.utf8Length("😀")).toBe(4);
    });

    test("shellQuote and displayCommand", () => {
        expect(helper.shellQuote("simple")).toBe("simple");
        expect(helper.shellQuote("/tmp/My Plugin")).toBe("'/tmp/My Plugin'");
        expect(helper.shellQuote("it's")).toBe("'it'\"'\"'s'");
        expect(helper.displayCommand("bun", ["run", "--cwd", "/a b", "src/index.ts"])).toBe(
            "bun run --cwd '/a b' src/index.ts",
        );
    });
});

describe("Claude Code state parsing", () => {
    test("installed_plugins.json v2 entries are flattened with marketplace", () => {
        const raw = {
            version: 2,
            plugins: {
                "savvy-progress@claude-kit": [
                    {
                        scope: "user",
                        installPath: "/home/u/.claude/plugins/cache/claude-kit/savvy-progress/1.2.1",
                        version: "1.2.1",
                        installedAt: "2026-10-27T15:59:42.070Z",
                        lastUpdated: "2026-10-27T15:59:42.070Z",
                        gitCommitSha: "abc",
                    },
                ],
                "i-have-adhd@i-have-adhd": [{ scope: "user", installPath: "/cache/i-have-adhd", version: "0.4.1" }],
            },
        };
        const parsed = helper.parseInstalledPlugins(raw);
        expect(parsed.map((entry) => [entry.name, entry.marketplace, entry.version])).toEqual([
            ["i-have-adhd", "i-have-adhd", "0.4.1"],
            ["savvy-progress", "claude-kit", "1.2.1"],
        ]);
        expect(parsed[1].installPath).toBe("/home/u/.claude/plugins/cache/claude-kit/savvy-progress/1.2.1");
        expect(helper.parseInstalledPlugins(null)).toEqual([]);
        expect(helper.parseInstalledPlugins({ plugins: { "solo@local": [] } })).toEqual([]);
    });

    test("OpenCode claude-plugins.json state", () => {
        const parsed = helper.normalizeOpenCodeState({
            version: 1,
            plugins: {
                "savvy-progress": {
                    name: "savvy-progress",
                    version: "1.2.1",
                    directory: "/cache/claude-kit/savvy-progress/1.2.1",
                    marketplace: "claude-kit",
                    files: ["skills/savvy-progress-review", 42],
                    mcpServers: ["savvy-progress--fs"],
                },
            },
        });
        expect(parsed).toHaveLength(1);
        expect(parsed[0].files).toEqual(["skills/savvy-progress-review"]);
        expect(parsed[0].marketplace).toBe("claude-kit");
        expect(helper.normalizeOpenCodeState(null)).toEqual([]);
    });
});

describe("marketplace manifests and sources", () => {
    test("local, github and git sources resolve", () => {
        const raw = {
            name: "demo-market",
            owner: { name: "Owner", url: "https://github.com/owner" },
            metadata: { description: "Meta description", version: "1.0.0" },
            plugins: [
                { name: "local-one", source: "./plugins/local-one", description: "Local", version: "0.1.0" },
                { name: "root-one", source: "./" },
                { name: "gh-one", source: { source: "github", repo: "owner/repo" }, description: "Remote" },
                { name: "git-one", source: { source: "url", url: "https://example.com/x.git", path: "plugins/x" } },
                { name: "broken", source: 123 },
                { description: "missing name" },
            ],
        };
        const parsed = helper.parseMarketplaceManifest(raw, "/m/demo", "fallback");
        expect(parsed.ok).toBe(true);
        const market = parsed.marketplace;
        expect(market.name).toBe("demo-market");
        expect(market.description).toBe("Meta description");
        expect(market.owner).toBe("Owner");
        expect(market.plugins.map((plugin) => plugin.name)).toEqual(["local-one", "root-one", "gh-one", "git-one", "broken"]);
        const local = market.plugins[0].source;
        expect(local.kind).toBe("local");
        expect(local.localPath).toBe("/m/demo/plugins/local-one");
        expect(local.label).toBe("Local path · ./plugins/local-one");
        expect(market.plugins[1].source.localPath).toBe("/m/demo");
        const gh = market.plugins[2].source;
        expect(gh.kind).toBe("github");
        expect(gh.repo).toBe("owner/repo");
        expect(gh.url).toBe("https://github.com/owner/repo");
        expect(gh.label).toBe("GitHub · owner/repo");
        const git = market.plugins[3].source;
        expect(git.kind).toBe("git");
        expect(git.url).toBe("https://example.com/x.git");
        expect(git.path).toBe("plugins/x");
        expect(market.plugins[4].source.kind).toBe("unknown");
        expect(helper.parseMarketplaceManifest(null, "/x").ok).toBe(false);
    });

    test("GitHub repo helpers", () => {
        expect(helper.extractGithubRepo("hellosverre/mod-store")).toBe("hellosverre/mod-store");
        expect(helper.extractGithubRepo("https://github.com/foo/bar.git")).toBe("foo/bar");
        expect(helper.extractGithubRepo("git@github.com:foo/bar.git")).toBe("foo/bar");
        expect(helper.extractGithubRepo("https://github.com/foo/bar/tree/main/plugin")).toBe("foo/bar");
        expect(helper.extractGithubRepo("not a repo")).toBe("");
        expect(helper.githubUrl("foo/bar")).toBe("https://github.com/foo/bar.git");
        expect(helper.githubUrl("bad")).toBe("");
        expect(helper.sanitizeCacheKey("owner/repo name")).toMatch(/^owner_repo_name-[0-9a-f]{8}$/);
    });
});

describe("plugin directory analysis", () => {
    test("hook modules and manifests mark a plugin as runs-code", () => {
        const analysis = helper.analyzePlugin({
            manifestText: JSON.stringify({
                name: "savvy-progress",
                version: "1.2.1",
                description: "Progress bar",
                author: { name: "johnnyvizz" },
                userConfig: { language: { type: "string" } },
            }),
            hooksText: JSON.stringify({ modules: ["./register.tsx"] }),
            counts: { commands: 0, agents: 0, skills: 0 },
            hasHooksFile: true,
        });
        expect(analysis.manifest.name).toBe("savvy-progress");
        expect(analysis.manifest.author).toBe("johnnyvizz");
        expect(analysis.manifest.userConfigKeys).toEqual(["language"]);
        expect(analysis.permissions.level).toBe(2);
        expect(analysis.permissions.source).toBe("claude-scan");
        expect(analysis.permissions.labels).toEqual(["Runs hook modules: ./register.tsx"]);
        expect(analysis.components.hooksKind).toBe("modules");
        expect(analysis.imports).toEqual({ skills: 0, commands: 0, agents: 0, mcpServers: 0, known: true });
    });

    test("classic command hooks and MCP servers", () => {
        const analysis = helper.analyzePlugin({
            manifestText: JSON.stringify({
                name: "i-have-adhd",
                mcpServers: { fs: { command: "npx", args: ["-y", "mcp-fs"] }, web: { url: "https://mcp.example" } },
            }),
            hooksText: JSON.stringify({
                hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node x.js" }] }] },
            }),
            counts: { commands: 2, agents: 1, skills: 3 },
            hasHooksFile: true,
        });
        expect(analysis.permissions.level).toBe(3);
        expect(analysis.permissions.labels).toEqual([
            "Runs hook commands on SessionStart",
            "MCP server fs (local: npx -y mcp-fs)",
            "MCP server web (remote: https://mcp.example)",
        ]);
        expect(analysis.components.mcpServers).toEqual([
            { name: "fs", kind: "local", target: "npx -y mcp-fs" },
            { name: "web", kind: "remote", target: "https://mcp.example" },
        ]);
        expect(analysis.imports).toEqual({ skills: 3, commands: 2, agents: 1, mcpServers: 2, known: true });
    });

    test("instructions-only plugin and unscanned plugin", () => {
        const plain = helper.analyzePlugin({
            manifestText: JSON.stringify({ name: "skills-only", commands: "custom/commands" }),
            counts: { commands: 1, agents: 0, skills: 2 },
        });
        expect(plain.permissions.level).toBe(0);
        expect(plain.permissions.labels).toEqual(["No hooks or MCP servers found"]);
        expect(plain.components.hooksKind).toBe("none");
        expect(plain.warnings).toEqual(["Uses a custom commands path; import counts may differ."]);

        const unscanned = helper.analyzePlugin({ scanned: false });
        expect(unscanned.permissions.level).toBe(-1);
        expect(unscanned.permissions.source).toBe("unknown");
        expect(unscanned.imports.known).toBe(false);

        const broken = helper.analyzePlugin({ manifestText: "{bad json", hooksText: "{nope", mcpText: "{nope", counts: {} });
        expect(broken.warnings.length).toBe(3);
    });
});

describe("shell output parsers", () => {
    test("parseInspectOutput handles markers and counts", () => {
        const parsed = helper.parseInspectOutput(
            ["exists:1", "manifest:.claude-plugin/plugin.json", "mcpfile:.mcp.json", "hooksfile:hooks/hooks.json", "commands:2", "agents:1", "skills:4"].join(
                "\n",
            ),
        );
        expect(parsed).toEqual({
            exists: true,
            manifestFile: ".claude-plugin/plugin.json",
            files: { mcp: ".mcp.json", hooks: "hooks/hooks.json" },
            counts: { commands: 2, agents: 1, skills: 4 },
        });
        expect(helper.parseInspectOutput("exists:0").exists).toBe(false);
        const rootOnly = helper.parseInspectOutput("exists:1\nrootmanifest:plugin.json");
        expect(rootOnly.manifestFile).toBe("plugin.json");
    });

    test("parseEnvOutput and parseRepoCliOutput", () => {
        expect(helper.parseEnvOutput("/home/u\n/home/u/.claude\n/home/u/.config/opencode\n")).toEqual({
            home: "/home/u",
            claudeDir: "/home/u/.claude",
            opencodeDir: "/home/u/.config/opencode",
        });
        expect(helper.parseRepoCliOutput("/repo/packages/cli\n/usr/bin/bun\n")).toEqual({
            dir: "/repo/packages/cli",
            root: "/repo/packages/cli",
            bun: "/usr/bin/bun",
        });
        expect(helper.parseRepoCliOutput("")).toBeNull();
    });
});

describe("Claude catalogue build", () => {
    const marketDir = "/home/u/.claude/plugins/marketplaces/claude-kit";
    const marketplace = helper.parseMarketplaceManifest(
        {
            name: "claude-kit",
            owner: { name: "johnnyvizz" },
            plugins: [
                { name: "savvy-progress", source: "./plugins/savvy-progress", description: "Progress mod" },
                { name: "savvy-flow", source: "./plugins/savvy-flow", description: "Flow skills", version: "1.2.0" },
            ],
        },
        marketDir,
        "claude-kit",
    ).marketplace;

    test("installed plugins, marketplace entries and OpenCode state merge", () => {
        const remoteMarket = helper.parseMarketplaceManifest(
            {
                name: "hellosverre-mods",
                plugins: [{ name: "redgreen", source: { source: "github", repo: "hellosverre/redgreen" } }],
            },
            "/home/u/.claude/plugins/marketplaces/hellosverre-mods",
            "hellosverre-mods",
        ).marketplace;

        const installed = [
            {
                key: "savvy-progress@claude-kit",
                name: "savvy-progress",
                marketplace: "claude-kit",
                version: "1.2.1",
                installPath: "/home/u/.claude/plugins/cache/claude-kit/savvy-progress/1.2.1",
                scopes: ["user"],
            },
            {
                key: "orphan@gone",
                name: "orphan",
                marketplace: "gone",
                version: "0.1.0",
                installPath: "/home/u/.claude/plugins/cache/gone/orphan/0.1.0",
                scopes: ["user"],
            },
        ];
        const installedDetails = {
            "/home/u/.claude/plugins/cache/claude-kit/savvy-progress/1.2.1": {
                exists: true,
                scanned: true,
                manifestText: JSON.stringify({ name: "savvy-progress", version: "1.2.1", description: "Progress bar" }),
                hooksText: JSON.stringify({ modules: ["./register.tsx"] }),
                counts: { commands: 0, agents: 0, skills: 0 },
                hasHooksFile: true,
            },
            "/home/u/.claude/plugins/cache/gone/orphan/0.1.0": {
                exists: true,
                scanned: true,
                manifestText: JSON.stringify({ name: "orphan", version: "0.1.0" }),
                counts: { commands: 1, agents: 0, skills: 0 },
            },
        };
        const directoryDetails = {
            [marketDir + "/plugins/savvy-flow"]: {
                exists: true,
                scanned: true,
                manifestText: JSON.stringify({ name: "savvy-flow", version: "1.2.0" }),
                counts: { commands: 0, agents: 1, skills: 2 },
            },
        };
        const opencodeInstalled = [
            {
                key: "savvy-progress",
                name: "savvy-progress",
                version: "1.2.1",
                marketplace: "claude-kit",
                directory: "/cache/x",
                files: [],
                mcpServers: [],
            },
            { key: "redgreen", name: "redgreen", version: "1.0.0", marketplace: "other-market", directory: "/cache/y", files: [], mcpServers: [] },
        ];
        const built = helper.buildClaudeCatalog({
            installed,
            installedDetails,
            marketplaces: [marketplace, remoteMarket],
            directoryDetails,
            opencodeInstalled,
            home: "/home/u",
        });

        expect(built.installed.map((item) => item.name)).toEqual(["orphan", "savvy-progress"]);
        expect(built.marketplace.map((item) => item.name)).toEqual(["savvy-flow", "redgreen"]);

        const savvy = built.installed.find((item) => item.name === "savvy-progress");
        expect(savvy.inClaude).toBe(true);
        expect(savvy.inOpenCode).toBe(true);
        expect(savvy.installTarget).toEqual({ kind: "marketplace", dir: marketDir, pluginName: "savvy-progress" });
        expect(savvy.source.label).toBe("Claude marketplace · claude-kit");
        expect(savvy.source.detail).toBe("~/.claude/plugins/cache/claude-kit/savvy-progress/1.2.1");
        expect(savvy.permissions.level).toBe(2);
        expect(savvy.imports.hooksNote).toBeUndefined();

        const orphan = built.installed.find((item) => item.name === "orphan");
        expect(orphan.installTarget).toEqual({ kind: "directory", dir: "/home/u/.claude/plugins/cache/gone/orphan/0.1.0" });
        expect(orphan.marketplaceName).toBe("gone");

        const flow = built.marketplace.find((item) => item.name === "savvy-flow");
        expect(flow.inClaude).toBe(false);
        expect(flow.inOpenCode).toBe(false);
        expect(flow.installTarget).toEqual({ kind: "marketplace", dir: marketDir, pluginName: "savvy-flow" });
        expect(flow.permissions.level).toBe(0);
        expect(flow.permissions.labels).toEqual(["No hooks or MCP servers found"]);
        expect(flow.imports).toEqual({ skills: 2, commands: 0, agents: 1, mcpServers: 0, known: true });
        expect(flow.author).toBe("johnnyvizz");
        expect(flow.version).toBe("1.2.0");

        const redgreen = built.marketplace.find((item) => item.name === "redgreen");
        expect(redgreen.permissions.level).toBe(-1);
        expect(redgreen.inOpenCode).toBe(false); // OpenCode's copy came from another marketplace.
        expect(redgreen.installTarget).toEqual({
            kind: "remote",
            url: "https://github.com/hellosverre/redgreen",
            repo: "hellosverre/redgreen",
            path: "",
            ref: "",
            pluginName: "redgreen",
            cacheKey: "marketplace-hellosverre/redgreen",
        });

        expect(built.marketplaces).toEqual([
            { name: "claude-kit", description: "", owner: "johnnyvizz", dir: "~/.claude/plugins/marketplaces/claude-kit", rawDir: marketDir, pluginCount: 2, installedCount: 1 },
            { name: "hellosverre-mods", description: "", owner: "", dir: "~/.claude/plugins/marketplaces/hellosverre-mods", rawDir: "/home/u/.claude/plugins/marketplaces/hellosverre-mods", pluginCount: 1, installedCount: 0 },
        ]);
    });

    test("catalog enrichment fills unknown remote permissions and source links", () => {
        const remoteMarket = helper.parseMarketplaceManifest(
            {
                name: "hellosverre-mods",
                plugins: [{ name: "redgreen", source: { source: "github", repo: "hellosverre/redgreen" } }],
            },
            "/m/hellosverre-mods",
            "hellosverre-mods",
        ).marketplace;
        const base = helper.buildClaudeCatalog({
            installed: [],
            installedDetails: {},
            marketplaces: [remoteMarket],
            directoryDetails: {},
            opencodeInstalled: [],
            home: "/home/u",
        });
        const index = helper.buildCatalogIndex([
            {
                id: "hellosverre/redgreen:.",
                name: "redgreen",
                repo: "hellosverre/redgreen",
                description: "Test results",
                author: "hellosverre",
                url: "https://github.com/hellosverre/redgreen",
                stars: 10,
                createdAt: "2026-01-01T00:00:00Z",
                level: 1,
                levelName: "reads",
                labels: ["reads files", "draws"],
                sees: [],
                draws: ["Pane"],
                validate: "passed",
                marketplace: "redgreen",
            },
        ]);
        const enriched = helper.enrichClaudeCatalog(base, index);
        const item = enriched.marketplace[0];
        expect(item.permissions).toEqual({ level: 1, labels: ["reads files", "draws"], source: "catalog" });
        expect(item.source.url).toBe("https://github.com/hellosverre/redgreen");
        expect(item.catalog.stars).toBe(10);
        expect(item.searchText).toContain("hellosverre/redgreen");
    });
});

describe("community catalogue", () => {
    const raw = {
        generated: "2026-12-29T23:51:32Z",
        claudeVersion: "2.1.358",
        mods: [
            {
                id: "a/one:one",
                kind: "mod",
                name: "one",
                repo: "a/one",
                description: "First mod",
                author: "Alice",
                stars: 5,
                createdAt: "2026-01-01",
                reach: { level: 0, name: "draws", labels: ["draws", "other: $.mods.hello"] },
                sees: ["every prompt"],
                draws: ["Pane"],
                validate: { status: "passed" },
                marketplaces: [{ name: "one-market", path: ".claude-plugin/marketplace.json", status: "passed" }],
            },
            {
                id: "a/one:two",
                kind: "mod",
                name: "two",
                repo: "a/one",
                stars: 1,
                createdAt: "2026-03-01",
                reach: { level: 3, name: "network", labels: ["network"] },
                marketplaces: [{ name: "bad", path: ".claude-plugin/marketplace.json", status: "failed" }],
            },
            {
                id: "b/three:three",
                kind: "mod",
                name: "three",
                repo: "b/three",
                description: "Third mod",
                author: "Bob",
                stars: 5,
                createdAt: "2026-02-01",
                reach: { level: 2, name: "writes or runs", labels: ["runs processes"] },
                draws: ["AbovePrompt"],
                marketplaces: [{ name: "three-market", path: ".claude-plugin/marketplace.json", status: "passed" }],
            },
            { id: "x/old:old", kind: "mod", name: "old", repo: "x/old", archived: true },
            { id: "x/dup:dup", kind: "duplicate", name: "dup", repo: "x/dup" },
            { id: "a/one:one", kind: "mod", name: "one", repo: "a/one" },
        ],
    };

    test("slimCatalog filters kinds, archived and duplicates", () => {
        const slim = helper.slimCatalog(raw);
        expect(slim.generated).toBe("2026-12-29T23:51:32Z");
        expect(slim.mods.map((mod) => mod.name)).toEqual(["one", "two", "three"]);
        expect(slim.mods[0].labels).toEqual(["draws", "also uses $.mods.hello"]);
        expect(slim.mods[0].marketplace).toBe("one-market");
        expect(slim.mods[1].marketplace).toBeNull();
        expect(slim.mods[1].description).toBe("");
        expect(helper.slimCatalog(null)).toEqual({ generated: "", claudeVersion: "", mods: [] });
        expect(helper.sanitizeCachedMods(slim.mods)).toEqual(slim.mods);
        expect(helper.sanitizeCachedMods([{ id: "x" }, null])).toEqual([]);
    });

    test("selectCommunity filters, searches and sorts with round-robin stars", () => {
        const slim = helper.slimCatalog(raw);
        const byStars = helper.selectCommunity(slim.mods, { sort: "stars" });
        // Tie at 5 stars: a/one's best first, then b/three's only, then a/one's second.
        expect(byStars.map((mod) => mod.name)).toEqual(["one", "three", "two"]);
        expect(helper.selectCommunity(slim.mods, { sort: "name" }).map((mod) => mod.name)).toEqual(["one", "three", "two"]);
        expect(helper.selectCommunity(slim.mods, { sort: "new" }).map((mod) => mod.name)).toEqual(["two", "three", "one"]);
        expect(helper.selectCommunity(slim.mods, { filter: "installable" }).map((mod) => mod.name)).toEqual(["one", "three"]);
        expect(helper.selectCommunity(slim.mods, { filter: "safe" }).map((mod) => mod.name)).toEqual(["one"]);
        expect(helper.selectCommunity(slim.mods, { filter: "pane" }).map((mod) => mod.name)).toEqual(["one"]);
        expect(helper.selectCommunity(slim.mods, { filter: "band" }).map((mod) => mod.name)).toEqual(["three"]);
        expect(helper.selectCommunity(slim.mods, { query: "third bob" }).map((mod) => mod.name)).toEqual(["three"]);
        expect(helper.selectCommunity(slim.mods, { query: "draws" }).map((mod) => mod.name)).toEqual(["one"]);
        expect(helper.selectCommunity(slim.mods, { query: "nothing" })).toEqual([]);
    });

    test("pagination clamps the page and reports bounds", () => {
        const items = Array.from({ length: 5 }, (_, index) => ({ name: "n" + index }));
        const page = helper.paginate(items, 99, 2);
        expect(page.page).toBe(2);
        expect(page.pages).toBe(3);
        expect(page.items.map((item) => item.name)).toEqual(["n4"]);
        expect([page.from, page.to, page.total]).toEqual([5, 5, 5]);
        const empty = helper.paginate([], 0, 20);
        expect(empty.pages).toBe(1);
        expect(empty.from).toBe(0);
    });

    test("community items carry permissions, source, badges and install targets", () => {
        const slim = helper.slimCatalog(raw);
        const opencodeInstalled = [
            { key: "one", name: "one", marketplace: "one-market", version: "1.0.0", directory: "/cache", files: [], mcpServers: [] },
        ];
        const one = helper.communityItem(slim.mods[0], opencodeInstalled);
        expect(one.origin).toBe("community");
        expect(one.inOpenCode).toBe(true);
        expect(one.installable).toBe(true);
        expect(one.installTarget).toEqual({
            kind: "community",
            repo: "a/one",
            pluginName: "one",
            marketplaceName: "one-market",
            cacheKey: "marketplace-a/one",
        });
        expect(one.permissions).toEqual({ level: 0, labels: ["draws", "also uses $.mods.hello"], source: "catalog" });
        expect(one.source.url).toBe("https://github.com/a/one");
        expect(one.searchText).toContain("first mod");
        expect(helper.drawPlaces(one.draws)).toEqual(["a side pane"]);
        expect(helper.communityLabels({ level: 0, labels: [] })).toEqual(["Draw only"]);
        expect(helper.communityLabels({ level: 2, labels: [] })).toEqual(["Catalogue lists no details for this mod."]);

        const two = helper.communityItem(slim.mods[1], opencodeInstalled);
        expect(two.installable).toBe(false);
        expect(two.installTarget).toBeNull();
        expect(two.marketplace).toBe("");
        expect(two.inOpenCode).toBe(false);
        expect(helper.communityLevel(9)).toEqual({ badge: "Writes & runs", variant: "warning" });
        expect(helper.communityLevel(3)).toEqual({ badge: "Network", variant: "danger" });
    });
});

describe("OpenCode server plugins and search", () => {
    test("normalizeServerPlugins sanitizes and sorts", () => {
        const plugins = helper.normalizeServerPlugins([
            { id: "z", label: "Zed", source: "builtin", state: "active", outdated: false, features: { server: true, tui: false, rpc: false, gui: true } },
            { id: "a", label: "Alpha", source: "package", version: "1.0.0", state: "failed", error: "boom", outdated: true, target: "alpha@1", features: {} },
            "bad",
        ]);
        expect(plugins.map((plugin) => plugin.label)).toEqual(["Alpha", "Zed"]);
        expect(plugins[0].target).toBe("alpha@1");
        expect(plugins[0].outdated).toBe(true);
        expect(plugins[0].error).toBe("boom");
        expect(plugins[1].features).toEqual({ server: true, tui: false, rpc: false, gui: true });
    });

    test("filterItemsByQuery matches every word across title, description and source", () => {
        const items = [
            { searchText: "savvy progress bar claude-kit" },
            { searchText: "filetree git status" },
        ];
        expect(helper.filterItemsByQuery(items, "progress kit").length).toBe(1);
        expect(helper.filterItemsByQuery(items, "GIT").length).toBe(1);
        expect(helper.filterItemsByQuery(items, "")).toEqual(items);
        // Community records can be filtered directly through their computed search text.
        const mod = { name: "alpha", description: "Spotify status", author: "me", repo: "me/alpha", marketplace: "m", levelName: "reads", labels: [], sees: ["pane"], draws: [] };
        expect(helper.filterItemsByQuery([mod], "spotify")).toEqual([mod]);
    });
});
