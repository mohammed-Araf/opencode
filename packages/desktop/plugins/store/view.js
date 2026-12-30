// Store settings page view: search over Claude Code plugins/marketplaces, the mod-store community
// catalogue and OpenCode plugins, with installed badges, permission levels/labels, source lines and
// inline confirmation before every install or uninstall.

"use strict";

const ui = require("@opencode/ui");
const helper = require("./helper.js");

const PAGE_SIZE = 20;

const CARD = Object.freeze({
    w: "full",
    gap: 8,
    pad: 12,
    radius: 8,
    fill: "surface-1",
    border: "border-weak",
    borderWidth: 0.5,
});
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 18, color: "text-chrome" });
const BODY = Object.freeze({ size: 13, weight: "regular", lineHeight: 19, color: "text-base", wrap: true });
const META = Object.freeze({ size: 12, weight: "regular", lineHeight: 17, color: "text-muted", wrap: true });
const MONO = Object.freeze({ size: 12, weight: "regular", lineHeight: 17, color: "text-muted", mono: true, wrap: true, selectable: true });
const SECTION = Object.freeze({ size: 13, weight: "medium", lineHeight: 18, color: "text-chrome" });
const SECTION_HINT = Object.freeze({ size: 12, weight: "regular", lineHeight: 17, color: "text-muted", wrap: true });
const HINT = SECTION_HINT;
const DANGER = Object.freeze({ size: 12, weight: "regular", lineHeight: 17, color: "status-danger", wrap: true });
const WARN = Object.freeze({ size: 12, weight: "regular", lineHeight: 17, color: "status-warning", wrap: true });

function shortDir(state, path, fallback) {
    if (typeof path !== "string" || path === "") {
        return fallback;
    }
    const home = state.localRaw && state.localRaw.home ? state.localRaw.home : "";
    return helper.displayPath(path, home) || fallback;
}

function tierInfo(T, permissions) {
    const level = permissions && Number.isFinite(Number(permissions.level)) ? Number(permissions.level) : -1;
    if (level < 0) {
        return { text: T("tier.unknown"), variant: "neutral" };
    }
    if (level === 0 && permissions && permissions.source === "claude-scan") {
        return { text: T("tier.instructions"), variant: "success" };
    }
    const clamped = Math.min(3, Math.max(0, level));
    return {
        text: T("tier." + clamped),
        variant: helper.CATALOG_LEVELS[clamped].variant,
    };
}

function tierRow(T, item, key) {
    const info = tierInfo(T, item.permissions);
    const labels = item.permissions && Array.isArray(item.permissions.labels) ? item.permissions.labels : [];
    const children = [ui.badge({ key: key + "-badge", text: info.text, variant: info.variant })];
    if (labels.length > 0) {
        children.push(ui.text(labels.join(" · "), META, { key: key + "-labels", grow: 1, minW: 0 }));
    }
    return ui.row({ key, w: "full", gap: 6, align: "start" }, children);
}

function importsLine(T, item) {
    if (!item.imports) {
        return "";
    }
    if (!item.imports.known) {
        return T("imports.unknown");
    }
    const lines = [
        T("imports.summary", {
            skills: String(item.imports.skills),
            commands: String(item.imports.commands),
            agents: String(item.imports.agents),
            mcp: String(item.imports.mcpServers),
        }),
    ];
    if (item.components && item.components.hooksKind && item.components.hooksKind !== "none") {
        lines.push(T("imports.hooksNote"));
    }
    return lines.join(" ");
}

function communityExtras(T, item) {
    const parts = [];
    if (Array.isArray(item.sees) && item.sees.length > 0) {
        parts.push(T("community.sees", { items: item.sees.join(", ") }));
    }
    const places = helper.drawPlaces(item.draws);
    if (places.length > 0) {
        parts.push(T("community.shows", { items: places.join(", ") }));
    }
    if (item.validate) {
        parts.push(T("community.validation", { status: item.validate }));
    }
    return parts.join(" · ");
}

