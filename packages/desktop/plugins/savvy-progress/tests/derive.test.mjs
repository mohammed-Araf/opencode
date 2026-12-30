import assert from "node:assert/strict";
import test from "node:test";

import {
    D,
    TR,
    childSession,
    en,
    parentSession,
    readPluginSource,
    usage,
} from "./helpers.mjs";

// ---------------------------------------------------------------------------
// Flow reporting (savvy-progress_progress)

test("flow: reported plan, accepted task and finish drive the bar label", () => {
    const plan = {
        title: "Ship the thing",
        phase: "delegate",
        tasks: [
            { title: "Write the parser", tier: "careful" },
            { title: "Wire the CLI", tier: "light", after: [1] },
        ],
    };
    let flow = D.mergeFlow(null, plan, "Fallback");
    assert.equal(flow.title, "Ship the thing");
    assert.equal(flow.total, 2);
    assert.equal(flow.done, 0);
    assert.equal(flow.tasks.length, 2);
    assert.deepEqual(flow.tasks[1].after, [1]);
    assert.equal(D.flowLabel(flow, TR), "Tasks 0/2");
    assert.equal(D.flowRatio(flow), 0);
    assert.equal(D.isNewFlow(flow, { title: "Ship the thing" }), false);

    flow = D.mergeFlow(flow, { done: 1 }, "Fallback");
    assert.equal(D.flowLabel(flow, TR), "Tasks 1/2");
    assert.equal(D.flowRatio(flow), 0.5);

    flow = D.mergeFlow(flow, { phase: "review" }, "Fallback");
    assert.equal(D.flowLabel(flow, TR), "Review 1/2");

    flow = D.mergeFlow(flow, { finished: true }, "Fallback");
    assert.equal(flow.isFinished, true);
    assert.equal(flow.phase, "close");
    assert.equal(D.flowLabel(flow, TR), "Done");
    assert.equal(D.flowRatio(flow), 1);

    // A plan-only flow reports as Plan; an unreported title falls back to the session title.
    const planned = D.mergeFlow(null, { phase: "plan" }, "Session title");
    assert.equal(planned.title, "Session title");
    assert.equal(D.flowLabel(planned, TR), "Plan");
    assert.equal(D.flowLabel(D.mergeFlow(null, { phase: "design" }, "x"), TR), "Design");
    // No total and nothing running reads "0 running".
    assert.equal(D.flowLabel(D.mergeFlow(null, { phase: "delegate" }, "x"), TR), "Tasks 0 running");
});

test("flow: input outside the tool schema cannot break or pollute state", () => {
    const tasks = [
        { title: "Odd one", tier: "__proto__" },
        { title: "Odd two", tier: "constructor" },
        { title: "Odd three", tier: "savvy-light", after: [2, 0, -1, 1.5, "3", 3, ...Array.from({ length: 40 }, (_, i) => i + 4)] },
        ...Array.from({ length: 500 }, (_, i) => ({ title: `Task ${i}`, tier: "light" })),
    ];
    const flow = D.mergeFlow(null, { title: "Odd input", phase: "delegate", tasks, total: 1e9 }, "Fallback");
    assert.equal(flow.total, 200);
    assert.equal(flow.tasks.length, 200);
    assert.equal(flow.tasks[0].tier, "");
    assert.equal(flow.tasks[1].tier, "");
    assert.equal(flow.tasks[2].tier, "light");
    assert.deepEqual(flow.tasks[2].after, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
    assert.equal(D.flowLabel(flow, TR), "Tasks 0/200");
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);

    // Hostile phase, counts and non-object input stay bounded.
    const weird = D.mergeFlow(null, {
        title: 42,
        phase: "toString",
        done: -50,
        total: "not-a-number",
        tasks: "nope",
        finished: "yes",
    }, null);
    assert.equal(weird.phase, "plan");
    assert.equal(weird.done, 0);
    assert.equal(weird.total, 0);
    assert.deepEqual(weird.tasks, []);
    assert.equal(weird.isFinished, false);
    assert.equal(weird.title, "");
    assert.deepEqual(D.mergeFlow(null, null, null), D.blankFlow());
});

test("flow: a title past the cap is still the same flow", () => {
    const long = "L".repeat(500);
    const first = D.mergeFlow(null, { title: long, phase: "delegate", total: 4, done: 2 }, "x");
    assert.equal(first.title.length, D.MAX_TITLE);
    assert.equal(D.flowLabel(first, TR), "Tasks 2/4");

    const again = D.mergeFlow(first, { title: long }, "x");
    assert.equal(D.flowLabel(again, TR), "Tasks 2/4");

    const other = D.mergeFlow(again, { title: "Another flow", phase: "delegate", total: 3 }, "x");
    assert.equal(D.flowLabel(other, TR), "Tasks 0/3");
    assert.equal(other.done, 0);
});

