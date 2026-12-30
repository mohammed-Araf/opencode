import { expect, mock, test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

mock.module("@opencode/plugin", () => ({
    defineApp: (factory) => factory,
    defineWindow: (factory) => factory,
}));

const pairingApp = require("../app.js");
const service = require("../service.js");

function installTask() {
    const errors = [];
    globalThis.task = {
        spawn(fn) {
            Promise.resolve()
                .then(fn)
                .catch((error) => errors.push(error));
            return {};
        },
    };
    return { errors };
}

async function flush(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
}

function makeApp(options = {}) {
    const scheduler = installTask();
    const processCalls = [];
    const errors = [];
    const storedSets = [];
    const locks = [];
    const provisions = [];
    const disposing = [];
    let stored = options.stored === true;
    let provided = null;
    let withdraws = 0;
    const responses = [...(options.responses ?? [])];

    const Process = {
        RunAsync: async (input) => {
            processCalls.push(input);
            if (options.process) return options.process(input, processCalls.length);
            return responses.shift() ?? { ok: true, stdout: "" };
        },
    };
    const Store = {
        Value: () => ({
            Get: () => stored,
            Set: (value) => {
                stored = value;
                storedSets.push(value);
            },
        }),
    };
    const Contracts = {
        Provide: (name, contract) => {
            expect(name).toBe("pairing");
            provided = contract;
            provisions.push(contract);
            return {
                Withdraw: () => {
                    withdraws += 1;
                },
            };
        },
    };
    const Power = {
        KeepAwake: (name) => {
            if (options.keepAwakeFails) throw new Error("no power");
            const lock = {
                name,
                released: 0,
                Release() {
                    this.released += 1;
                },
            };
            locks.push(lock);
            return lock;
        },
    };
    const Console = { Error: (message) => errors.push(message) };
    const services = { Process, Store, Contracts, Console, Power };
    const ctx = {
        GetService: (name) => services[name],
        Disposing: { Connect: (callback) => disposing.push(callback) },
    };
    pairingApp(ctx);
    return {
        contract: () => provided,
        scheduler,
        processCalls,
        errors,
        storedSets,
        locks,
        provisions,
        disposing,
        withdraws: () => withdraws,
        currentStored: () => stored,
    };
}

test("the app half reads and changes remote access through opencode service", async () => {
    const app = makeApp();
    const initial = app.contract();
    expect(initial).toMatchObject({
        screenActive: false,
        remote: null,
        restarting: false,
        enabling: false,
        restartEpoch: 0,
        results: {},
    });

    app.contract().request("remote", null);
    expect(app.contract().remote).toBeNull();
    await flush(1);
    expect(app.processCalls).toEqual([
        { program: "opencode", args: ["service", "get", "remote"], timeout: service.READ_TIMEOUT },
    ]);
    await flush();
    expect(app.contract().results["1"]).toEqual({ value: false, error: null });
    expect(app.contract().remote).toBe(false);

    app.processCalls.length = 0;
    const call = app.contract().request("setRemote", { enabled: true, restart: false });
    await flush();
    // Checking reads false, then set remote true, then start.
    expect(app.processCalls.map((item) => item.args)).toEqual([
        ["service", "get", "remote"],
        ["service", "set", "remote", "true"],
        ["service", "start"],
    ]);
    expect(app.processCalls.map((item) => item.timeout)).toEqual([
        service.READ_TIMEOUT,
        service.SET_TIMEOUT,
        service.START_TIMEOUT,
    ]);
    expect(app.contract().results[String(call)]).toEqual({ value: null, error: null });
    expect(app.contract()).toMatchObject({
        remote: true,
        restarting: false,
        enabling: false,
        restartEpoch: 2,
    });
    expect(app.provisions.some((contract) => contract.restarting && contract.enabling)).toBe(true);
    expect(app.scheduler.errors).toEqual([]);
});

test("a failed service command rejects the pairing request and logs the command", async () => {
    const app = makeApp({
        process: () => ({ ok: false, code: 1, stderr: "permission denied", error: "exit code 1" }),
    });
    const call = app.contract().request("remote", null);
    await flush();
    expect(app.contract().results[String(call)]).toEqual({ value: null, error: "exit code 1" });
    expect(app.errors).toEqual(["[pairing] service command failed: get remote: exit code 1 permission denied"]);

    const timedOut = makeApp({
        process: () => ({ ok: false, timedOut: true, code: null, stderr: "", error: null }),
    });
    const timedCall = timedOut.contract().request("remote", null);
    await flush();
    expect(timedOut.contract().results[String(timedCall)]).toEqual({ value: null, error: "timed out" });
    expect(app.scheduler.errors).toEqual([]);
    expect(timedOut.scheduler.errors).toEqual([]);
});

test("Keep screen active holds and releases the display and remembers the choice", () => {
    const app = makeApp();
    const on = app.contract().request("setScreen", { enabled: true });
    expect(app.contract().results[String(on)]).toEqual({ value: true, error: null });
    expect(app.contract().screenActive).toBe(true);
    expect(app.locks).toHaveLength(1);
    expect(app.locks[0].name).toBe("Keep screen active");
    expect(app.storedSets).toEqual([true]);

    // Asking again while held reuses the lock.
    app.contract().request("setScreen", { enabled: true });
    expect(app.locks).toHaveLength(1);
    expect(app.storedSets).toEqual([true, true]);

    const off = app.contract().request("setScreen", { enabled: false });
    expect(app.contract().results[String(off)]).toEqual({ value: false, error: null });
    expect(app.contract().screenActive).toBe(false);
    expect(app.locks[0].released).toBe(1);
    expect(app.storedSets).toEqual([true, true, false]);

    const refused = makeApp({ keepAwakeFails: true });
    const failed = refused.contract().request("setScreen", { enabled: true });
    expect(refused.contract().results[String(failed)]).toEqual({
        value: null,
        error: "Keep screen active failed",
    });
    expect(refused.contract().screenActive).toBe(false);
    expect(refused.storedSets).toEqual([]);
    expect(refused.errors).toEqual(["[pairing] keep screen active failed: Error: no power"]);
});

test("a remembered Keep screen active setting is held from launch and released on dispose", () => {
    const app = makeApp({ stored: true });
    expect(app.contract().screenActive).toBe(true);
    expect(app.locks).toHaveLength(1);
    expect(app.locks[0].name).toBe("Keep screen active");

    for (const callback of app.disposing) callback();
    expect(app.locks[0].released).toBe(1);
    expect(app.withdraws()).toBe(1);
});

test("unknown requests are rejected without running a command", () => {
    const app = makeApp();
    const call = app.contract().request("nope", {});
    expect(app.contract().results[String(call)]).toEqual({ value: null, error: "unknown request nope" });
    expect(app.processCalls).toEqual([]);
    expect(app.scheduler.errors).toEqual([]);
});