function sourceText(item) {
    if (item.origin === "community") {
        return "Community catalogue · " + (item.repo || "GitHub");
    }
    const src = item.source || {};
    if (item.group === "installed" || item.inClaude) {
        const heading = item.marketplaceName
            ? "Claude marketplace · " + item.marketplaceName
            : "Claude Code plugin cache";
        return src.detail ? heading + " · " + src.detail : heading;
    }
    if (src.label && src.detail) {
        return src.label + " · " + src.detail;
    }
    return src.label || src.detail || "Claude marketplace";
}

function sourceButton(env, T, item) {
    const url = item && item.source ? item.source.url : "";
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
        return null;
    }
    return ui.button({
        key: "source-" + item.key,
        text: T("action.source"),
        icon: "arrow-up-right",
        variant: "ghost",
        size: "small",
        onPress: () => env.openUrl(url),
    });
}

function actionButton(env, T, item) {
    const busy = env.state.busyKey !== "";
    const isBusy = busy && env.state.busyKey === item.key;
    if (item.inOpenCode) {
        return ui.button({
            key: "action-" + item.key,
            text: T("action.uninstall"),
            variant: "neutral",
            size: "small",
            disabled: busy && !isBusy,
            loading: isBusy,
            onPress: () => env.askUninstallItem(item),
        });
    }
    if (item.installable && item.installTarget) {
        return ui.button({
            key: "action-" + item.key,
            text: T("action.install"),
            variant: "contrast",
            size: "small",
            disabled: busy,
            loading: isBusy,
            onPress: () => env.askInstall(item),
        });
    }
    return null;
}

function banner(key, message, tone, actionLabel, action) {
    const fill =
        tone === "error"
            ? "status-danger-bg"
            : tone === "success"
              ? "status-success-bg"
              : tone === "warning"
                ? "status-warning-bg"
                : "status-info-bg";
    const ink = tone === "error" ? "status-danger-strong" : tone === "warning" ? "status-warning" : "text-base";
    const icon =
        tone === "error"
            ? "circle-exclamation"
            : tone === "success"
              ? "circle-check"
              : tone === "warning"
                ? "warning"
                : "info";
    const children = [
        ui.icon(icon, { key: key + "-icon", size: 16, color: ink }),
        ui.text(message, {
            key: key + "-text",
            size: 13,
            weight: "regular",
            lineHeight: 18,
            color: ink,
            wrap: true,
            grow: 1,
            minW: 0,
            role: tone === "error" ? "alert" : "status",
        }),
    ];
    if (action && actionLabel) {
        children.push(
            ui.button({
                key: key + "-action",
                text: actionLabel,
                size: "small",
                variant: "neutral",
                onPress: action,
            }),
        );
    }
    return ui.row({ key, w: "full", gap: 8, pad: 10, radius: 8, fill, align: "center", wrap: true }, children);
}

function loadingCard(key, message) {
    return ui.row(CARD, { key, align: "center", gap: 10 }, [
        ui.loader({ key: key + "-spinner", size: 16 }),
        ui.text(message, META, { key: key + "-text", grow: 1, minW: 0 }),
    ]);
}

function emptyCard(key, message) {
    return ui.col(CARD, { key }, [ui.text(message, META, { key: key + "-text" })]);
}

function sectionBlock(key, title, subtitle, children) {
    const head = [ui.text(title, SECTION, { key: key + "-title", role: "heading" })];
    if (subtitle) {
        head.push(ui.text(subtitle, SECTION_HINT, { key: key + "-subtitle" }));
    }
    return ui.col({ key, w: "full", gap: 8 }, [ui.col({ key: key + "-head", w: "full", gap: 2 }, head)].concat(children));
}

