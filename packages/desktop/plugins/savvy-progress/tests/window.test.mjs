import assert from "node:assert/strict";
import test from "node:test";

import { createHarness, findAll, textOf } from "./harness.mjs";
import { childSession, parentSession, usage } from "./helpers.mjs";

const PARENT = "ses_parent";

function setup(options = {}) {
    const h = createHarness(options);
    h.addSession(parentSession());
    h.addSession(parentSession({ id: "ses_other", title: "Other session" }));
    h.route(PARENT);
    return h;
}

function press(node) {
    assert.equal(typeof node.props.onPress, "function", "node has no onPress");
    return node.props.onPress({});
}

function progressTool(h, args, context) {
    return h.tool("savvy-progress_progress").call(args, {
        sessionId: PARENT,
        targetSessionId: PARENT,
        directory: "/repo",
        ...context,
    });
}

test("window: registers slots, panel, command, settings and reporting tools", () => {
    const h = setup();
    assert.ok(h.slotBar, "composer.before slot missing");
    assert.equal(h.slotBar.at, "composer.before");
    assert.ok(h.slotSidebar, "sidebar.footer slot missing");
    assert.equal(h.slotSidebar.at, "sidebar.footer");
    assert.equal(h.panel.id, "agents");
    assert.equal(h.panel.icon, "task");
    assert.equal(h.panel.width, 380);
    assert.equal(h.panel.mobile.kind, "menu");
    assert.equal(h.command.id, "agents-info");
    assert.equal(h.command.slash.name, "agents-info");
    assert.equal(h.command.slash.arguments, true);
    assert.equal(h.command.requiresSession, true);
    assert.equal(h.command.section, "session");
    assert.deepEqual(
        h.contributions.settings.map((s) => s.id),
        ["showBar", "autoOpen"]
    );
    assert.deepEqual(
        h.contributions.mcpTools.map((t) => t.name),
        ["savvy-progress_progress", "savvy-progress_step"]
    );
    for (const tool of h.contributions.mcpTools) {
        assert.equal(tool.inputSchema.type, "object");
        assert.equal(typeof tool.call, "function");
        assert.ok(tool.description.length > 40);
    }
    assert.equal(h.state.missingKeys.length, 0);
});

test("window: hidden and empty until there is live activity", () => {
    const h = setup();
    assert.equal(h.renderBar(PARENT), null);

    const panel = h.renderPanel(PARENT);
    const text = h.parseText(panel);
    // The tab names the panel "Agents"; the heading inside is the session's title.
    assert.equal(h.panel.title, "Agents");
    assert.match(text, /Parent session/);
    assert.match(text, /No subagents or tasks yet\./);
    assert.match(text, /Cost/);
    assert.match(text, /Tokens/);
    assert.match(text, /Time/);
    assert.match(text, /\$0\.00/);

    const sidebar = h.renderSidebar();
    const buttons = h.find(sidebar, (n) => n.type === "iconButton");
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].props.icon, "task");
    assert.equal(buttons[0].props.disabled, false);
    assert.equal(h.parseText(sidebar), "");

    // No routed session: the sidebar entry is disabled and does nothing.
    const idle = createHarness();
    const idleSidebar = idle.renderSidebar();
    const idleButton = idle.find(idleSidebar, (n) => n.type === "iconButton")[0];
    assert.equal(idleButton.props.disabled, true);
    press(idleButton);
    assert.equal(idle.state.layoutCalls.length, 0);
});

