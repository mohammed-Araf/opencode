// A small in-process harness for exercising the window half (init.js) without the app: fake
// services, fake stores, fake signals and a recording ui node builder.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

import { D, ROOT, en } from "./helpers.mjs";

function clone(value) {
    if (value === undefined) return undefined;
    return JSON.parse(JSON.stringify(value));
}

export function makeSignal() {
    const listeners = new Set();
    let version = 0;
    return {
        Connect(callback) {
            listeners.add(callback);
            return {
                Connected: true,
                Disconnect() {
                    listeners.delete(callback);
                },
            };
        },
        Once(callback) {
            const connection = this.Connect((...args) => {
                connection.Disconnect();
                callback(...args);
            });
            return connection;
        },
        Wait() {
            return new Promise((resolve) => {
                this.Once(resolve);
            });
        },
        Fire(...args) {
            version++;
            for (const callback of [...listeners]) callback(...args);
        },
        Version() {
            return version;
        },
    };
}

export function makeStoreValue(initial) {
    let value = clone(initial);
    let version = 0;
    const changed = makeSignal();
    return {
        Get() {
            return clone(value);
        },
        Set(next) {
            value = clone(next);
            version++;
            changed.Fire(clone(value));
        },
        Version() {
            return version;
        },
        Changed: changed,
    };
}

function flatChildren(value) {
    if (value == null) return [];
    if (Array.isArray(value)) return value.flatMap(flatChildren);
    return [value];
}

function makeUi() {
    const builder = (type) => (...args) => {
        if (type === "text" || type === "shimmer") {
            const content = args[0];
            const props = args[1] && typeof args[1] === "object" ? args[1] : {};
            return { type, content, props, children: [] };
        }
        if (type === "icon") {
            const name = args[0];
            const props = args[1] && typeof args[1] === "object" ? args[1] : {};
            return { type, name, props, children: [] };
        }
        const props = args[0] && typeof args[0] === "object" ? args[0] : {};
        return { type, props, children: flatChildren(args[1]) };
    };
    return {
        text: builder("text"),
        row: builder("row"),
        col: builder("col"),
        box: builder("box"),
        button: builder("button"),
        iconButton: builder("iconButton"),
        badge: builder("badge"),
        progressBar: builder("progressBar"),
        switch: builder("switch"),
        icon: builder("icon"),
        shimmer: builder("shimmer"),
        spacer: builder("spacer"),
        divider: builder("divider"),
    };
}

export function textOf(node, out = []) {
    if (node == null) return out;
    if (Array.isArray(node)) {
        for (const child of node) textOf(child, out);
        return out;
    }
    if (typeof node !== "object") return out;
    if (node.type === "text") out.push(String(node.content));
    if ((node.type === "button" || node.type === "badge") && typeof node.props.text === "string") {
        out.push(node.props.text);
    }
    for (const child of node.children || []) textOf(child, out);
    return out;
}

export function findAll(node, predicate, out = []) {
    if (node == null) return out;
    if (Array.isArray(node)) {
        for (const child of node) findAll(child, predicate, out);
        return out;
    }
    if (typeof node !== "object") return out;
    if (predicate(node)) out.push(node);
    for (const child of node.children || []) findAll(child, predicate, out);
    return out;
}

export function makeView() {
    return {
        dark: false,
        reducedMotion: false,
        Memo(key, version, build) {
            return build();
        },
        Handler(callback) {
            return callback;
        },
    };
}

