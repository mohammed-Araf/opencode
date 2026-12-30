// Desktop's built-in Savvy Progress plugin: a live progress bar above the composer and an
// "Agents" side panel of subagents and tasks, ported from the Savvy Progress mod.
//
// Data is real: subagents are the routed session's child sessions (Sessions), their run timing,
// cumulative token/cost usage and todo lists come from OpenCode server events, and the
// orchestrator/workers can optionally report flow progress and per-worker steps through the
// plugin's own MCP tools (`savvy-progress_progress` and `savvy-progress_step`). The bar only
// appears while there is something live to show; the panel opens from `/agents-info`, the
// sidebar footer button or the bar's crew button.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const D = require("./derive.js");

const PANEL = "agents";

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Store = ctx.GetService("Store");
    const Models = ctx.GetService("Models");
    const Layout = ctx.GetService("Layout");
    const System = ctx.GetService("System");

    const changed = ctx.CreateSignal();

    // Defaults: the bar is available but only draws while there is live activity, and the
    // panel never opens on its own. `opencode.json` plugin options may opt into auto-open.
    const optAuto = ctx.options && ctx.options.autoOpen;
    const defaultPrefs = {
        showBar: !(ctx.options && ctx.options.showBar === false),
        autoOpen: optAuto === true || optAuto === "subagents" || optAuto === "any" || optAuto === "savvy",
    };

    // Persistent per-plugin preferences (settings rows below); everything else is an in-memory
    // store shared by every window and both halves, reset on app restart.
    const prefsStore = Store.Value("prefs", defaultPrefs);
    const flowsStore = Store.Memory("flows", {});
    const stepsStore = Store.Memory("steps", {});
    const todosStore = Store.Memory("todos", {});
    const runsStore = Store.Memory("runs", {});
    const usageStore = Store.Memory("usage", {});

    let compact = false;
    let doneCollapsed = false;
    let disposed = false;
    // What auto-open last opened for each session ("subagent" or "flow:<title>"), so closing
    // the panel is respected until a new flow or session starts.
    const autoOpened = {};

    function readMap(store) {
        const value = store.Get();
        return D.isObject(value) ? value : {};
    }

    function prefs() {
        const raw = prefsStore.Get();
        const p = D.isObject(raw) ? raw : {};
        return { showBar: p.showBar !== false, autoOpen: p.autoOpen === true };
    }

    function setPref(key, value) {
        const cur = prefs();
        prefsStore.Set({ showBar: cur.showBar, autoOpen: cur.autoOpen, [key]: value === true });
        changed.Fire();
    }

    function barStrings() {
        return {
            title: I18n.T("flow.defaultTitle"),
            done: I18n.T("flow.done"),
            plan: I18n.T("flow.plan"),
            design: I18n.T("flow.design"),
            tasks: I18n.T("flow.tasks"),
            review: I18n.T("flow.review"),
            busy: I18n.T("flow.busy"),
            agents: I18n.T("flow.agents"),
        };
    }

    function panelStrings() {
        return {
            title: I18n.T("panel.title"),
            empty: I18n.T("panel.empty"),
            emptyHint: I18n.T("panel.emptyHint"),
            running: I18n.T("panel.running"),
            finished: I18n.T("panel.finished"),
            planned: I18n.T("panel.planned"),
            tasksHeading: I18n.T("panel.tasksHeading"),
            collapse: I18n.T("panel.collapse"),
            expand: I18n.T("panel.expand"),
            cost: I18n.T("panel.cost"),
            tokens: I18n.T("panel.tokens"),
            time: I18n.T("panel.time"),
            round: I18n.T("panel.round"),
            failed: I18n.T("panel.failed"),
            after: I18n.T("panel.after"),
            tokensWord: I18n.T("panel.tokensWord"),
            ctx: I18n.T("panel.ctx"),
            footnote: I18n.T("panel.footnote"),
        };
    }

    // -----------------------------------------------------------------------
    // Store helpers.

    function copyWithout(map, omit) {
        const out = {};
        for (const k of Object.keys(map)) {
            if (k !== omit && D.isSafeKey(k)) out[k] = map[k];
        }
        return out;
    }

    function flowFor(sid) {
        if (!sid) return null;
        const map = readMap(flowsStore);
        return D.isObject(map[sid]) ? D.normalizeFlow(map[sid]) : null;
    }

    function clearFlow(sid) {
        if (!sid) return;
        const map = readMap(flowsStore);
        if (!Object.prototype.hasOwnProperty.call(map, sid)) return;
        flowsStore.Set(D.trimMap(copyWithout(map, sid), D.MAX_FLOWS_KEPT));
        changed.Fire();
    }

    function todosFor(sid) {
        if (!sid) return [];
        const map = readMap(todosStore);
        const rec = map[sid];
        if (!D.isObject(rec) || !Array.isArray(rec.items)) return [];
        return rec.items.filter((item) => D.isObject(item) && typeof item.content === "string");
    }

    function deriveAgentsFor(sid) {
        if (!sid) return [];
        const sessions = Sessions.List();
        return D.deriveAgents({
            parentId: sid,
            sessions: Array.isArray(sessions) ? sessions : [],
            steps: readMap(stepsStore),
            runs: readMap(runsStore),
            usage: readMap(usageStore),
            now: System.Now(),
            contextLimit(providerId, modelId) {
                if (!providerId || !modelId) return 0;
                try {
                    const info = Models.Get(providerId, modelId);
                    return info && typeof info.contextLimit === "number" ? info.contextLimit : 0;
                } catch (err) {
                    return 0;
                }
            },
        });
    }

    function eventTime(data) {
        if (D.isObject(data) && typeof data.eventCreated === "number" && Number.isFinite(data.eventCreated)) {
            return data.eventCreated;
        }
        return System.Now();
    }

    function updateRun(id, patch) {
        if (!D.isSafeKey(id)) return;
        const map = readMap(runsStore);
        const prev = D.isObject(map[id]) ? map[id] : {};
        const next = {};
        for (const k of Object.keys(prev)) next[k] = prev[k];
        for (const k of Object.keys(patch)) next[k] = patch[k];
        const merged = copyWithout(map, id);
        merged[id] = next;
        runsStore.Set(D.trimMap(merged, D.MAX_RUNS_KEPT));
    }

    // -----------------------------------------------------------------------
    // One-second clock for running subagents only; it stops when nothing runs.

    function isActive(s) {
        return (
            D.isObject(s) &&
            (s.busy === true ||
                s.status === "busy" ||
                s.status === "waiting-permission" ||
                s.status === "waiting-question")
        );
    }

    function anyRunning() {
        const sessions = Sessions.List();
        if (!Array.isArray(sessions)) return false;
        for (const s of sessions) {
            if (D.isObject(s) && s.parentId && isActive(s)) return true;
        }
        return false;
    }

    let ticker = null;
    let tickerGen = 0;

    function ensureTicker() {
        if (disposed || ticker != null) return;
        let running = false;
        try {
            running = anyRunning();
        } catch (err) {
            running = false;
        }
        if (!running) return;
        const gen = ++tickerGen;
        ticker = task.spawn(async () => {
            while (!disposed && gen === tickerGen) {
                await task.wait(1);
                if (disposed || gen !== tickerGen) return;
                if (!anyRunning()) {
                    ticker = null;
                    tickerGen++;
                    changed.Fire();
                    return;
                }
                changed.Fire();
            }
        });
    }

    ctx.Disposing.Connect(() => {
        disposed = true;
        tickerGen++;
        if (ticker != null) {
            task.cancel(ticker);
            ticker = null;
        }
    });

    // -----------------------------------------------------------------------
    // Data sources: session changes and server events.

    Sessions.Changed.Connect(() => {
        ensureTicker();
        changed.Fire();
    });
    Sessions.RoutedChanged.Connect(() => changed.Fire());
    Models.Changed.Connect(() => changed.Fire());

    flowsStore.Changed.Connect(() => changed.Fire());
    stepsStore.Changed.Connect(() => changed.Fire());
    todosStore.Changed.Connect(() => changed.Fire());
    runsStore.Changed.Connect(() => changed.Fire());
    usageStore.Changed.Connect(() => changed.Fire());
    prefsStore.Changed.Connect(() => changed.Fire());

    Server.OnEvent("session.execution.", { server: "*" }).Connect((event) => {
        if (!event || !D.isObject(event.data)) return;
        const id = event.data.sessionID;
        if (typeof id !== "string" || !D.isSafeKey(id)) return;
        const at = eventTime(event.data);
        if (event.type === "session.execution.started") {
            updateRun(id, { startedAt: at, endedAt: undefined, outcome: "running", at });
            ensureTicker();
        } else if (event.type === "session.execution.succeeded") {
            updateRun(id, { endedAt: at, outcome: "done", at });
        } else if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
            updateRun(id, { endedAt: at, outcome: "failed", at });
        }
        changed.Fire();
    });

    Server.OnEvent("session.usage.", { server: "*" }).Connect((event) => {
        if (!event || !D.isObject(event.data)) return;
        const data = event.data;
        const id = data.sessionID;
        if (typeof id !== "string" || !D.isSafeKey(id)) return;
        const tokens = D.totalUsageTokens(data.tokens);
        const cost =
            typeof data.cost === "number" && Number.isFinite(data.cost) && data.cost >= 0 ? data.cost : null;
        if (tokens == null && cost == null) return;
        const map = readMap(usageStore);
        const prev = D.isObject(map[id]) ? map[id] : {};
        const next = {};
        for (const k of Object.keys(prev)) next[k] = prev[k];
        if (tokens != null) next.tokens = tokens;
        if (cost != null) next.cost = cost;
        next.at = eventTime(data);
        const merged = copyWithout(map, id);
        merged[id] = next;
        usageStore.Set(D.trimMap(merged, D.MAX_USAGE_KEPT));
        changed.Fire();
    });

    // The main agent's todo list comes from its `todowrite` tool call input.
    Server.OnEvent("session.tool.called", { server: "*" }).Connect((event) => {
        if (!event || !D.isObject(event.data)) return;
        const data = event.data;
        if (data.name !== "todowrite" && data.name !== "todo") return;
        const id = data.sessionID;
        if (typeof id !== "string" || !D.isSafeKey(id)) return;
        if (!D.isObject(data.input)) return;
        const items = D.cleanTodos(data.input.todos);
        if (items === undefined) return;
        const map = readMap(todosStore);
        const merged = copyWithout(map, id);
        if (items.length > 0) merged[id] = { items, at: eventTime(data) };
        todosStore.Set(D.trimMap(merged, D.MAX_TODOS_KEPT));
        changed.Fire();
    });

    Server.OnEvent("session.created", { server: "*" }).Connect((event) => {
        if (!event || !D.isObject(event.data)) return;
        const parent = typeof event.data.parentID === "string" ? event.data.parentID : "";
        if (parent) maybeAutoOpen(parent, "subagent");
        changed.Fire();
    });

    // -----------------------------------------------------------------------
    // Panel and navigation.

    function maybeAutoOpen(sid, key) {
        if (!sid || disposed || !prefs().autoOpen) return;
        const routed = Sessions.Routed();
        if (!routed || routed.id !== sid) return;
        if (autoOpened[sid] === key) return;
        autoOpened[sid] = key;
        if (Layout.PanelState(PANEL, sid) === "visible") return;
        Layout.OpenPanel(PANEL, { sessionId: sid });
    }

    function togglePanel(sid) {
        const routed = Sessions.Routed();
        const id = sid || (routed && routed.id ? routed.id : "");
        if (!id) return;
        Layout.TogglePanel(PANEL, { sessionId: id });
        changed.Fire();
    }

    // -----------------------------------------------------------------------
    // Panel rendering.

    function sectionTitle(key, label, count) {
        return ui.text(`${label} · ${count}`, {
            key,
            size: 11,
            weight: "semibold",
            color: "text-weak",
            tracking: 0.04,
            noWrap: true,
        });
    }

    function metricTile(key, label, value) {
        return ui.col({ key, grow: 1, minW: 70, gap: 2, pad: 10, fill: "surface-1", radius: 8 }, [
            ui.text(label, { size: 11, color: "text-weak", noWrap: true, truncate: true }),
            ui.text(value, { size: 15, weight: "semibold", color: "text-strong", tabular: true, noWrap: true }),
        ]);
    }

    function emptyCard(tr) {
        return ui.col({ key: "savvy-panel-empty", w: "full", gap: 4, pad: 12, fill: "surface-1", radius: 8 }, [
            ui.text(tr.empty, { size: 12, color: "text-base", wrap: true }),
            ui.text(tr.emptyHint, { size: 11, color: "text-weak", wrap: true }),
        ]);
    }

    function agentCard(agent, at, tr) {
        const progress = D.progressOf(agent);
        const pct = progress != null ? Math.round(progress * 100) : D.ctxPct(agent.contextTokens, agent.contextMax);
        const tone =
            agent.status === "done"
                ? "success"
                : agent.status === "failed"
                  ? "danger"
                  : progress != null
                    ? "accent"
                    : "neutral";
        const glyph = agent.status === "running" ? "●" : agent.status === "done" ? "✓" : "✗";
        const glyphColor =
            agent.status === "running"
                ? "accent"
                : agent.status === "done"
                  ? "status-success"
                  : "status-danger";

        const meta = [];
        if (agent.model) meta.push(agent.effort ? `${agent.model} · ${agent.effort}` : agent.model);
        if (agent.round > 1) meta.push(`${tr.round} ${agent.round}`);
        if (agent.status === "failed") meta.push(tr.failed);

        const parts = [];
        if (agent.stepTotal > 0) {
            parts.push(`${agent.stepDone}/${agent.stepTotal}${agent.stepNote ? " · " + agent.stepNote : ""}`);
        }
        parts.push(`${tr.ctx} ${D.ctxPct(agent.contextTokens, agent.contextMax)}%`);
        parts.push(`${D.fmtTokens(agent.tokens)} ${tr.tokensWord}`);
        parts.push(D.fmtCost(agent.costUsd));
        parts.push(D.fmtTime(D.agentElapsed(agent, at)));

        const top = [
            ui.text(glyph, { key: "glyph", size: 12, color: glyphColor, noWrap: true, shrink: false }),
            ui.badge({ key: "type", text: D.clip(agent.type, 24), variant: "subtle", shrink: false }),
            ui.text(agent.description, {
                key: "description",
                size: 13,
                weight: "semibold",
                color: "text-strong",
                noWrap: true,
                truncate: true,
                grow: 1,
                minW: 0,
            }),
        ];
        if (meta.length > 0) {
            top.push(
                ui.text(meta.join(" · "), {
                    key: "meta",
                    size: 11,
                    color: "text-weak",
                    noWrap: true,
                    truncate: true,
                    maxW: 180,
                    shrink: true,
                })
            );
        }

        return ui.col({ key: `savvy-agent-${agent.id}`, w: "full", gap: 6, pad: 10, fill: "surface-1", radius: 8 }, [
            ui.row({ key: `savvy-agent-${agent.id}-top`, w: "full", gap: 6, align: "center" }, top),
            ui.progressBar({
                key: `savvy-agent-${agent.id}-bar`,
                value: pct,
                max: 100,
                tone,
                height: 4,
                w: "full",
                label: `${agent.description}: ${pct}%`,
            }),
            ui.text(parts.join(" · "), {
                key: `savvy-agent-${agent.id}-stats`,
                size: 11,
                color: "text-weak",
                tabular: true,
                truncate: true,
                noWrap: true,
            }),
        ]);
    }

    function plannedRow(p, tr) {
        const meta = [];
        if (p.tier) meta.push(p.tier);
        if (p.after.length > 0) meta.push(`${tr.after} ${p.after.join(", ")}`);
        return ui.row(
            { key: `savvy-plan-${p.n}`, w: "full", gap: 8, align: "center", pad: 8, fill: "surface-1", radius: 8, opacity: 0.9 },
            [
                ui.text("◷", { key: "glyph", size: 12, color: "text-weaker", noWrap: true, shrink: false }),
                ui.text(`${p.n}. ${p.title}`, {
                    key: "title",
                    size: 12,
                    weight: "medium",
                    color: "text-base",
                    noWrap: true,
                    truncate: true,
                    grow: 1,
                    minW: 0,
                }),
                meta.length > 0
                    ? ui.text(meta.join(" · "), {
                          key: "meta",
                          size: 11,
                          color: "text-weak",
                          noWrap: true,
                          truncate: true,
                          maxW: 140,
                          shrink: true,
                      })
                    : null,
            ]
        );
    }

    function todoRow(item, index) {
        const status = item.status;
        const glyph = status === "completed" ? "✓" : status === "in_progress" ? "●" : status === "cancelled" ? "—" : "○";
        const color =
            status === "completed"
                ? "status-success"
                : status === "in_progress"
                  ? "accent"
                  : status === "cancelled"
                    ? "text-weaker"
                    : "text-weak";
        return ui.row({ key: `savvy-todo-${index}`, w: "full", gap: 8, align: "center", pad: 4 }, [
            ui.text(glyph, { key: "glyph", size: 12, color, noWrap: true, shrink: false }),
            ui.text(item.content, {
                key: "content",
                size: 12,
                color: status === "completed" ? "text-weak" : "text-base",
                noWrap: true,
                truncate: true,
                grow: 1,
                minW: 0,
            }),
        ]);
    }

    function tasksSection(todos, tr) {
        const stats = D.todoStats(todos);
        const rows = [sectionTitle("savvy-tasks-title", tr.tasksHeading, `${stats.completed}/${stats.total}`)];
        for (let i = 0; i < todos.length; i++) rows.push(todoRow(todos[i], i));
        return ui.col({ key: "savvy-tasks", w: "full", gap: 2 }, rows);
    }

    function renderPanel(sid) {
        const tr = panelStrings();
        const session = sid ? Sessions.Get(sid) : null;
        const flow = flowFor(sid);
        const agents = deriveAgentsFor(sid);
        const planned = flow ? D.plannedOf(flow, agents) : [];
        const todos = todosFor(sid);
        const now = System.Now();
        const stats = D.totals(agents, now);
        const running = agents.filter((a) => a.status === "running").slice().reverse();
        const finished = agents.filter((a) => a.status !== "running").slice().reverse();

        const flowTitle = flow && flow.title ? flow.title : "";
        const sessionTitle =
            session && typeof session.title === "string" && session.title.trim() ? session.title.trim() : "";
        const title = flowTitle && flow && !flow.isFinished ? flowTitle : sessionTitle || tr.title || I18n.T("panel.title");

        const head = ui.row({ key: "savvy-panel-head", w: "full", gap: 8, align: "center" }, [
            ui.text(title, {
                key: "savvy-panel-title",
                size: 14,
                weight: "semibold",
                color: "text-strong",
                truncate: true,
                grow: 1,
                minW: 0,
            }),
            ui.button({
                key: "savvy-panel-compact",
                text: compact ? tr.expand : tr.collapse,
                variant: "ghost",
                size: "small",
                pressed: compact,
                onPress: () => {
                    compact = !compact;
                    changed.Fire();
                },
            }),
        ]);

        const metrics = ui.row({ key: "savvy-panel-metrics", w: "full", gap: 8 }, [
            metricTile("savvy-panel-cost", tr.cost, D.fmtCost(stats.cost)),
            metricTile("savvy-panel-tokens", tr.tokens, D.fmtTokens(stats.tokens)),
            metricTile("savvy-panel-time", tr.time, D.fmtTime(stats.time)),
        ]);

        const body = [head, metrics];

        if (compact) {
            const chips = [];
            for (const a of running) {
                chips.push(
                    ui.badge({
                        key: `savvy-chip-${a.id}`,
                        text: `● ${D.clip(a.description, 22)}`,
                        variant: "accent",
                    })
                );
            }
            for (const a of finished) {
                chips.push(
                    ui.badge({
                        key: `savvy-chip-${a.id}`,
                        text: `${a.status === "failed" ? "✗" : "✓"} ${D.clip(a.description, 22)}`,
                        variant: a.status === "failed" ? "danger" : "success",
                    })
                );
            }
            for (const p of planned) {
                chips.push(
                    ui.badge({
                        key: `savvy-chip-plan-${p.n}`,
                        text: `◷ ${D.clip(p.title, 22)}`,
                        variant: "subtle",
                    })
                );
            }
            if (chips.length === 0 && todos.length === 0) {
                body.push(emptyCard(tr));
            } else {
                if (chips.length > 0) {
                    body.push(ui.row({ key: "savvy-panel-chips", w: "full", gap: 6, wrap: true, align: "center" }, chips));
                }
                if (todos.length > 0) body.push(tasksSection(todos, tr));
            }
        } else if (agents.length === 0 && planned.length === 0 && todos.length === 0) {
            body.push(emptyCard(tr));
        } else {
            if (running.length > 0) {
                body.push(sectionTitle("savvy-running-title", tr.running, running.length));
                const rows = [];
                for (const a of running) rows.push(agentCard(a, now, tr));
                body.push(ui.col({ key: "savvy-running-list", w: "full", gap: 6 }, rows));
            }
            if (finished.length > 0) {
                body.push(
                    ui.row(
                        {
                            key: "savvy-finished-toggle",
                            role: "button",
                            label: `${tr.finished} ${finished.length}`,
                            w: "full",
                            gap: 6,
                            align: "center",
                            pad: 4,
                            radius: 4,
                            hover: "surface-hover",
                            onPress: () => {
                                doneCollapsed = !doneCollapsed;
                                changed.Fire();
                            },
                        },
                        [
                            ui.text(doneCollapsed ? "▸" : "▾", { key: "arrow", size: 11, color: "text-weak", noWrap: true }),
                            ui.text(`${tr.finished} · ${finished.length}`, {
                                key: "label",
                                size: 11,
                                weight: "semibold",
                                color: "text-weak",
                                tracking: 0.04,
                                noWrap: true,
                            }),
                        ]
                    )
                );
                if (!doneCollapsed) {
                    const rows = [];
                    for (const a of finished) rows.push(agentCard(a, now, tr));
                    body.push(ui.col({ key: "savvy-finished-list", w: "full", gap: 6 }, rows));
                }
            }
            if (planned.length > 0) {
                body.push(sectionTitle("savvy-planned-title", tr.planned, planned.length));
                const rows = [];
                for (const p of planned) rows.push(plannedRow(p, tr));
                body.push(ui.col({ key: "savvy-planned-list", w: "full", gap: 4 }, rows));
            }
            if (todos.length > 0) body.push(tasksSection(todos, tr));
            body.push(ui.text(tr.footnote, { key: "savvy-panel-footnote", size: 10, color: "text-weaker", wrap: true }));
        }

        return ui.col({ key: "savvy-panel-root", w: "full", h: "full", pt: 6 }, [
            ui.col({ key: "savvy-panel-scroll", w: "full", grow: 1, minH: 0, scrollY: true }, [
                ui.col({ key: "savvy-panel-body", w: "full", gap: 10, px: 16, pb: 16 }, body),
            ]),
        ]);
    }

    function panelVersion(sid) {
        return [
            sid,
            changed.Version(),
            prefsStore.Version(),
            flowsStore.Version(),
            stepsStore.Version(),
            todosStore.Version(),
            runsStore.Version(),
            usageStore.Version(),
            compact ? 1 : 0,
            doneCollapsed ? 1 : 0,
            I18n.Locale().id,
        ].join(":");
    }

    // -----------------------------------------------------------------------
    // Bar rendering.

    function renderBar(sid, bar) {
        const children = [
            ui.text(bar.title, {
                key: "savvy-bar-title",
                size: 12,
                weight: "medium",
                color: "text-strong",
                noWrap: true,
                truncate: true,
                maxW: 160,
                shrink: true,
                minW: 0,
            }),
            ui.progressBar({
                key: "savvy-bar-track",
                value: bar.percent,
                max: 100,
                tone: bar.tone,
                height: 6,
                grow: 1,
                minW: 60,
                label: `${bar.title}: ${bar.label}, ${bar.percent}%`,
            }),
            ui.text(bar.label, {
                key: "savvy-bar-label",
                size: 11,
                color: "text-weak",
                tabular: true,
                noWrap: true,
                shrink: false,
            }),
            ui.text(`${bar.percent}%`, {
                key: "savvy-bar-percent",
                size: 11,
                color: "text-weaker",
                tabular: true,
                noWrap: true,
                shrink: false,
            }),
            ui.button({
                key: "savvy-bar-crew",
                text: `×${bar.crew}`,
                variant: "ghost",
                size: "small",
                label: I18n.T("bar.openPanel", { count: bar.crew }),
                help: I18n.T("bar.openPanelHelp"),
                onPress: () => togglePanel(sid),
            }),
        ];
        if (bar.canDismiss) {
            children.push(
                ui.iconButton({
                    key: "savvy-bar-dismiss",
                    icon: "close",
                    variant: "ghost-muted",
                    size: "small",
                    label: I18n.T("bar.dismiss"),
                    help: I18n.T("bar.dismiss"),
                    onPress: () => clearFlow(sid),
                })
            );
        }
        return ui.row(
            {
                key: "savvy-progress-bar",
                w: "full",
                gap: 8,
                align: "center",
                px: 12,
                py: 8,
                fill: "surface-1",
                radius: 10,
                border: "border-weak",
            },
            children
        );
    }

    // -----------------------------------------------------------------------
    // Contributions.

    ctx.AddSlot({
        id: "bar",
        at: "composer.before",
        order: 20,
        render(view, props) {
            const sid = props && typeof props.sessionId === "string" ? props.sessionId : "";
            if (!sid || (props && props.draft === true)) return null;
            const version = [
                changed.Version(),
                prefsStore.Version(),
                flowsStore.Version(),
                stepsStore.Version(),
                todosStore.Version(),
                runsStore.Version(),
                usageStore.Version(),
                I18n.Locale().id,
            ].join(":");
            return view.Memo(`savvy-bar-${sid}`, version, () => {
                if (!prefs().showBar) return null;
                const bar = D.deriveBar({
                    session: Sessions.Get(sid),
                    flow: flowFor(sid),
                    agents: deriveAgentsFor(sid),
                    todos: todosFor(sid),
                    now: System.Now(),
                    tr: barStrings(),
                });
                if (!bar) return null;
                return renderBar(sid, bar);
            });
        },
    });

    ctx.AddSlot({
        id: "sidebar",
        at: "sidebar.footer",
        render(view) {
            const routed = Sessions.Routed();
            const sid = routed && typeof routed.id === "string" ? routed.id : "";
            const version = [
                changed.Version(),
                flowsStore.Version(),
                todosStore.Version(),
                runsStore.Version(),
                usageStore.Version(),
                I18n.Locale().id,
                sid,
            ].join(":");
            return view.Memo("savvy-sidebar", version, () => {
                const agents = sid ? deriveAgentsFor(sid) : [];
                const flow = sid ? flowFor(sid) : null;
                const planned = flow ? D.plannedOf(flow, agents) : [];
                const running = agents.filter((a) => a.status === "running").length;
                const crew = agents.length + planned.length;
                const open = sid ? Layout.PanelState(PANEL, sid) === "visible" : false;
                const children = [
                    ui.iconButton({
                        key: "savvy-sidebar-button",
                        icon: "task",
                        variant: "ghost-muted",
                        size: "small",
                        pressed: open,
                        disabled: !sid,
                        label: I18n.T("sidebar.label"),
                        help: I18n.T("sidebar.help"),
                        onPress: () => togglePanel(sid),
                    }),
                ];
                if (crew > 0) {
                    children.push(
                        ui.text(`×${crew}`, {
                            key: "savvy-sidebar-crew",
                            size: 11,
                            color: "text-weak",
                            tabular: true,
                            noWrap: true,
                        })
                    );
                }
                if (running > 0) {
                    children.push(ui.box({ key: "savvy-sidebar-dot", w: 6, h: 6, radius: 3, fill: "accent" }));
                }
                return ui.row(
                    { key: "savvy-sidebar", w: "full", align: "center", justify: "start", gap: 6 },
                    children
                );
            });
        },
    });

    ctx.AddPanel({
        id: PANEL,
        title: I18n.T("panel.title"),
        description: I18n.T("panel.description"),
        icon: "task",
        order: 45,
        width: 380,
        mobile: { title: I18n.T("panel.title"), order: 45, kind: "menu", icon: "task" },
        render(view, props) {
            const sid = props && typeof props.sessionId === "string" ? props.sessionId : "";
            return view.Memo(`savvy-panel-${sid}`, panelVersion(sid), () => renderPanel(sid));
        },
    });

    ctx.AddCommand({
        id: "agents-info",
        title: I18n.T("command.title"),
        description: I18n.T("command.description"),
        group: I18n.T("command.group"),
        section: "session",
        slash: { name: "agents-info", arguments: true },
        keywords: "agents subagents progress tasks panel",
        requiresSession: true,
        run(input) {
            const session = Sessions.Routed();
            if (!session || !session.id) return false;
            const action = String(input == null ? "" : input).trim().toLowerCase();
            if (action === "open") Layout.OpenPanel(PANEL, { sessionId: session.id });
            else if (action === "close" || action === "hide") Layout.ClosePanel(PANEL, { sessionId: session.id });
            else Layout.TogglePanel(PANEL, { sessionId: session.id });
            changed.Fire();
            return null;
        },
    });

    ctx.AddSetting({
        id: "showBar",
        title: I18n.T("settings.showBar.title"),
        description: I18n.T("settings.showBar.description"),
        keywords: "progress bar composer subagents tasks",
        render(view) {
            return view.Memo("savvy-setting-show-bar", `${prefsStore.Version()}:${I18n.Locale().id}`, () =>
                ui.switch({
                    key: "savvy-setting-show-bar-switch",
                    label: I18n.T("settings.showBar.label"),
                    checked: prefs().showBar,
                    onChange: (event) => setPref("showBar", event === true || (event && event.checked === true)),
                })
            );
        },
    });

    ctx.AddSetting({
        id: "autoOpen",
        title: I18n.T("settings.autoOpen.title"),
        description: I18n.T("settings.autoOpen.description"),
        keywords: "auto open agents panel subagents plan",
        render(view) {
            return view.Memo("savvy-setting-auto-open", `${prefsStore.Version()}:${I18n.Locale().id}`, () =>
                ui.switch({
                    key: "savvy-setting-auto-open-switch",
                    label: I18n.T("settings.autoOpen.label"),
                    checked: prefs().autoOpen,
                    onChange: (event) => setPref("autoOpen", event === true || (event && event.checked === true)),
                })
            );
        },
    });

    // -----------------------------------------------------------------------
    // Optional reporting tools (same contract as the Savvy Progress Claude Code mod).
    // Tool names are unique across the app's client MCP server.

    ctx.AddMcpTool({
        name: "savvy-progress_progress",
        description:
            "Report flow progress to the Savvy Progress bar above the prompt and the agents panel. " +
            "Call it after presenting a plan (title, total, tasks, phase 'delegate'), each time a task is accepted (done), " +
            "when switching phase or re-planning (tasks), and once at the end with finished: true. Fields left out keep " +
            "their previous value. Main session only: a call from a subagent is ignored (workers report with savvy-progress_step).",
        inputSchema: {
            type: "object",
            properties: {
                title: { type: "string", description: "Short name of the overall task, a few words." },
                total: { type: "integer", minimum: 0, description: "Number of planned worker tasks." },
                done: { type: "integer", minimum: 0, description: "Number of tasks accepted after review." },
                phase: { type: "string", enum: ["plan", "design", "delegate", "review", "close"] },
                finished: { type: "boolean", description: "True once the flow is closed." },
                tasks: {
                    type: "array",
                    description:
                        "The planned worker tasks in order, numbered from 1. Each title should match the subagent description so the panel can match runs to tasks.",
                    items: {
                        type: "object",
                        properties: {
                            title: { type: "string", description: "A few words; reused as the subagent description." },
                            tier: { type: "string", enum: ["fable", "heavy", "careful", "medium", "light"] },
                            after: {
                                type: "array",
                                items: { type: "integer" },
                                description: "Numbers of the tasks this one waits for.",
                            },
                        },
                        required: ["title", "tier"],
                    },
                },
            },
        },
        call(args, context) {
            const sid = context && typeof context.sessionId === "string" ? context.sessionId : "";
            const self = sid ? Sessions.Get(sid) : null;
            if (!sid || !D.isSafeKey(sid) || D.isSubagentCaller(self, context)) {
                return "ignored: only the main session reports the flow";
            }
            const all = readMap(flowsStore);
            const prev = D.isObject(all[sid]) ? all[sid] : null;
            const target = context && typeof context.targetSessionId === "string" ? context.targetSessionId : "";
            const session = self != null ? self : target ? Sessions.Get(target) : null;
            const sessionTitle =
                session && typeof session.title === "string" && session.title.trim() ? session.title.trim() : "";
            const fallback = sessionTitle ? D.clip(sessionTitle, D.MAX_TITLE) : I18n.T("flow.defaultTitle");
            const input = D.isObject(args) ? args : {};
            const next = D.mergeFlow(prev, input, fallback);
            const merged = copyWithout(all, sid);
            merged[sid] = next;
            flowsStore.Set(D.trimMap(merged, D.MAX_FLOWS_KEPT));
            if (Array.isArray(input.tasks) && input.tasks.length > 0) maybeAutoOpen(sid, `flow:${next.title}`);
            changed.Fire();
            return `ok: ${D.flowLabel(next, barStrings())}`;
        },
    });

    ctx.AddMcpTool({
        name: "savvy-progress_step",
        description:
            "For subagents: report progress on your own task to the agents panel. " +
            "Right after reading the brief, call it with total (your plan in 3-8 steps) and done: 0; " +
            "call it again as each step finishes with done and a few-word note. Cheap and silent: it only draws a bar.",
        inputSchema: {
            type: "object",
            properties: {
                done: { type: "integer", minimum: 0, description: "Steps finished so far." },
                total: { type: "integer", minimum: 1, description: "Steps planned; may change if the plan changes." },
                note: { type: "string", description: "The step in progress, a few words." },
            },
            required: ["done"],
        },
        call(args, context) {
            const sid = context && typeof context.sessionId === "string" ? context.sessionId : "";
            const self = sid ? Sessions.Get(sid) : null;
            if (!sid || !D.isSafeKey(sid) || !D.isSubagentCaller(self, context)) {
                return "ignored: only subagents report steps";
            }
            const map = readMap(stepsStore);
            const prev = D.isObject(map[sid]) ? map[sid] : null;
            const step = D.cleanStep(prev, args);
            const merged = copyWithout(map, sid);
            merged[sid] = { done: step.done, total: step.total, note: step.note, at: System.Now() };
            stepsStore.Set(D.trimMap(merged, D.MAX_STEPS_KEPT));
            changed.Fire();
            return step.total ? `ok: ${step.done}/${step.total}` : `ok: ${step.done}`;
        },
    });

    ensureTicker();
});