test("window: progress tool drives the bar, dismiss hides it and crew opens the panel", () => {
    const h = setup();
    const result = progressTool(h, {
        title: "Ship the thing",
        phase: "delegate",
        tasks: [
            { title: "Scan repo", tier: "light" },
            { title: "Fix bug", tier: "careful", after: [1] },
        ],
    });
    assert.equal(result, "ok: Tasks 0/2");

    let bar = h.renderBar(PARENT);
    let text = h.parseText(bar);
    assert.match(text, /Ship the thing/);
    assert.match(text, /Tasks 0\/2/);
    assert.match(text, /0%/);
    assert.match(text, /×2/);
    let track = h.find(bar, (n) => n.type === "progressBar")[0];
    assert.equal(track.props.value, 0);
    assert.equal(track.props.tone, "accent");
    assert.match(track.props.label, /Ship the thing: Tasks 0\/2, 0%/);

    assert.equal(progressTool(h, { done: 1 }), "ok: Tasks 1/2");
    bar = h.renderBar(PARENT);
    text = h.parseText(bar);
    assert.match(text, /Tasks 1\/2/);
    assert.match(text, /50%/);
    track = h.find(bar, (n) => n.type === "progressBar")[0];
    assert.equal(track.props.value, 50);

    // Crew button toggles the panel for this session.
    const crew = h.find(bar, (n) => n.type === "button" && n.props.key === "savvy-bar-crew")[0];
    press(crew);
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "visible");
    assert.deepEqual(h.state.layoutCalls.at(-1), ["toggle", "agents", PARENT]);

    assert.equal(progressTool(h, { finished: true }), "ok: Done");
    bar = h.renderBar(PARENT);
    text = h.parseText(bar);
    assert.match(text, /Done/);
    assert.match(text, /100%/);
    track = h.find(bar, (n) => n.type === "progressBar")[0];
    assert.equal(track.props.value, 100);
    assert.equal(track.props.tone, "success");

    const dismiss = h.find(bar, (n) => n.type === "iconButton" && n.props.key === "savvy-bar-dismiss")[0];
    assert.ok(dismiss);
    press(dismiss);
    assert.equal(h.renderBar(PARENT), null);
    assert.equal(h.state.missingKeys.length, 0);
});

test("window: a subagent cannot report or reset the flow", () => {
    const h = setup();
    h.addSession(childSession("ses_run", { busy: true }));
    assert.equal(progressTool(h, { title: "Ship the thing", phase: "delegate", total: 3, done: 1 }), "ok: Tasks 1/3");

    // The child is known by its parentId; a call from it is ignored even with its own session
    // as the routed target.
    const hijack = progressTool(
        h,
        { title: "Hijacked", total: 9, done: 9, finished: true },
        { sessionId: "ses_run", targetSessionId: PARENT }
    );
    assert.equal(hijack, "ignored: only the main session reports the flow");
    const hijack2 = progressTool(
        h,
        { title: "Hijacked", total: 9, done: 9, finished: true },
        { sessionId: "ses_run", targetSessionId: "ses_run" }
    );
    assert.equal(hijack2, "ignored: only the main session reports the flow");

    const text = h.parseText(h.renderBar(PARENT));
    assert.match(text, /Ship the thing/);
    assert.match(text, /Tasks 1\/3/);
    assert.doesNotMatch(text, /Hijacked/);

    // The main session still can update it.
    assert.equal(progressTool(h, { done: 2 }), "ok: Tasks 2/3");
});

