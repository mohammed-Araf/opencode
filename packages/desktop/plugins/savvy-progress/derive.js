// Pure state and formatting helpers for the Savvy Progress plugin. Everything here is
// deterministic and side-effect free so it can be unit-tested outside the plugin host.

"use strict";

const MAX_TASKS = 200;
const MAX_AFTER = 20;
const MAX_TITLE = 120;
const MAX_NOTE = 80;
const MAX_TODO_CONTENT = 200;
const MAX_TODOS = 200;
const MAX_AGENTS = 200;
const MAX_STEPS_KEPT = 500;
const MAX_RUNS_KEPT = 500;
const MAX_USAGE_KEPT = 500;
const MAX_TODOS_KEPT = 200;
const MAX_FLOWS_KEPT = 100;

const PHASES = ["plan", "design", "delegate", "review", "close"];
const TIERS = ["fable", "heavy", "careful", "medium", "light"];
const TODO_STATUSES = ["pending", "in_progress", "completed", "cancelled"];

function isObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isSafeKey(k) {
    return (
        typeof k === "string" &&
        k.length > 0 &&
        k !== "__proto__" &&
        k !== "constructor" &&
        k !== "prototype"
    );
}

function str(v) {
    return typeof v === "string" ? v : "";
}

function finite(v) {
    return typeof v === "number" && Number.isFinite(v);
}

function numOr(v, fallback) {
    return finite(v) ? v : fallback;
}

function toInt(v) {
    if (finite(v)) return Math.round(v);
    if (typeof v === "string" && v.trim() !== "") {
        const n = Number(v);
        if (Number.isFinite(n)) return Math.round(n);
    }
    return null;
}

function clamp(n, lo, hi) {
    return Math.min(hi, Math.max(lo, n));
}

function clip(s, max) {
    const text = typeof s === "string" ? s : String(s == null ? "" : s);
    if (text.length <= max) return text;
    return text.slice(0, Math.max(1, max - 1)) + "…";
}

function norm(s) {
    return str(s).toLowerCase().replace(/\s+/g, " ").trim();
}

function tierName(v) {
    const t = str(v).trim().toLowerCase().replace(/^savvy-/, "").trim();
    return TIERS.indexOf(t) !== -1 ? t : "";
}

// ---------------------------------------------------------------------------
// Reported flow (the orchestrator's `savvy-progress_progress` tool).

function blankFlow() {
    return { title: "", total: 0, done: 0, running: 0, phase: "plan", isFinished: false, tasks: [] };
}

function cleanTasks(tasks) {
    if (!Array.isArray(tasks)) return undefined;
    const out = [];
    for (const t of tasks) {
        if (out.length >= MAX_TASKS) break;
        if (!isObject(t)) continue;
        const title = str(t.title).trim();
        if (!title) continue;
        const after = [];
        if (Array.isArray(t.after)) {
            for (const n of t.after) {
                if (after.length >= MAX_AFTER) break;
                if (finite(n) && Math.floor(n) === n && n > 0) after.push(n);
            }
        }
        out.push({ title: clip(title, MAX_TITLE), tier: tierName(t.tier), after });
    }
    return out;
}

function normalizeFlow(raw) {
    if (!isObject(raw)) return null;
    const tasks = cleanTasks(raw.tasks) || [];
    const total = clamp(toInt(raw.total) == null ? 0 : toInt(raw.total), 0, MAX_TASKS);
    const rawDone = toInt(raw.done);
    const done = Math.min(total || Infinity, Math.max(0, rawDone == null ? 0 : rawDone));
    const finished = raw.isFinished === true;
    const phaseRaw = str(raw.phase);
    const phase = PHASES.indexOf(phaseRaw) !== -1 ? phaseRaw : "plan";
    return {
        title: clip(str(raw.title), MAX_TITLE),
        total,
        done,
        running: Math.max(0, toInt(raw.running) == null ? 0 : toInt(raw.running)),
        phase: finished ? "close" : phase,
        isFinished: finished,
        tasks,
    };
}

function isNewFlow(prev, input) {
    const p = normalizeFlow(prev);
    if (!p || p.isFinished) return true;
    if (!isObject(input) || typeof input.title !== "string") return false;
    return clip(input.title.trim(), MAX_TITLE) !== p.title;
}

