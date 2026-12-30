// Host wiring for Panda's activity reactions. The app half gives us the host's `Server` and
// `Sessions` services (when present) and a `send` callback; everything here is best-effort:
// missing services, missing event methods, throwing callbacks and disconnected signals are all
// swallowed so Panda's toggle and helper lifecycle never depend on activity events.
//
// Only active while `enabled()` is true (the helper is running and Panda is toggled on). The
// link never starts, pings, or stops the helper itself.

const {
    ACTIVITY_EVENT_TYPES,
    TICK_INTERVAL_MS,
    PandaFeedback,
    pandaStateBody,
} = require("./feedback.js");

const TICK_SECONDS = TICK_INTERVAL_MS / 1000;

function sessionIdOfEvent(event) {
    const data = event && typeof event.data === "object" && event.data !== null ? event.data : null;
    if (data) {
        for (const key of ["sessionID", "sessionId", "session_id"]) {
            if (typeof data[key] === "string" && data[key] !== "") return data[key];
        }
    }
    return "";
}

function lookupSession(sessions, sessionId, serverId) {
    if (!sessions || typeof sessions.Get !== "function" || !sessionId) return null;
    if (typeof serverId === "string" && serverId !== "") {
        try {
            const scoped = sessions.Get(sessionId, serverId);
            if (scoped != null) return scoped;
        } catch (err) {
            // Server-scoped lookup is optional; fall through to the unscoped read.
        }
    }
    try {
        return sessions.Get(sessionId);
    } catch (err) {
        return null;
    }
}

function isChildSession(sessions, sessionId, serverId) {
    const session = lookupSession(sessions, sessionId, serverId);
    if (!session || typeof session !== "object") return false;
    return (
        (typeof session.parentId === "string" && session.parentId !== "") ||
        (typeof session.parentID === "string" && session.parentID !== "")
    );
}

/**
 * Subscribes to the host's session/message/tool/status events and feeds a PandaFeedback reducer.
 * Options:
 *   server, sessions  host services (either may be null/missing)
 *   enabled()         true only while the helper is on; checked before every reaction
 *   send(state)       called with each next overlay state
 *   now()             clock in ms (defaults to Date.now)
 *   config            optional PandaFeedback overrides (for tests)
 */
function connectActivity(options) {
    const opts = options && typeof options === "object" ? options : {};
    const server = opts.server || null;
    const sessions = opts.sessions || null;
    const clock = typeof opts.now === "function" ? opts.now : () => Date.now();
    const engine = new PandaFeedback(Object.assign({}, opts.config || {}, { now: clock }));
    const connections = [];
    let disposed = false;

    function active() {
        if (disposed) return false;
        try {
            return typeof opts.enabled === "function" && opts.enabled() === true;
        } catch (err) {
            return false;
        }
    }

    function deliver(state) {
        if (state == null || !active()) return;
        try {
            if (typeof opts.send === "function") opts.send(state);
        } catch (err) {
            // Soft feedback must never propagate failures into the plugin host.
        }
    }

    function safeConnect(signal, handler) {
        try {
            if (!signal || typeof signal.Connect !== "function") return;
            const connection = signal.Connect((...args) => {
                try {
                    handler(...args);
                } catch (err) {
                    // Swallow handler failures; one bad event never breaks the subscription.
                }
            });
            if (connection) connections.push(connection);
        } catch (err) {
            // A signal that refuses subscriptions simply contributes no feedback.
        }
    }

    function serverIdOf(event) {
        if (!event || typeof event !== "object") return "";
        if (typeof event.serverId === "string" && event.serverId !== "") return event.serverId;
        if (typeof event.server === "string" && event.server !== "") return event.server;
        return "";
    }

    function handleEvent(event) {
        if (!active()) return;
        try {
            const sessionId = sessionIdOfEvent(event);
            const child = sessionId !== "" && isChildSession(sessions, sessionId, serverIdOf(event));
            deliver(engine.handle(event, { now: clock(), child }));
        } catch (err) {
            // Ignore malformed or unexpected events entirely.
        }
    }

    function handleSession(session) {
        if (!active()) return;
        try {
            // `Sessions.Changed` payloads are compact and may omit parentId, so resolve child
            // status from Sessions.Get when needed; known children skip the lookup.
            const id = session && typeof session.id === "string" ? session.id : "";
            const child = id !== "" && !engine.isChild(id) && isChildSession(sessions, id, "");
            deliver(engine.handleSession(session, { now: clock(), child }));
        } catch (err) {
            // Ignore malformed session snapshots.
        }
    }

    function tick() {
        if (!active()) return;
        try {
            deliver(engine.tick(clock()));
        } catch (err) {
            // Tick failures are swallowed; the next tick retries.
        }
    }

    function reset() {
        try {
            const at = clock();
            engine.reset(at);
            // If Panda is switched on in the middle of a run, pick up busy root sessions from
            // the host's current list so sleepy is not emitted while the agent is still working.
            if (sessions && typeof sessions.List === "function") {
                let list = null;
                try {
                    list = sessions.List({ server: "*" });
                } catch (err) {
                    list = null;
                }
                if (!Array.isArray(list)) {
                    try {
                        list = sessions.List();
                    } catch (err) {
                        list = null;
                    }
                }
                if (Array.isArray(list)) engine.seedBusySessions(list, at);
            }
        } catch (err) {
            // Reset is best-effort; the reducer's own reset cannot normally throw.
        }
    }

    function dispose() {
        disposed = true;
        for (const connection of connections.splice(0)) {
            try {
                if (connection && typeof connection.Disconnect === "function") connection.Disconnect();
            } catch (err) {
                // Already disconnected with the plugin half.
            }
        }
    }

    if (server && typeof server.OnEvent === "function") {
        for (const type of ACTIVITY_EVENT_TYPES) {
            let signal = null;
            try {
                // App-half subscriptions use "*" to cover every connected server; fall back to
                // the default subscription if this host build does not accept event options.
                signal = server.OnEvent(type, { server: "*" });
            } catch (err) {
                signal = null;
            }
            if (signal == null) {
                try {
                    signal = server.OnEvent(type);
                } catch (err) {
                    signal = null;
                }
            }
            safeConnect(signal, handleEvent);
        }
    }

    try {
        if (sessions && sessions.Changed) safeConnect(sessions.Changed, handleSession);
    } catch (err) {
        // No status signal on this host build.
    }

    return { handleEvent, handleSession, tick, reset, dispose, engine };
}

module.exports = {
    ACTIVITY_EVENT_TYPES,
    TICK_SECONDS,
    connectActivity,
    pandaStateBody,
};