test("window: running child sessions drive the bar and the panel, step reports add progress", () => {
    const h = setup();
    h.state.models.set("p1/m1", { contextLimit: 100000 });
    h.addSession(
        childSession("ses_run", {
            title: "Scan repo",
            agent: "explore",
            variant: "high",
            busy: true,
            providerId: "p1",
            modelId: "m1",
            created: 1000,
            updated: 1100,
            cost: 0.4,
            usage: usage(100, 50, 0, 20, 10),
        })
    );
    h.emit("session.execution.started", { sessionID: "ses_run", eventCreated: 1500 });
    h.setNow(10000);

    let bar = h.renderBar(PARENT);
    let text = h.parseText(bar);
    assert.match(text, /Parent session/);
    assert.match(text, /Agents 0\/1/);
    assert.match(text, /0%/);
    assert.match(text, /×1/);

    const sidebar = h.renderSidebar();
    assert.match(h.parseText(sidebar), /×1/);
    assert.equal(
        h.find(sidebar, (n) => n.type === "box" && n.props.fill === "accent").length,
        1
    );

    let panel = h.renderPanel(PARENT);
    text = h.parseText(panel);
    assert.match(text, /Running · 1/);
    assert.match(text, /Scan repo/);
    assert.match(text, /explore/);
    assert.match(text, /m1 · high/);
    assert.match(text, /ctx 0%/);
    assert.match(text, /180 tokens/);
    assert.match(text, /\$0\.40/);
    assert.match(text, /0:09/);
    let agentBar = h.find(panel, (n) => n.type === "progressBar" && String(n.props.key).endsWith("-bar"))[0];
    assert.equal(agentBar.props.value, 0);
    assert.equal(agentBar.props.tone, "neutral");

    // Main session calls to step are ignored; the subagent's report lands on its row.
    const stepTool = h.tool("savvy-progress_step");
    assert.equal(
        stepTool.call({ done: 1, total: 4 }, { sessionId: PARENT, targetSessionId: PARENT, directory: "/repo" }),
        "ignored: only subagents report steps"
    );
    assert.equal(
        stepTool.call(
            { done: 2, total: 4, note: "halfway" },
            { sessionId: "ses_run", targetSessionId: PARENT, directory: "/repo" }
        ),
        "ok: 2/4"
    );

    panel = h.renderPanel(PARENT);
    text = h.parseText(panel);
    assert.match(text, /2\/4 · halfway/);
    agentBar = h.find(panel, (n) => n.type === "progressBar" && String(n.props.key).endsWith("-bar"))[0];
    assert.equal(agentBar.props.value, 50);
    assert.equal(agentBar.props.tone, "accent");

    // Cumulative usage event: tokens and cost on the row and in the header tiles.
    h.emit("session.usage.updated", {
        sessionID: "ses_run",
        cost: 0.45,
        tokens: { input: 900000, output: 600000, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    panel = h.renderPanel(PARENT);
    text = h.parseText(panel);
    assert.match(text, /1\.5M tokens/);
    assert.match(text, /\$0\.45/);
    assert.match(text, /1\.5M/);

    // Finish: the bar disappears when nothing is live, the finished row stays in the panel.
    h.emit("session.execution.succeeded", { sessionID: "ses_run", eventCreated: 6500 });
    h.addSession({
        ...h.services.Sessions.Get("ses_run"),
        busy: false,
        status: "idle",
        updated: 6500,
    });
    assert.equal(h.renderBar(PARENT), null);

    panel = h.renderPanel(PARENT);
    text = h.parseText(panel);
    assert.doesNotMatch(text, /Running · 1/);
    assert.match(text, /Finished · 1/);
    assert.match(text, /Scan repo/);
    assert.match(text, /✓/);
    assert.match(text, /0:05/);
    let doneBar = h.find(panel, (n) => n.type === "progressBar" && String(n.props.key).endsWith("-bar"))[0];
    assert.equal(doneBar.props.value, 100);
    assert.equal(doneBar.props.tone, "success");

    // Collapse and expand the Finished section.
    const toggle = h.find(panel, (n) => n.props.key === "savvy-finished-toggle")[0];
    press(toggle);
    text = h.parseText(h.renderPanel(PARENT));
    assert.doesNotMatch(text, /1\.5M tokens/);
    assert.match(text, /Finished · 1/);
    const reopen = h.find(h.renderPanel(PARENT), (n) => n.props.key === "savvy-finished-toggle")[0];
    press(reopen);
    text = h.parseText(h.renderPanel(PARENT));
    assert.match(text, /1\.5M tokens/);
    assert.match(text, /0:05/);

    // A failed child shows the error mark and error text.
    h.addSession(childSession("ses_bad", { title: "Bad run", busy: false, status: "error", created: 7000, updated: 8000 }));
    panel = h.renderPanel(PARENT);
    text = h.parseText(panel);
    assert.match(text, /Finished · 2/);
    assert.match(text, /Bad run/);
    assert.match(text, /✗/);
    assert.match(text, /error/);
    assert.equal(h.state.missingKeys.length, 0);
});

test("window: todo writes drive the bar while busy and list tasks in the panel", () => {
    const h = setup();
    h.addSession(childSession("ses_run", { busy: false }));
    h.emit("session.tool.called", {
        sessionID: PARENT,
        name: "todowrite",
        input: {
            todos: [
                { content: "Read code", status: "completed" },
                { content: "Write code", status: "in_progress" },
                { content: "Run tests", status: "pending" },
                { content: "Dropped", status: "cancelled" },
            ],
        },
    });

    let bar = h.renderBar(PARENT);
    let text = h.parseText(bar);
    assert.match(text, /Parent session/);
    assert.match(text, /Tasks 1\/3/);
    assert.match(text, /33%/);
    assert.match(text, /×2/);
    const track = h.find(bar, (n) => n.type === "progressBar")[0];
    assert.equal(track.props.value, 33);

    let panelText = h.parseText(h.renderPanel(PARENT));
    assert.match(panelText, /Tasks · 1\/3/);
    assert.match(panelText, /Read code/);
    assert.match(panelText, /Write code/);
    assert.match(panelText, /Run tests/);
    assert.match(panelText, /Dropped/);
    assert.match(panelText, /Live from session events/);

    // Todo writes in another session never leak into this session's bar or panel.
    h.emit("session.tool.called", {
        sessionID: "ses_run",
        name: "todowrite",
        input: { todos: [{ content: "Child task", status: "pending" }] },
    });
    assert.match(h.parseText(h.renderBar(PARENT)), /Tasks 1\/3/);
    assert.doesNotMatch(h.parseText(h.renderPanel(PARENT)), /Child task/);
    // Unrelated tool calls do not touch the todo list.
    h.emit("session.tool.called", { sessionID: PARENT, name: "read", input: { path: "a.ts" } });
    assert.match(h.parseText(h.renderBar(PARENT)), /Tasks 1\/3/);

    // All completed: the bar hides while the panel keeps the list.
    h.emit("session.tool.called", {
        sessionID: PARENT,
        name: "todowrite",
        input: {
            todos: [
                { content: "Read code", status: "completed" },
                { content: "Write code", status: "completed" },
                { content: "Run tests", status: "completed" },
            ],
        },
    });
    assert.equal(h.renderBar(PARENT), null);
    assert.match(h.parseText(h.renderPanel(PARENT)), /Tasks · 3\/3/);

    // Pending todos reappear only while the session is busy; an idle session hides the bar.
    h.emit("session.tool.called", {
        sessionID: PARENT,
        name: "todowrite",
        input: { todos: [{ content: "Later", status: "pending" }] },
    });
    h.addSession(parentSession({ busy: false }));
    assert.equal(h.renderBar(PARENT), null);
    h.addSession(parentSession({ busy: true }));
    assert.match(h.parseText(h.renderBar(PARENT)), /Tasks 0\/1/);
    assert.equal(h.state.missingKeys.length, 0);
});

test("window: command toggles the panel with optional open/close arguments", () => {
    const h = setup();
    const command = h.command;
    assert.equal(command.run(" open "), null);
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "visible");
    assert.deepEqual(h.state.layoutCalls.at(-1), ["open", "agents", PARENT]);

    command.run(undefined);
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "closed");
    command.run("");
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "visible");
    command.run("close");
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "closed");
    command.run("hide");
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "closed");

    // Sidebar button toggles the same panel.
    const sidebarButton = h.find(h.renderSidebar(), (n) => n.type === "iconButton")[0];
    press(sidebarButton);
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "visible");
    assert.equal(h.find(h.renderSidebar(), (n) => n.type === "iconButton")[0].props.pressed, true);

    // Without a routed session the command declines and does not call Layout.
    h.route(null);
    const calls = h.state.layoutCalls.length;
    assert.equal(command.run("open"), false);
    assert.equal(h.state.layoutCalls.length, calls);
});

