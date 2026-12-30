// App-half integration tests for Panda's contextual reactions: host event wiring, helper
// on/off gating, cooldown bursts, failure swallowing and cleanup. Run with:
//   node --test packages/desktop/plugins/panda/test/app.test.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");

const pluginRoot = path.resolve(__dirname, "..");
const pluginCache = new Map();

function loadPlugin(filename) {
    const cached = pluginCache.get(filename);
    if (cached) return cached.exports;
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    pluginCache.set(filename, mod);
    mod._compile(fs.readFileSync(filename, "utf8"), filename);
    return mod.exports;
}

// Built-in plugins are CommonJS loaded by the host; compile them the same way and stub the
// plugin library's defineApp so app.js can be exercised directly in Node.
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === "@opencode/plugin") {
        return { defineApp: (factory) => factory, defineWindow: (factory) => factory };
    }
    if (parent && parent.filename && parent.filename.startsWith(pluginRoot + path.sep)) {
        if (request.startsWith("./") || request.startsWith("../")) {
            let target = path.resolve(path.dirname(parent.filename), request);
            if (!target.endsWith(".js") && fs.existsSync(`${target}.js`)) target = `${target}.js`;
            if (fs.existsSync(target) && target.endsWith(".js")) return loadPlugin(target);
        }
    }
    return originalLoad.apply(this, arguments);
};
const pandaApp = loadPlugin(path.join(pluginRoot, "app.js"));
const feedback = loadPlugin(path.join(pluginRoot, "feedback.js"));
const activity = loadPlugin(path.join(pluginRoot, "activity.js"));
Module._load = originalLoad;

const realDateNow = Date.now;

async function flush(rounds = 10) {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
        await new Promise((resolve) => setImmediate(resolve));
    }
}

function makeSignal() {
    const entries = new Set();
    return {
        Connect(callback) {
            const entry = { callback, connected: true };
            entries.add(entry);
            return {
                get Connected() {
                    return entry.connected;
                },
                Disconnect() {
                    if (!entry.connected) return;
                    entry.connected = false;
                    entries.delete(entry);
                },
            };
        },
        Fire(...args) {
            for (const entry of Array.from(entries)) entry.callback(...args);
        },
        size() {
            return entries.size;
        },
    };
}

function makeServer(options = {}) {
    const signals = new Map();
    const calls = [];
    const connections = [];
    return {
        calls,
        connections,
        OnEvent(prefix, eventOptions) {
            if (options.throwSubscribe) throw new Error("events unavailable");
            calls.push({ prefix, options: eventOptions });
            let base = signals.get(prefix);
            if (!base) {
                base = makeSignal();
                signals.set(prefix, base);
            }
            return {
                Connect(callback) {
                    const connection = base.Connect(callback);
                    connections.push(connection);
                    return connection;
                },
            };
        },
        emit(type, data) {
            const base = signals.get(type);
            if (base) base.Fire({ type, data, serverId: "local", server: "local" });
        },
        rawSubscribers(prefix) {
            const base = signals.get(prefix);
            return base ? base.size() : 0;
        },
    };
}

function makeSessions(options = {}) {
    const changed = makeSignal();
    const connections = [];
    const map = new Map();
    return {
        map,
        connections,
        failGet: options.throwGet === true,
        Get(id) {
            if (this.failGet) throw new Error("sessions unavailable");
            return map.get(id) || null;
        },
        List() {
            if (this.failList) throw new Error("sessions unavailable");
            return Array.from(map.values());
        },
        Changed: {
            Connect(callback) {
                const connection = changed.Connect(callback);
                connections.push(connection);
                return connection;
            },
        },
        fire(session) {
            changed.Fire(session);
        },
    };
}

function installTask() {
    const errors = [];
    const waiters = [];
    global.task = {
        spawn(fn) {
            Promise.resolve()
                .then(fn)
                .catch((error) => errors.push(error));
            return {};
        },
        wait(seconds) {
            return new Promise((resolve) => waiters.push({ seconds, resolve }));
        },
    };
    return {
        errors,
        waiters,
        releaseOne() {
            const waiter = waiters.shift();
            if (waiter) waiter.resolve();
            return waiter;
        },
        releaseAll() {
            while (waiters.length > 0) waiters.shift().resolve();
        },
    };
}

