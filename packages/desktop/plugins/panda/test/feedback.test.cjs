// Node test suite for Panda's pure activity feedback rules. Run with:
//   node --test packages/desktop/plugins/panda/test/feedback.test.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");

const pluginRoot = path.resolve(__dirname, "..");

function loadPlugin(filename) {
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    mod._compile(fs.readFileSync(filename, "utf8"), filename);
    return mod.exports;
}

const feedback = loadPlugin(path.join(pluginRoot, "feedback.js"));
const {
    ACTIVITY_EVENT_TYPES,
    DEFAULT_CONFIG,
    PandaFeedback,
    classifyActivityEvent,
    pandaStateBody,
} = feedback;

function event(type, data) {
    return { type, data };
}

test("classifier maps current session/message/tool/status events and ignores noise", () => {
    const id = "ses_root";
    assert.deepEqual(classifyActivityEvent(event("session.created", { sessionID: id })), null);
    assert.deepEqual(classifyActivityEvent(event("session.created", { sessionID: "ses_child", parentID: id })), {
        kind: "child",
        sessionId: "ses_child",
        parentId: id,
    });
    assert.deepEqual(classifyActivityEvent(event("session.execution.started", { sessionID: id })), {
        kind: "start",
        sessionId: id,
    });
    assert.deepEqual(classifyActivityEvent(event("session.execution.succeeded", { sessionID: id })), {
        kind: "complete",
        sessionId: id,
    });
    assert.deepEqual(classifyActivityEvent(event("session.execution.failed", { sessionID: id })), {
        kind: "fail",
        sessionId: id,
        final: true,
    });
    assert.deepEqual(classifyActivityEvent(event("session.execution.interrupted", { sessionID: id, reason: "user" })), {
        kind: "interrupt",
        sessionId: id,
        reason: "user",
    });
    assert.deepEqual(classifyActivityEvent(event("session.tool.called", { sessionID: id, name: "read" })), {
        kind: "working",
        sessionId: id,
        tool: "read",
    });
    assert.deepEqual(classifyActivityEvent(event("session.tool.success", { sessionID: id })), {
        kind: "tool.done",
        sessionId: id,
        tool: "",
    });
    assert.deepEqual(classifyActivityEvent(event("session.tool.failed", { sessionID: id })), {
        kind: "tool.failed",
        sessionId: id,
        tool: "",
    });
    assert.deepEqual(classifyActivityEvent(event("session.step.started", { sessionID: id })), {
        kind: "thinking",
        sessionId: id,
    });
    assert.deepEqual(
        classifyActivityEvent(event("session.step.ended", { sessionID: id, files: ["a.ts", "b.ts"] })),
        { kind: "files", sessionId: id, count: 2 },
    );
    assert.deepEqual(classifyActivityEvent(event("session.step.ended", { sessionID: id, files: [] })), {
        kind: "activity",
        sessionId: id,
    });
    assert.deepEqual(classifyActivityEvent(event("session.reasoning.started", { sessionID: id })), {
        kind: "thinking",
        sessionId: id,
    });
    assert.deepEqual(classifyActivityEvent(event("session.step.failed", { sessionID: id })), {
        kind: "step.failed",
        sessionId: id,
    });
    assert.deepEqual(classifyActivityEvent(event("session.retry.scheduled", { sessionID: id })), {
        kind: "retry",
        sessionId: id,
    });
    assert.deepEqual(classifyActivityEvent(event("session.compaction.failed", { sessionID: id })), {
        kind: "error",
        sessionId: id,
    });
    assert.deepEqual(classifyActivityEvent(event("session.status", { sessionID: id, status: { type: "busy" } })), {
        kind: "status",
        sessionId: id,
        status: "busy",
    });
    assert.deepEqual(classifyActivityEvent(event("session.status", { sessionID: id, status: "idle" })), {
        kind: "status",
        sessionId: id,
        status: "idle",
    });
    assert.deepEqual(classifyActivityEvent(event("session.status", { sessionID: id, status: { type: "retry" } })), {
        kind: "status",
        sessionId: id,
        status: "retry",
    });
    assert.deepEqual(classifyActivityEvent(event("session.idle", { sessionID: id })), {
        kind: "status",
        sessionId: id,
        status: "idle",
    });
    // Older message event names are understood if a server emits them.
    assert.deepEqual(
        classifyActivityEvent(
            event("message.updated", { sessionID: id, info: { role: "assistant", time: { completed: 123 } } }),
        ),
        { kind: "complete", sessionId: id, legacy: true },
    );
    assert.deepEqual(
        classifyActivityEvent(event("message.updated", { sessionID: id, info: { role: "user", time: { completed: 1 } } })),
        null,
    );
    assert.deepEqual(
        classifyActivityEvent(
            event("message.part.updated", { sessionID: id, part: { type: "tool", tool: "edit", state: { status: "completed" } } }),
        ),
        { kind: "tool.done", sessionId: id, tool: "edit" },
    );
    assert.deepEqual(
        classifyActivityEvent(
            event("message.part.updated", { sessionID: id, part: { type: "tool", tool: "bash", state: { status: "error" } } }),
        ),
        { kind: "tool.failed", sessionId: id, tool: "bash" },
    );
    // Wrapped payloads, malformed values and unrelated events.
    assert.deepEqual(
        classifyActivityEvent({ type: "session.execution.started", data: { data: { sessionID: "wrapped" } } }),
        { kind: "start", sessionId: "wrapped" },
    );
    assert.equal(classifyActivityEvent(null), null);
    assert.equal(classifyActivityEvent({}), null);
    assert.equal(classifyActivityEvent({ type: 42, data: {} }), null);
    assert.equal(classifyActivityEvent(event("session.execution.started", {})), null);
    assert.equal(classifyActivityEvent(event("session.tool.progress", { sessionID: id })), null);
    assert.equal(classifyActivityEvent(event("session.text.delta", { sessionID: id })), null);
    assert.equal(classifyActivityEvent(event("plugin.updated", { sessionID: id })), null);
    assert.equal(new Set(ACTIVITY_EVENT_TYPES).size, ACTIVITY_EVENT_TYPES.length);
    assert.ok(ACTIVITY_EVENT_TYPES.includes("session.execution.started"));
    assert.ok(ACTIVITY_EVENT_TYPES.includes("session.tool.success"));
    assert.ok(ACTIVITY_EVENT_TYPES.includes("session.status"));
    assert.ok(ACTIVITY_EVENT_TYPES.every((type) => !type.includes("delta") && !type.includes("progress")));
    assert.deepEqual(pandaStateBody("found"), { method: "panda.state", params: { state: "found" } });
});

