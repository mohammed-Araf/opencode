// Desktop's built-in Store plugin, window half: the Store settings page, the Open Store command
// (`/store`) and a sidebar footer button. It lists Claude Code's installed plugins and local
// marketplaces, the mod-store community catalogue, and OpenCode's imported/server plugins with
// search, installed state, access and source. Installs and uninstalls go through the existing
// `claude-plugin` CLI; Store only reads local files and caches the community catalogue.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}
let _helper = null;
function getHelper() {
    return _helper || (_helper = require("./helper.js"));
}
let _data = null;
function getData() {
    return _data || (_data = require("./data.js"));
}

const TABS = ["claude", "community", "opencode"];
const FILTERS = ["all", "installable", "safe", "pane", "band"];
const SORTS = ["stars", "new", "name"];

function errorText(error) {
    return error && typeof error.message === "string" ? error.message : String(error);
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const System = ctx.GetService("System");
    const Process = ctx.GetService("Process");
    const Http = ctx.GetService("Http");
    const Plugins = ctx.GetService("Plugins");
    const App = ctx.GetService("App");
    const Console = ctx.GetService("Console");
    const helper = getHelper();
    const data = getData().create({ Process, Http, Plugins, App, System });
    const search = ctx.CreateEditor("");
    const rev = ctx.CreateSignal();

    const state = {
        tab: "claude",
        query: search.Text(),
        loadingLocal: true,
        localError: "",
        localRaw: null,
        claude: { installed: [], marketplace: [], marketplaces: [] },
        opencodeInstalled: [],
        serverPlugins: [],
        serverError: "",
        cli: { program: "opencode", args: [], kind: "path", display: "opencode" },
        catalogStatus: "idle",
        catalogError: "",
        catalogMods: [],
        catalogGenerated: "",
        catalogAt: 0,
        catalogFromCache: false,
        catalogIndex: null,
        communityFilter: "all",
        communitySort: "stars",
        communityPage: 0,
        pending: null,
        busyKey: "",
        actionError: "",
        actionNotice: "",
    };

    let disposed = false;
    let localSeq = 0;
    let catalogSeq = 0;

    function redraw() {
        if (!disposed) {
            rev.Fire();
        }
    }

    function formatNumber(value) {
        const number = Number(value) || 0;
        try {
            if (typeof I18n.Number === "function") {
                return I18n.Number(number);
            }
        } catch (error) {
            // Fall back to a plain number.
        }
        return String(number);
    }

    function formatTime(ms) {
        const value = Number(ms);
        if (!Number.isFinite(value) || value <= 0) {
            return "";
        }
        try {
            if (typeof I18n.Date === "function") {
                return I18n.Date(value, "monthDayTime");
            }
        } catch (error) {
            // Fall back to the raw figure.
        }
        return String(value);
    }

    function formatGenerated(text) {
        if (typeof text !== "string" || text === "") {
            return "";
        }
        const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(text);
        if (match) {
            return match[1] + " " + match[2];
        }
        return text.slice(0, 16);
    }

    function recomputeClaude() {
        if (!state.localRaw) {
            return;
        }
        state.claude = helper.enrichClaudeCatalog(state.localRaw.base, state.catalogIndex);
    }

    async function loadLocal() {
        const seq = ++localSeq;
        state.loadingLocal = true;
        redraw();
        try {
            const result = await data.loadLocal();
            if (disposed || seq !== localSeq) {
                return;
            }
            state.localRaw = result;
            state.opencodeInstalled = result.opencodeInstalled;
            state.serverPlugins = result.serverPlugins;
            state.serverError = result.serverError || "";
            state.cli = result.cli || state.cli;
            state.localError = result.errors && result.errors.length > 0 ? result.errors.join(" ") : "";
            recomputeClaude();
        } catch (error) {
            if (disposed || seq !== localSeq) {
                return;
            }
            state.localError = I18n.T("errors.localLoad", { error: errorText(error) });
        } finally {
            if (!disposed && seq === localSeq) {
                state.loadingLocal = false;
                redraw();
            }
        }
    }

    function setCatalog(mods, generated, at, fromCache) {
        state.catalogMods = Array.isArray(mods) ? mods : [];
        state.catalogGenerated = typeof generated === "string" ? generated : "";
        state.catalogAt = Number(at) || 0;
        state.catalogFromCache = fromCache === true;
        state.catalogIndex = helper.buildCatalogIndex(state.catalogMods);
        state.communityPage = 0;
        recomputeClaude();
    }

    async function loadCatalog(force) {
        if (state.catalogStatus === "loading") {
            return;
        }
        if (!force && state.catalogStatus === "ready") {
            return;
        }
        const seq = ++catalogSeq;
        state.catalogStatus = "loading";
        state.catalogError = "";
        redraw();
        try {
            if (!force || state.catalogMods.length === 0) {
                const cached = await data.readCatalogCache();
                if (disposed || seq !== catalogSeq) {
                    return;
                }
                if (cached) {
                    setCatalog(cached.mods, cached.generated, cached.at, true);
                    const age = data.now() - cached.at;
                    const fresh = cached.at > 0 && age >= -60000 && age < data.catalogMaxAgeMs;
                    if (!force && fresh) {
                        state.catalogStatus = "ready";
                        redraw();
                        return;
                    }
                    redraw();
                }
            }
            const fetched = await data.fetchCatalog();
            if (disposed || seq !== catalogSeq) {
                return;
            }
            const at = data.now();
            setCatalog(fetched.mods, fetched.generated, at, false);
            state.catalogStatus = "ready";
            state.catalogError = "";
            await data.writeCatalogCache({ at, generated: fetched.generated, mods: fetched.mods });
        } catch (error) {
            if (disposed || seq !== catalogSeq) {
                return;
            }
            if (state.catalogMods.length > 0) {
                state.catalogStatus = "ready";
                state.catalogError = I18n.T("community.refreshError", { error: errorText(error) });
            } else {
                state.catalogStatus = "error";
                state.catalogError = I18n.T("community.loadError", { error: errorText(error) });
            }
        }
        if (!disposed && seq === catalogSeq) {
            redraw();
        }
    }

    function setTab(tab) {
        if (!TABS.includes(tab)) {
            return;
        }
        state.tab = tab;
        state.pending = null;
        state.actionError = "";
        redraw();
        if (tab === "community") {
            task.spawn(() => loadCatalog(false));
        }
    }

    function setQuery(text) {
        state.query = typeof text === "string" ? text : search.Text();
        state.communityPage = 0;
        redraw();
    }

    function setCommunityFilter(filter) {
        if (!FILTERS.includes(filter)) {
            return;
        }
        state.communityFilter = filter;
        state.communityPage = 0;
        redraw();
    }

    function setCommunitySort(sort) {
        if (!SORTS.includes(sort)) {
            return;
        }
        state.communitySort = sort;
        state.communityPage = 0;
        redraw();
    }

    function setCommunityPage(page) {
        const number = Number(page);
        const next = Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 0;
        state.communityPage = next;
        redraw();
    }

    function refresh() {
        if (state.tab === "community") {
            task.spawn(() => loadCatalog(true));
            return;
        }
        task.spawn(() => loadLocal());
    }

    function retryCatalog() {
        task.spawn(() => loadCatalog(true));
    }

    function openUrl(url) {
        if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
            return;
        }
        try {
            System.OpenExternal(url);
        } catch (error) {
            Console.Error("store: could not open link: " + errorText(error));
        }
    }

    function askInstall(item) {
        if (state.busyKey !== "" || !item || !item.installTarget) {
            return;
        }
        state.pending = { kind: "install", key: item.key, name: item.name, item };
        state.actionError = "";
        state.actionNotice = "";
        redraw();
    }

    function askUninstallItem(item) {
        if (state.busyKey !== "" || !item || !item.openCodeEntry) {
            return;
        }
        const entry = item.openCodeEntry;
        state.pending = {
            kind: "uninstall",
            key: item.key,
            name: entry.name || item.name,
            entry,
        };
        state.actionError = "";
        state.actionNotice = "";
        redraw();
    }

    function askUninstallImported(entry) {
        if (state.busyKey !== "" || !entry) {
            return;
        }
        state.pending = {
            kind: "uninstall",
            key: "imported:" + entry.key,
            name: entry.name || entry.key,
            entry,
        };
        state.actionError = "";
        state.actionNotice = "";
        redraw();
    }

    function cancelPending() {
        if (state.busyKey !== "") {
            return;
        }
        state.pending = null;
        state.actionError = "";
        redraw();
    }

    async function confirmPending() {
        const pending = state.pending;
        if (!pending || state.busyKey !== "") {
            return;
        }
        state.busyKey = pending.key;
        state.actionError = "";
        state.actionNotice = "";
        redraw();
        let result;
        try {
            if (pending.kind === "install") {
                result = await data.installTask(data.taskFor(pending.item), state.cli);
            } else {
                result = await data.uninstallEntry(pending.entry, state.cli);
            }
        } catch (error) {
            result = { ok: false, message: errorText(error), command: "" };
        }
        if (disposed) {
            return;
        }
        if (result && result.ok) {
            state.pending = null;
            state.busyKey = "";
            state.actionNotice = I18n.T(pending.kind === "install" ? "notices.installed" : "notices.uninstalled", {
                name: pending.name,
            });
            try {
                Toast.Success(state.actionNotice);
            } catch (error) {
                // The inline notice still shows.
            }
            redraw();
            await loadLocal();
            return;
        }
        const reason = result && result.message ? result.message : I18n.T("errors.unknown");
        state.busyKey = "";
        state.actionError = I18n.T(pending.kind === "install" ? "errors.installFailed" : "errors.uninstallFailed", {
            name: pending.name,
            error: reason,
        });
        try {
            Toast.Error(I18n.T("title"), state.actionError);
        } catch (error) {
            // The inline alert still shows.
        }
        redraw();
    }

    function pendingItemKey() {
        return state.pending ? state.pending.key : "";
    }

    function previewPending() {
        const pending = state.pending;
        if (!pending) {
            return "";
        }
        if (pending.kind === "install") {
            return data.previewTask(data.taskFor(pending.item), state.cli);
        }
        return data.previewUninstall(pending.entry, state.cli);
    }

    const env = {
        I18n,
        state,
        search,
        version: () => rev.Version(),
        redraw,
        formatNumber,
        formatTime,
        formatGenerated,
        setTab,
        setQuery,
        setCommunityFilter,
        setCommunitySort,
        setCommunityPage,
        refresh,
        retryCatalog,
        askInstall,
        askUninstallItem,
        askUninstallImported,
        cancelPending,
        confirmPending,
        pendingItemKey,
        previewPending,
        openUrl,
        taskFor: (item) => data.taskFor(item),
    };

    search.Changed.Connect(() => {
        setQuery(search.Text());
    });

    ctx.AddSettingsPage({
        id: "store",
        icon: "extensions",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            {
                id: "store",
                title: I18n.T("title"),
                description: I18n.T("description"),
                keywords: "store plugins marketplace claude mods install uninstall community opencode",
            },
        ],
        render: (view, props) => getView().render(view, props, env),
    });

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.open"),
        description: I18n.T("command.description"),
        keywords: "store plugins marketplace claude mods install uninstall community",
        group: "View",
        slash: { name: "store" },
        run: () => {
            Layout.OpenSettings("store");
        },
    });

    ctx.AddSlot({
        id: "button",
        at: "sidebar.footer",
        order: 20,
        render: (view) => {
            const locale = I18n.Locale().id;
            return view.Memo("store-sidebar-button", locale, () =>
                ui.row({ key: "store-open-row", w: "full", align: "center", justify: "start" }, [
                    ui.iconButton({
                        key: "store-open",
                        icon: "extensions",
                        variant: "ghost-muted",
                        size: "small",
                        label: I18n.T("button.open"),
                        help: I18n.T("button.open"),
                        onPress: () => {
                            Layout.OpenSettings("store");
                        },
                    }),
                ]),
            );
        },
    });

    ctx.Disposing.Connect(() => {
        disposed = true;
        localSeq += 1;
        catalogSeq += 1;
    });

    task.spawn(() => loadLocal());
});