test("flow: planned tasks skip runs already started and keep their plan numbers", () => {
    const flow = D.mergeFlow(null, {
        title: "Plan",
        phase: "delegate",
        tasks: [
            { title: "Scan repo", tier: "light" },
            { title: "Fix bug", tier: "careful" },
            { title: "Write tests", tier: "medium", after: [2] },
        ],
    }, "x");
    const agents = [{ description: "  scan   REPO " }, { description: "Unrelated" }];
    const planned = D.plannedOf(flow, agents);
    assert.deepEqual(planned.map((p) => [p.n, p.title]), [[2, "Fix bug"], [3, "Write tests"]]);
    assert.deepEqual(planned[1].after, [2]);
    assert.deepEqual(D.plannedOf(D.mergeFlow(flow, { finished: true }, "x"), agents), []);
    assert.deepEqual(D.plannedOf(null, agents), []);
});

// ---------------------------------------------------------------------------
// Worker step reports (savvy-progress_step) and caller rules

test("step: reports clamp, keep an omitted total and clear notes", () => {
    let step = D.cleanStep(null, { done: 2, total: 5, note: "Check parser" });
    assert.deepEqual(step, { done: 2, total: 5, note: "Check parser" });

    step = D.cleanStep(step, { done: 9 });
    assert.deepEqual(step, { done: 5, total: 5, note: "" });

    step = D.cleanStep(step, { done: -3, total: 3, note: "x".repeat(200) });
    assert.equal(step.done, 0);
    assert.equal(step.total, 3);
    assert.equal(step.note.length, D.MAX_NOTE);

    step = D.cleanStep(null, { done: 4 });
    assert.deepEqual(step, { done: 4, total: 0, note: "" });
    step = D.cleanStep({ done: 1, total: 0, note: "keep" }, { total: 2 });
    assert.deepEqual(step, { done: 1, total: 2, note: "" });
});

test("caller: subagents are distinguished from the main session", () => {
    const child = { id: "ses_child", parentId: "ses_parent" };
    const main = { id: "ses_parent" };
    assert.equal(D.isSubagentCaller(child, { sessionId: "ses_child", targetSessionId: "ses_child" }), true);
    assert.equal(D.isSubagentCaller(main, { sessionId: "ses_parent", targetSessionId: "ses_parent" }), false);
    // When the child session is not in this window's list, targetSessionId is an ancestor.
    assert.equal(D.isSubagentCaller(null, { sessionId: "ses_child", targetSessionId: "ses_parent" }), true);
    assert.equal(D.isSubagentCaller(null, { sessionId: "ses_parent", targetSessionId: "ses_parent" }), false);
    assert.equal(D.isSubagentCaller(null, { sessionId: "ses_parent" }), false);
});

// ---------------------------------------------------------------------------
// Subagents from real session records and events

const limit = (providerId, modelId) => (providerId === "p1" && modelId === "m1" ? 100000 : 0);

