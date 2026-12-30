// Pure Panda activity feedback: maps OpenCode session, message, tool and status events to a
// small set of helper overlay states, with cooldowns, anti-repetition and idle settling.
// Nothing here touches the host, the network or timers, so the rules are deterministic and
// directly testable. `activity.js` wires this to the plugin host and `app.js` sends the result.

// Exact event types the app half subscribes to with `Server.OnEvent`. Current-stream deltas
// (text/reasoning chunks, tool input/progress) are deliberately absent: we only need the
// lifecycle boundaries that say an agent started, is thinking/working, changed files, failed,
// completed or went idle. Legacy `message.*` names at the end are compatibility only; current
// servers do not emit them, and the reducer still dedupes and throttles if one ever arrives.
const ACTIVITY_EVENT_TYPES = Object.freeze([
    "session.created",
    "session.execution.started",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "session.status",
    "session.idle",
    "session.tool.called",
    "session.tool.success",
    "session.tool.failed",
    "session.step.started",
    "session.step.ended",
    "session.step.failed",
    "session.reasoning.started",
    "session.text.started",
    "session.retry.scheduled",
    "session.compaction.started",
    "session.compaction.ended",
    "session.compaction.failed",
    "session.error",
    // Compatibility with the older message event names. Current servers emit session.* events
    // above, so these listeners are usually silent; when present, they give the same signals.
    "message.updated",
    "message.part.updated",
]);

const TICK_INTERVAL_MS = 1000;

const DEFAULT_CONFIG = Object.freeze({
    // Quiet time after the last root-agent activity before Panda falls asleep.
    idleSleepyMs: 90000,
    // Minimum gap between low-priority (thinking/working) state changes.
    minGapMs: 900,
    // Found/pointing share one cooldown so a burst of tool completions or changed files rotates
    // at most once per window instead of cheering on every event.
    foundCooldownMs: 4000,
    foundHoldMs: 3200,
    errorCooldownMs: 5000,
    errorHoldMs: 4500,
    completeCooldownMs: 5000,
    completeHoldMs: 5000,
    sleepyCooldownMs: 30000,
    // A session that stopped reporting after this long no longer blocks idle/sleepy.
    runningStaleMs: 30 * 60 * 1000,
});

// Candidate overlay states per reaction kind, in rotation order. Found/pointing and
// celebrate/success deliberately differ each time so consecutive reactions never look identical.
const CANDIDATES = Object.freeze({
    thinking: Object.freeze(["thinking"]),
    working: Object.freeze(["working"]),
    found: Object.freeze(["found", "pointing"]),
    error: Object.freeze(["error"]),
    complete: Object.freeze(["celebrate", "success"]),
    sleepy: Object.freeze(["sleepy"]),
});

// Kinds that expire and settle on their own.
const TRANSIENT_KINDS = new Set(["found", "error", "complete"]);
// Found/pointing and error keep the stage until they expire; celebration may be replaced by a
// new run after the minimum gap so the next prompt feels responsive.
const HOLD_KINDS = new Set(["found", "error"]);
const CONTINUOUS_KINDS = new Set(["thinking", "working"]);

function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value) {
    return typeof value === "string" && value !== "" ? value : "";
}

function finiteNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sessionIdIn(value) {
    if (!isRecord(value)) return "";
    return nonEmpty(value.sessionID) || nonEmpty(value.sessionId) || nonEmpty(value.session_id);
}

function payloadOf(event) {
    const data = isRecord(event && event.data) ? event.data : {};
    // Most server events carry the payload directly. A few wrapped RPC-shaped events nest it
    // under `data`; unwrap only when the outer object has no session id of its own.
    if (sessionIdIn(data) === "" && isRecord(data.data)) return data.data;
    return data;
}

function statusKind(raw) {
    if (typeof raw === "string") return raw;
    if (isRecord(raw)) return nonEmpty(raw.type) || nonEmpty(raw.status);
    return "";
}

function action(kind, sessionId, extra) {
    if (!sessionId) return null;
    return Object.assign({ kind, sessionId }, extra || {});
}