test("a turn reacts thinking -> working -> found/pointing -> celebrate/success with settling", () => {
    let now = 0;
    const engine = new PandaFeedback({ now: () => now });
    const id = "ses_root";
    const send = (type, data, at) => {
        now = at;
        return engine.handle(event(type, { sessionID: id, ...(data || {}) }));
    };

    assert.equal(send("session.execution.started", {}, 0), "thinking");
    assert.equal(send("session.reasoning.started", {}, 100), null, "same state is not resent");
    assert.equal(send("session.tool.called", { name: "read" }, 500), null, "continuous changes are debounced");
    assert.equal(send("session.tool.called", { name: "read" }, 1000), "working");
    assert.equal(send("session.tool.success", { name: "read" }, 1100), "found", "found may follow working promptly");
    assert.equal(send("session.tool.success", { name: "grep" }, 1200), null, "bursts collapse into one reaction");

    now = 4300;
    assert.equal(engine.tick(4300), "working", "expired found falls back to working while the run continues");
    assert.equal(send("session.tool.success", {}, 4301), null, "found cooldown spans states");
    assert.equal(send("session.tool.success", {}, 5200), "pointing", "next found rotates to pointing");
    now = 8500;
    assert.equal(engine.tick(8500), "working");
    assert.equal(send("session.tool.success", {}, 8600), null);
    assert.equal(send("session.tool.success", {}, 9300), "found", "rotation wraps back to found");

    assert.equal(send("session.execution.succeeded", {}, 10000), "celebrate");
    assert.equal(send("session.tool.success", {}, 10100), null, "a late tool event cannot cut off celebrate");
    now = 15000;
    assert.equal(engine.tick(15000), "idle");

    assert.equal(send("session.execution.started", {}, 16000), "thinking");
    assert.equal(send("session.tool.called", {}, 17000), "working");
    assert.equal(send("session.execution.succeeded", {}, 17100), "success", "next completion rotates to success");
    now = 22100;
    assert.equal(engine.tick(22100), "idle");

    assert.equal(send("session.execution.started", {}, 23000), "thinking");
    assert.equal(send("session.execution.succeeded", {}, 23100), "celebrate", "rotation never repeats consecutively");
    now = 28100;
    assert.equal(engine.tick(28100), "idle");
});