test("agents: child sessions derive status, progress, context, tokens, cost and time", () => {
    const sessions = [
        parentSession(),
        childSession("ses_run", {
            title: "Scan repo",
            agent: "explore",
            variant: "high",
            busy: true,
            providerId: "p1",
            modelId: "m1",
            created: 1000,
            updated: 2500,
            cost: 0.4,
            usage: usage(100, 50, 0, 20, 10),
        }),
        childSession("ses_done", {
            title: "Fix bug",
            agent: "build",
            busy: false,
            status: "idle",
            providerId: "p1",
            modelId: "m1",
            created: 3000,
            updated: 5000,
            cost: 0.5,
            usage: usage(40000, 5000, 0, 5000, 0),
        }),
        childSession("ses_failed", {
            title: "Scan repo",
            agent: "general",
            busy: false,
            status: "error",
            created: 6000,
            updated: 8000,
            cost: 0.2,
        }),
        childSession("ses_other", { title: "Not ours", parentId: "ses_someone_else", busy: true }),
    ];
    const steps = { ses_run: { done: 2, total: 4, note: "halfway" } };
    const runs = {
        ses_run: { startedAt: 1500, outcome: "running", at: 1500 },
        ses_done: { startedAt: 3200, endedAt: 4500, outcome: "done", at: 4500 },
        ses_failed: { startedAt: 6500, endedAt: 7000, outcome: "failed", at: 7000 },
    };
    const usageEvents = {
        ses_run: { tokens: 900, cost: 0.4 },
        ses_done: { tokens: 300, cost: 0.5 },
    };
    const agents = D.deriveAgents({
        parentId: "ses_parent",
        sessions,
        steps,
        runs,
        usage: usageEvents,
        now: 9000,
        contextLimit: limit,
    });
    assert.equal(agents.length, 3);
    assert.deepEqual(agents.map((a) => a.id), ["ses_run", "ses_done", "ses_failed"]);

    const run = agents[0];
    assert.equal(run.status, "running");
    assert.equal(run.endedAt, undefined);
    assert.equal(run.type, "explore");
    assert.equal(run.effort, "high");
    assert.equal(run.description, "Scan repo");
    assert.equal(run.startedAt, 1500);
    assert.equal(run.contextTokens, 180);
    assert.equal(run.contextMax, 100000);
    assert.equal(D.ctxPct(run.contextTokens, run.contextMax), 0);
    assert.equal(run.tokens, 900);
    assert.equal(run.tokensCumulative, true);
    assert.equal(run.costUsd, 0.4);
    assert.equal(D.progressOf(run), 0.5);
    assert.equal(run.stepNote, "halfway");
    assert.equal(run.round, 1);
    assert.equal(D.agentElapsed(run, 9000), 7500);

    const done = agents[1];
    assert.equal(done.status, "done");
    assert.equal(done.startedAt, 3200);
    assert.equal(done.endedAt, 4500);
    assert.equal(D.progressOf(done), 1);
    assert.equal(done.tokens, 300);
    assert.equal(done.costUsd, 0.5);
    assert.equal(D.ctxPct(done.contextTokens, done.contextMax), 50);
    assert.equal(D.agentElapsed(done, 9000), 1300);

    const failed = agents[2];
    assert.equal(failed.status, "failed");
    assert.equal(failed.startedAt, 6500);
    assert.equal(failed.endedAt, 7000);
    assert.equal(failed.round, 2);
    assert.equal(failed.tokens, 0);
    assert.equal(failed.tokensCumulative, false);
    assert.equal(failed.costUsd, 0.2);
    assert.equal(D.progressOf(failed), null);

    const t = D.totals(agents, 9000);
    assert.equal(Math.round(t.cost * 100), 110);
    assert.equal(t.tokens, 1200);
    // The running agent's end is `now` (9000); the earliest start is 1500.
    assert.equal(t.time, 7500);
});

test("agents: fallbacks when no execution or usage event was observed", () => {
    const sessions = [
        childSession("ses_a", { title: "Busy child", busy: true, created: 1000, updated: 1200, cost: 0.25, usage: usage(10, 5, 1, 4, 0) }),
        childSession("ses_b", { title: "Idle child", busy: false, created: 1000, updated: 2000 }),
        childSession("ses_c", { title: "", agent: "plan", busy: false, created: 1500, updated: 1600, lastErrorStatus: 429 }),
    ];
    const agents = D.deriveAgents({
        parentId: "ses_parent",
        sessions,
        steps: { ses_a: { done: 1, total: 0, note: "" } },
        runs: {},
        usage: {},
        now: 5000,
        contextLimit: () => 0,
    });
    assert.equal(agents.length, 3);
    assert.equal(agents[0].status, "running");
    assert.equal(agents[0].endedAt, undefined);
    assert.equal(agents[0].tokens, 20);
    assert.equal(agents[0].costUsd, 0.25);
    assert.equal(agents[0].contextMax, 0);
    assert.equal(D.ctxPct(agents[0].contextTokens, 0), 0);
    assert.equal(D.progressOf(agents[0]), null);
    assert.equal(D.agentElapsed(agents[0], 5000), 4000);

    assert.equal(agents[1].status, "done");
    assert.equal(agents[1].endedAt, 2000);
    assert.equal(D.agentElapsed(agents[1], 5000), 1000);

    assert.equal(agents[2].status, "failed");
    assert.equal(agents[2].description, "plan");
    assert.equal(agents[2].type, "plan");

    // An execution started event marks the run active even before `busy` propagates.
    const early = D.deriveAgents({
        parentId: "ses_parent",
        sessions: [childSession("ses_early", { busy: false, created: 1000, updated: 1000 })],
        runs: { ses_early: { startedAt: 1100, outcome: "running", at: 1100 } },
        now: 2000,
    });
    assert.equal(early[0].status, "running");
    assert.equal(early[0].startedAt, 1100);

    // Other parents' children never leak in.
    assert.deepEqual(D.deriveAgents({ parentId: "missing", sessions }), []);
    assert.deepEqual(D.deriveAgents({ parentId: "", sessions }), []);
});

