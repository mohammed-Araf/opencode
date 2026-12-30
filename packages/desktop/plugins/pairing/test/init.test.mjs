import { expect, mock, test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

mock.module("@opencode/plugin", () => ({
    defineApp: (factory) => factory,
    defineWindow: (factory) => factory,
}));

const pairingPlugin = require("../init.js");

function makeContext() {
    const settingsPages = [];
    const dialogs = [];
    const commands = [];
    const contractsUsed = [];
    const storeValues = [];
    const openedSettings = [];
    const connected = [];
    const editors = [];

    const signal = () => {
        let version = 0;
        return {
            Version: () => (version += 1),
            Fire: () => {},
        };
    };
    const live = {
        State: () => "pending",
        Generation: () => 0,
        Get: () => null,
        Changed: { Connect: (callback) => connected.push(["live", callback]) },
    };
    const addressStore = {
        Get: () => ({ url: null }),
        Set: () => {},
    };
    const services = {
        I18n: { T: (key) => key },
        Dialog: { Open: () => {}, IsOpen: () => false, Close: () => {} },
        Layout: { OpenSettings: (id) => openedSettings.push(id) },
        Server: { RequestAsync: async () => ({ ok: true }), Connected: { Connect: () => ({ Disconnect() {} }) } },
        Servers: {
            Health: () => ({ healthy: true, checking: false }),
            Endpoint: () => ({ url: "http://127.0.0.1:4096" }),
            Current: () => "local",
            Changed: { Connect: () => ({ Disconnect() {} }) },
        },
        System: { Now: () => 0, CopyText: () => {} },
        Store: {
            Value: (name, initial) => {
                storeValues.push([name, initial]);
                return addressStore;
            },
        },
        Qr: { Encode: () => ({ icon: "qr" }) },
        Contracts: {
            Use: (name) => {
                contractsUsed.push(name);
                return live;
            },
        },
    };

    const ctx = {
        GetService: (name) => services[name],
        CreateSignal: signal,
        CreateEditor: (initial) => {
            const editor = {
                initial,
                Changed: { Connect: (callback) => connected.push(["editor", callback]) },
                Version: () => 0,
            };
            editors.push(editor);
            return editor;
        },
        AddSettingsPage: (spec) => settingsPages.push(spec),
        AddDialog: (spec) => dialogs.push(spec),
        AddCommand: (spec) => commands.push(spec),
        Disposing: { Connect: (callback) => connected.push(["disposing", callback]) },
    };
    pairingPlugin(ctx);
    return { settingsPages, dialogs, commands, contractsUsed, storeValues, openedSettings, connected, editors };
}

test("the window plugin registers Pairing settings, the Pair a device dialog, and only the pairing contract", () => {
    const app = makeContext();
    expect(app.contractsUsed).toEqual(["pairing"]);
    expect(app.storeValues).toEqual([["address", { url: null }]]);
    expect(app.editors).toHaveLength(1);
    expect(app.connected.map(([name]) => name).sort()).toEqual(["disposing", "editor", "live"]);

    expect(app.settingsPages).toHaveLength(1);
    const page = app.settingsPages[0];
    expect(page).toMatchObject({
        id: "pairing",
        icon: "pair",
        title: "title",
        description: "description",
    });
    expect(page.entries.map((entry) => entry.id)).toEqual([
        "pairing",
        "settings-remote-access",
        "settings-keep-screen-active",
    ]);
    expect(page.entries[0].keywords).toContain("qr");
    expect(page.entries[1].keywords).toContain("tunnel");
    expect(page.entries[2].keywords).toContain("display sleep");
    expect(typeof page.render).toBe("function");

    expect(app.dialogs).toHaveLength(1);
    expect(app.dialogs[0]).toMatchObject({
        id: "pair",
        title: "pair.title",
        size: "normal",
    });
    expect(typeof app.dialogs[0].render).toBe("function");
    expect(typeof app.dialogs[0].onDismiss).toBe("function");
    // Dismissing before the dialog's controller exists is safe.
    expect(() => app.dialogs[0].onDismiss()).not.toThrow();

    expect(app.commands).toHaveLength(1);
    expect(app.commands[0]).toMatchObject({
        id: "open",
        title: "command.title",
        group: "command.category.server",
        slash: { name: "pair" },
    });
    app.commands[0].run();
    expect(app.openedSettings).toEqual(["pairing"]);
});