/**
 * Turns one raw server event into a small normalized action, or null when it is irrelevant.
 * Pure and total: malformed events return null instead of throwing.
 */
function classifyActivityEvent(event) {
    if (!isRecord(event) || typeof event.type !== "string") return null;
    const type = event.type;
    const payload = payloadOf(event);
    const sid = sessionIdIn(payload) || nonEmpty(event.sessionId) || nonEmpty(event.sessionID);
    if (!sid && type !== "session.error") return null;

    switch (type) {
        case "session.created": {
            const parentID =
                nonEmpty(payload.parentID) ||
                nonEmpty(payload.parentId) ||
                nonEmpty(isRecord(payload.info) && payload.info.parentID);
            return parentID ? { kind: "child", sessionId: sid, parentId: parentID } : null;
        }
        case "session.execution.started":
            return action("start", sid);
        case "session.execution.succeeded":
            return action("complete", sid);
        case "session.execution.failed":
            return action("fail", sid, { final: true });
        case "session.execution.interrupted":
            return action("interrupt", sid, { reason: nonEmpty(payload.reason) });
        case "session.status": {
            const kind = statusKind(payload.status);
            if (kind === "busy" || kind === "idle" || kind === "retry" || kind === "error") {
                return action("status", sid, { status: kind });
            }
            return null;
        }
        case "session.idle":
            return action("status", sid, { status: "idle" });
        case "session.tool.called":
            return action("working", sid, { tool: nonEmpty(payload.name) });
        case "session.tool.success":
            return action("tool.done", sid, { tool: nonEmpty(payload.name) });
        case "session.tool.failed":
            return action("tool.failed", sid, { tool: nonEmpty(payload.name) });
        case "session.step.started":
        case "session.reasoning.started":
            return action("thinking", sid);
        case "session.step.ended": {
            const files = Array.isArray(payload.files) ? payload.files : [];
            return files.length > 0 ? action("files", sid, { count: files.length }) : action("activity", sid);
        }
        case "session.step.failed":
            return action("step.failed", sid);
        case "session.text.started":
            return action("working", sid);
        case "session.retry.scheduled":
            return action("retry", sid);
        case "session.compaction.started":
            return action("working", sid);
        case "session.compaction.ended":
            return action("activity", sid);
        case "session.compaction.failed":
            return action("error", sid);
        case "session.error":
            return sid ? action("fail", sid, { final: true }) : null;
        case "message.updated": {
            // Legacy v1 shape: { sessionID, info: { role, time: { completed }, error, finish } }.
            const info = isRecord(payload.info) ? payload.info : payload;
            if (nonEmpty(info.role) !== "assistant") return null;
            if (info.error != null) return action("fail", sid, { final: false, legacy: true });
            if (isRecord(info.time) && finiteNumber(info.time.completed) !== null) {
                return action("complete", sid, { legacy: true });
            }
            if (info.finish != null) return action("complete", sid, { legacy: true });
            return null;
        }
        case "message.part.updated": {
            // Legacy v1 shape: { sessionID, part: { type, tool, state: { status } } }.
            const part = isRecord(payload.part) ? payload.part : null;
            if (!part) return null;
            if (part.type === "tool") {
                const state = isRecord(part.state) ? part.state : {};
                const status = nonEmpty(state.status);
                if (status === "running") return action("working", sid, { tool: nonEmpty(part.tool) });
                if (status === "completed") return action("tool.done", sid, { tool: nonEmpty(part.tool) });
                if (status === "error") return action("tool.failed", sid, { tool: nonEmpty(part.tool) });
                return null;
            }
            if (part.type === "reasoning") return action("thinking", sid);
            return null;
        }
        default:
            return null;
    }
}

/** Builds the helper RPC body for one Panda overlay state. */
function pandaStateBody(state) {
    return { method: "panda.state", params: { state } };
}