function confirmBlock(env, T, pending) {
    const busy = env.state.busyKey !== "";
    const isInstall = pending.kind === "install";
    const item = pending.item;
    const name = pending.name;
    const children = [];
    children.push(
        ui.text(
            isInstall ? T("confirm.install.title", { name }) : T("confirm.uninstall.title", { name }),
            { key: "confirm-title", size: 13, weight: "medium", lineHeight: 18, color: "text-strong", wrap: true },
        ),
    );
    const body = isInstall
        ? item && item.origin === "community"
            ? T("confirm.install.communityBody", { repo: item.repo, name })
            : T("confirm.install.body")
        : T("confirm.uninstall.body", { name });
    children.push(ui.text(body, META, { key: "confirm-body", color: "text-base" }));
    if (isInstall && item) {
        const tier = tierInfo(T, item.permissions);
        const labels = item.permissions && Array.isArray(item.permissions.labels) ? item.permissions.labels : [];
        const access = labels.length > 0 ? tier.text + " — " + labels.join(", ") : tier.text;
        children.push(ui.text(T("confirm.install.access", { access }), META, { key: "confirm-access", color: "text-base" }));
    }
    const command = env.previewPending();
    if (command) {
        children.push(ui.text(T("confirm.install.command") + ": " + command, MONO, { key: "confirm-command" }));
    }
    children.push(
        ui.row({ key: "confirm-actions", w: "full", gap: 8, justify: "end", align: "center" }, [
            ui.button({
                key: "confirm-cancel",
                text: T("action.cancel"),
                size: "small",
                variant: "ghost",
                disabled: busy,
                onPress: () => env.cancelPending(),
            }),
            ui.button({
                key: "confirm-go",
                text: isInstall ? T("action.confirmInstall") : T("action.confirmUninstall"),
                size: "small",
                variant: isInstall ? "contrast" : "danger",
                loading: busy,
                disabled: busy,
                onPress: () => env.confirmPending(),
            }),
        ]),
    );
    return ui.col(
        {
            key: "confirm-" + pending.key,
            w: "full",
            gap: 8,
            pad: 12,
            radius: 8,
            fill: isInstall ? "status-warning-bg" : "status-danger-bg",
            border: "border-weak",
            borderWidth: 0.5,
        },
        children,
    );
}

function renderCard(env, T, item, kind) {
    const children = [];
    const badges = [];
    if (item.version) {
        badges.push(ui.badge({ key: "version", text: T("badges.version", { version: item.version }), variant: "subtle" }));
    }
    if (item.inClaude) {
        badges.push(ui.badge({ key: "in-claude", text: T("badges.inClaude"), variant: "accent" }));
    }
    if (item.inOpenCode) {
        badges.push(ui.badge({ key: "in-opencode", text: T("badges.inOpenCode"), variant: "success" }));
    }
    if (kind === "community") {
        badges.push(
            ui.badge({
                key: "stars",
                text: "★ " + env.formatNumber(item.stars),
                variant: "neutral",
            }),
        );
    }
    children.push(
        ui.row({ key: "title-row", w: "full", gap: 6, align: "center", wrap: true }, [
            ui.text(item.name, TITLE, { key: "name", wrap: true }),
        ].concat(badges)),
    );
    children.push(ui.text(item.description, BODY, { key: "description" }));
    children.push(tierRow(T, item, "tier"));
    if (kind === "claude") {
        const imports = importsLine(T, item);
        if (imports) {
            children.push(ui.text(imports, META, { key: "imports", color: "text-weaker" }));
        }
    } else {
        const extras = communityExtras(T, item);
        if (extras) {
            children.push(ui.text(extras, META, { key: "extras", color: "text-weaker" }));
        }
    }
    if (Array.isArray(item.warnings) && item.warnings.length > 0) {
        children.push(ui.text(item.warnings.join(" "), WARN, { key: "warnings" }));
    }
    const buttons = [];
    const srcBtn = sourceButton(env, T, item);
    if (srcBtn) {
        buttons.push(srcBtn);
    }
    const actBtn = actionButton(env, T, item);
    if (actBtn) {
        buttons.push(actBtn);
    } else if (!item.inOpenCode) {
        buttons.push(
            ui.text(kind === "community" ? T("action.manual") : T("action.notInstallable"), META, { key: "no-action" }),
        );
    }
    children.push(
        ui.row({ key: "source-row", w: "full", gap: 8, align: "center", wrap: true, justify: "between" }, [
            ui.text(sourceText(item), META, { key: "source", grow: 1, minW: 180 }),
            ui.row({ key: "actions", gap: 6, align: "center", wrap: true }, buttons),
        ]),
    );
    if (env.state.pending && env.state.pending.key === item.key) {
        children.push(confirmBlock(env, T, env.state.pending));
    }
    return ui.col(CARD, { key: "card-" + item.key }, children);
}