function mergeFlow(prev, input, fallbackTitle) {
    const p = normalizeFlow(prev);
    const i = isObject(input) ? input : {};
    const titleIn = typeof i.title === "string" ? i.title.trim() : undefined;
    const nextIsNew = !p || p.isFinished || (titleIn !== undefined && clip(titleIn, MAX_TITLE) !== p.title);
    const base = nextIsNew ? blankFlow() : p;
    const incomingTasks = cleanTasks(i.tasks);
    const tasks = incomingTasks !== undefined ? incomingTasks : base.tasks;
    const totalIn = toInt(i.total);
    const rawTotal = totalIn != null ? totalIn : Array.isArray(i.tasks) ? tasks.length : base.total;
    const total = clamp(rawTotal, 0, MAX_TASKS);
    const doneIn = toInt(i.done);
    const done = Math.min(total || Infinity, Math.max(0, doneIn != null ? doneIn : base.done));
    const phaseIn = typeof i.phase === "string" ? i.phase : "";
    const phase = PHASES.indexOf(phaseIn) !== -1 ? phaseIn : base.phase;
    const finished = i.finished === true;
    const title = clip(titleIn || base.title || (typeof fallbackTitle === "string" ? fallbackTitle.trim() : ""), MAX_TITLE);
    return {
        title,
        total,
        done,
        running: base.running,
        phase: finished ? "close" : phase,
        isFinished: finished,
        tasks,
    };
}

function flowLabel(flow, tr) {
    const f = normalizeFlow(flow) || blankFlow();
    const t = isObject(tr) ? tr : {};
    if (f.isFinished) return t.done || "Done";
    if (f.phase === "plan") return t.plan || "Plan";
    if (f.phase === "design") return t.design || "Design";
    const count = f.total ? `${f.done}/${f.total}` : `${f.running} ${t.busy || "running"}`;
    const word = f.phase === "review" ? t.review || "Review" : t.tasks || "Tasks";
    return `${word} ${count}`;
}

function flowRatio(flow) {
    const f = normalizeFlow(flow);
    if (!f) return 0;
    if (f.isFinished) return 1;
    if (!f.total) return 0;
    return clamp(f.done / f.total, 0, 1);
}