test("cooldowns cap bursts of found, error and completion reactions", () => {
    let now = 0;
    const engine = new PandaFeedback({ now: () => now });
    const id = "ses_root";
    const handle = (type, data, at) => {
        now = at;
        return engine.handle(event(type, { sessionID: id, ...(data || {}) }));
    };

    assert.equal(handle("session.execution.started", {}, 0), "thinking");
    assert.equal(handle("session.tool.called", {}, 1000), "working");
    const found = [];
    for (let i = 0; i < 10; i++) {
        const state = handle("session.tool.success", {}, 1100 + i * 25);
        if (state != null) found.push(state);
    }
    assert.deepEqual(found, ["found"]);

    // Errors from a tool, a step and the whole run are one reaction.
    const errors = [];
    for (const [type, at] of [
        ["session.tool.failed", 1200],
        ["session.step.failed", 1220],
        ["session.execution.failed", 1240],
    ]) {
        const state = handle(type, {}, at);
        if (state != null) errors.push(state);
    }
    assert.deepEqual(errors, ["error"]);
    now = 1240 + DEFAULT_CONFIG.errorHoldMs;
    assert.equal(engine.tick(now), "idle", "final failure cleared the run and error settled to idle");

    // A second failure within the error cooldown is ignored.
    assert.equal(handle("session.execution.failed", {}, 1300), null);

    // Quick consecutive runs: the second completion is outside the window only after cooldown.
    now = 20000;
    engine.reset(20000);
    assert.equal(handle("session.execution.started", {}, 20000), "thinking");
    assert.equal(handle("session.execution.succeeded", {}, 20100), "celebrate");
    // Starting the next turn immediately replaces celebrate after the minimum gap.
    assert.equal(handle("session.execution.started", {}, 21100), "thinking");
    assert.equal(
        handle("session.execution.succeeded", {}, 21200),
        null,
        "completion cooldown covers the second turn (last completion at 20100)",
    );
    // That completion was suppressed; the tick still settles the run back to idle.
    now = 21200;
    assert.equal(engine.tick(21200), "idle");
    assert.equal(handle("session.execution.started", {}, 26000), "thinking");
    assert.equal(handle("session.execution.succeeded", {}, 26100), "success", "celebration is available again");
    now = 31100;
    assert.equal(engine.tick(31100), "idle");
    assert.equal(handle("session.execution.started", {}, 32000), "thinking");
    assert.equal(handle("session.execution.succeeded", {}, 32100), "celebrate", "completion cooldown has elapsed");
    now = 37100;
    assert.equal(engine.tick(37100), "idle");
});