function makeApp(options = {}) {
    let clock = 100000;
    Date.now = () => clock;
    const taskCtl = installTask();
    const server = "server" in options ? options.server : makeServer(options.serverOptions);
    const sessions = "sessions" in options ? options.sessions : makeSessions(options.sessionOptions);

    const httpState = { helperRunning: options.helperRunning === true, failRpc: false };
    const rpcRequests = [];
    const pingCalls = [];
    const spawnCalls = [];
    const processCalls = [];
    const toasts = [];
    const consoleErrors = [];
    const disposing = [];
    let stored = options.stored === true;
    let provided = null;
    let withdraws = 0;

    const Http = {
        async FetchAsync(input) {
            if (typeof input.url === "string" && input.url.endsWith("/ping")) {
                pingCalls.push(input);
                if (httpState.helperRunning) {
                    return { ok: true, json: { ok: true, name: "panda-helper", running: true } };
                }
                return { ok: false, status: 0, json: null, error: "connection refused" };
            }
            if (typeof input.url === "string" && input.url.endsWith("/rpc")) {
                const body = input.json;
                rpcRequests.push(body);
                if (body && body.method === "panda.state" && httpState.failRpc) {
                    throw new Error("helper rpc failed");
                }
                return { ok: true, json: { ok: true } };
            }
            return { ok: false, status: 404, json: null };
        },
    };

    function makeHandle(program) {
        let running = true;
        if (program === options.helperPath || String(program).endsWith("panda-helper")) {
            httpState.helperRunning = true;
        }
        const handle = {
            Running: () => running,
            Kill() {
                running = false;
                if (program === options.helperPath || String(program).endsWith("panda-helper")) {
                    httpState.helperRunning = false;
                }
            },
            WaitAsync: async () => {},
            Exited: { Connect: () => ({ Disconnect() {} }) },
        };
        return handle;
    }

    const Process = {
        Spawn(spec) {
            spawnCalls.push(spec);
            return makeHandle(spec.program);
        },
        async RunAsync(spec) {
            processCalls.push(spec);
            if (spec.program === "/usr/bin/pkill") {
                httpState.helperRunning = false;
                return { ok: true, stdout: "" };
            }
            return { ok: true, stdout: "" };
        },
    };

    const Store = {
        Value() {
            return {
                Get: () => stored,
                Set: (value) => {
                    stored = value;
                },
            };
        },
    };
    const Contracts = {
        Provide(name, value) {
            assert.equal(name, "panda");
            provided = value;
            return {
                Withdraw() {
                    withdraws += 1;
                    if (provided === value) provided = null;
                },
            };
        },
    };
    const services = {
        Process,
        Http,
        Store,
        Contracts,
        Toast: { Error: (title, body) => toasts.push({ title, body }) },
        Console: { Error: (message) => consoleErrors.push(message) },
        I18n: { T: (key) => key },
        Server: server,
        Sessions: sessions,
    };

    const ctx = {
        options: options.helperPath ? { helperPath: options.helperPath } : {},
        GetService(name) {
            if (Array.isArray(options.getServiceThrows) && options.getServiceThrows.includes(name)) {
                throw new Error(`${name} unavailable`);
            }
            return services[name] === undefined ? null : services[name];
        },
        Disposing: {
            Connect(callback) {
                disposing.push(callback);
                return { Disconnect() {} };
            },
        },
    };
    pandaApp(ctx);

    const app = {
        clock,
        server,
        sessions,
        httpState,
        spawnCalls,
        processCalls,
        pingCalls,
        rpcRequests,
        taskCtl,
        toasts,
        consoleErrors,
        helperPath: "/tmp/panda-helper",
        contract: () => provided,
        phase: () => (provided ? provided.phase : "disposed"),
        advance(ms) {
            clock += ms;
        },
        rpcStates() {
            return rpcRequests
                .filter((body) => body && body.method === "panda.state")
                .map((body) => body.params && body.params.state);
        },
        clearRpc() {
            rpcRequests.length = 0;
        },
        helperSpawns() {
            return spawnCalls.filter((spec) => spec.program === "/tmp/panda-helper").length;
        },
        async toggle() {
            assert.ok(provided, "contract was withdrawn");
            provided.toggle();
            await flush();
        },
        async emitDispose(reason) {
            for (const callback of disposing.splice(0)) callback(reason);
            await flush();
        },
        async cleanup() {
            for (const callback of disposing.splice(0)) {
                try {
                    callback("quit");
                } catch (err) {
                    // Test cleanup is best-effort.
                }
            }
            taskCtl.releaseAll();
            await flush(4);
            Date.now = realDateNow;
        },
        withdraws: () => withdraws,
    };
    // Keep the real clock injected into the fake Process closure in sync with app.clock changes.
    Object.defineProperty(app, "clock", { get: () => clock, set: (value) => (clock = value) });
    return app;
}

