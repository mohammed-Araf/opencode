// Node test suite for the Usage plugin's dashboard links, payload parsing, dialog view and
// OpenExternal wiring. Run with:
//   node --test packages/desktop/plugins/usage/tests/usage.test.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");

function mk(kind, props, children) {
    const node = { kind, props: props || {} };
    if (children !== undefined) {
        node.children = children;
    }
    return node;
}

const ui = {
    col: (props, children) => mk("col", props, children),
    row: (props, children) => mk("row", props, children),
    frame: (props, children) => mk("frame", props, children),
    box: (style, children) => mk("box", style, children),
    spacer: (props) => mk("spacer", props),
    text: (content, props) => mk("text", props, content),
    button: (props) => mk("button", props),
    dialogHeader: (props) => mk("dialogHeader", props),
    loader: (props) => mk("loader", props),
};

// The repository root package.json is `"type": "module"`, while built-in plugins are CommonJS
// loaded by the host's own plugin loader. Compile the plugin files as CommonJS here so Node can
// exercise the exact plugin sources without renaming them.
const pluginRoot = path.resolve(__dirname, "..");
const pluginCache = new Map();
function loadPlugin(filename) {
    const cached = pluginCache.get(filename);
    if (cached) {
        return cached.exports;
    }
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    pluginCache.set(filename, mod);
    mod._compile(fs.readFileSync(filename, "utf8"), filename);
    return mod.exports;
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === "@opencode/ui") {
        return ui;
    }
    if (parent && parent.filename && parent.filename.startsWith(pluginRoot + path.sep)) {
        if (request.startsWith("./") || request.startsWith("../")) {
            let target = path.resolve(path.dirname(parent.filename), request);
            if (!target.endsWith(".js") && fs.existsSync(`${target}.js`)) {
                target = `${target}.js`;
            }
            if (fs.existsSync(target) && target.endsWith(".js")) {
                return loadPlugin(target);
            }
        }
    }
    return originalLoad.apply(this, arguments);
};

const dashboard = loadPlugin(path.join(pluginRoot, "dashboard.js"));
const limits = loadPlugin(path.join(pluginRoot, "limits.js"));
const view = loadPlugin(path.join(pluginRoot, "view.js"));
const machine = loadPlugin(path.join(pluginRoot, "machine.js"));
const dialogController = loadPlugin(path.join(pluginRoot, "dialog.js"));

// The dialog schedules a countdown ticker for Go reset times.
global.task = {
    delay: () => 1,
    cancel: () => {},
    spawn: () => {},
};

const pluginLocale = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../locales/en.json"), "utf8")
);
const hostLocalePath = path.join(
    __dirname,
    "../../../crates/opencode-i18n/locales/official/en.json"
);
const hostLocale = fs.existsSync(hostLocalePath)
    ? JSON.parse(fs.readFileSync(hostLocalePath, "utf8"))
    : {};
const catalog = { ...hostLocale, ...pluginLocale };

function makeI18n() {
    return {
        T(key, args) {
            let text = Object.prototype.hasOwnProperty.call(catalog, key) ? catalog[key] : key;
            if (args) {
                for (const [name, value] of Object.entries(args)) {
                    text = text.split(`{{${name}}}`).join(String(value));
                }
            }
            return text;
        },
        Direction: () => "ltr",
        Locale: () => ({ id: "en" }),
        Number: (value, opts) => {
            if (opts && opts.style === "currency") {
                return `$${Number(value).toFixed(2)}`;
            }
            return String(value);
        },
        Date: (at, kind) => (kind === "timeZone" ? "UTC" : "Nov 1"),
        List: (items) => items.join(", "),
    };
}

function walk(node, out) {
    const nodes = out || [];
    if (node == null || typeof node !== "object") {
        return nodes;
    }
    if (Array.isArray(node)) {
        for (const child of node) {
            walk(child, nodes);
        }
        return nodes;
    }
    nodes.push(node);
    if (node.children !== undefined) {
        walk(node.children, nodes);
    }
    return nodes;
}