test("thinking/working flapping is throttled by the minimum gap", () => {
    let now = 0;
    const engine = new PandaFeedback({ now: () => now });
    const id = "ses_root";
    const handle = (type, at) => {
        now = at;
        return engine.handle(event(type, { sessionID: id }));
    };
    assert.equal(handle("session.execution.started", 0), "thinking");
    assert.equal(handle("session.reasoning.started", 100), null);
    assert.equal(handle("session.tool.called", 200), null);
    assert.equal(handle("session.reasoning.started", 300), null);
    assert.equal(handle("session.tool.called", 1000), "working");
    assert.equal(handle("session.reasoning.started", 1100), null);
    assert.equal(handle("session.tool.called", 1200), null);
    assert.equal(handle("session.reasoning.started", 2000), "thinking");
    assert.equal(handle("session.tool.called", 2100), null);
    assert.equal(handle("session.tool.called", 3100), "working");

    // Only thinking/working flapping is debounced: a new turn reacts immediately after
    // celebration and after the overlay settled to idle.
    const wake = new PandaFeedback({ now: () => 0 });
    const wakeEvent = (type, at) => wake.handle(event(type, { sessionID: "ses_wake" }), { now: at });
    assert.equal(wakeEvent("session.execution.started", 0), "thinking");
    assert.equal(wakeEvent("session.execution.succeeded", 100), "celebrate");
    assert.equal(wakeEvent("session.execution.started", 200), "thinking", "new turn replaces celebration");
    assert.equal(wakeEvent("session.execution.succeeded", 300), null, "completion cooldown still applies");
    assert.equal(wake.tick(300), "idle");
    assert.equal(wakeEvent("session.execution.started", 400), "thinking", "waking from idle is not debounced");
    assert.equal(wakeEvent("session.execution.succeeded", 5500), "success", "the next completion rotates");
});

test("subagent sessions are ignored and never trigger completion or found reactions", () => {
    let now = 0;
    const engine = new PandaFeedback({ now: () => now });
    const root = "ses_root";
    const handle = (type, data, at) => {
        now = at;
        return engine.handle(event(type, data), { now: at });
    };

    assert.equal(handle("session.execution.started", { sessionID: root }, 0), "thinking");
    assert.equal(handle("session.created", { sessionID: "ses_child", parentID: root }, 1000), null);
    assert.equal(handle("session.execution.started", { sessionID: "ses_child" }, 1100), null);
    assert.equal(handle("session.tool.success", { sessionID: "ses_child" }, 1200), null);
    assert.equal(handle("session.execution.succeeded", { sessionID: "ses_child" }, 1300), null);
    assert.deepEqual(engine.snapshot(1300).running, [root], "child events never enter the root run set");

    // A child learned from the host's Sessions snapshot or from the link's child flag is ignored too.
    now = 2000;
    assert.equal(engine.handleSession({ id: "ses_child2", parentId: root, busy: true }, { now: 2000 }), null);
    assert.equal(
        engine.handle(event("session.execution.started", { sessionID: "ses_child3" }), { now: 2100, child: true }),
        null,
    );
    assert.equal(engine.handle(event("session.execution.succeeded", { sessionID: "ses_child2" }), { now: 2200 }), null);
    assert.equal(engine.handle(event("session.execution.succeeded", { sessionID: "ses_child3" }), { now: 2300 }), null);
    assert.equal(engine.snapshot(2300).childSessions, 3);

    assert.equal(handle("session.tool.success", { sessionID: root }, 3000), "found");
    assert.equal(handle("session.execution.succeeded", { sessionID: root }, 3500), "celebrate");
});

test("multiple root sessions hold celebration until the last one finishes", () => {
    let now = 0;
    const engine = new PandaFeedback({ now: () => now });
    const handle = (type, id, at) => {
        now = at;
        return engine.handle(event(type, { sessionID: id }));
    };
    assert.equal(handle("session.execution.started", "ses_a", 0), "thinking");
    assert.equal(handle("session.execution.started", "ses_b", 1000), null);
    assert.equal(handle("session.tool.success", "ses_a", 1100), "found");
    assert.equal(handle("session.execution.succeeded", "ses_a", 5000), "working", "ses_b is still running");
    assert.equal(handle("session.execution.succeeded", "ses_b", 6000), "celebrate");
    assert.deepEqual(engine.snapshot(6000).running, []);
});