/**
 * Stateful feedback reducer. Feed it events with `handle`, optional host session snapshots with
 * `handleSession`, and call `tick` periodically. Every method returns the next overlay state to
 * send, or null when nothing should be sent (cooldown, duplicate, subagent, no change).
 */
class PandaFeedback {
    constructor(options) {
        const opts = isRecord(options) ? options : {};
        this.nowFn = typeof opts.now === "function" ? opts.now : () => Date.now();
        this.config = Object.assign({}, DEFAULT_CONFIG);
        for (const key of Object.keys(DEFAULT_CONFIG)) {
            const value = finiteNumber(opts[key]);
            if (value !== null && value >= 0) this.config[key] = value;
        }
        this.childSessions = new Set();
        this.reset(this._clock());
    }

    _clock() {
        let value;
        try {
            value = this.nowFn();
        } catch (err) {
            value = 0;
        }
        return finiteNumber(value) === null ? 0 : value;
    }

    _time(options) {
        if (isRecord(options) && finiteNumber(options.now) !== null) return options.now;
        return this._clock();
    }

    /** Clears per-run activity (when Panda turns on) while remembering known subagent sessions. */
    reset(now) {
        const at = finiteNumber(now) === null ? this._clock() : now;
        this.running = new Map();
        this.lastActivityAt = at;
        this.current = { state: "idle", kind: "settled", startedAt: at, expiresAt: Infinity };
        this.lastState = "idle";
        this.lastEmitAt = -Infinity;
        this.lastAtByKind = { found: -Infinity, error: -Infinity, complete: -Infinity, sleepy: -Infinity };
        this.rotations = { found: 0, complete: 0 };
        this.sleepySent = false;
        return this;
    }

    _rememberChild(sessionId) {
        if (!sessionId || this.childSessions.has(sessionId)) return;
        this.childSessions.add(sessionId);
        if (this.childSessions.size > 1024) {
            const oldest = this.childSessions.values().next().value;
            if (oldest !== undefined) this.childSessions.delete(oldest);
        }
    }

    _markRunning(sessionId, at) {
        if (!this.running.has(sessionId) && this.running.size >= 256) {
            const oldest = this.running.keys().next().value;
            if (oldest !== undefined) this.running.delete(oldest);
        }
        this.running.set(sessionId, at);
    }

    _touch(sessionId, at) {
        this.lastActivityAt = at;
        this.sleepySent = false;
        if (sessionId && this.running.has(sessionId)) this.running.set(sessionId, at);
    }

    _pick(kind) {
        const list = CANDIDATES[kind];
        let index = this.rotations[kind] % list.length;
        if (list.length > 1 && list[index] === this.lastState) index = (index + 1) % list.length;
        this.rotations[kind] = (index + 1) % list.length;
        return list[index];
    }

    _emit(kind, state, at, holdMs) {
        const expiresAt = Number.isFinite(holdMs) && holdMs > 0 ? at + holdMs : Infinity;
        this.current = { state, kind, startedAt: at, expiresAt };
        this.lastState = state;
        this.lastEmitAt = at;
        if (Object.prototype.hasOwnProperty.call(this.lastAtByKind, kind)) this.lastAtByKind[kind] = at;
        return state;
    }

    _settle(state, at) {
        if (state === this.lastState) {
            this.current = { state, kind: "settled", startedAt: this.current.startedAt, expiresAt: Infinity };
            return null;
        }
        this.current = { state, kind: "settled", startedAt: at, expiresAt: Infinity };
        this.lastState = state;
        this.lastEmitAt = at;
        return state;
    }

    _holding(at) {
        const current = this.current;
        return Boolean(current && current.expiresAt > at && HOLD_KINDS.has(current.kind));
    }

    _reactContinuous(kind, state, at) {
        // Fresh found/pointing/error reactions play out first; tick then settles to working.
        if (this._holding(at)) return null;
        if (state === this.lastState) return null;
        const current = this.current;
        const flapping = current.state === "thinking" || current.state === "working";
        if (flapping && at - this.lastEmitAt < this.config.minGapMs) return null;
        return this._emit(kind, state, at, 0);
    }