function findByKey(root, key) {
    return walk(root).find((node) => node.props && node.props.key === key) || null;
}

function textValues(root) {
    return walk(root)
        .filter((node) => node.kind === "text" && typeof node.children === "string")
        .map((node) => node.children);
}

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function meter(percent, limited, hours) {
    return { percent, limited, resetsAt: NOW + hours * HOUR };
}

function makeGo(overrides) {
    return {
        rolling: meter(42, false, 3),
        weekly: meter(18, false, 100),
        monthly: meter(7, false, 500),
        ...(overrides || {}),
    };
}

function makeBudget(overrides) {
    return {
        id: "rule_1",
        limit: 100,
        spent: 12,
        scope: "each",
        per: "set",
        coverage: "all",
        models: [],
        vendors: [],
        picked: false,
        shared: false,
        resetsAt: NOW + 10 * DAY,
        ...(overrides || {}),
    };
}

function makePayload(options) {
    const opts = options || {};
    const payload = {
        workspace:
            opts.workspace !== undefined
                ? opts.workspace
                : {
                      id: "wrk_1",
                      name: "Acme",
                      usageURL: "https://opencode.ai/console/wrk_1/activity/overview",
                  },
        budgets: opts.budgets !== undefined ? opts.budgets : [makeBudget()],
    };
    if (opts.go !== undefined && opts.go !== null) {
        payload.go = opts.go;
    }
    return payload;
}

function noopCallbacks(overrides) {
    const opened = [];
    return {
        opened,
        callbacks: {
            onRetry: () => opened.push("retry"),
            onSwitch: () => opened.push("switch"),
            onDetails: () => opened.push("details"),
            onUsageDashboard: () => opened.push("usage"),
            onGoDashboard: () => opened.push("go"),
            ...(overrides || {}),
        },
    };
}

test("dashboard URL helpers normalize Console bases", () => {
    assert.equal(dashboard.DEFAULT_CONSOLE_BASE, "https://opencode.ai/console");
    assert.equal(dashboard.normalizeConsoleBase(), "https://opencode.ai/console");
    assert.equal(dashboard.normalizeConsoleBase(""), "https://opencode.ai/console");
    assert.equal(
        dashboard.normalizeConsoleBase("https://dev.opencode.ai/console/"),
        "https://dev.opencode.ai/console"
    );
    assert.equal(
        dashboard.normalizeConsoleBase("https://console.opencode.ai/"),
        "https://opencode.ai/console"
    );
    assert.equal(
        dashboard.normalizeConsoleBase("https://console.opencode.ai/wrk_1"),
        "https://opencode.ai/console/wrk_1"
    );
    assert.equal(
        dashboard.normalizeConsoleBase("http://localhost:3000/"),
        "http://localhost:3000"
    );
    assert.equal(
        dashboard.normalizeConsoleBase("https://dev.opencode.ai/console?x=1#top"),
        "https://dev.opencode.ai/console"
    );
    assert.equal(dashboard.normalizeConsoleBase("not a url"), "https://opencode.ai/console");
    assert.equal(dashboard.normalizeConsoleBase("javascript:alert(1)"), "https://opencode.ai/console");
});

test("dashboard URL helpers build workspace overview and Go links", () => {
    assert.equal(
        dashboard.usageDashboardUrl("wrk_anomaly"),
        "https://opencode.ai/console/wrk_anomaly/activity/overview"
    );
    assert.equal(
        dashboard.goDashboardUrl("wrk_anomaly"),
        "https://opencode.ai/console/wrk_anomaly/go"
    );
    assert.equal(
        dashboard.usageDashboardUrl("wrk anomaly", { baseUrl: "https://dev.opencode.ai/console/" }),
        "https://dev.opencode.ai/console/wrk%20anomaly/activity/overview"
    );
    assert.equal(dashboard.usageDashboardUrl(), "https://opencode.ai/console");
    assert.equal(dashboard.goDashboardUrl("  "), "https://opencode.ai/console");
});