test("seeding from Sessions.List keeps busy roots awake and ignores children and idle sessions", () => {
    let now = 0;
    const engine = new PandaFeedback({ now: () => now, idleSleepyMs: 10000, sleepyCooldownMs: 0 });
    engine.seedBusySessions(
        [
            { id: "ses_root", busy: true, status: "busy" },
            { id: "ses_child", parentId: "ses_root", busy: true, status: "busy" },
            { id: "ses_wait", status: "waiting-permission" },
            { id: "ses_idle", busy: false, status: "idle" },
            null,
            { busy: true },
        ],
        0,
    );
    assert.deepEqual(engine.snapshot(0).running, ["ses_root", "ses_wait"]);
    assert.equal(engine.tick(1000), "working");
    assert.equal(engine.tick(100000), null, "seeded running sessions block sleepy");
    assert.equal(engine.handle(event("session.execution.started", { sessionID: "ses_child" }), { now: 100000 }), null);
    assert.equal(engine.handle(event("session.execution.succeeded", { sessionID: "ses_root" }), { now: 100000 }), null);
    assert.equal(engine.snapshot().state, "working", "waiting session still active");
});

test("failures, retries, interruption and status snapshots behave without celebrating errors", () => {
    let now = 0;
    const engine = new PandaFeedback({ now: () => now });
    const id = "ses_root";
    const handle = (type, data, at) => {
        now = at;
        return engine.handle(event(type, { sessionID: id, ...(data || {}) }));
    };

    assert.equal(handle("session.execution.started", {}, 0), "thinking");
    assert.equal(handle("session.tool.called", {}, 1000), "working");
    assert.equal(handle("session.tool.failed", {}, 1100), "error");
    now = 5600;
    assert.equal(engine.tick(5600), "working", "tool failure does not end the run; error settles back to working");
    assert.equal(handle("session.execution.failed", {}, 7000), "error");
    now = 11500;
    assert.equal(engine.tick(11500), "idle");

    // Retry scheduled: error plays, then working because the run is still active.
    now = 20000;
    engine.reset(20000);
    assert.equal(handle("session.execution.started", {}, 20000), "thinking");
    assert.equal(handle("session.retry.scheduled", {}, 21000), "error");
    now = 25500;
    assert.equal(engine.tick(25500), "working");

    // User interruption returns to idle; shutdown drops silently and the tick settles.
    now = 30000;
    engine.reset(30000);
    assert.equal(handle("session.execution.started", {}, 30000), "thinking");
    assert.equal(handle("session.execution.interrupted", { reason: "user" }, 31000), "idle");
    assert.equal(handle("session.execution.started", {}, 32000), "thinking");
    assert.equal(handle("session.execution.interrupted", { reason: "shutdown" }, 33000), null);
    now = 33000;
    assert.equal(engine.tick(33000), "idle");

    // Sessions.Changed snapshots: unknown idle is ignored and does not count as activity.
    now = 40000;
    engine.reset(40000);
    assert.equal(engine.handleSession({ id, busy: false, status: "idle" }, { now: 40000 }), null);
    assert.equal(engine.snapshot(40000).lastActivityAt, 40000);
    assert.equal(engine.handleSession({ id, busy: true, status: "busy" }, { now: 41000 }), "thinking");
    assert.equal(engine.handleSession({ id, busy: true, status: "busy" }, { now: 50000 }), null);
    assert.equal(engine.handleSession({ id, busy: false, status: "idle" }, { now: 51000 }), "celebrate");
    assert.equal(engine.handleSession({ id, busy: false, status: "idle" }, { now: 52000 }), null);
    now = 56000;
    assert.equal(engine.tick(56000), "idle");

    // Waiting for permission keeps the agent active as working; error status fails the run.
    now = 60000;
    engine.reset(60000);
    assert.equal(engine.handleSession({ id: "ses_wait", status: "waiting-permission" }, { now: 60000 }), "working");
    now = 70000;
    assert.equal(engine.tick(70000), null, "a waiting session is not asleep and is not idle");
    assert.equal(engine.handleSession({ id: "ses_wait", busy: true, status: "error" }, { now: 71000 }), "error");
    now = 75500;
    assert.equal(engine.tick(75500), "idle");
});

