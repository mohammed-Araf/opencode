import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const dataMod = require("./data.js");
const helper = require("./helper.js");

function memoryApp() {
    const files = {};
    return {
        files,
        PluginDataDir: () => "/tmp/store-test",
        TempDir: () => "/tmp/store-test-tmp",
        ReadDataFileAsync: async (rel) => (Object.prototype.hasOwnProperty.call(files, rel) ? files[rel] : null),
        WriteDataFileAsync: async (rel, content) => {
            files[rel] = String(content);
            return { ok: true };
        },
        CliCommand: () => null,
    };
}

describe("Store data helpers", () => {
    test("taskFor and previewTask describe every install target", () => {
        const data = dataMod.create({});
        const cli = { display: "bun run --cwd packages/cli src/index.ts" };
        expect(data.taskFor({ name: "x" })).toBeNull();
        expect(data.previewTask(null, cli)).toBe("");

        const dirTask = data.taskFor({ name: "local-plugin", installTarget: { kind: "directory", dir: "/tmp/My Plugin" } });
        expect(data.previewTask(dirTask, cli)).toBe(
            "bun run --cwd packages/cli src/index.ts claude-plugin install '/tmp/My Plugin'",
        );
        const marketTask = data.taskFor({
            name: "savvy-progress",
            installTarget: { kind: "marketplace", dir: "/home/u/.claude/plugins/marketplaces/claude-kit", pluginName: "savvy-progress" },
        });
        expect(data.previewTask(marketTask, cli)).toBe(
            "bun run --cwd packages/cli src/index.ts claude-plugin install /home/u/.claude/plugins/marketplaces/claude-kit savvy-progress",
        );
        const communityTask = data.taskFor({
            name: "mod-store",
            installTarget: { kind: "community", repo: "hellosverre/mod-store", pluginName: "mod-store", marketplaceName: "mod-store" },
        });
        expect(data.previewTask(communityTask, cli)).toContain("git clone --depth 1 https://github.com/hellosverre/mod-store.git");
        expect(data.previewTask(communityTask, cli)).toContain("claude-plugin install <checkout> mod-store");
        const remoteTask = data.taskFor({
            name: "redgreen",
            installTarget: {
                kind: "remote",
                url: "https://github.com/hellosverre/redgreen",
                repo: "hellosverre/redgreen",
                path: "plugin",
                pluginName: "redgreen",
            },
        });
        expect(data.previewTask(remoteTask, cli)).toContain("git clone --depth 1 https://github.com/hellosverre/redgreen");
        expect(data.previewTask(remoteTask, cli)).toContain("claude-plugin install <checkout>/plugin");
        expect(data.previewUninstall({ name: "demo-plugin" }, cli)).toBe(
            "bun run --cwd packages/cli src/index.ts claude-plugin uninstall demo-plugin",
        );
        // Without a resolved CLI, previews fall back to `opencode`.
        expect(data.previewUninstall({ name: "a b" }, null)).toBe("opencode claude-plugin uninstall 'a b'");
    });

    test("installTask rejects items without a target", async () => {
        const data = dataMod.create({});
        expect(await data.installTask(null, null)).toMatchObject({ ok: false });
        expect(await data.installTask({ name: "x", installTarget: null }, null)).toMatchObject({ ok: false });
        expect(await data.uninstallEntry(null, null)).toMatchObject({ ok: false });
    });

    test("catalogue cache round-trips slim mods and ignores corrupt files", async () => {
        const app = memoryApp();
        const data = dataMod.create({ App: app });
        const slim = helper.slimCatalog({
            generated: "2026-12-29T23:51:32Z",
            mods: [
                {
                    id: "a/one:one",
                    kind: "mod",
                    name: "one",
                    repo: "a/one",
                    description: "First",
                    stars: 3,
                    reach: { level: 1, name: "reads", labels: ["reads files"] },
                    marketplaces: [{ name: "one", path: ".claude-plugin/marketplace.json", status: "passed" }],
                },
            ],
        });
        expect(await data.readCatalogCache()).toBeNull();
        expect(await data.writeCatalogCache({ at: 1234, generated: slim.generated, mods: slim.mods })).toBe(true);
        const cached = await data.readCatalogCache();
        expect(cached.at).toBe(1234);
        expect(cached.generated).toBe("2026-12-29T23:51:32Z");
        expect(cached.mods).toEqual(slim.mods);
        expect(data.catalogMaxAgeMs).toBe(6 * 60 * 60 * 1000);

        app.files["community-catalog.json"] = "{not json";
        expect(await data.readCatalogCache()).toBeNull();
        app.files["community-catalog.json"] = JSON.stringify({ at: 1, mods: [] });
        expect(await data.readCatalogCache()).toBeNull();
        app.files["community-catalog.json"] = JSON.stringify({ at: 2, mods: [{ id: "x" }, { id: "ok", name: "ok", repo: "r/ok" }] });
        const partial = await data.readCatalogCache();
        expect(partial.mods.map((mod) => mod.name)).toEqual(["ok"]);
    });

    test("fetchCatalog slims a 200 response and reports HTTP errors", async () => {
        const payload = {
            generated: "2026-12-29T00:00:00Z",
            mods: [
                { id: "m/one:one", kind: "mod", name: "one", repo: "m/one", reach: { level: 2, labels: ["runs processes"] } },
                { id: "m/old:old", kind: "mod", name: "old", repo: "m/old", archived: true },
            ],
        };
        let requests = [];
        const http = {
            FetchAsync: async (request) => {
                requests.push(request);
                return { ok: true, status: 200, headers: {}, text: JSON.stringify(payload) };
            },
        };
        const data = dataMod.create({ Http: http });
        const slim = await data.fetchCatalog();
        expect(slim.mods.map((mod) => mod.name)).toEqual(["one"]);
        expect(requests[0].url).toBe(dataMod.CATALOG_URL);
        expect(requests[0].headers.Range).toBe("bytes=0-" + (dataMod.CHUNK_BYTES - 1));
        expect(dataMod.CHUNK_BYTES).toBeLessThan(16 * 1024 * 1024);

        const failing = dataMod.create({
            Http: { FetchAsync: async () => ({ ok: false, status: 503, headers: {}, text: "", error: "HTTP 503" }) },
        });
        await expect(failing.fetchCatalog()).rejects.toThrow(/503/);
        const garbage = dataMod.create({
            Http: { FetchAsync: async () => ({ ok: true, status: 200, headers: {}, text: "not json" }) },
        });
        await expect(garbage.fetchCatalog()).rejects.toThrow(/valid JSON/);
        const empty = dataMod.create({
            Http: { FetchAsync: async () => ({ ok: true, status: 200, headers: {}, text: JSON.stringify({ mods: [] }) }) },
        });
        await expect(empty.fetchCatalog()).rejects.toThrow(/no mods/);
    });

    test("local load reports unreadable manifests and still lists the rest", async () => {
        // A missing Process service should be reported as a local load error, not throw.
        const data = dataMod.create({});
        const loaded = await data.loadLocal();
        expect(loaded.errors.length).toBeGreaterThan(0);
        expect(loaded.base.installed).toEqual([]);
        expect(loaded.base.marketplace).toEqual([]);
    });
});
