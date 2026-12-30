import { expect, mock, test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// The dialog draws only through `@opencode/ui`; record the nodes so tests can press buttons and inspect the QR.
mock.module("@opencode/ui", () => ({
    col: (props, children) => ({ node: "col", props, children }),
    row: (props, children) => ({ node: "row", props, children }),
    box: (props, children) => ({ node: "box", props, children }),
    button: (props) => ({ node: "button", props, children: [] }),
    text: (text, props) => ({ node: "text", text, props, children: [] }),
    icon: (name, props) => ({ node: "icon", name, props, children: [] }),
    field: (props) => ({ node: "field", props, children: [] }),
    spacer: (props) => ({ node: "spacer", props, children: [] }),
    hex: (value) => value,
}));

const machine = require("../machine.js");
const dialog = require("../dialog.js");
const copy = require("../copy.js");

function walk(node, fn) {
    if (!node || typeof node !== "object") return;
    fn(node);
    for (const child of node.children ?? []) walk(child, fn);
}

function findAll(tree, predicate) {
    const out = [];
    walk(tree, (node) => {
        if (predicate(node)) out.push(node);
    });
    return out;
}

function find(tree, predicate) {
    return findAll(tree, predicate)[0] ?? null;
}

function readyState({ address, code = "CODE123", expiresIn = 300, loadedAt = 1000, pid = 9 } = {}) {
    const s = machine.create(true, null);
    let out = machine.step(s, { type: "main.changed", active: true });
    const remoteRead = out.find((e) => e.type === "read-remote");
    const screenRead = out.find((e) => e.type === "read-screen");
    machine.step(s, { type: "read.done", attempt: remoteRead.attempt, enabled: true });
    machine.step(s, { type: "screen.read.done", attempt: screenRead.attempt, enabled: false });
    out = machine.step(s, { type: "dialog.opened" });
    const poll = out.find((e) => e.type === "poll-tunnel");
    out = machine.step(s, { type: "tunnel.found", attempt: poll.attempt, tunnel: address, pid });
    const fetch = out.find((e) => e.type === "fetch-code");
    machine.step(s, { type: "code.loaded", attempt: fetch.attempt, code, expiresIn, now: loadedAt, pid });
    return s;
}

function createEditor(initial = "") {
    let text = initial;
    return {
        Text: () => text,
        SetText: (value) => {
            text = value;
        },
        Focus: () => {},
        Version: () => 0,
    };
}

function setup(state, { now = 1000, copyView = () => ({ label: "copyLink", icon: "copy", disabled: false, error: false }) } = {}) {
    const encoded = [];
    const translations = [];
    const dispatched = [];
    const copyDispatched = [];
    const closed = [];
    const fired = [];
    const editor = createEditor();
    const ctrl = {
        I18n: {
            T: (key, params) => {
                translations.push([key, params]);
                return key;
            },
        },
        Dialog: {
            Close: () => closed.push(true),
        },
        System: { Now: () => now },
        Qr: {
            Encode: (text) => {
                encoded.push(text);
                return { icon: "qr-icon" };
            },
        },
        rev: { Fire: () => fired.push(true) },
        addressEditor: editor,
        ui: { editing: false, invalid: false, lastKind: "" },
        getState: () => state,
        getMachine: () => machine,
        copyView,
        closeIfDismissed: () => false,
        markDialogSeenOpen: () => {},
        dispatch: (event) => dispatched.push(event),
        dispatchCopy: (event) => copyDispatched.push(event),
    };
    return { ctrl, encoded, translations, dispatched, copyDispatched, closed, fired, editor };
}

test("a ready dialog encodes the QR payload from the code and chosen address", () => {
    const state = readyState({ address: "https://relay.example.com", code: "AbC_123-xyz", loadedAt: 1000 });
    const { ctrl, encoded, translations, dispatched, copyDispatched } = setup(state, { now: 1000 + 61_000 });

    const tree = dialog.render({}, ctrl);
    expect(encoded).toEqual([JSON.stringify({ code: "AbC_123-xyz", urls: ["https://relay.example.com"] })]);

    const icon = find(tree, (node) => node.node === "icon" && node.name === "qr-icon");
    expect(icon).toBeTruthy();
    expect(icon.props).toEqual({ size: 320, color: "#000000" });
    const frame = find(tree, (node) => node.props?.key === "pairing-qr-frame");
    expect(frame.props).toMatchObject({ fill: "bg-base", role: "img" });
    expect(find(frame, (node) => node.node === "box").props).toMatchObject({ w: 320, h: 320, fill: "#ffffff" });

    expect(translations).toContainEqual(["expires", { time: "3:59" }]);

    const copyButton = find(tree, (node) => node.props?.key === "pairing-copy-link");
    expect(copyButton.props).toMatchObject({ text: "copyLink", icon: "copy", disabled: false });
    copyButton.props.onPress();
    expect(copyDispatched).toEqual([{ type: "copy.requested", url: state.dialog.url }]);

    const refreshButton = find(tree, (node) => node.props?.key === "pairing-refresh");
    expect(refreshButton.props.disabled).toBe(false);
    refreshButton.props.onPress();
    expect(copyDispatched).toEqual([
        { type: "copy.requested", url: state.dialog.url },
        { type: "reset" },
    ]);
    expect(dispatched).toEqual([{ type: "code.refresh" }]);

    // While a refresh is in flight the refresh button is disabled and the link stays shown.
    state.dialog.refreshing = 99;
    const refreshing = dialog.render({}, ctrl);
    expect(find(refreshing, (node) => node.props?.key === "pairing-refresh").props.disabled).toBe(true);
    expect(encoded).toHaveLength(2);
});

test("the address editor accepts only clean HTTPS origins and normalises them", () => {
    const state = readyState({ address: "https://relay.example.com" });
    const { ctrl, dispatched, editor } = setup(state);

    function openEditor() {
        ctrl.ui.editing = false;
        const tree = dialog.render({}, ctrl);
        const edit = find(tree, (node) => node.props?.key === "pairing-edit-address");
        expect(edit).toBeTruthy();
        edit.props.onPress();
        expect(ctrl.ui.editing).toBe(true);
        const editing = dialog.render({}, ctrl);
        const save = find(editing, (node) => node.props?.key === "pairing-address-save");
        expect(save).toBeTruthy();
        return { editing, save };
    }

    for (const invalid of [
        "http://relay.example.com",
        "https://user:pass@relay.example.com",
        "https://relay.example.com/path?x=1",
        "https://relay.example.com/#frag",
        "https://relay.example.com:70000",
        "https://relay.example.com:0",
        "https://relay.example.com:",
        "https://.relay.example.com",
        "https://relay..example.com",
        "https://relay.example.com/white space",
        "ftp://relay.example.com",
        "relay.example.com",
    ]) {
        const before = dispatched.length;
        const { editing, save } = openEditor();
        editor.SetText(invalid);
        save.props.onPress();
        expect(ctrl.ui.invalid, invalid).toBe(true);
        expect(dispatched.length, invalid).toBe(before);
        expect(find(editing, (node) => node.props?.key === "pairing-address-input")).toBeTruthy();
        const withError = dialog.render({}, ctrl);
        expect(find(withError, (node) => node.props?.key === "pairing-address-error")).toBeTruthy();
    }

    for (const [input, expected] of [
        ["https://relay.opentunnel.xyz", "https://relay.opentunnel.xyz"],
        ["  https://Example.COM:443/  ", "https://example.com"],
        ["https://Example.com:8443///", "https://example.com:8443"],
        ["https://relay.example.com/prefix///", "https://relay.example.com/prefix"],
        ["https://[::1]:443", "https://[::1]"],
        ["https://[::1]:8443/prefix", "https://[::1]:8443/prefix"],
    ]) {
        const { save } = openEditor();
        editor.SetText(input);
        save.props.onPress();
        expect(dispatched.at(-1), input).toEqual({ type: "address.saved", address: expected });
        expect(ctrl.ui.editing).toBe(false);
        expect(ctrl.ui.invalid).toBe(false);
    }

    const { save } = openEditor();
    editor.SetText("   ");
    save.props.onPress();
    expect(dispatched.at(-1)).toEqual({ type: "address.saved", address: null });

    // Closing from the header closes the host dialog and resets the copy state.
    const { ctrl: closeCtrl, closed, copyDispatched: resets, dispatched: events } = setup(state);
    const closeTree = dialog.render({}, closeCtrl);
    const close = find(closeTree, (node) => node.props?.key === "pairing-dialog-close");
    close.props.onPress();
    expect(closed).toEqual([true]);
    expect(resets).toEqual([{ type: "reset" }]);
    expect(events.at(-1)).toEqual({ type: "dialog.closed" });
});

test("failed setup offers an address and Try again; code errors keep only Refresh", () => {
    const failedState = machine.create(true, null);
    let out = machine.step(failedState, { type: "main.changed", active: true });
    machine.step(failedState, {
        type: "read.done",
        attempt: out.find((e) => e.type === "read-remote").attempt,
        enabled: false,
    });
    machine.step(failedState, {
        type: "screen.read.done",
        attempt: out.find((e) => e.type === "read-screen").attempt,
        enabled: false,
    });
    out = machine.step(failedState, { type: "dialog.opened" });
    const setRemote = out.find((e) => e.type === "set-remote");
    machine.step(failedState, { type: "change.done", attempt: setRemote.attempt, ok: false });
    expect(failedState.dialog.status).toBe("failed");

    const failed = setup(failedState);
    const failedTree = dialog.render({}, failed.ctrl);
    expect(failed.encoded).toEqual([]);
    expect(find(failedTree, (node) => node.props?.key === "pairing-use-address")).toBeTruthy();
    const retry = find(failedTree, (node) => node.props?.key === "pairing-retry");
    retry.props.onPress();
    expect(failed.dispatched).toEqual([{ type: "retry" }]);

    const errorState = readyState({ address: "https://relay.example.com" });
    errorState.dialog = { status: "code-error", address: "https://relay.example.com" };
    const errored = setup(errorState);
    const errorTree = dialog.render({}, errored.ctrl);
    expect(errored.encoded).toEqual([]);
    expect(find(errorTree, (node) => node.props?.key === "pairing-copy-link")).toBeNull();
    expect(find(errorTree, (node) => node.props?.key === "pairing-qr-frame")).toBeNull();
    const refresh = find(errorTree, (node) => node.props?.key === "pairing-refresh");
    expect(refresh.props.disabled).toBe(false);
    refresh.props.onPress();
    expect(errored.dispatched).toEqual([{ type: "code.refresh" }]);

    const unavailableState = readyState({ address: "https://relay.example.com" });
    unavailableState.dialog = { status: "unavailable" };
    const unavailable = setup(unavailableState);
    const unavailableTree = dialog.render({}, unavailable.ctrl);
    expect(unavailable.encoded).toEqual([]);
    expect(find(unavailableTree, (node) => node.node === "text" && node.text === "pair.unavailable")).toBeTruthy();
    expect(find(unavailableTree, (node) => node.props?.key === "pairing-refresh")).toBeNull();
});

test("copy state for the shown link drives the link button", () => {
    const state = readyState({ address: "https://relay.example.com", code: "code" });
    const url = state.dialog.url;
    const [copied] = copy.transition(copy.create(), { type: "copy.requested", url });
    const [done] = copy.transition(copied, { type: "copy.succeeded", attempt: 1 });
    const { ctrl } = setup(state, { copyView: (shown) => copy.view(done, shown) });

    const tree = dialog.render({}, ctrl);
    expect(find(tree, (node) => node.props?.key === "pairing-copy-link").props).toMatchObject({
        text: "common.copied",
        icon: "check",
        disabled: false,
    });
    state.dialog.url = "https://relay.example.com/auth/connect/new-code";
    const refreshed = dialog.render({}, ctrl);
    expect(find(refreshed, (node) => node.props?.key === "pairing-copy-link").props).toMatchObject({
        text: "copyLink",
        icon: "copy",
        disabled: false,
    });
});