function plannedOf(flow, agents) {
    const f = normalizeFlow(flow);
    if (!f || f.isFinished) return [];
    const started = {};
    for (const a of Array.isArray(agents) ? agents : []) {
        if (!isObject(a)) continue;
        const key = norm(a.description || "");
        if (key && isSafeKey(key)) started[key] = true;
    }
    const out = [];
    for (let i = 0; i < f.tasks.length; i++) {
        const t = f.tasks[i];
        const key = norm(t.title);
        if (key && isSafeKey(key) && started[key]) continue;
        out.push({ title: t.title, tier: t.tier, after: t.after, n: i + 1 });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Worker step reports (the subagent's `savvy-progress_step` tool).

function cleanStep(prev, input) {
    const p = isObject(prev) ? prev : {};
    const i = isObject(input) ? input : {};
    const prevTotal = toInt(p.total);
    const prevDone = toInt(p.done);
    const inTotal = toInt(i.total);
    const total = Math.min(100000, Math.max(0, inTotal != null ? inTotal : prevTotal != null ? prevTotal : 0));
    const inDone = toInt(i.done);
    const rawDone = Math.max(0, inDone != null ? inDone : prevDone != null ? prevDone : 0);
    const done = total ? Math.min(total, rawDone) : rawDone;
    const noteRaw = typeof i.note === "string" ? i.note.trim() : "";
    const note = noteRaw ? clip(noteRaw, MAX_NOTE) : "";
    return { done, total, note };
}

// True when the calling session is a subagent (a child session), from the window's session
// record or, when the child is not known there, from the MCP call context (targetSessionId is
// an open or routed ancestor when a subagent calls).
function isSubagentCaller(self, context) {
    if (isObject(self) && typeof self.parentId === "string" && self.parentId !== "") return true;
    const sid = isObject(context) ? str(context.sessionId) : "";
    const target = isObject(context) ? str(context.targetSessionId) : "";
    return Boolean(sid && target && sid !== target);
}

// ---------------------------------------------------------------------------
// Subagents from real session records and usage events.

function totalUsageTokens(raw) {
    if (!isObject(raw)) return null;
    const cache = isObject(raw.cache) ? raw.cache : null;
    const readRaw = raw.cacheRead !== undefined ? raw.cacheRead : cache ? cache.read : undefined;
    const writeRaw = raw.cacheWrite !== undefined ? raw.cacheWrite : cache ? cache.write : undefined;
    const fields = [raw.input, raw.output, raw.reasoning, readRaw, writeRaw];
    if (!fields.some((v) => finite(v))) return null;
    let sum = 0;
    for (const v of fields) if (finite(v) && v > 0) sum += v;
    return sum;
}

function sessionContextTokens(session) {
    if (!isObject(session)) return 0;
    const total = totalUsageTokens(session.usage);
    return total == null ? 0 : total;
}

function ctxPct(contextTokens, contextMax) {
    if (!finite(contextMax) || contextMax <= 0) return 0;
    const used = finite(contextTokens) ? contextTokens : 0;
    return clamp(Math.round((used / contextMax) * 100), 0, 100);
}

function deriveAgents(opts) {
    const o = isObject(opts) ? opts : {};
    const parentId = str(o.parentId);
    if (!parentId) return [];
    const sessions = Array.isArray(o.sessions) ? o.sessions : [];
    const steps = isObject(o.steps) ? o.steps : {};
    const runs = isObject(o.runs) ? o.runs : {};
    const usage = isObject(o.usage) ? o.usage : {};
    const now = finite(o.now) ? o.now : 0;
    const contextLimit = typeof o.contextLimit === "function" ? o.contextLimit : () => 0;

    const children = [];
    for (const s of sessions) {
        if (!isObject(s) || typeof s.id !== "string" || !s.id || !isSafeKey(s.id)) continue;
        if (s.parentId !== parentId) continue;
        children.push(s);
    }
    const startOf = (s) => {
        const run = isObject(runs[s.id]) ? runs[s.id] : null;
        return numOr(run && run.startedAt, numOr(s.created, numOr(s.updated, 0)));
    };
    children.sort((a, b) => {
        const ta = startOf(a);
        const tb = startOf(b);
        if (ta !== tb) return ta - tb;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    const limited = children.length > MAX_AGENTS ? children.slice(children.length - MAX_AGENTS) : children;

    const out = [];
    const rounds = {};
    for (const s of limited) {
        const run = isObject(runs[s.id]) ? runs[s.id] : null;
        const usageRec = isObject(usage[s.id]) ? usage[s.id] : null;
        const step = isObject(steps[s.id]) ? steps[s.id] : null;

        const active =
            s.busy === true ||
            s.status === "busy" ||
            s.status === "waiting-permission" ||
            s.status === "waiting-question";
        let status = "done";
        if (active) status = "running";
        else if (s.status === "error" || (finite(s.lastErrorStatus) && s.lastErrorStatus > 0)) status = "failed";
        else if (run && run.outcome === "running" && !finite(run.endedAt)) status = "running";
        else if (run && (run.outcome === "failed" || run.outcome === "interrupted")) status = "failed";

        const startedAt = Math.max(0, startOf(s) || now);
        let endedAt;
        if (status !== "running") {
            endedAt = Math.max(startedAt, numOr(run && run.endedAt, numOr(s.updated, now)));
        }

        const providerId = str(s.usageProviderId) || str(s.providerId);
        const model = str(s.usageModelId) || str(s.modelId);
        let contextMax = 0;
        if (model) {
            try {
                const limit = contextLimit(providerId, model, s);
                if (finite(limit) && limit > 0) contextMax = limit;
            } catch (err) {
                contextMax = 0;
            }
        }
        const contextTokens = sessionContextTokens(s);
        const cumulativeTokens =
            usageRec && finite(usageRec.tokens) && usageRec.tokens >= 0 ? usageRec.tokens : null;
        const tokens = cumulativeTokens != null ? cumulativeTokens : contextTokens;
        const costUsd =
            usageRec && finite(usageRec.cost) && usageRec.cost >= 0
                ? usageRec.cost
                : finite(s.cost) && s.cost >= 0
                  ? s.cost
                  : 0;

        const description = str(s.title).trim() || str(s.agent) || s.id;
        const roundKey = norm(description);
        if (roundKey && isSafeKey(roundKey)) rounds[roundKey] = (rounds[roundKey] || 0) + 1;
        const round = roundKey && isSafeKey(roundKey) ? rounds[roundKey] : 1;

        let stepTotal = 0;
        let stepDone = 0;
        let stepNote = "";
        if (step) {
            const t = toInt(step.total);
            const d = toInt(step.done);
            stepTotal = Math.max(0, t == null ? 0 : t);
            stepDone = Math.max(0, d == null ? 0 : d);
            if (stepTotal) stepDone = Math.min(stepTotal, stepDone);
            stepNote = str(step.note);
        }

        out.push({
            id: s.id,
            type: str(s.agent) || "subagent",
            description,
            providerId,
            model,
            effort: str(s.variant),
            status,
            startedAt,
            endedAt,
            contextTokens,
            contextMax,
            tokens,
            tokensCumulative: cumulativeTokens != null,
            costUsd,
            round,
            stepDone,
            stepTotal,
            stepNote,
        });
    }
    return out;
}

function progressOf(agent) {
    if (!isObject(agent)) return null;
    if (agent.status === "done") return 1;
    const total = numOr(agent.stepTotal, 0);
    if (total > 0) return clamp(numOr(agent.stepDone, 0) / total, 0, 1);
    return null;
}

function agentElapsed(agent, at) {
    if (!isObject(agent)) return 0;
    const started = numOr(agent.startedAt, 0);
    const end = finite(agent.endedAt) ? agent.endedAt : Math.max(finite(at) ? at : started, started);
    return Math.max(0, end - started);
}

function totals(agents, at) {
    const list = Array.isArray(agents) ? agents : [];
    let cost = 0;
    let tokens = 0;
    let start = Infinity;
    let end = -Infinity;
    let count = 0;
    for (const a of list) {
        if (!isObject(a)) continue;
        count++;
        cost += Math.max(0, numOr(a.costUsd, 0));
        tokens += Math.max(0, numOr(a.tokens, 0));
        const s = numOr(a.startedAt, 0);
        const e = finite(a.endedAt) ? a.endedAt : Math.max(finite(at) ? at : s, s);
        if (s < start) start = s;
        if (e > end) end = e;
    }
    return { cost, tokens, time: count ? Math.max(0, end - start) : 0 };
}

// ---------------------------------------------------------------------------
// Todos from the server's `todowrite` tool input.

function cleanTodos(raw) {
    if (!Array.isArray(raw)) return undefined;
    const out = [];
    for (const item of raw) {
        if (out.length >= MAX_TODOS) break;
        if (!isObject(item)) continue;
        const content = str(item.content).trim();
        if (!content) continue;
        const status = TODO_STATUSES.indexOf(item.status) !== -1 ? item.status : "pending";
        out.push({ content: clip(content, MAX_TODO_CONTENT), status });
    }
    return out;
}

function todoStats(items) {
    const stats = { total: 0, completed: 0, inProgress: 0, pending: 0, cancelled: 0, ratio: 0 };
    for (const item of Array.isArray(items) ? items : []) {
        if (!isObject(item)) continue;
        if (item.status === "completed") stats.completed++;
        else if (item.status === "in_progress") stats.inProgress++;
        else if (item.status === "cancelled") stats.cancelled++;
        else stats.pending++;
    }
    stats.total = stats.completed + stats.inProgress + stats.pending;
    stats.ratio = stats.total > 0 ? stats.completed / stats.total : 0;
    return stats;
}

// ---------------------------------------------------------------------------
// The bar above the composer: a reported flow, else running subagents, else the session's
// live todo list while it is busy. Null hides the bar.

function deriveBar(input) {
    const o = isObject(input) ? input : {};
    const tr = isObject(o.tr) ? o.tr : {};
    const session = isObject(o.session) ? o.session : null;
    const flow = normalizeFlow(o.flow);
    const agents = Array.isArray(o.agents) ? o.agents : [];
    const todos = Array.isArray(o.todos) ? o.todos : [];
    const busy = Boolean(session && (session.busy === true || session.status === "busy"));
    const running = agents.filter((a) => isObject(a) && a.status === "running").length;
    const fallbackTitle =
        (session && str(session.title).trim()) || tr.title || "Progress";

    if (flow) {
        const withRunning = { ...flow, running };
        const planned = plannedOf(flow, agents);
        const ratio = flowRatio(flow);
        return {
            mode: "flow",
            title: flow.title || fallbackTitle,
            label: flowLabel(withRunning, tr),
            ratio,
            percent: Math.round(ratio * 100),
            tone: flow.isFinished ? "success" : "accent",
            crew: agents.length + planned.length,
            canDismiss: true,
        };
    }
    if (running > 0) {
        const total = agents.length;
        const done = agents.filter((a) => isObject(a) && a.status === "done").length;
        const ratio = total > 0 ? done / total : 0;
        return {
            mode: "agents",
            title: fallbackTitle,
            label: `${tr.agents || "Agents"} ${done}/${total}`,
            ratio,
            percent: Math.round(ratio * 100),
            tone: "accent",
            crew: total,
            canDismiss: false,
        };
    }
    const stats = todoStats(todos);
    if (busy && stats.total > 0 && stats.inProgress + stats.pending > 0) {
        const ratio = stats.ratio;
        return {
            mode: "todos",
            title: fallbackTitle,
            label: `${tr.tasks || "Tasks"} ${stats.completed}/${stats.total}`,
            ratio,
            percent: Math.round(ratio * 100),
            tone: ratio >= 1 ? "success" : "accent",
            crew: stats.inProgress + stats.pending,
            canDismiss: false,
        };
    }
    return null;
}

// ---------------------------------------------------------------------------
// Formatting.

function fmtTokens(n) {
    const v = Math.max(0, finite(n) ? n : 0);
    if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
    if (v >= 1e3) return `${Math.round(v / 1e3)}k`;
    return `${Math.round(v)}`;
}

function fmtCost(usd) {
    const v = Math.max(0, finite(usd) ? usd : 0);
    return `$${v < 10 ? v.toFixed(2) : v.toFixed(1)}`;
}

function fmtTime(ms) {
    const total = Math.max(0, Math.round((finite(ms) ? ms : 0) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function fmtPercent(ratio) {
    const r = clamp(finite(ratio) ? ratio : 0, 0, 1);
    return `${Math.round(r * 100)}%`;
}

// Keeps the newest `max` entries of a plain id -> record map (by `.at`, `.endedAt`, `.startedAt`).
function trimMap(map, max) {
    const src = isObject(map) ? map : {};
    const keys = Object.keys(src).filter(isSafeKey);
    const limit = Math.max(0, toInt(max) == null ? 0 : toInt(max));
    if (keys.length <= limit) {
        const same = {};
        for (const k of keys) same[k] = src[k];
        return same;
    }
    const scored = keys.map((k) => {
        const v = isObject(src[k]) ? src[k] : {};
        const t = numOr(v.at, numOr(v.endedAt, numOr(v.startedAt, 0)));
        return { k, t };
    });
    scored.sort((a, b) => a.t - b.t || (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
    const out = {};
    for (const item of scored.slice(scored.length - limit)) out[item.k] = src[item.k];
    return out;
}

module.exports = {
    MAX_TASKS,
    MAX_AFTER,
    MAX_TITLE,
    MAX_NOTE,
    MAX_TODO_CONTENT,
    MAX_TODOS,
    MAX_AGENTS,
    MAX_STEPS_KEPT,
    MAX_RUNS_KEPT,
    MAX_USAGE_KEPT,
    MAX_TODOS_KEPT,
    MAX_FLOWS_KEPT,
    PHASES,
    TIERS,
    TODO_STATUSES,
    isObject,
    isSafeKey,
    clip,
    norm,
    tierName,
    blankFlow,
    cleanTasks,
    normalizeFlow,
    isNewFlow,
    mergeFlow,
    flowLabel,
    flowRatio,
    plannedOf,
    cleanStep,
    isSubagentCaller,
    totalUsageTokens,
    sessionContextTokens,
    ctxPct,
    deriveAgents,
    progressOf,
    agentElapsed,
    totals,
    cleanTodos,
    todoStats,
    deriveBar,
    fmtTokens,
    fmtCost,
    fmtTime,
    fmtPercent,
    trimMap,
};