test("agents: usage token totals accept cached and flat shapes", () => {
    assert.equal(D.totalUsageTokens({ input: 10, output: 5, reasoning: 1, cache: { read: 4, write: 2 } }), 22);
    assert.equal(D.totalUsageTokens({ input: 10, cacheRead: 4, cacheWrite: 2 }), 16);
    assert.equal(D.totalUsageTokens({ input: 0, output: 0 }), 0);
    assert.equal(D.totalUsageTokens({}), null);
    assert.equal(D.totalUsageTokens(null), null);
    assert.equal(D.totalUsageTokens("nope"), null);
});

// ---------------------------------------------------------------------------
// Todos and the bar above the composer

test("todos: sanitize input and count progress without cancelled items", () => {
    const items = D.cleanTodos([
        { content: "Done one", status: "completed" },
        { content: "Doing", status: "in_progress" },
        { content: "Later", status: "pending" },
        { content: "Dropped", status: "cancelled" },
        { content: "Odd", status: "toString" },
        { content: "   " },
        { content: "x".repeat(400), status: "pending" },
        ...Array.from({ length: 300 }, (_, i) => ({ content: `Extra ${i}`, status: "pending" })),
    ]);
    assert.equal(items.length, D.MAX_TODOS);
    assert.equal(items[0].content, "Done one");
    assert.equal(items[4].status, "pending");
    assert.equal(items[5].content.length, D.MAX_TODO_CONTENT);
    assert.equal(D.cleanTodos("nope"), undefined);

    const stats = D.todoStats(items.slice(0, 5));
    assert.equal(stats.completed, 1);
    assert.equal(stats.inProgress, 1);
    assert.equal(stats.pending, 2);
    assert.equal(stats.cancelled, 1);
    assert.equal(stats.total, 4);
    assert.equal(stats.ratio, 0.25);
    assert.equal(D.todoStats([]).total, 0);
});

test("bar: reported flow, running subagents and busy todos in priority order", () => {
    const flow = D.mergeFlow(null, {
        title: "Ship it",
        phase: "delegate",
        tasks: [{ title: "Scan repo" }, { title: "Fix bug" }],
    }, "x");
    const agents = [
        { id: "a1", status: "done", description: "Scan repo" },
        { id: "a2", status: "running", description: "Other task" },
    ];
    // Flow dominates while it exists; crew counts agents plus unstarted planned tasks.
    let bar = D.deriveBar({ session: parentSession(), flow, agents, todos: [], tr: TR });
    assert.equal(bar.mode, "flow");
    assert.equal(bar.title, "Ship it");
    assert.equal(bar.label, "Tasks 0/2");
    assert.equal(bar.percent, 0);
    assert.equal(bar.tone, "accent");
    assert.equal(bar.crew, 3);
    assert.equal(bar.canDismiss, true);

    bar = D.deriveBar({ session: parentSession(), flow: D.mergeFlow(flow, { done: 1 }, "x"), agents, tr: TR });
    assert.equal(bar.percent, 50);
    assert.equal(bar.label, "Tasks 1/2");
    bar = D.deriveBar({ session: parentSession(), flow: D.mergeFlow(flow, { finished: true }, "x"), agents, tr: TR });
    assert.equal(bar.percent, 100);
    assert.equal(bar.tone, "success");
    assert.equal(bar.canDismiss, true);

    // No flow: running subagents drive the bar; finished counts as done.
    bar = D.deriveBar({ session: parentSession(), flow: null, agents, todos: [], tr: TR });
    assert.equal(bar.mode, "agents");
    assert.equal(bar.label, "Agents 1/2");
    assert.equal(bar.percent, 50);
    assert.equal(bar.crew, 2);
    assert.equal(bar.canDismiss, false);
    assert.equal(bar.title, "Parent session");

    // No flow or running agents: busy session + live todo list drive the bar.
    const todos = [
        { content: "a", status: "completed" },
        { content: "b", status: "in_progress" },
        { content: "c", status: "pending" },
    ];
    bar = D.deriveBar({ session: parentSession(), flow: null, agents: [], todos, tr: TR });
    assert.equal(bar.mode, "todos");
    assert.equal(bar.label, "Tasks 1/3");
    assert.equal(bar.percent, 33);
    assert.equal(bar.crew, 2);
    // Idle sessions and finished lists hide the bar.
    assert.equal(D.deriveBar({ session: parentSession({ busy: false }), flow: null, agents: [], todos, tr: TR }), null);
    assert.equal(
        D.deriveBar({
            session: parentSession(),
            flow: null,
            agents: [],
            todos: [{ content: "a", status: "completed" }],
            tr: TR,
        }),
        null
    );
    assert.equal(D.deriveBar({ session: null, flow: null, agents: [], todos: [], tr: TR }), null);
});

