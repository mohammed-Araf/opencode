import { expect, test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const controller = require("../controller.js");
const machine = require("../machine.js");

function installTask() {
    let nextId = 0;
    const delays = new Map();
    const errors = [];
    const task = {
        delay(seconds, fn) {
            const handle = { id: ++nextId, fn, seconds, cancelled: false };
            delays.set(handle.id, handle);
            return handle;
        },
        cancel(handle) {
            if (handle && typeof handle === "object" && handle.id != null) {
                handle.cancelled = true;
                delays.delete(handle.id);
            }
        },
        spawn(fn) {
            Promise.resolve()
                .then(fn)
                .catch((error) => errors.push(error));
            return { id: ++nextId, spawned: true };
        },
        // The dialog's countdown ticker waits here between ticks; tests drive time events directly.
        wait() {
            return new Promise(() => {});
        },
    };
    globalThis.task = task;
    return {
        errors,
        delays: () => [...delays.values()].map((handle) => ({ seconds: handle.seconds, cancelled: handle.cancelled })),
    };
}

async function flush(rounds = 10) {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
}

function makeContract(overrides = {}) {
    let nextCall = 0;
    const requests = [];
    const api = {
        screenActive: false,
        remote: true,
        restarting: false,
        enabling: false,
        restartEpoch: 1,
        results: {},
        requests,
        request(kind, payload) {
            const call = ++nextCall;
            requests.push({ call, kind, payload });
            return call;
        },
        ...overrides,
    };
    return api;
}

function makeWorld(options = {}) {
    const scheduler = installTask();
    const api = makeContract(options.contract);
    const serverCalls = [];
    const copied = [];
    const serverOpenDialogs = [];
    const addressSets = [];
    const fired = [];
    const connections = [];
    const world = {
        scheduler,
        api,
        serverCalls,
        copied,
        serverOpenDialogs,
        addressSets,
        fired,
        connections,
        dialogOpen: false,
        info: {
            urls: [...(options.urls ?? ["http://127.0.0.1:4096", "https://relay.example.com"])],
            pid: options.pid ?? 4242,
        },
        code: options.pairCode ?? "PAIR_CODE-123",
        address: { url: options.savedAddress ?? null },
        now: options.now ?? 1000,
    };
    world.Server = {
        RequestAsync: async (method, path, _extra, requestOptions) => {
            serverCalls.push({ method, path, options: requestOptions ?? null });
            if (method === "GET" && path === "local:/api/info") {
                if (options.noServer) return { ok: false, error: "This app has no local server", status: 0 };
                return { ok: true, status: 200, json: { data: { urls: [...world.info.urls], pid: world.info.pid } } };
            }
            if (method === "POST" && path === "local:/api/pair") {
                if (options.pairStatus) return { ok: false, status: options.pairStatus, json: { error: "failed" } };
                return { ok: true, status: 200, json: { data: { code: world.code, expires_in: 300 } } };
            }
            throw new Error(`unexpected request ${method} ${path}`);
        },
        Connected: {
            Connect: (callback) => {
                connections.push(callback);
                return { Disconnect() {} };
            },
        },
    };
    world.ctrl = controller.create({
        I18n: { T: (key) => key },
        Dialog: {
            Open: (id) => {
                world.serverOpenDialogs.push(id);
                world.dialogOpen = true;
            },
            IsOpen: (id) => world.dialogOpen && id === "pair",
            Close: () => {
                world.dialogOpen = false;
            },
        },
        Server: world.Server,
        Servers: {
            Health: () => ({ healthy: true, checking: false }),
            Endpoint: () => ({ url: "http://127.0.0.1:4096" }),
            Current: () => "local",
            Changed: { Connect: () => ({ Disconnect() {} }) },
        },
        System: {
            Now: () => world.now,
            CopyText: (url) => {
                if (options.copyFails) throw new Error("clipboard unavailable");
                copied.push(url);
            },
        },
        Qr: { Encode: (text) => ({ text }) },
        live: { State: () => "active", Generation: () => 1, Get: () => api },
        rev: { Fire: () => fired.push(true) },
        addressStore: {
            Get: () => ({ url: world.address.url }),
            Set: (value) => {
                world.address = { url: value.url };
                addressSets.push(value);
            },
        },
        addressEditor: { Changed: { Connect: () => ({ Disconnect() {} }) } },
    });
    return world;
}

function answer(world, kind, result) {
    const request = [...world.api.requests].reverse().find((item) => item.kind === kind);
    expect(request, `no ${kind} request`).toBeTruthy();
    world.api.results[String(request.call)] = result;
    world.ctrl.onLiveChanged();
    return request;
}

async function openToReady(world) {
    world.ctrl.ensure();
    answer(world, "remote", { value: true, error: null });
    expect(world.ctrl.getState().remote).toEqual({ status: "ready", enabled: true });
    world.ctrl.dispatch({ type: "dialog.opened" });
    await flush();
    return world.ctrl.getState();
}

test("Pair a device polls /api/info for the tunnel URL and shows the code from /api/pair", async () => {
    const world = makeWorld();
    world.ctrl.ensure();
    expect(world.api.requests).toEqual([{ call: 1, kind: "remote", payload: null }]);
    expect(world.ctrl.getState().remote).toMatchObject({ status: "loading", failures: 0 });
    answer(world, "remote", { value: true, error: null });
    expect(world.ctrl.getState().remote).toEqual({ status: "ready", enabled: true });
    expect(world.ctrl.getState().screen).toEqual({ status: "ready", enabled: false });

    world.ctrl.dispatch({ type: "dialog.opened" });
    expect(world.serverOpenDialogs).toEqual(["pair"]);
    expect(world.ctrl.getState().dialog.status).toBe("tunnel");
    await flush();

    const state = world.ctrl.getState();
    expect(state.dialog).toEqual({
        status: "ready",
        address: "https://relay.example.com",
        code: "PAIR_CODE-123",
        url: "https://relay.example.com/auth/connect/PAIR_CODE-123",
        expiresIn: 300,
        loadedAt: 1000,
        pid: 4242,
        refreshing: null,
        staleRetries: 0,
    });
    expect(world.serverCalls).toEqual([
        { method: "GET", path: "local:/api/info", options: { timeout: 10 } },
        { method: "POST", path: "local:/api/pair", options: null },
        { method: "GET", path: "local:/api/info", options: { timeout: 5 } },
    ]);
    expect(world.api.requests).toHaveLength(1);

    // Copy link copies the displayed link and reports success only for it.
    world.ctrl.dispatchCopy({ type: "copy.requested", url: state.dialog.url });
    await flush(2);
    expect(world.copied).toEqual([state.dialog.url]);
    expect(world.ctrl.copyView(state.dialog.url)).toEqual({
        icon: "check",
        label: "common.copied",
        disabled: false,
        error: false,
    });
    world.ctrl.dispatchCopy({ type: "feedback.ended", attempt: 1 });
    expect(world.ctrl.copyView(state.dialog.url).label).toBe("copyLink");

    world.ctrl.dispose();
    expect(world.scheduler.errors).toEqual([]);
});

test("copy failures are reported for the shown link without changing the code", async () => {
    const world = makeWorld({ copyFails: true });
    const state = await openToReady(world);
    world.ctrl.dispatchCopy({ type: "copy.requested", url: state.dialog.url });
    await flush(2);
    expect(world.ctrl.copyView(state.dialog.url)).toEqual({
        icon: "copy",
        label: "copyLink",
        disabled: false,
        error: true,
    });
    expect(world.ctrl.getState().dialog.code).toBe("PAIR_CODE-123");
    world.ctrl.dispose();
    expect(world.scheduler.errors).toEqual([]);
});

test("only the HTTPS tunnel origin from /api/info is used for the QR payload and link", async () => {
    const world = makeWorld({
        urls: [
            "http://127.0.0.1:4096",
            "http://192.168.1.20:4096",
            "https://Relay.Example.COM:8443/some/path?token=1",
            "https://second.example",
        ],
        pairCode: "X1Y2Z3",
    });
    const state = await openToReady(world);
    expect(state.dialog.address).toBe("https://Relay.Example.COM:8443");
    expect(state.dialog.url).toBe("https://Relay.Example.COM:8443/auth/connect/X1Y2Z3");
    // The dialog QR encodes the code and that single reachable address.
    expect(JSON.stringify({ code: state.dialog.code, urls: [state.dialog.address] })).toBe(
        '{"code":"X1Y2Z3","urls":["https://Relay.Example.COM:8443"]}',
    );
    world.ctrl.dispose();
    expect(world.scheduler.errors).toEqual([]);
});

test("local-only server URLs keep polling without showing a code", async () => {
    const world = makeWorld({ urls: ["http://127.0.0.1:4096", "ftp://relay.example.com", "not a url", null] });
    world.ctrl.ensure();
    answer(world, "remote", { value: true, error: null });
    world.ctrl.dispatch({ type: "dialog.opened" });
    await flush();

    const state = world.ctrl.getState();
    expect(state.dialog).toMatchObject({
        status: "tunnel",
        waiting: true,
        retries: 1,
    });
    expect(state.dialog.code).toBeUndefined();
    expect(world.serverCalls.some((call) => call.path === "local:/api/pair")).toBe(false);
    expect(world.scheduler.delays().some((delay) => delay.seconds === machine.TUNNEL_RETRY_DELAY)).toBe(true);
    world.ctrl.dispose();
    expect(world.scheduler.errors).toEqual([]);
});

test("an app without a local server reports unavailable without polling for a tunnel", async () => {
    const world = makeWorld({ noServer: true });
    world.ctrl.ensure();
    answer(world, "remote", { value: true, error: null });
    world.ctrl.dispatch({ type: "dialog.opened" });
    await flush();

    expect(world.ctrl.getState().dialog).toEqual({ status: "unavailable" });
    expect(world.serverCalls).toEqual([
        { method: "GET", path: "local:/api/info", options: { timeout: 10 } },
    ]);
    world.ctrl.dispose();
    expect(world.scheduler.errors).toEqual([]);
});

test("a temporary 503 from /api/pair discards the stale code and polls again", async () => {
    const world = makeWorld({ pairStatus: 503 });
    world.ctrl.ensure();
    answer(world, "remote", { value: true, error: null });
    world.ctrl.dispatch({ type: "dialog.opened" });
    await flush();

    const state = world.ctrl.getState();
    expect(state.dialog).toMatchObject({
        status: "tunnel",
        waiting: true,
        staleRetries: 1,
    });
    expect(state.dialog.code).toBeUndefined();
    expect(world.serverCalls.filter((call) => call.path === "local:/api/pair")).toHaveLength(1);
    world.ctrl.dispose();
    expect(world.scheduler.errors).toEqual([]);
});

test("a saved custom address pairs without the tunnel and can be changed or cleared", async () => {
    const world = makeWorld({ savedAddress: "https://phone.example.com" });
    world.ctrl.ensure();
    answer(world, "remote", { value: true, error: null });
    world.ctrl.dispatch({ type: "dialog.opened" });
    expect(world.ctrl.getState().dialog).toMatchObject({
        status: "code",
        address: "https://phone.example.com",
        pid: null,
    });
    await flush();

    let state = world.ctrl.getState();
    expect(state.dialog.address).toBe("https://phone.example.com");
    expect(state.dialog.url).toBe("https://phone.example.com/auth/connect/PAIR_CODE-123");
    expect(world.serverCalls).toEqual([
        { method: "GET", path: "local:/api/info", options: { timeout: 5 } },
        { method: "POST", path: "local:/api/pair", options: null },
        { method: "GET", path: "local:/api/info", options: { timeout: 5 } },
    ]);

    // Saving the same address leaves the dialog and stored address untouched.
    world.ctrl.dispatch({ type: "address.saved", address: "https://phone.example.com" });
    expect(world.addressSets).toEqual([]);
    expect(world.ctrl.getState().dialog.status).toBe("ready");

    // Saving a new HTTPS address stores it and fetches a fresh code from it.
    world.ctrl.dispatch({ type: "address.saved", address: "https://new.example.com" });
    expect(world.addressSets).toEqual([{ url: "https://new.example.com" }]);
    expect(world.ctrl.getState().dialog.status).toBe("code");
    await flush();
    state = world.ctrl.getState();
    expect(state.dialog.address).toBe("https://new.example.com");
    expect(state.dialog.url).toBe("https://new.example.com/auth/connect/PAIR_CODE-123");
    expect(state.dialog.pid).toBe(4242);

    // Clearing the address returns to remote access and polls the tunnel again.
    world.ctrl.dispatch({ type: "address.saved", address: null });
    expect(world.addressSets.at(-1)).toEqual({ url: null });
    expect(world.ctrl.getState().dialog.status).toBe("tunnel");
    await flush();
    state = world.ctrl.getState();
    expect(state.dialog.status).toBe("ready");
    expect(state.dialog.address).toBe("https://relay.example.com");
    expect(state.dialog.url).toBe("https://relay.example.com/auth/connect/PAIR_CODE-123");
    world.ctrl.dispose();
    expect(world.scheduler.errors).toEqual([]);
});

test("Pair a device turns remote access on through the app contract and recovers from a failed change", async () => {
    const world = makeWorld({ contract: { remote: false } });
    world.ctrl.ensure();
    answer(world, "remote", { value: false, error: null });
    expect(world.ctrl.getState().remote).toEqual({ status: "ready", enabled: false });

    world.ctrl.dispatch({ type: "dialog.opened" });
    const first = answer(world, "setRemote", { value: null, error: "exit code 1" });
    expect(first.payload).toEqual({ enabled: true, restart: false });
    expect(world.ctrl.getState().remote).toEqual({ status: "failed", previous: false });
    expect(world.ctrl.getState().dialog).toEqual({ status: "failed", tunnelFailed: false });

    world.ctrl.dispatch({ type: "retry" });
    const second = answer(world, "setRemote", { value: null, error: null });
    expect(second.payload).toEqual({ enabled: true, restart: false });
    expect(world.ctrl.getState().remote).toEqual({ status: "ready", enabled: true });
    expect(world.ctrl.getState().dialog.status).toBe("tunnel");
    await flush();
    expect(world.ctrl.getState().dialog.status).toBe("ready");
    expect(world.ctrl.getState().dialog.address).toBe("https://relay.example.com");
    world.ctrl.dispose();
    expect(world.scheduler.errors).toEqual([]);
});

test("a server disconnect drops the code and returns to tunnel polling; remote off fails the dialog", async () => {
    const world = makeWorld();
    const ready = await openToReady(world);
    expect(ready.dialog.status).toBe("ready");
    expect(world.connections).toHaveLength(1);

    // The local server going away invalidates the shown code instead of leaving it scannable.
    world.connections[0](false);
    const dropped = world.ctrl.getState();
    expect(dropped.dialog).toMatchObject({ status: "tunnel", waiting: true, retries: 0 });
    expect(dropped.dialog.code).toBeUndefined();
    expect(world.scheduler.delays().some((delay) => delay.seconds === machine.TUNNEL_RETRY_DELAY)).toBe(true);

    // A fresh controller observed through a service change: remote access turned off closes the code.
    const off = makeWorld();
    await openToReady(off);
    off.api.remote = false;
    off.api.restartEpoch = 2;
    off.ctrl.onLiveChanged();
    expect(off.ctrl.getState().remote).toEqual({ status: "ready", enabled: false });
    expect(off.ctrl.getState().dialog).toEqual({ status: "failed", tunnelFailed: false });
    off.ctrl.dispose();
    world.ctrl.dispose();
    expect(world.scheduler.errors).toEqual([]);
    expect(off.scheduler.errors).toEqual([]);
});

test("a service change that re-enables remote access keeps an already-ready pairing flow moving", async () => {
    const world = makeWorld();
    const ready = await openToReady(world);
    expect(ready.dialog.status).toBe("ready");

    // A bumped restart epoch with remote access still on invalidates the old code and re-polls.
    world.api.remote = true;
    world.api.restartEpoch = 2;
    world.ctrl.onLiveChanged();
    expect(world.ctrl.getState().dialog.status).toBe("tunnel");
    expect(world.ctrl.getState().dialog.code).toBeUndefined();
    await flush();
    expect(world.ctrl.getState().dialog.status).toBe("ready");
    expect(world.ctrl.getState().dialog.code).toBe("PAIR_CODE-123");
    world.ctrl.dispose();
    expect(world.scheduler.errors).toEqual([]);
});