function toolbar(env, T) {
    const state = env.state;
    const refreshing = state.tab === "community" ? state.catalogStatus === "loading" : state.loadingLocal;
    return ui.row({ key: "store-toolbar", w: "full", gap: 8, align: "center", wrap: true }, [
        ui.field({
            key: "store-search",
            editor: env.search,
            label: T("search.label"),
            placeholder: T("search.placeholder"),
            icon: "magnifying-glass",
            clearable: state.query !== "",
            size: "large",
            grow: 1,
            minW: 220,
        }),
        ui.button({
            key: "store-refresh",
            text: T("refresh"),
            icon: "refresh",
            variant: "neutral",
            size: "large",
            loading: refreshing,
            onPress: () => env.refresh(),
        }),
    ]);
}

function tabBar(env, T) {
    const state = env.state;
    return ui.segmented({
        key: "store-tabs",
        value: state.tab,
        items: [
            { id: "claude", key: "store-tab-claude", icon: "extensions", label: T("tab.claude") },
            { id: "community", key: "store-tab-community", icon: "grid-plus", label: T("tab.communityShort") },
            { id: "opencode", key: "store-tab-opencode", icon: "cube", label: T("tab.opencode") },
        ],
        onChange: (event) => {
            if (event && typeof event.value === "string") {
                env.setTab(event.value);
            }
        },
    });
}

function renderClaude(env, T, state) {
    const out = [];
    const home = state.localRaw && state.localRaw.home ? state.localRaw.home : "";
    const claudeDir = shortDir(state, state.localRaw && state.localRaw.claudeDir, "~/.claude");
    const opencodeDir = shortDir(state, state.localRaw && state.localRaw.opencodeDir, "~/.config/opencode");
    out.push(ui.text(T("claude.sourceNote", { claudeDir, opencodeDir }), HINT, { key: "claude-note" }));
    if (!state.localRaw && state.loadingLocal) {
        out.push(loadingCard("claude-loading", T("loading.local")));
        return out;
    }
    if (state.localError) {
        out.push(banner("claude-error", state.localError, "error", T("retry"), () => env.refresh()));
    }
    if (!state.localRaw) {
        return out;
    }
    const catalog = state.claude || { installed: [], marketplace: [], marketplaces: [] };
    const allInstalled = catalog.installed || [];
    const allMarketplace = catalog.marketplace || [];
    const summaries = catalog.marketplaces || [];
    const query = state.query;
    const trimmed = query.trim();
    const installed = helper.filterItemsByQuery(allInstalled, query);
    const marketplace = helper.filterItemsByQuery(allMarketplace, query);

    if (allInstalled.length === 0 && allMarketplace.length === 0 && summaries.length === 0) {
        out.push(emptyCard("claude-empty", T("claude.empty")));
        return out;
    }
    if (trimmed !== "" && installed.length === 0 && marketplace.length === 0) {
        out.push(emptyCard("claude-no-matches", T("claude.noMatches")));
        return out;
    }
    if (trimmed === "" || installed.length > 0) {
        const installedChildren =
            allInstalled.length === 0
                ? [emptyCard("claude-installed-none", T("claude.installed.none"))]
                : installed.map((item) => renderCard(env, T, item, "claude"));
        out.push(
            sectionBlock(
                "claude-installed",
                T("claude.installed.titleCount", { count: env.formatNumber(allInstalled.length) }),
                "",
                installedChildren,
            ),
        );
    }
    if (trimmed === "" || marketplace.length > 0) {
        const names = summaries.map((entry) => entry.name).join(" · ");
        let subtitle = "";
        let marketplaceChildren;
        if (allMarketplace.length === 0) {
            const message =
                summaries.length > 0
                    ? T("claude.marketplaces.empty")
                    : T("claude.marketplaces.none", { claudeDir });
            marketplaceChildren = [emptyCard("claude-mk-none", message)];
        } else {
            subtitle = T("claude.marketplaces.summary", {
                marketplaces: env.formatNumber(summaries.length),
                plugins: env.formatNumber(allMarketplace.length),
            });
            if (names) {
                subtitle += " · " + T("claude.marketplaces.names", { names });
            }
            marketplaceChildren = marketplace.map((item) => renderCard(env, T, item, "claude"));
        }
        out.push(sectionBlock("claude-marketplaces", T("claude.marketplaces.title"), subtitle, marketplaceChildren));
    }
    return out;
}