function setup(t, options) {
    const app = makeApp({ helperPath: "/tmp/panda-helper", ...(options || {}) });
    t.after(async () => {
        await app.cleanup();
    });
    return app;
}

test("Panda is off by default: host events cause no helper start and no state traffic", async (t) => {
    const app = setup(t);
    await flush();
    assert.equal(app.contract().phase, "off");
    assert.equal(app.contract().active, false);
    assert.equal(app.contract().enabled, false);
    assert.equal(app.helperSpawns(), 0);
    assert.ok(app.server.calls.length > 0, "activity listeners should be registered");
    assert.ok(
        app.server.calls.every((call) => call.options && call.options.server === "*"),
        "app-half listeners cover every connected server",
    );
    assert.equal(app.sessions.connections.length, 1);
    assert.ok(app.server.connections.every((connection) => connection.Connected));

    const pingsBefore = app.pingCalls.length;
    app.server.emit("session.execution.started", { sessionID: "ses_off" });
    app.server.emit("session.tool.called", { sessionID: "ses_off", name: "read" });
    app.server.emit("session.tool.success", { sessionID: "ses_off" });
    app.server.emit("session.execution.succeeded", { sessionID: "ses_off" });
    app.sessions.fire({ id: "ses_off", busy: true, status: "busy" });
    app.sessions.fire({ id: "ses_off", busy: false, status: "idle" });
    await flush();

    assert.equal(app.helperSpawns(), 0, "activity must never start the helper");
    assert.equal(app.pingCalls.length, pingsBefore, "activity must never ping the helper");
    assert.deepEqual(app.rpcStates(), []);
    assert.deepEqual(app.taskCtl.errors, []);
});

test("toggling Panda on enables throttled reactions, settling, sleepy and an off switch", async (t) => {
    const app = setup(t);
    await flush();
    await app.toggle();
    assert.equal(app.contract().phase, "on");
    assert.equal(app.contract().active, true);
    assert.equal(app.helperSpawns(), 1, "the user toggle is the only helper start");

    app.server.emit("session.execution.started", { sessionID: "ses_1" });
    await flush();
    assert.deepEqual(app.rpcStates(), ["thinking"]);
    assert.deepEqual(app.rpcRequests.at(-1), feedback.pandaStateBody("thinking"));
    assert.deepEqual(app.rpcRequests.at(-1), { method: "panda.state", params: { state: "thinking" } });

    // Tool calls arriving inside the minimum gap are folded into the current state.
    app.advance(500);
    app.server.emit("session.tool.called", { sessionID: "ses_1", name: "read" });
    await flush();
    assert.deepEqual(app.rpcStates(), ["thinking"]);
    app.advance(500);
    app.server.emit("session.tool.called", { sessionID: "ses_1", name: "read" });
    await flush();
    assert.deepEqual(app.rpcStates(), ["thinking", "working"]);

    // A quick tool result still shows found immediately; a burst sends nothing more.
    app.advance(50);
    app.server.emit("session.tool.success", { sessionID: "ses_1", name: "read" });
    await flush();
    assert.deepEqual(app.rpcStates(), ["thinking", "working", "found"]);
    for (let i = 0; i < 5; i++) {
        app.advance(20);
        app.server.emit("session.tool.success", { sessionID: "ses_1" });
    }
    await flush();
    assert.deepEqual(app.rpcStates(), ["thinking", "working", "found"]);

    // After the found cooldown, the next tool completion rotates to pointing.
    app.advance(4100);
    app.server.emit("session.tool.success", { sessionID: "ses_1" });
    await flush();
    assert.deepEqual(app.rpcStates(), ["thinking", "working", "found", "pointing"]);

    // Failures show error, then a successful completion celebrates.
    app.advance(100);
    app.server.emit("session.tool.failed", { sessionID: "ses_1", name: "bash" });
    await flush();
    assert.equal(app.rpcStates().at(-1), "error");
    app.server.emit("session.execution.succeeded", { sessionID: "ses_1" });
    await flush();
    assert.equal(app.rpcStates().at(-1), "celebrate");

    // The periodic ticker settles transient reactions back to idle, then sleeps after quiet.
    app.advance(5000);
    assert.equal(app.taskCtl.releaseOne().seconds, activity.TICK_SECONDS);
    await flush();
    assert.equal(app.rpcStates().at(-1), "idle");

    app.advance(feedback.DEFAULT_CONFIG.idleSleepyMs);
    app.taskCtl.releaseOne();
    await flush();
    assert.equal(app.rpcStates().at(-1), "sleepy");

    assert.equal(app.helperSpawns(), 1, "activity never spawned another helper");
    assert.equal(app.taskCtl.errors.length, 0);

    // Turning Panda off stops all reactions, including ticker output.
    await app.toggle();
    assert.equal(app.contract().phase, "off");
    app.clearRpc();
    app.server.emit("session.execution.started", { sessionID: "ses_2" });
    app.server.emit("session.tool.success", { sessionID: "ses_2" });
    app.sessions.fire({ id: "ses_2", busy: true, status: "busy" });
    app.taskCtl.releaseAll();
    await flush();
    assert.deepEqual(app.rpcStates(), []);
    assert.equal(app.helperSpawns(), 1);
});

