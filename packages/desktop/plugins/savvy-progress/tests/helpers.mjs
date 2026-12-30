// Shared fixtures and loaders for the Savvy Progress helper tests.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// The repository root's package.json says "type": "module", while built-in plugins are
// CommonJS (the plugin host loads them as CJS). Evaluate derive.js as a CJS module.
function loadCommonJs(rel) {
    const file = join(ROOT, rel);
    const src = readFileSync(file, "utf8");
    const module = { exports: {} };
    const fn = vm.runInThisContext(`(function (module, exports, require) {\n${src}\n})`, {
        filename: file,
    });
    fn(module, module.exports, () => {
        throw new Error(`unexpected require in ${rel}`);
    });
    return module.exports;
}

export const D = loadCommonJs("derive.js");
export const en = JSON.parse(readFileSync(join(ROOT, "locales", "en.json"), "utf8"));

export const TR = {
    title: "Progress",
    done: "Done",
    plan: "Plan",
    design: "Design",
    tasks: "Tasks",
    review: "Review",
    busy: "running",
    agents: "Agents",
};

export function parentSession(overrides = {}) {
    return {
        id: "ses_parent",
        serverId: "local",
        directory: "/repo",
        title: "Parent session",
        busy: true,
        version: 1,
        cost: 0,
        ...overrides,
    };
}

export function childSession(id, overrides = {}) {
    return {
        id,
        serverId: "local",
        directory: "/repo",
        title: `Child ${id}`,
        parentId: "ses_parent",
        agent: "general",
        busy: false,
        version: 1,
        cost: 0,
        created: 1000,
        updated: 2000,
        ...overrides,
    };
}

export function usage(input, output, reasoning, cacheRead, cacheWrite) {
    return { input, output, reasoning, cacheRead, cacheWrite };
}

export function readPluginSource(name) {
    return readFileSync(join(ROOT, name), "utf8");
}
