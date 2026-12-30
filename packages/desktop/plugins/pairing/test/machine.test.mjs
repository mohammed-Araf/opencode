import { expect, test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const machine = require("../machine.js");

function activeReady(remoteEnabled = true, address = null) {
    const s = machine.create(true, address);
    const feed = (event) => machine.step(s, event);
    const out = feed({ type: "main.changed", active: true });
    const remoteRead = out.find((e) => e.type === "read-remote");
    const screenRead = out.find((e) => e.type === "read-screen");
    expect(remoteRead).toBeTruthy();
    expect(screenRead).toBeTruthy();
    feed({ type: "read.done", attempt: remoteRead.attempt, enabled: remoteEnabled });
    feed({ type: "screen.read.done", attempt: screenRead.attempt, enabled: false });
    return { s, feed };
}

function loadCode(feed, { code = "CODE123", expiresIn = 300, now = 1000, pid = 42 } = {}) {
    const opened = feed({ type: "dialog.opened" });
    const poll = opened.find((e) => e.type === "poll-tunnel");
    const found = feed({ type: "tunnel.found", attempt: poll.attempt, tunnel: "https://relay.example.com", pid });
    const fetch = found.find((e) => e.type === "fetch-code");
    const loaded = feed({ type: "code.loaded", attempt: fetch.attempt, code, expiresIn, now, pid });
    return { opened, poll, found, fetch, loaded };
}

test("Pair a device polls the tunnel, fetches a code, and builds the pairing link", () => {
    const { s, feed } = activeReady(true);
    expect(s.remote).toEqual({ status: "ready", enabled: true });
    expect(s.dialog).toEqual({ status: "closed" });

    const { poll, found, fetch, loaded } = loadCode(feed, { code: "AbC_123-xyz", now: 5000, pid: 4242 });

    expect(poll).toMatchObject({ attempt: expect.any(Number), timeout: machine.TUNNEL_TIMEOUT });
    expect(found.map((e) => e.type)).toEqual(["abort", "fetch-code"]);
    expect(fetch).toMatchObject({
        address: "https://relay.example.com",
        pid: 4242,
        tunnel: true,
        timeout: machine.CODE_TIMEOUT,
    });
    expect(loaded).toEqual([{ type: "abort", attempt: fetch.attempt }]);
    expect(s.dialog).toEqual({
        status: "ready",
        address: "https://relay.example.com",
        code: "AbC_123-xyz",
        url: "https://relay.example.com/auth/connect/AbC_123-xyz",
        expiresIn: 300,
        loadedAt: 5000,
        pid: 4242,
        refreshing: null,
        staleRetries: 0,
    });
    // The QR payload comes from these two ready fields: {"code", "urls":[address]}.
    expect(JSON.stringify({ code: s.dialog.code, urls: [s.dialog.address] })).toBe(
        '{"code":"AbC_123-xyz","urls":["https://relay.example.com"]}',
    );

    expect(machine.remaining(s, 5000)).toBe(300);
    expect(machine.remaining(s, 4000)).toBe(300);
    expect(machine.remaining(s, 5000 + 299_000)).toBe(1);
    expect(machine.remaining(s, 5000 + 300_000)).toBe(0);
    expect(machine.remaining(s, 5000 + 999_000)).toBe(0);
});

test("an expiring or single-use code is refreshed and stale answers are ignored", () => {
    const { s, feed } = activeReady(true);
    const { fetch } = loadCode(feed, { code: "first", now: 10_000 });

    // Not expired yet: tick does nothing.
    expect(feed({ type: "tick", now: 10_000 + 100_000 })).toEqual([]);
    expect(s.dialog.status).toBe("ready");

    // Code expires: the link is replaced as soon as remaining reaches zero.
    const refresh = feed({ type: "tick", now: 10_000 + 300_000 });
    expect(refresh).toHaveLength(1);
    expect(refresh[0]).toMatchObject({
        type: "fetch-code",
        address: "https://relay.example.com",
        pid: 42,
        tunnel: true,
    });
    const refreshAttempt = refresh[0].attempt;
    expect(s.dialog.refreshing).toBe(refreshAttempt);
    expect(s.dialog.url).toBe("https://relay.example.com/auth/connect/first");

    // A second tick or refresh press while one is in flight does not start another request.
    expect(feed({ type: "tick", now: 10_000 + 400_000 })).toEqual([]);
    expect(feed({ type: "code.refresh" })).toEqual([]);

    // An answer for the previous code or a superseded attempt changes nothing.
    expect(feed({ type: "code.loaded", attempt: fetch.attempt, code: "old", expiresIn: 300, now: 1 })).toEqual([]);
    expect(feed({ type: "code.failed", attempt: fetch.attempt })).toEqual([]);
    expect(s.dialog.url).toBe("https://relay.example.com/auth/connect/first");

    const loaded = feed({ type: "code.loaded", attempt: refreshAttempt, code: "second", expiresIn: 300, now: 300_010 });
    expect(loaded).toEqual([{ type: "abort", attempt: refreshAttempt }]);
    expect(s.dialog).toMatchObject({
        status: "ready",
        code: "second",
        url: "https://relay.example.com/auth/connect/second",
        refreshing: null,
    });
});

test("a tunnel origin with trailing slashes is normalised in the link", () => {
    const { s, feed } = activeReady(true);
    const opened = feed({ type: "dialog.opened" });
    const poll = opened.find((e) => e.type === "poll-tunnel");
    const found = feed({
        type: "tunnel.found",
        attempt: poll.attempt,
        tunnel: "https://relay.example.com/",
        pid: 7,
    });
    const fetch = found.find((e) => e.type === "fetch-code");
    expect(fetch.address).toBe("https://relay.example.com/");
    feed({ type: "code.loaded", attempt: fetch.attempt, code: "abc", expiresIn: 300, now: 0, pid: 7 });
    expect(s.dialog.url).toBe("https://relay.example.com/auth/connect/abc");

    // A custom address saved by the dialog skips the tunnel and uses that origin alone.
    const custom = activeReady(true, "https://phone.example.com:8443");
    const customOpened = custom.feed({ type: "dialog.opened" });
    expect(customOpened.map((e) => e.type)).toEqual(["open-dialog", "fetch-code"]);
    const customFetch = customOpened.find((e) => e.type === "fetch-code");
    expect(customFetch).toMatchObject({
        address: "https://phone.example.com:8443",
        pid: null,
        tunnel: false,
    });
    custom.feed({ type: "code.loaded", attempt: customFetch.attempt, code: "custom", expiresIn: 300, now: 0 });
    expect(custom.s.dialog.url).toBe("https://phone.example.com:8443/auth/connect/custom");
});

test("a chosen address still pairs when remote access failed or never turns on", () => {
    const s = machine.create(true, "https://phone.example.com");
    const feed = (event) => machine.step(s, event);
    const out = feed({ type: "main.changed", active: true });
    feed({ type: "read.done", attempt: out.find((e) => e.type === "read-remote").attempt, enabled: false });
    feed({ type: "screen.read.done", attempt: out.find((e) => e.type === "read-screen").attempt, enabled: false });
    expect(s.remote).toEqual({ status: "ready", enabled: false });

    // The Pair a device dialog calls setUp, which would turn remote access on when no address is chosen.
    const opened = feed({ type: "dialog.opened" });
    expect(opened.some((e) => e.type === "set-remote")).toBe(false);
    expect(opened.some((e) => e.type === "fetch-code")).toBe(true);
    expect(s.remote).toEqual({ status: "ready", enabled: false });
});

test("a missing tunnel polls until it gives up, and Retry restarts remote access", () => {
    const { s, feed } = activeReady(true);
    const opened = feed({ type: "dialog.opened" });
    let poll = opened.find((e) => e.type === "poll-tunnel");

    for (let retries = 1; retries <= machine.TUNNEL_RETRIES; retries++) {
        const missing = feed({ type: "tunnel.missing", attempt: poll.attempt, alive: true });
        expect(missing[0]).toEqual({ type: "abort", attempt: poll.attempt });
        const wait = missing.find((e) => e.type === "wait");
        expect(wait).toMatchObject({ kind: "tunnel", delay: machine.TUNNEL_RETRY_DELAY });
        expect(s.dialog).toEqual({
            status: "tunnel",
            attempt: wait.attempt,
            waiting: true,
            retries,
            staleRetries: 0,
        });
        const ended = feed({ type: "wait.ended", kind: "tunnel", attempt: wait.attempt });
        poll = ended.find((e) => e.type === "poll-tunnel");
        expect(ended[0]).toEqual({ type: "abort", attempt: wait.attempt });
        expect(s.dialog.waiting).toBe(false);
    }

    const failed = feed({ type: "tunnel.missing", attempt: poll.attempt, alive: true });
    expect(failed).toEqual([{ type: "abort", attempt: poll.attempt }]);
    expect(s.dialog).toEqual({ status: "failed", tunnelFailed: true });

    // Try again after a tunnel that never connected restarts the service.
    const retry = feed({ type: "retry" });
    expect(retry).toEqual([
        { type: "set-remote", attempt: expect.any(Number), enabled: true, restart: true, timeout: machine.REMOTE_CHANGE_TIMEOUT },
    ]);
    expect(s.remote).toMatchObject({ status: "changing", enabled: true, restart: true });
    expect(s.dialog).toEqual({ status: "turning-on" });

    const done = feed({ type: "change.done", attempt: retry[0].attempt, ok: true });
    expect(done.map((e) => e.type)).toEqual(["abort", "poll-tunnel"]);
    expect(s.remote).toEqual({ status: "ready", enabled: true });
    expect(s.dialog.status).toBe("tunnel");
    expect(s.dialog.waiting).toBe(false);
});

test("turning remote access on waits for the change before polling the tunnel", () => {
    const { s, feed } = activeReady(false);
    const opened = feed({ type: "dialog.opened" });
    const set = opened.find((e) => e.type === "set-remote");
    expect(set).toMatchObject({
        enabled: true,
        restart: false,
        timeout: machine.REMOTE_CHANGE_TIMEOUT,
    });
    expect(s.dialog).toEqual({ status: "turning-on" });
    expect(machine.page(s)).toMatchObject({
        mainActive: true,
        pairDisabled: false,
        remoteChecked: true,
        remoteDisabled: true,
    });

    const failed = feed({ type: "change.done", attempt: set.attempt, ok: false });
    expect(failed).toEqual([{ type: "abort", attempt: set.attempt }]);
    expect(s.remote).toEqual({ status: "failed", previous: false });
    expect(s.dialog).toEqual({ status: "failed", tunnelFailed: false });
    expect(machine.page(s)).toMatchObject({ remoteChecked: false, remoteError: true, remoteDisabled: false });

    const retry = feed({ type: "retry" });
    const retrySet = retry.find((e) => e.type === "set-remote");
    expect(retrySet).toMatchObject({ enabled: true, restart: false });
    const done = feed({ type: "change.done", attempt: retrySet.attempt, ok: true });
    expect(done.map((e) => e.type)).toEqual(["abort", "poll-tunnel"]);
    expect(s.remote).toEqual({ status: "ready", enabled: true });
    expect(s.dialog.status).toBe("tunnel");
});

test("remote access turned off while the dialog is open drops the code", () => {
    const { s, feed } = activeReady(true);
    loadCode(feed, { code: "live" });
    expect(s.dialog.status).toBe("ready");

    const out = feed({
        type: "service.changed",
        initial: false,
        restarting: false,
        enabling: false,
        epoch: 2,
        remote: false,
    });
    expect(out).toEqual([]);
    expect(s.remote).toEqual({ status: "ready", enabled: false });
    expect(s.dialog).toEqual({ status: "failed", tunnelFailed: false });
});

test("a service restart drops the shown code and reloads with the new pid", () => {
    const { s, feed } = activeReady(true);
    loadCode(feed, { code: "before", pid: 100 });

    // A restart without a discovered address re-polls the tunnel instead of keeping the old code.
    const restarted = feed({ type: "service.restarted", pid: 200 });
    expect(restarted.map((e) => e.type)).toEqual(["read-remote", "poll-tunnel"]);
    expect(s.dialog.status).toBe("tunnel");

    // A restart with a chosen address fetches a fresh code for the new server pid.
    const custom = activeReady(true, "https://phone.example.com");
    const opened = custom.feed({ type: "dialog.opened" });
    const first = opened.find((e) => e.type === "fetch-code");
    custom.feed({ type: "code.loaded", attempt: first.attempt, code: "one", expiresIn: 300, now: 0 });
    expect(custom.s.dialog.url).toBe("https://phone.example.com/auth/connect/one");

    const reload = custom.feed({ type: "service.restarted", pid: 200 });
    const fetch = reload.find((e) => e.type === "fetch-code");
    expect(fetch).toMatchObject({
        address: "https://phone.example.com",
        pid: 200,
        tunnel: false,
    });
    expect(custom.s.dialog).toEqual({
        status: "code",
        attempt: fetch.attempt,
        address: "https://phone.example.com",
        pid: 200,
        staleRetries: 0,
    });
});

test("a stale code retries the chosen server and stops with an error after three stale answers", () => {
    const { s, feed } = activeReady(true, "https://phone.example.com");
    const opened = feed({ type: "dialog.opened" });
    let fetch = opened.find((e) => e.type === "fetch-code");
    expect(s.dialog).toMatchObject({ status: "code", address: "https://phone.example.com" });

    // Each stale answer while the server pid is changing re-polls the server and retries the code.
    for (let stale = 1; stale <= 2; stale++) {
        const out = feed({ type: "code.stale", attempt: fetch.attempt, pid: null });
        const wait = out.find((e) => e.type === "wait");
        expect(wait).toMatchObject({ kind: "server", delay: machine.SERVER_WAIT_DELAY });
        expect(s.dialog).toMatchObject({
            status: "waiting",
            address: "https://phone.example.com",
            waiting: true,
            staleRetries: stale,
        });
        const ended = feed({ type: "wait.ended", kind: "server", attempt: wait.attempt });
        const poll = ended.find((e) => e.type === "poll-server");
        const ready = feed({ type: "server.ready", attempt: poll.attempt, pid: 55 });
        fetch = ready.find((e) => e.type === "fetch-code");
        expect(fetch).toMatchObject({
            address: "https://phone.example.com",
            pid: 55,
            tunnel: false,
        });
        expect(s.dialog).toMatchObject({ status: "code", address: "https://phone.example.com", pid: 55 });
    }

    const third = feed({ type: "code.stale", attempt: fetch.attempt, pid: null });
    expect(third).toEqual([{ type: "abort", attempt: fetch.attempt }]);
    expect(s.dialog).toEqual({ status: "code-error", address: "https://phone.example.com" });
    // Refresh after the error starts over with no stale count.
    const refresh = feed({ type: "code.refresh" });
    expect(refresh).toEqual([
        {
            type: "fetch-code",
            attempt: expect.any(Number),
            address: "https://phone.example.com",
            pid: null,
            tunnel: false,
            timeout: machine.CODE_TIMEOUT,
        },
    ]);
});

test("no local server shows unavailable instead of polling for a tunnel", () => {
    const s = machine.create(false, null);
    const out = machine.step(s, { type: "main.changed", active: true });
    const remoteRead = out.find((e) => e.type === "read-remote");
    const screenRead = out.find((e) => e.type === "read-screen");
    machine.step(s, { type: "read.done", attempt: remoteRead.attempt, enabled: true });
    machine.step(s, { type: "screen.read.done", attempt: screenRead.attempt, enabled: false });

    const opened = machine.step(s, { type: "dialog.opened" });
    expect(opened).toEqual([{ type: "open-dialog" }]);
    expect(s.dialog).toEqual({ status: "unavailable" });
    expect(machine.page(s)).toMatchObject({ pairDisabled: true, unavailable: true });
});