test("dashboard URL helpers prefer explicit usageURL, then workspace id, then Console base", () => {
    assert.equal(
        dashboard.dashboardUrlFromWorkspace({
            id: "wrk_1",
            usageURL: "https://opencode.ai/console/wrk_1/activity/overview",
        }),
        "https://opencode.ai/console/wrk_1/activity/overview"
    );
    assert.equal(
        dashboard.dashboardUrlFromWorkspace({ id: "wrk_1", usageURL: "javascript:alert(1)" }),
        "https://opencode.ai/console/wrk_1/activity/overview"
    );
    assert.equal(
        dashboard.dashboardUrlFromWorkspace(
            { id: "wrk_1", usageURL: "/relative" },
            { baseUrl: "https://console.test" }
        ),
        "https://console.test/wrk_1/activity/overview"
    );
    assert.equal(
        dashboard.dashboardUrlFromWorkspace({ usageURL: "http://localhost:4000/usage" }),
        "http://localhost:4000/usage"
    );
    assert.equal(dashboard.dashboardUrlFromWorkspace(null), "https://opencode.ai/console");
    assert.equal(dashboard.dashboardUrlFromWorkspace({}), "https://opencode.ai/console");
});

test("dashboardLinks keeps Go links on the workspace's Console host", () => {
    const dev = dashboard.dashboardLinks({
        id: "wrk_dev",
        usageURL: "https://dev.opencode.ai/console/wrk_dev/activity/overview",
    });
    assert.deepEqual(dev, {
        usageUrl: "https://dev.opencode.ai/console/wrk_dev/activity/overview",
        goUrl: "https://dev.opencode.ai/console/wrk_dev/go",
    });

    const custom = dashboard.dashboardLinks({
        id: "wrk_2",
        usageURL: "https://console.test/wrk_2/activity/overview",
    });
    assert.deepEqual(custom, {
        usageUrl: "https://console.test/wrk_2/activity/overview",
        goUrl: "https://console.test/wrk_2/go",
    });

    const byId = dashboard.dashboardLinks({ id: "wrk_2" });
    assert.deepEqual(byId, {
        usageUrl: "https://opencode.ai/console/wrk_2/activity/overview",
        goUrl: "https://opencode.ai/console/wrk_2/go",
    });

    const legacy = dashboard.dashboardLinks({
        id: "wrk_1",
        usageURL: "https://opencode.ai/wrk_1/activity/overview",
    });
    assert.equal(legacy.usageUrl, "https://opencode.ai/wrk_1/activity/overview");
    assert.equal(legacy.goUrl, "https://opencode.ai/console/wrk_1/go");

    const empty = dashboard.dashboardLinks(null);
    assert.deepEqual(empty, {
        usageUrl: "https://opencode.ai/console",
        goUrl: "https://opencode.ai/console",
    });
});