// ---------------------------------------------------------------------------
// Formatting, bounded maps and i18n

test("format: tokens, cost and time are compact and stable", () => {
    assert.equal(D.fmtTokens(999), "999");
    assert.equal(D.fmtTokens(1500), "2k");
    assert.equal(D.fmtTokens(12000), "12k");
    assert.equal(D.fmtTokens(1500000), "1.5M");
    assert.equal(D.fmtTokens(-4), "0");
    assert.equal(D.fmtTokens(NaN), "0");
    assert.equal(D.fmtCost(0), "$0.00");
    assert.equal(D.fmtCost(0.1234), "$0.12");
    assert.equal(D.fmtCost(12.34), "$12.3");
    assert.equal(D.fmtCost(NaN), "$0.00");
    assert.equal(D.fmtTime(0), "0:00");
    assert.equal(D.fmtTime(65000), "1:05");
    assert.equal(D.fmtTime(3725000), "1:02:05");
    assert.equal(D.fmtTime(-5), "0:00");
    assert.equal(D.fmtPercent(0.333), "33%");
    assert.equal(D.fmtPercent(2), "100%");
    assert.equal(D.ctxPct(130000, 1000000), 13);
    assert.equal(D.ctxPct(130000, 200000), 65);
    assert.equal(D.ctxPct(10, 0), 0);
});

test("trimMap: keeps the newest records and drops unsafe keys", () => {
    const map = {
        __proto__: { at: 99 },
        constructor: { at: 99 },
        old: { at: 1 },
        mid: { at: 5 },
        new: { at: 10 },
    };
    // Build without the literal __proto__ setter quirk.
    const raw = {};
    raw.old = { at: 1 };
    raw.mid = { at: 5 };
    raw.new = { at: 10 };
    raw["__proto__"] = { at: 99 };
    raw.constructor = { at: 99 };
    const trimmed = D.trimMap(raw, 2);
    assert.deepEqual(Object.keys(trimmed).sort(), ["mid", "new"]);
    assert.equal(trimmed.mid.at, 5);
    assert.equal(trimmed.new.at, 10);
    const all = D.trimMap(map, 10);
    assert.equal(Object.prototype.hasOwnProperty.call(all, "constructor"), false);
    assert.equal(Object.keys(all).sort().join(","), "mid,new,old");
});

test("i18n: every message the window half asks for exists in en.json", () => {
    const source = readPluginSource("init.js");
    const keys = [...source.matchAll(/I18n\.T\("([^"]+)"/g)].map((m) => m[1]);
    assert.ok(keys.length > 20);
    for (const key of new Set(keys)) {
        assert.equal(typeof en[key], "string", `missing locale key ${key}`);
        assert.ok(en[key].length > 0, `empty locale key ${key}`);
    }
    for (const [key, value] of Object.entries(en)) {
        assert.equal(typeof value, "string", `locale key ${key} must be a string`);
        assert.ok(keys.includes(key), `unused locale key ${key}`);
    }
});

test("manifest and source: stores declared, no privileged capabilities or network use", () => {
    const toml = readPluginSource("plugin.toml");
    assert.match(toml, /^id = "savvy-progress"$/m);
    assert.match(toml, /^contract = "\d+\.\d+"$/m);
    assert.match(toml, /^version = "\d+\.\d+\.\d+"$/m);
    assert.equal(/^capabilities\s*=/m.test(toml), false, "plugin should not request privileged capabilities");

    const source = readPluginSource("init.js");
    const storeNames = [...source.matchAll(/Store\.(?:Value|Memory)\("([^"]+)"/g)].map((m) => m[1]);
    assert.ok(storeNames.length >= 6);
    for (const name of storeNames) {
        assert.match(toml, new RegExp(`\\[\\[stores\\]\\]\\nname = "${name}"`), `store ${name} not declared`);
    }
    for (const forbidden of ["Http.", "WebSocket.", "FetchAsync", "Process.", "network", "fetch("]) {
        assert.equal(source.includes(forbidden), false, `unexpected network/process use: ${forbidden}`);
    }
    // The window half must stay CommonJS (Psychoscript plugins have no ESM import/export).
    assert.equal(/^\s*(import|export)\s/m.test(source), false);
    assert.equal(/^\s*(import|export)\s/m.test(readPluginSource("derive.js")), false);
});