test("sleepy appears once after a long quiet period and wakes on new activity", () => {
    let now = 0;
    const engine = new PandaFeedback({ now: () => now, idleSleepyMs: 10000, sleepyCooldownMs: 30000 });
    assert.equal(engine.tick(9999), null);
    assert.equal(engine.tick(10000), "sleepy");
    assert.equal(engine.tick(20000), null, "sleepy is emitted once per quiet period");
    assert.equal(engine.tick(100000), null);

    now = 15000;
    assert.equal(engine.handle(event("session.execution.started", { sessionID: "ses_root" })), "thinking");
    now = 16000;
    assert.equal(engine.handle(event("session.tool.called", { sessionID: "ses_root" })), "working");
    now = 16100;
    assert.equal(engine.handle(event("session.execution.succeeded", { sessionID: "ses_root" })), "celebrate");
    now = 21100;
    assert.equal(engine.tick(21100), "idle");
    now = 31100;
    assert.equal(engine.tick(31100), null, "sleepy cooldown still covers the second nap");
    now = 40000;
    assert.equal(engine.tick(40000), "sleepy");

    // A running agent never falls asleep, even after a very long quiet stretch.
    const busy = new PandaFeedback({ now: () => 0, idleSleepyMs: 10000, sleepyCooldownMs: 0 });
    assert.equal(busy.handle(event("session.execution.started", { sessionID: "ses_run" }), { now: 0 }), "thinking");
    assert.equal(busy.tick(1000000), null);
    assert.equal(busy.snapshot(1000000).state, "thinking");

    // An idle snapshot for an unknown session is not activity and cannot postpone sleep.
    const idle = new PandaFeedback({ now: () => 0, idleSleepyMs: 10000, sleepyCooldownMs: 0 });
    assert.equal(idle.handleSession({ id: "ses_other", busy: false, status: "idle" }, { now: 9000 }), null);
    assert.equal(idle.tick(10000), "sleepy");
});

test("reset starts fresh and malformed input never throws", () => {
    let now = 0;
    const engine = new PandaFeedback({ now: () => now });
    engine.handle(event("session.execution.started", { sessionID: "ses_a" }), { now: 0 });
    now = 1000;
    assert.equal(engine.handle(event("session.execution.succeeded", { sessionID: "ses_a" }), { now: 1000 }), "celebrate");
    assert.equal(engine.snapshot(1000).state, "celebrate");

    engine.reset(2000);
    assert.equal(engine.snapshot(2000).state, "idle");
    assert.deepEqual(engine.snapshot(2000).running, []);
    assert.equal(
        engine.handle(event("session.execution.started", { sessionID: "ses_b" }), { now: 2000 }),
        "thinking",
        "the first reaction after reset is immediate",
    );

    for (const bad of [null, undefined, 42, "x", [], {}, { type: "session.execution.started" }, { type: 7 }]) {
        assert.equal(engine.handle(bad, { now: 3000 }), null);
    }
    assert.equal(engine.handle(event("session.tool.success", { sessionID: { bad: true } }), { now: 3000 }), null);
    assert.equal(engine.handleSession(null), null);
    assert.equal(engine.handleSession({ id: 5, status: "busy" }), null);
    assert.equal(engine.tick(NaN), null);
    assert.equal(engine.snapshot().state, "thinking");
});