test("window: settings toggle the bar and auto-open; plugin options seed defaults", () => {
    const h = setup();
    progressTool(h, { title: "Visible flow", phase: "delegate", total: 2 });
    assert.ok(h.renderBar(PARENT));

    const setting = (id) => h.contributions.settings.find((s) => s.id === id);
    let showSwitch = setting("showBar").render(h.view);
    assert.equal(showSwitch.type, "switch");
    assert.equal(showSwitch.props.checked, true);
    showSwitch.props.onChange({ checked: false });
    assert.equal(h.renderBar(PARENT), null);
    showSwitch = setting("showBar").render(h.view);
    assert.equal(showSwitch.props.checked, false);
    // The preference persists in the plugin's store.
    assert.equal(h.stores.prefs.Get().showBar, false);
    showSwitch.props.onChange({ checked: true });
    assert.ok(h.renderBar(PARENT));

    // Auto-open starts off and opens once when a child session is created for the routed session.
    let autoSwitch = setting("autoOpen").render(h.view);
    assert.equal(autoSwitch.props.checked, false);
    h.emit("session.created", { sessionID: "ses_child_a", parentID: PARENT });
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "closed");

    autoSwitch.props.onChange({ checked: true });
    autoSwitch = setting("autoOpen").render(h.view);
    assert.equal(autoSwitch.props.checked, true);
    h.emit("session.created", { sessionID: "ses_child_b", parentID: PARENT });
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "visible");
    assert.deepEqual(h.state.layoutCalls.at(-1), ["open", "agents", PARENT]);

    // Once opened for a subagent, closing the panel is respected: another subagent of the same
    // session does not pop it open again.
    h.services.Layout.ClosePanel("agents", { sessionId: PARENT });
    h.emit("session.created", { sessionID: "ses_child_b2", parentID: PARENT });
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "closed");

    // Creation of another session's child does not open this session's panel.
    h.emit("session.created", { sessionID: "ses_child_c", parentID: "ses_other" });
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "closed");

    // A reported plan with tasks opens the panel for its own flow key.
    progressTool(h, { title: "Second flow", phase: "delegate", tasks: [{ title: "One" }] });
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "visible");

    // Re-reporting the same flow does not reopen it after the user closes it.
    h.services.Layout.ClosePanel("agents", { sessionId: PARENT });
    progressTool(h, { tasks: [{ title: "One" }, { title: "Two" }] });
    assert.equal(h.services.Layout.PanelState("agents", PARENT), "closed");

    // Plugin options seed the defaults when no preference is saved yet.
    const viaOptions = setup({ pluginOptions: { showBar: false, autoOpen: true } });
    assert.equal(viaOptions.contributions.settings.find((s) => s.id === "showBar").render(viaOptions.view).props.checked, false);
    assert.equal(viaOptions.contributions.settings.find((s) => s.id === "autoOpen").render(viaOptions.view).props.checked, true);
    progressTool(viaOptions, { title: "Hidden flow", phase: "delegate", total: 1 });
    assert.equal(viaOptions.renderBar(PARENT), null);
    viaOptions.emit("session.created", { sessionID: "ses_child_e", parentID: PARENT });
    assert.equal(viaOptions.services.Layout.PanelState("agents", PARENT), "visible");
});