function pager(env, T, pageData) {
    return ui.row({ key: "community-pager", w: "full", gap: 8, align: "center", wrap: true, justify: "between" }, [
        ui.button({
            key: "community-prev",
            text: T("paging.prev"),
            size: "small",
            variant: "ghost",
            disabled: pageData.page <= 0,
            onPress: () => env.setCommunityPage(pageData.page - 1),
        }),
        ui.text(
            T("paging.info", {
                from: env.formatNumber(pageData.from),
                to: env.formatNumber(pageData.to),
                total: env.formatNumber(pageData.total),
            }),
            META,
            { key: "community-page-info" },
        ),
        ui.button({
            key: "community-next",
            text: T("paging.next"),
            size: "small",
            variant: "ghost",
            disabled: pageData.page >= pageData.pages - 1,
            onPress: () => env.setCommunityPage(pageData.page + 1),
        }),
    ]);
}

function renderCommunity(env, T, state) {
    const out = [];
    out.push(ui.text(T("community.note"), HINT, { key: "community-note" }));
    if (state.catalogStatus === "loading" && state.catalogMods.length === 0) {
        out.push(loadingCard("community-loading", T("loading.community")));
        return out;
    }
    if (state.catalogError) {
        out.push(
            banner("community-error", state.catalogError, state.catalogMods.length > 0 ? "warning" : "error", T("retry"), () =>
                env.retryCatalog(),
            ),
        );
    }
    if (state.catalogStatus === "error" && state.catalogMods.length === 0) {
        return out;
    }
    if (state.catalogMods.length === 0) {
        out.push(loadingCard("community-idle", T("loading.community")));
        return out;
    }
    const filters = ["all", "installable", "safe", "pane", "band"];
    const chips = filters.map((id) =>
        ui.button({
            key: "filter-" + id,
            text: T("filters." + id),
            size: "small",
            variant: state.communityFilter === id ? "contrast" : "ghost",
            onPress: () => env.setCommunityFilter(id),
        }),
    );
    const selected = helper.selectCommunity(state.catalogMods, {
        query: state.query,
        filter: state.communityFilter,
        sort: state.communitySort,
    });
    const pageData = helper.paginate(selected, state.communityPage, PAGE_SIZE);
    out.push(
        ui.row({ key: "community-controls", w: "full", gap: 8, align: "center", wrap: true, justify: "between" }, [
            ui.row({ key: "community-filters", gap: 6, align: "center", wrap: true }, chips),
            ui.select({
                key: "community-sort",
                label: T("sort.label"),
                value: state.communitySort,
                shrink: true,
                options: [
                    { value: "stars", label: T("sort.stars") },
                    { value: "new", label: T("sort.new") },
                    { value: "name", label: T("sort.name") },
                ],
                onChange: (event) => {
                    if (event && typeof event.value === "string") {
                        env.setCommunitySort(event.value);
                    }
                },
            }),
        ]),
    );
    const info = [T("community.count", { count: env.formatNumber(selected.length) })];
    if (state.catalogGenerated) {
        info.push(T("community.generated", { when: env.formatGenerated(state.catalogGenerated) }));
    } else if (state.catalogAt) {
        info.push(T("community.cached", { when: env.formatTime(state.catalogAt) }));
    }
    out.push(ui.text(info.join(" · "), META, { key: "community-info" }));
    if (selected.length === 0) {
        out.push(emptyCard("community-no-matches", T("community.empty")));
        return out;
    }
    for (const mod of pageData.items) {
        const item = helper.communityItem(mod, state.opencodeInstalled);
        out.push(renderCard(env, T, item, "community"));
    }
    if (pageData.pages > 1) {
        out.push(pager(env, T, pageData));
    }
    return out;
}