export function createHarness(options = {}) {
    const now = { value: 10000 };
    const state = {
        sessions: [],
        routedId: null,
        models: new Map(),
        panels: new Map(),
        layoutCalls: [],
        clock: now,
        missingKeys: [],
    };

    const signals = {
        sessionsChanged: makeSignal(),
        routedChanged: makeSignal(),
        modelsChanged: makeSignal(),
        disposing: makeSignal(),
        localeChanged: makeSignal(),
        servers: new Map(),
    };

    const stores = {};
    function storeValue(name, initial) {
        if (!stores[name]) stores[name] = makeStoreValue(initial);
        return stores[name];
    }

    function translate(key, args) {
        const base = en[key];
        if (typeof base !== "string") {
            state.missingKeys.push(key);
            return key;
        }
        if (!args || typeof args !== "object") return base;
        return base.replace(/\{\{([^{}]+)\}\}/g, (whole, name) =>
            Object.prototype.hasOwnProperty.call(args, name) ? String(args[name]) : ""
        );
    }

    const Services = {
        I18n: {
            T: translate,
            Has: (key) => typeof en[key] === "string",
            Locale: () => ({ id: "en" }),
            Direction: () => "ltr",
            Changed: signals.localeChanged,
        },
        Sessions: {
            Get(id) {
                if (typeof id !== "string") return null;
                return state.sessions.find((s) => s.id === id) || null;
            },
            List() {
                return state.sessions.slice();
            },
            Routed() {
                return state.routedId ? state.sessions.find((s) => s.id === state.routedId) || null : null;
            },
            Changed: signals.sessionsChanged,
            RoutedChanged: signals.routedChanged,
        },
        Server: {
            OnEvent(prefix, opts) {
                const signal = makeSignal();
                const list = signals.servers.get(prefix) || [];
                list.push({ signal, server: opts && opts.server });
                signals.servers.set(prefix, list);
                return signal;
            },
        },
        Store: {
            Value(name, initial) {
                return storeValue(name, initial);
            },
            Memory(name, initial) {
                return storeValue(name, initial);
            },
        },
        Models: {
            Get(providerId, modelId) {
                return state.models.get(`${providerId}/${modelId}`) || {};
            },
            Changed: signals.modelsChanged,
        },
        Layout: {
            OpenPanel(panelId, opts) {
                const sid = (opts && opts.sessionId) || state.routedId || "";
                state.panels.set(`${panelId}:${sid}`, "visible");
                state.layoutCalls.push(["open", panelId, sid]);
            },
            TogglePanel(panelId, opts) {
                const sid = (opts && opts.sessionId) || state.routedId || "";
                const key = `${panelId}:${sid}`;
                const next = state.panels.get(key) === "visible" ? "closed" : "visible";
                state.panels.set(key, next);
                state.layoutCalls.push(["toggle", panelId, sid]);
            },
            ClosePanel(panelId, opts) {
                const sid = (opts && opts.sessionId) || state.routedId || "";
                state.panels.set(`${panelId}:${sid}`, "closed");
                state.layoutCalls.push(["close", panelId, sid]);
            },
            PanelState(panelId, sid) {
                const id = sid || state.routedId || "";
                return state.panels.get(`${panelId}:${id}`) || "closed";
            },
        },
        System: {
            Now: () => now.value,
        },
    };

    const contributions = { slots: [], panels: [], commands: [], settings: [], mcpTools: [] };
    function contribution(kind) {
        return (spec) => {
            contributions[kind].push(spec);
            return { Withdraw() {}, Refresh() {} };
        };
    }

    const ctx = {
        id: "savvy-progress",
        half: "window",
        contract: "1.23",
        options: options.pluginOptions || {},
        CreateSignal: makeSignal,
        GetService(name) {
            if (!Object.prototype.hasOwnProperty.call(Services, name)) {
                throw new Error(`harness: unknown service ${name}`);
            }
            return Services[name];
        },
        AddSlot: contribution("slots"),
        AddPanel: contribution("panels"),
        AddCommand: contribution("commands"),
        AddSetting: contribution("settings"),
        AddMcpTool: contribution("mcpTools"),
        Disposing: signals.disposing,
    };

    const spawned = [];
    const cancelled = [];
    let nextTaskId = 1;
    const fakeTask = {
        spawn(callback) {
            const handle = { id: nextTaskId++, callback };
            spawned.push(handle);
            return handle;
        },
        defer(callback) {
            return this.spawn(callback);
        },
        delay(seconds, callback) {
            return this.spawn(callback);
        },
        wait() {
            return new Promise(() => {});
        },
        cancel(handle) {
            cancelled.push(handle);
        },
    };

    const ui = makeUi();
    const initSrc = readFileSync(join(ROOT, "init.js"), "utf8");
    const module = { exports: {} };
    const factory = vm.runInThisContext(`(function (module, exports, require, task) {\n${initSrc}\n})`, {
        filename: join(ROOT, "init.js"),
    });
    const fakeRequire = (name) => {
        if (name === "@opencode/plugin") {
            return {
                defineWindow(setup) {
                    return { setup };
                },
            };
        }
        if (name === "@opencode/ui") return ui;
        if (name === "./derive.js") return D;
        throw new Error(`harness: unexpected require ${name}`);
    };
    factory(module, module.exports, fakeRequire, fakeTask);
    if (!module.exports || typeof module.exports.setup !== "function") {
        throw new Error("harness: init.js did not export plugin.defineWindow(setup)");
    }
    module.exports.setup(ctx);

    const view = makeView();

    const harness = {
        state,
        signals,
        stores,
        services: Services,
        contributions,
        ctx,
        tasks: { spawned, cancelled },
        view,
        get slotBar() {
            return contributions.slots.find((s) => s.at === "composer.before");
        },
        get slotSidebar() {
            return contributions.slots.find((s) => s.at === "sidebar.footer");
        },
        get panel() {
            return contributions.panels.find((p) => p.id === "agents");
        },
        get command() {
            return contributions.commands.find((c) => c.id === "agents-info");
        },
        tool(name) {
            const tool = contributions.mcpTools.find((t) => t.name === name);
            if (!tool) throw new Error(`harness: no MCP tool ${name}`);
            return tool;
        },
        emit(type, data) {
            for (const [prefix, list] of signals.servers) {
                if (!type.startsWith(prefix)) continue;
                for (const entry of list) entry.signal.Fire({ type, data, serverId: "local" });
            }
        },
        addSession(session, opts = {}) {
            const existing = state.sessions.findIndex((s) => s.id === session.id);
            if (existing >= 0) state.sessions[existing] = session;
            else state.sessions.push(session);
            if (opts.silent !== true) signals.sessionsChanged.Fire(session);
        },
        route(sid) {
            state.routedId = sid;
            signals.routedChanged.Fire(harness.services.Sessions.Routed());
        },
        setNow(ms) {
            now.value = ms;
        },
        renderBar(sid) {
            const slot = harness.slotBar;
            if (!slot) throw new Error("harness: no composer.before slot");
            return slot.render(view, { sessionId: sid, directory: "/repo", draft: false });
        },
        renderSidebar() {
            return harness.slotSidebar.render(view, {});
        },
        renderPanel(sid) {
            return harness.panel.render(view, {
                sessionId: sid,
                directory: "/repo",
                active: true,
                placement: "side",
                width: 380,
                height: 700,
            });
        },
        parseText(node) {
            return textOf(node).join("\n");
        },
        find(node, predicate) {
            return findAll(node, predicate);
        },
    };
    return harness;
}