test("parseInfo resolves workspace id and dashboard URLs with fallbacks", () => {
    const production = limits.parseInfo(makePayload({ go: makeGo() }));
    assert.equal(production.workspace.id, "wrk_1");
    assert.equal(production.workspace.name, "Acme");
    assert.equal(
        production.workspace.usageUrl,
        "https://opencode.ai/console/wrk_1/activity/overview"
    );
    assert.equal(production.workspace.goUrl, "https://opencode.ai/console/wrk_1/go");

    const envelope = limits.parseInfo({ data: makePayload({ go: makeGo() }) });
    assert.equal(envelope.workspace.id, "wrk_1");

    const dev = limits.parseInfo(
        makePayload({
            workspace: {
                id: "wrk_dev",
                name: "Dev",
                usageURL: "https://dev.opencode.ai/console/wrk_dev/activity/overview",
            },
        })
    );
    assert.equal(dev.workspace.goUrl, "https://dev.opencode.ai/console/wrk_dev/go");

    const missingUrl = limits.parseInfo(
        makePayload({ workspace: { id: "wrk_2", name: "No URL" } })
    );
    assert.equal(missingUrl.workspace.id, "wrk_2");
    assert.equal(
        missingUrl.workspace.usageUrl,
        "https://opencode.ai/console/wrk_2/activity/overview"
    );
    assert.equal(missingUrl.workspace.goUrl, "https://opencode.ai/console/wrk_2/go");

    const emptyUrl = limits.parseInfo(
        makePayload({ workspace: { id: "wrk_3", usageURL: "" } })
    );
    assert.equal(
        emptyUrl.workspace.usageUrl,
        "https://opencode.ai/console/wrk_3/activity/overview"
    );

    const badUrl = limits.parseInfo(
        makePayload({ workspace: { id: "wrk_4", usageURL: "javascript:alert(1)" } })
    );
    assert.equal(
        badUrl.workspace.usageUrl,
        "https://opencode.ai/console/wrk_4/activity/overview"
    );
    assert.equal(badUrl.workspace.goUrl, "https://opencode.ai/console/wrk_4/go");

    const bare = limits.parseInfo(makePayload({ workspace: { name: "Bare" } }));
    assert.equal(bare.workspace.id, null);
    assert.equal(bare.workspace.usageUrl, "https://opencode.ai/console");
    assert.equal(bare.workspace.goUrl, "https://opencode.ai/console");

    const noUsageUrl = limits.parseInfo(
        makePayload({ workspace: { id: "wrk_5", usageURL: 42 } })
    );
    assert.equal(
        noUsageUrl.workspace.usageUrl,
        "https://opencode.ai/console/wrk_5/activity/overview"
    );
});

test("parseInfo rejects signed-out and malformed payloads", () => {
    assert.equal(limits.parseInfo(null), null);
    assert.equal(limits.parseInfo({ data: null }), null);
    assert.equal(limits.parseInfo({ budgets: [] }), null);
    assert.equal(limits.parseInfo({ workspace: {} }), null);
    assert.equal(limits.parseInfo({ workspace: {}, budgets: null }), null);
    assert.equal(limits.isSignedOutResponse({ ok: true, text: "null", json: null }), true);
    assert.equal(
        limits.isSignedOutResponse({ ok: true, text: '{"data":null}', json: { data: null } }),
        true
    );
    assert.equal(limits.isSignedOutResponse({ ok: false, text: "null", json: null }), false);
});

test("limits.view carries resolved dashboard links for Go and Console states", () => {
    const info = limits.parseInfo(makePayload({ go: makeGo() }));
    const v = limits.view(info, null, false);
    assert.deepEqual(v.links, {
        usageUrl: "https://opencode.ai/console/wrk_1/activity/overview",
        goUrl: "https://opencode.ai/console/wrk_1/go",
    });
    assert.equal(v.go.length, 3);
    assert.equal(v.budgets.length, 1);

    const goOnly = limits.parseInfo(makePayload({ go: makeGo(), budgets: [] }));
    const goOnlyView = limits.view(goOnly, null, false);
    assert.equal(goOnlyView.go.length, 3);
    assert.equal(goOnlyView.budgets.length, 0);
    assert.equal(goOnlyView.links.goUrl, "https://opencode.ai/console/wrk_1/go");

    const consoleOnly = limits.parseInfo(makePayload({ budgets: [makeBudget()] }));
    const consoleOnlyView = limits.view(consoleOnly, null, false);
    assert.equal(consoleOnlyView.go, null);
    assert.equal(consoleOnlyView.links.usageUrl, "https://opencode.ai/console/wrk_1/activity/overview");
});