function importedItem(entry, home) {
    const search = [entry.name, entry.key, entry.marketplace, entry.directory].join(" ").toLowerCase();
    return {
        key: "imported:" + entry.key,
        name: entry.name || entry.key,
        version: entry.version || "",
        marketplace: entry.marketplace || "",
        directory: entry.directory ? helper.displayPath(entry.directory, home) : "",
        rawDirectory: entry.directory || "",
        files: entry.files || [],
        mcpServers: entry.mcpServers || [],
        entry,
        searchText: search,
    };
}

function renderImportedCard(env, T, item) {
    const entry = item.entry;
    const busy = env.state.busyKey !== "";
    const isBusy = busy && env.state.busyKey === item.key;
    const pendingHere = env.state.pending && env.state.pending.key === item.key;
    const badges = [];
    if (item.version) {
        badges.push(ui.badge({ key: "version", text: T("badges.version", { version: item.version }), variant: "subtle" }));
    }
    badges.push(ui.badge({ key: "installed", text: T("badges.inOpenCode"), variant: "success" }));
    if (item.marketplace) {
        badges.push(ui.badge({ key: "marketplace", text: item.marketplace, variant: "neutral" }));
    }
    const children = [
        ui.row({ key: "title-row", w: "full", gap: 6, align: "center", wrap: true }, [
            ui.text(item.name, TITLE, { key: "name", wrap: true }),
        ].concat(badges)),
        ui.text(
            T("opencode.imported.summary", {
                files: env.formatNumber(item.files.length),
                mcp: env.formatNumber(item.mcpServers.length),
            }),
            META,
            { key: "summary" },
        ),
    ];
    if (item.directory) {
        children.push(ui.text("Source: " + item.directory, META, { key: "dir", color: "text-weaker", selectable: true }));
    }
    if (!pendingHere) {
        children.push(
            ui.row({ key: "actions", w: "full", gap: 6, align: "center", wrap: true, justify: "end" }, [
                ui.button({
                    key: "uninstall-" + item.key,
                    text: T("action.uninstall"),
                    size: "small",
                    variant: "neutral",
                    disabled: busy && !isBusy,
                    loading: isBusy,
                    onPress: () => env.askUninstallImported(entry),
                }),
            ]),
        );
    } else {
        children.push(confirmBlock(env, T, env.state.pending));
    }
    return ui.col(CARD, { key: "imported-card-" + item.key }, children);
}

function serverSourceLabel(T, source) {
    const known = { builtin: "source.kind.builtin", package: "source.kind.package", local: "source.kind.local", sdk: "source.kind.sdk" };
    if (known[source]) {
        return T(known[source]);
    }
    return source || T("source.kind.unknown");
}

function renderServerCard(env, T, plugin) {
    const badges = [
        ui.badge({ key: "source", text: serverSourceLabel(T, plugin.source), variant: "neutral" }),
    ];
    if (plugin.version) {
        badges.push(ui.badge({ key: "version", text: T("badges.version", { version: plugin.version }), variant: "subtle" }));
    }
    if (plugin.state === "active") {
        badges.push(ui.badge({ key: "state", text: T("badges.active"), variant: "success" }));
    } else if (plugin.state === "failed") {
        badges.push(ui.badge({ key: "state", text: T("badges.failed"), variant: "danger" }));
    } else if (plugin.state) {
        badges.push(ui.badge({ key: "state", text: plugin.state, variant: "neutral" }));
    }
    if (plugin.outdated) {
        badges.push(ui.badge({ key: "outdated", text: T("badges.outdated"), variant: "warning" }));
    }
    const children = [
        ui.row({ key: "title-row", w: "full", gap: 6, align: "center", wrap: true }, [
            ui.text(plugin.label, TITLE, { key: "name", wrap: true }),
        ].concat(badges)),
        ui.text(plugin.id, MONO, { key: "id", color: "text-weaker" }),
    ];
    const features = [];
    if (plugin.features.server) features.push("server");
    if (plugin.features.tui) features.push("tui");
    if (plugin.features.rpc) features.push("rpc");
    if (plugin.features.gui) features.push("gui");
    children.push(
        ui.text(
            T("opencode.server.features", { items: features.length > 0 ? features.join(", ") : T("opencode.server.noneFeatures") }),
            META,
            { key: "features" },
        ),
    );
    if (plugin.target) {
        children.push(ui.text(T("opencode.server.target", { target: plugin.target }), META, { key: "target", color: "text-weaker" }));
    }
    if (plugin.error) {
        children.push(ui.text(T("opencode.server.error", { error: plugin.error }), DANGER, { key: "error" }));
    }
    return ui.col(CARD, { key: "server-card-" + plugin.id }, children);
}