test("helper/event failures are swallowed and never disturb Panda or the host", async (t) => {
    const app = setup(t, { sessionOptions: { throwGet: true } });
    await flush();
    await app.toggle();
    assert.equal(app.contract().phase, "on");

    app.httpState.failRpc = true;
    app.server.emit("session.execution.started", { sessionID: "ses_1" });
    await flush();
    assert.equal(app.contract().phase, "on", "a failed helper RPC must not change Panda's state");
    assert.deepEqual(app.taskCtl.errors, []);
    assert.equal(app.rpcStates().length, 1, "the attempt was made and its rejection swallowed");

    // A throwing Sessions.Get must not block reactions either.
    app.advance(1000);
    app.server.emit("session.tool.called", { sessionID: "ses_1", name: "edit" });
    await flush();
    assert.equal(app.rpcStates().at(-1), "working");

    app.httpState.failRpc = false;
    app.advance(50);
    app.server.emit("session.tool.success", { sessionID: "ses_1" });
    await flush();
    assert.equal(app.rpcStates().at(-1), "found");

    // Malformed events are ignored.
    app.server.emit("session.execution.started", null);
    app.server.emit("session.tool.success", { sessionID: 42 });
    app.server.emit("session.tool.success", ["bad"]);
    await flush();
    assert.equal(app.rpcStates().at(-1), "found");
    assert.deepEqual(app.taskCtl.errors, []);
});

test("missing host services or throwing subscriptions leave the toggle and helper intact", async (t) => {
    const missing = setup(t, { server: null, sessions: null });
    await flush();
    await missing.toggle();
    assert.equal(missing.contract().phase, "on");
    assert.equal(missing.helperSpawns(), 1);
    await missing.toggle();
    assert.equal(missing.contract().phase, "off");
    assert.deepEqual(missing.taskCtl.errors, []);

    const throwing = setup(t, {
        server: makeServer({ throwSubscribe: true }),
        sessions: makeSessions({ throwGet: true }),
    });
    await flush();
    await throwing.toggle();
    assert.equal(throwing.contract().phase, "on");
    assert.equal(throwing.helperSpawns(), 1);
    throwing.advance(1000);
    await throwing.toggle();
    assert.equal(throwing.contract().phase, "off");
    assert.deepEqual(throwing.taskCtl.errors, []);

    const unavailable = setup(t, { getServiceThrows: ["Server", "Sessions"] });
    await flush();
    await unavailable.toggle();
    assert.equal(unavailable.contract().phase, "on");
    assert.equal(unavailable.helperSpawns(), 1);
    await unavailable.toggle();
    assert.equal(unavailable.contract().phase, "off");
    assert.deepEqual(unavailable.taskCtl.errors, []);
});

