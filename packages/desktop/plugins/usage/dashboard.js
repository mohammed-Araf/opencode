// Dashboard URL helpers for the Usage dialog's OpenCode Go and OpenCode Console actions.
// Mirrors `packages/panda-usage/src/dashboard.ts` without dependencies: plugins run as CommonJS
// and cannot import the TypeScript package directly.

const DEFAULT_CONSOLE_BASE = "https://opencode.ai/console";
const LEGACY_CONSOLE = /^https:\/\/console\.opencode\.ai(?=\/|$)/i;
const HTTP_URL = /^https?:\/\/[^\/\s?#]+(?:\/[^\s]*)?$/i;

function trim(value) {
    return typeof value === "string" ? value.trim() : "";
}

// Normalizes a Console base URL: trims, drops query/hash and trailing slashes, maps the retired
// `console.opencode.ai` host onto the default Console base, and falls back when invalid.
function normalizeConsoleBase(baseUrl) {
    const raw = trim(baseUrl);
    const candidate = raw === "" ? DEFAULT_CONSOLE_BASE : raw;
    const mapped = candidate.replace(LEGACY_CONSOLE, DEFAULT_CONSOLE_BASE);
    if (!HTTP_URL.test(mapped)) {
        return DEFAULT_CONSOLE_BASE;
    }
    return mapped.replace(/[?#].*$/, "").replace(/\/+$/, "");
}

function workspaceUrl(workspaceId, suffix, options) {
    const opts = options || {};
    const base = normalizeConsoleBase(opts.baseUrl);
    const id = trim(workspaceId);
    if (id === "") {
        return base;
    }
    return `${base}/${encodeURIComponent(id)}/${suffix}`;
}

// The workspace's usage activity overview in OpenCode Console.
function usageDashboardUrl(workspaceId, options) {
    return workspaceUrl(workspaceId, "activity/overview", options);
}

// The workspace's OpenCode Go page in OpenCode Console.
function goDashboardUrl(workspaceId, options) {
    return workspaceUrl(workspaceId, "go", options);
}

function webUrl(value) {
    const raw = trim(value);
    if (raw === "" || !HTTP_URL.test(raw)) {
        return undefined;
    }
    return raw;
}

// Resolves a workspace's dashboard link, preferring its explicit http(s) `usageURL` and falling
// back to its id, then the default Console base.
function dashboardUrlFromWorkspace(workspace, options) {
    const opts = options || {};
    if (workspace && typeof workspace === "object") {
        const explicit = webUrl(workspace.usageURL);
        if (explicit) {
            return explicit;
        }
        if (trim(workspace.id) !== "") {
            return usageDashboardUrl(workspace.id, opts);
        }
    }
    return normalizeConsoleBase(opts.baseUrl);
}

// Derives the Console base from the server's explicit usage URL when possible, so a development
// or custom Console host keeps its Go link on the same host. Legacy `opencode.ai/<workspace>/...`
// URLs keep the canonical `/console` base.
function baseFromUsageUrl(usageUrl, workspaceId) {
    const explicit = webUrl(usageUrl);
    if (!explicit) {
        return undefined;
    }
    const clean = explicit.replace(/[?#].*$/, "").replace(/\/+$/, "");
    const id = trim(workspaceId);
    if (id !== "") {
        const suffix = `/${encodeURIComponent(id)}/activity/overview`;
        if (clean.endsWith(suffix)) {
            const prefix = clean.slice(0, -suffix.length);
            if (/^https?:\/\/[^\/\s]+(?:\/[^\s]*)?$/i.test(prefix)) {
                if (/^https?:\/\/opencode\.ai$/i.test(prefix)) {
                    return DEFAULT_CONSOLE_BASE;
                }
                return normalizeConsoleBase(prefix);
            }
        }
    }
    const match = clean.match(/^(https?:\/\/[^\/\s]+)(\/console)(?:\/|$)/i);
    if (match) {
        return normalizeConsoleBase(`${match[1]}/console`);
    }
    return undefined;
}

// Resolves both dashboard actions for a parsed workspace: the usage overview and the Go page.
function dashboardLinks(workspace, options) {
    const opts = options || {};
    const w = workspace && typeof workspace === "object" ? workspace : {};
    const explicit = webUrl(w.usageURL);
    const explicitBase = baseFromUsageUrl(explicit, w.id);
    const baseUrl = trim(opts.baseUrl) !== "" ? opts.baseUrl : explicitBase;
    return {
        usageUrl: dashboardUrlFromWorkspace(w, { baseUrl }),
        goUrl: goDashboardUrl(w.id, { baseUrl }),
    };
}

module.exports = {
    DEFAULT_CONSOLE_BASE,
    normalizeConsoleBase,
    usageDashboardUrl,
    goDashboardUrl,
    dashboardUrlFromWorkspace,
    dashboardLinks,
};