function renderOpenCode(env, T, state) {
    const out = [];
    const home = state.localRaw && state.localRaw.home ? state.localRaw.home : "";
    const opencodeDir = shortDir(state, state.localRaw && state.localRaw.opencodeDir, "~/.config/opencode");
    out.push(ui.text(T("opencode.sourceNote", { opencodeDir }), HINT, { key: "opencode-note" }));
    if (!state.localRaw && state.loadingLocal) {
        out.push(loadingCard("opencode-loading", T("loading.local")));
        return out;
    }
    if (state.localError) {
        out.push(banner("opencode-error", state.localError, "error", T("retry"), () => env.refresh()));
    }
    if (!state.localRaw) {
        return out;
    }
    const query = state.query;
    const trimmed = query.trim();
    const allImported = (state.opencodeInstalled || []).map((entry) => importedItem(entry, home));
    const imported = helper.filterItemsByQuery(allImported, query);
    const allServer = (state.serverPlugins || []).map((plugin) =>
        Object.assign({}, plugin, {
            searchText: [plugin.id, plugin.label, plugin.source, plugin.target || "", plugin.version || "", plugin.state || ""]
                .join(" ")
                .toLowerCase(),
        }),
    );
    const server = helper.filterItemsByQuery(allServer, query);

    if (trimmed !== "" && imported.length === 0 && server.length === 0) {
        out.push(emptyCard("opencode-no-matches", T("opencode.noMatches")));
        return out;
    }
    if (state.serverError && trimmed === "") {
        out.push(banner("opencode-server-error", state.serverError, "warning"));
    }
    const importedChildren =
        allImported.length === 0
            ? [emptyCard("opencode-imported-none", T("opencode.imported.none"))]
            : imported.map((item) => renderImportedCard(env, T, item));
    if (trimmed === "" || imported.length > 0 || allImported.length === 0) {
        out.push(sectionBlock("opencode-imported", T("opencode.imported.title"), "", importedChildren));
    }
    const serverChildren =
        allServer.length === 0
            ? [emptyCard("opencode-server-none", T("opencode.server.none"))]
            : server.map((plugin) => renderServerCard(env, T, plugin));
    if (trimmed === "" || server.length > 0 || allServer.length === 0) {
        out.push(sectionBlock("opencode-server", T("opencode.server.title"), "", serverChildren));
    }
    return out;
}

function buildPage(env) {
    const T = (key, params) => env.I18n.T(key, params);
    const state = env.state;
    const children = [toolbar(env, T), tabBar(env, T)];
    if (state.actionError) {
        children.push(banner("store-action-error", state.actionError, "error"));
    }
    if (state.actionNotice) {
        children.push(banner("store-action-notice", state.actionNotice, "success"));
    }
    const body =
        state.tab === "community"
            ? renderCommunity(env, T, state)
            : state.tab === "opencode"
              ? renderOpenCode(env, T, state)
              : renderClaude(env, T, state);
    for (const node of body) {
        children.push(node);
    }
    return ui.col({ key: "store-page", w: "full", gap: 16 }, children);
}

function render(view, props, env) {
    const locale = env.I18n.Locale && typeof env.I18n.Locale === "function" ? env.I18n.Locale().id : "";
    const target = props && typeof props.target === "string" ? props.target : "";
    const version = String(env.version()) + "|" + locale + "|" + target;
    return view.Memo("store-view", version, () => buildPage(env));
}

module.exports = { render };