test("view renders explicit Go and Usage dashboard actions for Go + Console budgets", () => {
    const info = limits.parseInfo(makePayload({ go: makeGo() }));
    const i18n = makeI18n();
    const { opened, callbacks } = noopCallbacks();
    const tree = view.render(
        i18n,
        { status: "ready", info },
        null,
        false,
        NOW,
        callbacks
    );
    const goButton = findByKey(tree, "usage-go-dashboard");
    const usageButton = findByKey(tree, "usage-console-dashboard");
    const details = findByKey(tree, "usage-details");
    assert.ok(goButton, "Go dashboard button is rendered");
    assert.ok(usageButton, "Usage dashboard button is rendered");
    assert.ok(details, "View details footer action is rendered");
    assert.equal(goButton.props.text, "OpenCode Go dashboard");
    assert.equal(goButton.props.icon, "arrow-up-right");
    assert.equal(goButton.props.variant, "ghost");
    assert.equal(goButton.props.size, "small");
    assert.equal(usageButton.props.text, "Open Usage dashboard");
    assert.equal(usageButton.props.icon, "arrow-up-right");
    assert.equal(details.props.label, "View details");
    goButton.props.onPress();
    usageButton.props.onPress();
    details.props.onPress();
    assert.deepEqual(opened, ["go", "usage", "details"]);
});

test("view renders Go dashboard and Usage dashboard actions when Go is the only allowance", () => {
    const info = limits.parseInfo(makePayload({ go: makeGo(), budgets: [] }));
    const tree = view.render(
        makeI18n(),
        { status: "ready", info },
        null,
        false,
        NOW,
        noopCallbacks().callbacks
    );
    const texts = textValues(tree);
    assert.ok(texts.includes("OpenCode Go"));
    assert.ok(texts.includes("OpenCode Console"));
    assert.ok(texts.includes("No budgets apply to you"));
    assert.ok(findByKey(tree, "usage-go-dashboard"));
    assert.ok(findByKey(tree, "usage-console-dashboard"));
});

test("view omits the Go dashboard action when no Go allowance is present", () => {
    const info = limits.parseInfo(makePayload({ budgets: [makeBudget()] }));
    const tree = view.render(
        makeI18n(),
        { status: "ready", info },
        null,
        false,
        NOW,
        noopCallbacks().callbacks
    );
    assert.equal(findByKey(tree, "usage-go-dashboard"), null);
    assert.ok(findByKey(tree, "usage-console-dashboard"));
    const texts = textValues(tree);
    assert.ok(texts.includes("OpenCode Console"));
    assert.equal(texts.includes("OpenCode Go"), false);
});

test("view offers the Usage dashboard on signed-out and failed states", () => {
    const i18n = makeI18n();
    const signedOut = noopCallbacks();
    const signedOutTree = view.render(i18n, { status: "signed-out" }, null, false, NOW, signedOut.callbacks);
    const signedOutButton = findByKey(signedOutTree, "usage-signed-out-dashboard");
    assert.ok(signedOutButton);
    assert.equal(signedOutButton.props.text, "Open Usage dashboard");
    signedOutButton.props.onPress();
    assert.deepEqual(signedOut.opened, ["usage"]);

    const failed = noopCallbacks();
    const failedTree = view.render(i18n, { status: "failed" }, null, false, NOW, failed.callbacks);
    const retry = findByKey(failedTree, "usage-retry");
    const failedButton = findByKey(failedTree, "usage-failed-dashboard");
    assert.ok(retry);
    assert.ok(failedButton);
    retry.props.onPress();
    failedButton.props.onPress();
    assert.deepEqual(failed.opened, ["retry", "usage"]);
});