    _reactFound(at) {
        const current = this.current;
        if (current && current.expiresAt > at) {
            // Never cut off an error, celebration or the previous found/pointing hold.
            if (current.kind === "error" || current.kind === "complete" || current.kind === "found") return null;
        }
        if (at - this.lastAtByKind.found < this.config.foundCooldownMs) return null;
        return this._emit("found", this._pick("found"), at, this.config.foundHoldMs);
    }

    _reactError(at) {
        if (this.lastState === "error") return null;
        if (at - this.lastAtByKind.error < this.config.errorCooldownMs) return null;
        return this._emit("error", "error", at, this.config.errorHoldMs);
    }

    _reactComplete(at) {
        if (at - this.lastAtByKind.complete < this.config.completeCooldownMs) return null;
        return this._emit("complete", this._pick("complete"), at, this.config.completeHoldMs);
    }

    _finishSession(sessionId, at) {
        this.running.delete(sessionId);
        this._touch(sessionId, at);
        // Another root session is still running: hold the celebration for the last one to finish.
        if (this.running.size > 0) return this._reactContinuous("working", "working", at);
        return this._reactComplete(at);
    }

    _status(kind, sessionId, at) {
        if (kind === "busy" || kind === "waiting") {
            const known = this.running.has(sessionId);
            this._markRunning(sessionId, at);
            this._touch(sessionId, at);
            if (known) return null;
            // Waiting for permission/input is still active work; show working rather than sleepy.
            if (kind === "waiting") return this._reactContinuous("working", "working", at);
            return this._reactContinuous("thinking", "thinking", at);
        }
        if (kind === "retry") {
            this._markRunning(sessionId, at);
            this._touch(sessionId, at);
            return this._reactError(at);
        }
        if (kind === "error") {
            this.running.delete(sessionId);
            this._touch(sessionId, at);
            return this._reactError(at);
        }
        if (kind === "idle") {
            if (!this.running.has(sessionId)) return null;
            return this._finishSession(sessionId, at);
        }
        return null;
    }

    _apply(classified, at) {
        const id = classified.sessionId;
        switch (classified.kind) {
            case "start":
            case "thinking":
                this._markRunning(id, at);
                this._touch(id, at);
                return this._reactContinuous("thinking", "thinking", at);
            case "working":
                this._markRunning(id, at);
                this._touch(id, at);
                return this._reactContinuous("working", "working", at);
            case "tool.done":
            case "files":
                this._touch(id, at);
                return this._reactFound(at);
            case "tool.failed":
            case "step.failed":
            case "retry":
                this._markRunning(id, at);
                this._touch(id, at);
                return this._reactError(at);
            case "error":
                this._markRunning(id, at);
                this._touch(id, at);
                return this._reactError(at);
            case "fail":
                if (classified.final !== false) this.running.delete(id);
                this._touch(id, at);
                return this._reactError(at);
            case "complete":
                return this._finishSession(id, at);
            case "interrupt": {
                if (classified.reason === "shutdown") {
                    this.running.delete(id);
                    return null;
                }
                this.running.delete(id);
                this._touch(id, at);
                return this._settle(this.running.size > 0 ? "working" : "idle", at);
            }
            case "status":
                return this._status(classified.status, id, at);
            case "activity":
                this._touch(id, at);
                return null;
            default:
                return null;
        }
    }

    /** True once a session id is known to belong to a subagent. */
    isChild(sessionId) {
        return typeof sessionId === "string" && this.childSessions.has(sessionId);
    }

    /**
     * Seeds the running set from a `Sessions.List()` snapshot when Panda turns on mid-run, so an
     * already busy root session neither triggers sleepy nor looks finished. The first tick turns
     * this into a working state; no state is emitted directly here.
     */
    seedBusySessions(sessions, now) {
        if (!Array.isArray(sessions)) return;
        const at = finiteNumber(now) === null ? this._clock() : now;
        for (const session of sessions) {
            if (!isRecord(session)) continue;
            const id = nonEmpty(session.id);
            if (!id) continue;
            const parentId = nonEmpty(session.parentId) || nonEmpty(session.parentID);
            if (parentId) {
                this._rememberChild(id);
                continue;
            }
            if (this.childSessions.has(id)) continue;
            const status = nonEmpty(session.status);
            if (status === "error") continue;
            const busy =
                session.busy === true ||
                status === "busy" ||
                status === "waiting-permission" ||
                status === "waiting-question" ||
                status === "retry";
            if (busy) this._markRunning(id, at);
        }
    }