test("subagent activity is ignored while status snapshots and root completion still react", async (t) => {
    const app = setup(t);
    await flush();
    app.sessions.map.set("ses_root", { id: "ses_root" });
    app.sessions.map.set("ses_child", { id: "ses_child", parentId: "ses_root" });
    app.sessions.map.set("ses_child3", { id: "ses_child3", parentId: "ses_root" });
    await app.toggle();

    app.server.emit("session.execution.started", { sessionID: "ses_root" });
    await flush();
    assert.deepEqual(app.rpcStates(), ["thinking"]);

    // A busy snapshot for the already-running root neither duplicates thinking nor resets it.
    app.advance(1000);
    app.sessions.fire({ id: "ses_root", busy: true, status: "busy" });
    await flush();
    assert.deepEqual(app.rpcStates(), ["thinking"]);

    // Child sessions known from session.created, Sessions.Get, or snapshots produce no reactions.
    app.server.emit("session.created", { sessionID: "ses_child2", parentID: "ses_root" });
    await flush();
    app.server.emit("session.execution.started", { sessionID: "ses_child" });
    app.server.emit("session.tool.success", { sessionID: "ses_child" });
    app.server.emit("session.execution.succeeded", { sessionID: "ses_child" });
    app.sessions.fire({ id: "ses_child", busy: false, status: "idle" });
    app.server.emit("session.execution.succeeded", { sessionID: "ses_child2" });
    // Compact Sessions.Changed payloads may omit parentId; Sessions.Get still identifies a child.
    app.sessions.fire({ id: "ses_child3", busy: true, status: "busy" });
    app.sessions.fire({ id: "ses_child3", busy: false, status: "idle" });
    await flush();
    assert.deepEqual(app.rpcStates(), ["thinking"]);

    // Root completion through Sessions.Changed (busy cleared) celebrates once.
    app.advance(100);
    app.sessions.fire({ id: "ses_root", busy: false, status: "idle" });
    await flush();
    assert.deepEqual(app.rpcStates(), ["thinking", "celebrate"]);

    // A different root session going busy starts thinking again after the gap.
    app.advance(1000);
    app.sessions.fire({ id: "ses_other", busy: true, status: "busy" });
    await flush();
    assert.equal(app.rpcStates().at(-1), "thinking");
});

test("turning Panda on mid-run seeds busy root sessions without waking for children", async (t) => {
    const app = setup(t);
    await flush();
    app.sessions.map.set("ses_busy", { id: "ses_busy", busy: true, status: "busy" });
    app.sessions.map.set("ses_busy_child", { id: "ses_busy_child", parentId: "ses_busy", busy: true, status: "busy" });
    app.sessions.map.set("ses_idle", { id: "ses_idle", busy: false, status: "idle" });
    await app.toggle();
    assert.deepEqual(app.rpcStates(), [], "seeding waits for the first tick");

    app.advance(1000);
    app.taskCtl.releaseOne();
    await flush();
    assert.deepEqual(app.rpcStates(), ["working"]);

    // Well past the sleepy threshold, the seeded running session still keeps Panda awake.
    app.advance(feedback.DEFAULT_CONFIG.idleSleepyMs * 3);
    app.taskCtl.releaseOne();
    await flush();
    assert.deepEqual(app.rpcStates(), ["working"]);

    app.sessions.fire({ id: "ses_busy_child", busy: false, status: "idle" });
    app.sessions.fire({ id: "ses_busy", busy: false, status: "idle" });
    await flush();
    assert.equal(app.rpcStates().at(-1), "celebrate");
    assert.deepEqual(app.taskCtl.errors, []);
});

test("disposing disconnects listeners and stops all further reactions", async (t) => {
    const app = setup(t);
    await flush();
    await app.toggle();
    const connections = [...app.server.connections, ...app.sessions.connections];
    assert.ok(connections.length > 0);
    assert.ok(connections.every((connection) => connection.Connected));

    const before = app.rpcStates().length;
    await app.emitDispose("quit");
    assert.ok(connections.every((connection) => !connection.Connected));
    assert.equal(app.contract(), null);
    assert.equal(app.withdraws(), 1);

    app.server.emit("session.execution.started", { sessionID: "ses_after" });
    app.server.emit("session.execution.succeeded", { sessionID: "ses_after" });
    app.sessions.fire({ id: "ses_after", busy: true, status: "busy" });
    app.taskCtl.releaseAll();
    await flush();
    assert.equal(app.rpcStates().length, before);
    assert.deepEqual(app.taskCtl.errors, []);
    // The disposed plugin still has no pending waiter churn; cleanup restores Date.now.
    assert.equal(app.server.rawSubscribers("session.execution.started"), 0);
});