test("dialog opens resolved Go and Usage dashboard URLs through System.OpenExternal", () => {
    const opened = [];
    const i18n = makeI18n();
    const state = { cache: {}, invalidationGen: 0, workspaceSig: null };
    const d = dialogController.create({
        I18n: i18n,
        Composer: { Directory: () => "/tmp/project", Model: () => null },
        Models: { List: () => [] },
        Sessions: { Routed: () => null },
        Server: { IsLive: () => false, EncodeUri: encodeURIComponent, RequestAsync: async () => ({ ok: false }) },
        Dialog: { IsOpen: () => true, Open: () => {}, Close: () => {} },
        Commands: { Run: () => {} },
        System: { Now: () => NOW, OpenExternal: (url) => opened.push(url) },
        Theme: { Current: () => ({ id: "dark" }), IsDark: () => true },
        changed: { Version: () => 1, Fire: () => {} },
        state,
        cacheKey: () => "k",
        computeWorkspaceSig: () => "sig",
        publishBadges: () => {},
        getLimits: () => limits,
        getMachine: () => machine,
        getView: () => view,
    });
    const v = { Memo: (name, version, fn) => fn() };

    const tree = d.render(v, {
        data: {
            key: 0,
            load: "ready",
            info: makePayload({ go: makeGo() }),
            credits: false,
        },
    });
    const goButton = findByKey(tree, "usage-go-dashboard");
    const usageButton = findByKey(tree, "usage-console-dashboard");
    const details = findByKey(tree, "usage-details");
    assert.ok(goButton && usageButton && details);
    goButton.props.onPress();
    usageButton.props.onPress();
    details.props.onPress();
    assert.deepEqual(opened, [
        "https://opencode.ai/console/wrk_1/go",
        "https://opencode.ai/console/wrk_1/activity/overview",
        "https://opencode.ai/console/wrk_1/activity/overview",
    ]);

    opened.length = 0;
    const devTree = d.render(v, {
        data: {
            key: 1,
            load: "ready",
            info: makePayload({
                go: makeGo(),
                workspace: {
                    id: "wrk_dev",
                    name: "Dev",
                    usageURL: "https://dev.opencode.ai/console/wrk_dev/activity/overview",
                },
            }),
        },
    });
    findByKey(devTree, "usage-go-dashboard").props.onPress();
    findByKey(devTree, "usage-console-dashboard").props.onPress();
    assert.deepEqual(opened, [
        "https://dev.opencode.ai/console/wrk_dev/go",
        "https://dev.opencode.ai/console/wrk_dev/activity/overview",
    ]);

    opened.length = 0;
    const fallbackTree = d.render(v, {
        data: {
            key: 2,
            load: "ready",
            info: makePayload({
                go: makeGo(),
                workspace: { id: "wrk_2", name: "Fallback" },
                budgets: [],
            }),
        },
    });
    findByKey(fallbackTree, "usage-go-dashboard").props.onPress();
    findByKey(fallbackTree, "usage-console-dashboard").props.onPress();
    findByKey(fallbackTree, "usage-details").props.onPress();
    assert.deepEqual(opened, [
        "https://opencode.ai/console/wrk_2/go",
        "https://opencode.ai/console/wrk_2/activity/overview",
        "https://opencode.ai/console/wrk_2/activity/overview",
    ]);

    opened.length = 0;
    const bareTree = d.render(v, {
        data: {
            key: 3,
            load: "ready",
            info: makePayload({ go: makeGo(), workspace: { name: "Bare" }, budgets: [] }),
        },
    });
    findByKey(bareTree, "usage-go-dashboard").props.onPress();
    findByKey(bareTree, "usage-console-dashboard").props.onPress();
    findByKey(bareTree, "usage-details").props.onPress();
    assert.deepEqual(opened, [
        "https://opencode.ai/console",
        "https://opencode.ai/console",
        "https://opencode.ai/console",
    ]);

    opened.length = 0;
    const signedOutTree = d.render(v, { data: { key: 4, load: "signed-out", credits: false } });
    findByKey(signedOutTree, "usage-signed-out-dashboard").props.onPress();
    assert.deepEqual(opened, ["https://opencode.ai/console"]);
    assert.equal(findByKey(signedOutTree, "usage-go-dashboard"), null);

    opened.length = 0;
    const failedTree = d.render(v, { data: { key: 5, load: "failed", credits: false } });
    findByKey(failedTree, "usage-failed-dashboard").props.onPress();
    assert.deepEqual(opened, ["https://opencode.ai/console"]);
});