test("window: panel shows planned flow tasks not yet started, rounded runs and compact mode", () => {
    const h = setup();
    progressTool(h, {
        title: "Plan flow",
        phase: "delegate",
        tasks: [
            { title: "Scan repo", tier: "light" },
            { title: "Fix bug", tier: "careful", after: [1] },
            { title: "Write tests", tier: "medium", after: [2] },
        ],
    });
    h.addSession(
        childSession("ses_run1", {
            title: "Scan repo",
            agent: "explore",
            busy: true,
            created: 1000,
            updated: 1100,
        })
    );

    let text = h.parseText(h.renderPanel(PARENT));
    assert.match(text, /Running · 1/);
    assert.match(text, /Planned · 2/);
    assert.match(text, /2\. Fix bug/);
    assert.match(text, /3\. Write tests/);
    assert.match(text, /careful · after 1/);
    assert.match(text, /medium · after 2/);
    // The matched task "Scan repo" is not listed as planned.
    assert.doesNotMatch(text, /1\. Scan repo/);

    // Bar crew counts the running agent and both planned tasks.
    assert.match(h.parseText(h.renderBar(PARENT)), /×3/);

    // A second run with the same description shows its round.
    h.addSession(
        childSession("ses_run2", {
            title: "Scan repo",
            agent: "explore",
            busy: false,
            status: "idle",
            created: 3000,
            updated: 4000,
        })
    );
    text = h.parseText(h.renderPanel(PARENT));
    assert.match(text, /round 2/);

    // Compact mode swaps rows for badges and can be toggled back.
    let panel = h.renderPanel(PARENT);
    const collapse = h.find(panel, (n) => n.type === "button" && n.props.key === "savvy-panel-compact")[0];
    assert.equal(collapse.props.text, "Collapse");
    press(collapse);
    panel = h.renderPanel(PARENT);
    const expanded = h.find(panel, (n) => n.type === "button" && n.props.key === "savvy-panel-compact")[0];
    assert.equal(expanded.props.text, "Expand");
    const badges = h.find(panel, (n) => n.type === "badge");
    assert.ok(badges.length >= 3);
    const compactText = h.parseText(panel);
    assert.match(compactText, /● Scan repo/);
    assert.match(compactText, /✓ Scan repo/);
    assert.match(compactText, /◷ Fix bug/);
    assert.doesNotMatch(compactText, /Planned · 2/);
    press(expanded);
    assert.match(h.parseText(h.renderPanel(PARENT)), /Planned · 2/);
    assert.equal(h.state.missingKeys.length, 0);
});

test("window: ticker starts only while a subagent runs and stops on dispose", () => {
    const h = createHarness();
    h.addSession(parentSession());
    h.route(PARENT);
    assert.equal(h.tasks.spawned.length, 0);

    h.addSession(childSession("ses_run", { busy: true }));
    h.emit("session.execution.started", { sessionID: "ses_run", eventCreated: 1500 });
    assert.equal(h.tasks.spawned.length, 1);

    // Further events while the ticker is live don't spawn duplicates.
    h.emit("session.execution.started", { sessionID: "ses_run", eventCreated: 1600 });
    assert.equal(h.tasks.spawned.length, 1);

    // Dispose cancels the running ticker and ignores later starts.
    h.signals.disposing.Fire("window-close");
    assert.equal(h.tasks.cancelled.length, 1);
    h.emit("session.execution.started", { sessionID: "ses_run", eventCreated: 1700 });
    assert.equal(h.tasks.spawned.length, 1);
});