    /** Handles one server event. `options.child` marks a session already known to be a subagent. */
    handle(event, options) {
        const opts = isRecord(options) ? options : {};
        const at = this._time(opts);
        const classified = classifyActivityEvent(event);
        if (!classified) return null;
        const id = classified.sessionId;
        if (classified.kind === "child") {
            this._rememberChild(id);
            return null;
        }
        if (!id) return null;
        if (opts.child === true) {
            this._rememberChild(id);
            return null;
        }
        if (this.childSessions.has(id)) return null;
        return this._apply(classified, at);
    }

    /** Handles one `Sessions.Changed` snapshot (busy/status transitions) as a status event. */
    handleSession(session, options) {
        if (!isRecord(session)) return null;
        const opts = isRecord(options) ? options : {};
        const id = nonEmpty(session.id);
        if (!id) return null;
        const parentId = nonEmpty(session.parentId) || nonEmpty(session.parentID);
        if (parentId) {
            this._rememberChild(id);
            return null;
        }
        if (opts.child === true || this.childSessions.has(id)) {
            this._rememberChild(id);
            return null;
        }
        const at = this._time(opts);
        const status = nonEmpty(session.status);
        if (status === "error") return this._status("error", id, at);
        if (status === "waiting-permission" || status === "waiting-question") {
            return this._status("waiting", id, at);
        }
        if (status === "busy" || session.busy === true) return this._status("busy", id, at);
        if (status === "idle" || session.busy === false) return this._status("idle", id, at);
        return null;
    }

    /** Periodic pump: settles expired reactions, recovers stale runs, emits sleepy after quiet. */
    tick(now) {
        const at = finiteNumber(now) === null ? this._clock() : now;
        const staleBefore = at - this.config.runningStaleMs;
        for (const [id, seenAt] of Array.from(this.running.entries())) {
            if (seenAt <= staleBefore) this.running.delete(id);
        }

        const current = this.current;
        if (this.running.size === 0 && CONTINUOUS_KINDS.has(current.kind)) {
            return this._settle("idle", at);
        }
        if (TRANSIENT_KINDS.has(current.kind) && current.expiresAt <= at) {
            return this._settle(this.running.size > 0 ? "working" : "idle", at);
        }
        if (this.running.size === 0 && current.kind === "settled" && current.state === "working") {
            return this._settle("idle", at);
        }
        if (this.running.size > 0 && current.kind === "settled" && current.state === "idle") {
            return this._settle("working", at);
        }
        if (
            this.running.size === 0 &&
            this.current.kind === "settled" &&
            this.current.state === "idle" &&
            !this.sleepySent &&
            at - this.lastActivityAt >= this.config.idleSleepyMs &&
            at - this.lastAtByKind.sleepy >= this.config.sleepyCooldownMs
        ) {
            this.sleepySent = true;
            return this._emit("sleepy", "sleepy", at, Infinity);
        }
        return null;
    }

    snapshot(now) {
        return {
            state: this.current.state,
            kind: this.current.kind,
            running: Array.from(this.running.keys()),
            childSessions: this.childSessions.size,
            lastActivityAt: this.lastActivityAt,
            sleepy: this.current.kind === "sleepy",
            at: finiteNumber(now) === null ? this._clock() : now,
        };
    }
}

module.exports = {
    ACTIVITY_EVENT_TYPES,
    DEFAULT_CONFIG,
    TICK_INTERVAL_MS,
    PandaFeedback,
    classifyActivityEvent,
    pandaStateBody,
};
