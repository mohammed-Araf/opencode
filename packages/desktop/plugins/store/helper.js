// Pure data helpers for the Store plugin. No host services and no Node built-ins: the plugin's
// window half and the Bun tests both load this module. It turns Claude Code's installed plugin
// and marketplace manifests, OpenCode's claude-compat state, OpenCode server plugin inventory
// and the mod-store catalogue into one searchable, permission-labelled shape.

"use strict";

const CATALOG_LEVELS = Object.freeze([
    { badge: "Display only", variant: "success" },
    { badge: "Reads", variant: "accent" },
    { badge: "Writes & runs", variant: "warning" },
    { badge: "Network", variant: "danger" },
]);

const DRAW_PLACES = Object.freeze({
    Pane: "a side pane",
    AbovePrompt: "a band above the prompt",
    PromptHint: "the prompt hint",
    SessionMode: "the session mode line",
    AssistantMessage: "Claude's replies",
    UserMessage: "your messages",
    Spinner: "the spinner",
    ToolUse: "tool rows",
    ToolResult: "tool results",
    CommandOutput: "command output",
});

function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value, fallback) {
    return typeof value === "string" ? value : fallback === undefined ? "" : fallback;
}

function trim(value) {
    return typeof value === "string" ? value.trim() : "";
}

function uniquePush(list, value) {
    if (typeof value === "string" && value !== "" && !list.includes(value)) {
        list.push(value);
    }
}

function slug(value) {
    return String(value == null ? "" : value)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "plugin";
}

function parseJsonText(text) {
    if (typeof text !== "string" || text.trim() === "") {
        return { ok: false, value: null };
    }
    try {
        return { ok: true, value: JSON.parse(text) };
    } catch (error) {
        return { ok: false, value: null };
    }
}

function firstLine(text) {
    if (typeof text !== "string") {
        return "";
    }
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed !== "") {
            return trimmed;
        }
    }
    return "";
}

function shortText(text, max) {
    const s = typeof text === "string" ? text.trim() : "";
    if (s.length <= max) {
        return s;
    }
    return s.slice(0, Math.max(0, max - 1)).replace(/\s+$/, "") + "…";
}

// --- Paths (POSIX; the Store plugin is macOS/Linux only) -----------------------------------------

function normalizePath(input) {
    const raw = String(input == null ? "" : input);
    const absolute = raw.startsWith("/");
    const parts = [];
    for (const segment of raw.split("/")) {
        if (segment === "" || segment === ".") {
            continue;
        }
        if (segment === "..") {
            if (parts.length > 0 && parts[parts.length - 1] !== "..") {
                parts.pop();
            } else if (!absolute) {
                parts.push("..");
            }
            continue;
        }
        parts.push(segment);
    }
    const joined = parts.join("/");
    if (absolute) {
        return "/" + joined;
    }
    return joined === "" ? "." : joined;
}

function joinPath(base, relative) {
    const rel = String(relative == null ? "" : relative);
    if (rel.startsWith("/")) {
        return normalizePath(rel);
    }
    if (!base) {
        return normalizePath(rel);
    }
    return normalizePath(String(base).replace(/\/+$/, "") + "/" + rel);
}

function posixBasename(path) {
    const s = String(path == null ? "" : path).replace(/\/+$/, "");
    const index = s.lastIndexOf("/");
    return index < 0 ? s : s.slice(index + 1);
}

function posixDirname(path) {
    const s = String(path == null ? "" : path).replace(/\/+$/, "");
    const index = s.lastIndexOf("/");
    if (index < 0) {
        return ".";
    }
    return index === 0 ? "/" : s.slice(0, index);
}

function displayPath(path, home) {
    const value = asString(path);
    if (!value) {
        return "";
    }
    if (home) {
        const prefix = home.replace(/\/+$/, "");
        if (value === prefix) {
            return "~";
        }
        if (value.startsWith(prefix + "/")) {
            return "~" + value.slice(prefix.length);
        }
    }
    return value;
}

function utf8Length(text) {
    let count = 0;
    const value = String(text == null ? "" : text);
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code < 0x80) {
            count += 1;
        } else if (code < 0x800) {
            count += 2;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
            const next = value.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                count += 4;
                i += 1;
            } else {
                count += 3;
            }
        } else {
            count += 3;
        }
    }
    return count;
}

// --- Command formatting --------------------------------------------------------------------------

function shellQuote(value) {
    const text = String(value == null ? "" : value);
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text) && text !== "") {
        return text;
    }
    return "'" + text.replace(/'/g, "'\"'\"'") + "'";
}

function displayCommand(program, args) {
    return [program].concat(Array.isArray(args) ? args : []).map(shellQuote).join(" ");
}

// --- Claude Code state ---------------------------------------------------------------------------

/** Installed Claude Code plugins from `~/.claude/plugins/installed_plugins.json` (v2). */
function parseInstalledPlugins(raw) {
    const out = [];
    const plugins = isRecord(raw) && isRecord(raw.plugins) ? raw.plugins : isRecord(raw) && !("version" in raw) ? raw : {};
    const keys = Object.keys(plugins);
    for (const key of keys) {
        const value = plugins[key];
        const entries = Array.isArray(value) ? value : isRecord(value) ? [value] : [];
        if (entries.length === 0) {
            continue;
        }
        const lastEntry = entries[entries.length - 1];
        const last = isRecord(lastEntry) ? lastEntry : {};
        let name = key;
        let marketplace = "";
        const at = key.lastIndexOf("@");
        if (at > 0) {
            name = key.slice(0, at);
            marketplace = key.slice(at + 1);
        }
        const scopes = [];
        for (const entry of entries) {
            if (isRecord(entry) && typeof entry.scope === "string") {
                uniquePush(scopes, entry.scope);
            }
        }
        out.push({
            key,
            name,
            marketplace,
            version: asString(last.version).trim(),
            installPath: asString(last.installPath).trim(),
            installedAt: asString(last.installedAt).trim(),
            lastUpdated: asString(last.lastUpdated).trim(),
            gitCommitSha: asString(last.gitCommitSha).trim(),
            scope: asString(last.scope).trim(),
            scopes,
        });
    }
    out.sort((a, b) => a.name.localeCompare(b.name) || a.marketplace.localeCompare(b.marketplace));
    return out;
}

/** OpenCode's claude-compat install state from `<config>/claude-plugins/claude-plugins.json`. */
function normalizeOpenCodeState(raw) {
    const out = [];
    const plugins = isRecord(raw) && isRecord(raw.plugins) ? raw.plugins : {};
    for (const key of Object.keys(plugins)) {
        const value = plugins[key];
        if (!isRecord(value)) {
            continue;
        }
        out.push({
            key,
            name: asString(value.name).trim() || key,
            version: asString(value.version).trim(),
            directory: asString(value.directory).trim(),
            marketplace: asString(value.marketplace).trim(),
            files: Array.isArray(value.files) ? value.files.filter((item) => typeof item === "string") : [],
            mcpServers: Array.isArray(value.mcpServers)
                ? value.mcpServers.filter((item) => typeof item === "string")
                : [],
        });
    }
    out.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
    return out;
}

// --- Marketplace manifests -----------------------------------------------------------------------

function describeSource(source, marketplaceDir) {
    if (typeof source === "string" && source.trim() !== "") {
        return {
            kind: "local",
            raw: source,
            localPath: joinPath(marketplaceDir, source.trim()),
            repo: "",
            url: "",
            path: "",
            ref: "",
            label: "Local path · " + source.trim(),
        };
    }
    if (isRecord(source)) {
        const sourceType = asString(source.source).trim().toLowerCase();
        const repo = asString(source.repo).trim();
        const url = asString(source.url).trim();
        const subpath = asString(source.path).trim();
        const ref = asString(source.ref).trim();
        if (sourceType === "github" || repo !== "") {
            const cleanRepo = extractGithubRepo(repo);
            return {
                kind: "github",
                raw: source,
                localPath: "",
                repo: cleanRepo || repo,
                url: cleanRepo ? "https://github.com/" + cleanRepo : "",
                path: subpath,
                ref,
                label: repo ? "GitHub · " + repo : "GitHub source",
            };
        }
        if (url !== "") {
            return {
                kind: "git",
                raw: source,
                localPath: "",
                repo: extractGithubRepo(url),
                url,
                path: subpath,
                ref,
                label: "Git · " + url,
            };
        }
        if ((sourceType === "local" || sourceType === "path") && typeof source.path === "string" && source.path.trim() !== "") {
            const local = source.path.trim();
            return {
                kind: "local",
                raw: source,
                localPath: joinPath(marketplaceDir, local),
                repo: "",
                url: "",
                path: "",
                ref: "",
                label: "Local path · " + local,
            };
        }
    }
    return { kind: "unknown", raw: source, localPath: "", repo: "", url: "", path: "", ref: "", label: "Unsupported source" };
}

function parseMarketplaceManifest(raw, dir, fallbackName) {
    if (!isRecord(raw)) {
        return { ok: false, error: "expected a JSON object", marketplace: null };
    }
    const name = asString(raw.name).trim() || asString(fallbackName).trim() || posixBasename(dir);
    const pluginsRaw = Array.isArray(raw.plugins) ? raw.plugins : [];
    const plugins = [];
    for (const item of pluginsRaw) {
        if (!isRecord(item)) {
            continue;
        }
        const pluginName = asString(item.name).trim();
        if (!pluginName) {
            continue;
        }
        plugins.push({
            name: pluginName,
            description: asString(item.description).trim(),
            version: asString(item.version).trim(),
            category: asString(item.category).trim(),
            tags: Array.isArray(item.tags) ? item.tags.filter((tag) => typeof tag === "string") : [],
            source: describeSource(item.source, dir),
        });
    }
    const owner = isRecord(raw.owner) ? asString(raw.owner.name).trim() : asString(raw.owner).trim();
    const ownerUrl = isRecord(raw.owner) ? asString(raw.owner.url).trim() : "";
    const metadata = isRecord(raw.metadata) ? raw.metadata : {};
    return {
        ok: true,
        error: "",
        marketplace: {
            name,
            description: asString(raw.description).trim() || asString(metadata.description).trim(),
            owner,
            ownerUrl,
            version: asString(metadata.version).trim(),
            dir,
            plugins,
        },
    };
}

// --- Plugin directory analysis -------------------------------------------------------------------

function authorInfo(value) {
    if (typeof value === "string") {
        return { name: value.trim(), url: "" };
    }
    if (isRecord(value)) {
        return { name: asString(value.name).trim(), url: asString(value.url).trim() };
    }
    return { name: "", url: "" };
}

function repositoryUrl(value) {
    if (typeof value === "string") {
        return value.trim();
    }
    if (isRecord(value)) {
        return asString(value.url).trim();
    }
    return "";
}

function keywordsList(value) {
    if (Array.isArray(value)) {
        return value.filter((item) => typeof item === "string");
    }
    if (typeof value === "string") {
        return value.split(/[,\s]+/).filter(Boolean);
    }
    return [];
}

function countOf(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/**
 * Analyze one plugin directory from the manifest, hooks/.mcp.json text and component counts read
 * off disk. Returns inferred access labels, the components Claude Code sees, and what
 * `claude-compat` would import into OpenCode.
 */
function analyzePlugin(input) {
    const src = isRecord(input) ? input : {};
    const scanned = src.scanned !== false;
    const warnings = [];
    const manifestParsed = parseJsonText(src.manifestText);
    let manifest = {};
    if (manifestParsed.ok && isRecord(manifestParsed.value)) {
        manifest = manifestParsed.value;
    } else if (typeof src.manifestText === "string" && src.manifestText.trim() !== "") {
        warnings.push("Could not parse its plugin manifest.");
    }

    const counts = isRecord(src.counts) ? src.counts : {};
    const commands = countOf(counts.commands);
    const agents = countOf(counts.agents);
    const skills = countOf(counts.skills);

    const author = authorInfo(manifest.author);
    const manifestInfo = {
        name: asString(manifest.name).trim(),
        version: asString(manifest.version).trim(),
        description: asString(manifest.description).trim(),
        author: author.name,
        authorUrl: author.url,
        license: asString(manifest.license).trim(),
        homepage: asString(manifest.homepage).trim(),
        repository: repositoryUrl(manifest.repository),
        keywords: keywordsList(manifest.keywords),
        userConfigKeys: isRecord(manifest.userConfig) ? Object.keys(manifest.userConfig) : [],
        types: asString(manifest.types).trim(),
    };

    const hookModules = [];
    const hookEvents = [];
    const hookDocs = [];
    let hooksFilePresent = src.hasHooksFile === true || (typeof src.hooksText === "string" && src.hooksText.trim() !== "");
    const hooksParsed = parseJsonText(src.hooksText);
    if (hooksParsed.ok && isRecord(hooksParsed.value)) {
        hookDocs.push(hooksParsed.value);
    } else if (typeof src.hooksText === "string" && src.hooksText.trim() !== "") {
        warnings.push("Could not parse hooks/hooks.json.");
    }
    if (isRecord(manifest.hooks)) {
        hookDocs.push(manifest.hooks);
        if (Object.keys(manifest.hooks).length > 0) {
            hooksFilePresent = true;
        }
    } else if (manifest.hooks !== undefined && manifest.hooks !== null) {
        hooksFilePresent = true;
    }
    for (const doc of hookDocs) {
        if (Array.isArray(doc.modules)) {
            for (const mod of doc.modules) {
                if (typeof mod === "string") {
                    uniquePush(hookModules, mod.trim());
                }
            }
        }
        if (isRecord(doc.hooks)) {
            for (const event of Object.keys(doc.hooks)) {
                uniquePush(hookEvents, event);
            }
        }
    }

    const mcpMap = {};
    if (isRecord(manifest.mcpServers)) {
        Object.assign(mcpMap, manifest.mcpServers);
    }
    const mcpParsed = parseJsonText(src.mcpText);
    if (mcpParsed.ok && isRecord(mcpParsed.value)) {
        if (isRecord(mcpParsed.value.mcpServers)) {
            Object.assign(mcpMap, mcpParsed.value.mcpServers);
        }
    } else if (typeof src.mcpText === "string" && src.mcpText.trim() !== "") {
        warnings.push("Could not parse .mcp.json.");
    }
    const mcpServers = [];
    for (const name of Object.keys(mcpMap)) {
        const raw = mcpMap[name];
        if (!isRecord(raw)) {
            mcpServers.push({ name, kind: "unknown", target: "" });
            continue;
        }
        const url = trim(raw.url);
        const command = trim(raw.command);
        if (url !== "") {
            mcpServers.push({ name, kind: "remote", target: url });
        } else if (command !== "") {
            const args = Array.isArray(raw.args) ? raw.args.filter((arg) => typeof arg === "string") : [];
            mcpServers.push({ name, kind: "local", target: [command].concat(args).join(" ") });
        } else {
            mcpServers.push({ name, kind: "unknown", target: "" });
        }
    }

    const labels = [];
    let level = 0;
    if (!scanned) {
        level = -1;
        labels.push("Not scanned yet");
    } else {
        if (hookModules.length > 0) {
            level = Math.max(level, 2);
            labels.push("Runs hook modules: " + hookModules.join(", "));
        }
        if (hookEvents.length > 0) {
            level = Math.max(level, 2);
            labels.push("Runs hook commands on " + hookEvents.join(", "));
        }
        if (hookModules.length === 0 && hookEvents.length === 0 && hooksFilePresent) {
            level = Math.max(level, 2);
            labels.push("Ships Claude hooks");
        }
        for (const server of mcpServers) {
            if (server.kind === "remote") {
                level = Math.max(level, 3);
                labels.push("MCP server " + server.name + " (remote: " + server.target + ")");
            } else if (server.kind === "local") {
                level = Math.max(level, 2);
                labels.push("MCP server " + server.name + " (local: " + server.target + ")");
            } else {
                level = Math.max(level, 2);
                labels.push("MCP server " + server.name);
            }
        }
        if (labels.length === 0) {
            labels.push("No hooks or MCP servers found");
        }
        if (typeof manifest.commands === "string" && trim(manifest.commands) !== "" && trim(manifest.commands) !== "commands") {
            warnings.push("Uses a custom commands path; import counts may differ.");
        }
        if (typeof manifest.agents === "string" && trim(manifest.agents) !== "" && trim(manifest.agents) !== "agents") {
            warnings.push("Uses a custom agents path; import counts may differ.");
        }
        if (typeof manifest.skills === "string" && trim(manifest.skills) !== "" && trim(manifest.skills) !== "skills") {
            warnings.push("Uses a custom skills path; import counts may differ.");
        }
    }

    const hooksKind =
        hookModules.length > 0 ? "modules" : hookEvents.length > 0 ? "commands" : hooksFilePresent ? "hooks" : "none";
    return {
        scanned,
        manifest: manifestInfo,
        permissions: {
            level,
            labels,
            source: scanned ? "claude-scan" : "unknown",
        },
        components: {
            commands,
            agents,
            skills,
            hooksKind,
            hookModules,
            hookEvents,
            mcpServers,
        },
        imports: {
            skills,
            commands,
            agents,
            mcpServers: mcpServers.length,
            known: scanned,
        },
        warnings,
    };
}

// --- Shell output parsers ------------------------------------------------------------------------

/** Parse the inspect script's `key:value` lines. */
function parseInspectOutput(stdout) {
    const out = {
        exists: false,
        manifestFile: "",
        files: {},
        counts: { commands: 0, agents: 0, skills: 0 },
    };
    for (const raw of String(stdout == null ? "" : stdout).split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) {
            continue;
        }
        const index = line.indexOf(":");
        if (index <= 0) {
            continue;
        }
        const key = line.slice(0, index);
        const value = line.slice(index + 1);
        if (key === "exists") {
            out.exists = value === "1";
        } else if (key === "manifest") {
            out.manifestFile = value;
        } else if (key === "rootmanifest") {
            if (!out.manifestFile) {
                out.manifestFile = value;
            }
        } else if (key === "mcpfile") {
            out.files.mcp = value;
        } else if (key === "hooksfile") {
            out.files.hooks = value;
        } else if (key === "commands" || key === "agents" || key === "skills") {
            out.counts[key] = countOf(value);
        }
    }
    return out;
}

function parseEnvOutput(stdout) {
    const lines = String(stdout == null ? "" : stdout).split(/\r?\n/);
    return {
        home: trim(lines[0]),
        claudeDir: trim(lines[1]),
        opencodeDir: trim(lines[2]),
    };
}

function parseRepoCliOutput(stdout) {
    const lines = String(stdout == null ? "" : stdout)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "");
    if (lines.length < 2) {
        return null;
    }
    return { dir: lines[0], root: lines[0], bun: lines[1] };
}

function normalizeServerPlugins(list) {
    const out = [];
    if (!Array.isArray(list)) {
        return out;
    }
    for (const raw of list) {
        if (!isRecord(raw)) {
            continue;
        }
        const features = isRecord(raw.features) ? raw.features : {};
        out.push({
            id: asString(raw.id),
            label: asString(raw.label) || asString(raw.id),
            source: asString(raw.source) || "unknown",
            target: asString(raw.target),
            version: asString(raw.version),
            outdated: raw.outdated === true,
            updating: raw.updating === true,
            state: asString(raw.state) || "unknown",
            error: asString(raw.error),
            features: {
                server: features.server === true,
                tui: features.tui === true,
                rpc: features.rpc === true,
                gui: features.gui === true,
            },
        });
    }
    out.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
    return out;
}

// --- OpenCode installed matching -----------------------------------------------------------------

function findOpenCodeInstall(name, marketplace, opencodeInstalled) {
    if (!Array.isArray(opencodeInstalled)) {
        return null;
    }
    const wanted = slug(name);
    for (const entry of opencodeInstalled) {
        if (!isRecord(entry)) {
            continue;
        }
        const names = [slug(entry.name), String(entry.key || "").toLowerCase()];
        if (!names.includes(wanted) && String(entry.key || "").toLowerCase() !== wanted) {
            continue;
        }
        if (marketplace && entry.marketplace && slug(entry.marketplace) !== slug(marketplace)) {
            continue;
        }
        return entry;
    }
    return null;
}

function matchCommunityInstall(mod, opencodeInstalled) {
    if (!isRecord(mod)) {
        return null;
    }
    return findOpenCodeInstall(mod.name, mod.marketplace || "", opencodeInstalled);
}

// --- Claude catalogue (installed + local marketplaces + OpenCode scan) ---------------------------

function makeSearchText(parts) {
    return parts
        .filter((part) => typeof part === "string" && part.trim() !== "")
        .join(" ")
        .toLowerCase();
}

function repositoryFromUrls(analysis) {
    const candidates = [analysis && analysis.manifest ? analysis.manifest.repository : "", analysis && analysis.manifest ? analysis.manifest.homepage : ""];
    for (const candidate of candidates) {
        const repo = extractGithubRepo(candidate);
        if (repo) {
            return repo;
        }
    }
    return "";
}

function detailFor(detailsByPath, dir) {
    if (detailsByPath && isRecord(detailsByPath) && dir && isRecord(detailsByPath[dir])) {
        return detailsByPath[dir];
    }
    return null;
}

function analyzeFromDetail(detail) {
    if (!detail || detail.exists === false) {
        return analyzePlugin({ scanned: false, manifestText: "", counts: {} });
    }
    return analyzePlugin(detail);
}

function mergeDescription(primary, fallback) {
    return trim(primary) || trim(fallback);
}

function buildClaudeCatalog(input) {
    const src = isRecord(input) ? input : {};
    const installed = Array.isArray(src.installed) ? src.installed : [];
    const installedDetails = isRecord(src.installedDetails) ? src.installedDetails : {};
    const directoryDetails = isRecord(src.directoryDetails) ? src.directoryDetails : {};
    const opencodeInstalled = Array.isArray(src.opencodeInstalled) ? src.opencodeInstalled : [];
    const home = asString(src.home);
    const marketplaces = (Array.isArray(src.marketplaces) ? src.marketplaces : [])
        .filter(isRecord)
        .slice()
        .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));

    const marketplaceByKey = {};
    for (const marketplace of marketplaces) {
        marketplaceByKey[slug(marketplace.name)] = marketplace;
        marketplaceByKey[slug(posixBasename(marketplace.dir || ""))] = marketplace;
    }
    function marketplaceFor(name) {
        if (!name) {
            return null;
        }
        return marketplaceByKey[slug(name)] || null;
    }

    const usedInstallKeys = {};
    const installedItems = [];
    for (const entry of installed) {
        const analysis = analyzeFromDetail(installedDetails[entry.installPath]);
        const marketplace = marketplaceFor(entry.marketplace);
        let entryInMarketplace = null;
        if (marketplace) {
            for (const candidate of marketplace.plugins) {
                if (slug(candidate.name) === slug(entry.name) || candidate.name === entry.name) {
                    entryInMarketplace = candidate;
                    break;
                }
            }
        }
        const displayName = analysis.manifest.name || (entryInMarketplace ? entryInMarketplace.name : entry.name);
        const version = analysis.manifest.version || entry.version || (entryInMarketplace ? entryInMarketplace.version : "");
        const description = mergeDescription(
            analysis.manifest.description,
            entryInMarketplace ? entryInMarketplace.description : "",
        );
        const openCodeEntry =
            findOpenCodeInstall(displayName, entry.marketplace || (marketplace ? marketplace.name : ""), opencodeInstalled) ||
            (marketplace ? findOpenCodeInstall(displayName, marketplace.name, opencodeInstalled) : null);
        let installTarget = null;
        if (entryInMarketplace && entryInMarketplace.source.kind === "local" && entryInMarketplace.source.localPath) {
            installTarget = {
                kind: "marketplace",
                dir: marketplace.dir,
                pluginName: entryInMarketplace.name,
            };
        } else if (entry.installPath) {
            installTarget = { kind: "directory", dir: entry.installPath };
        }
        const sourceLabel = marketplace
            ? "Claude marketplace · " + marketplace.name
            : entry.marketplace
              ? "Claude Code cache · " + entry.marketplace
              : "Claude Code plugin cache";
        const repo = repositoryFromUrls(analysis) || (entryInMarketplace ? entryInMarketplace.source.repo : "");
        const url =
            analysis.manifest.homepage ||
            analysis.manifest.repository ||
            (entryInMarketplace ? entryInMarketplace.source.url : "") ||
            "";
        const source = {
            kind: entryInMarketplace ? entryInMarketplace.source.kind : "cache",
            label: sourceLabel,
            detail: displayPath(entry.installPath || entry.key, home),
            url,
            repo,
            marketplaceDir: marketplace ? marketplace.dir : "",
            localPath: entryInMarketplace ? entryInMarketplace.source.localPath : "",
            sourceLabel: entryInMarketplace ? entryInMarketplace.source.label : "",
        };
        const item = {
            key: "claude-installed:" + slug(entry.name) + ":" + slug(entry.marketplace || "local"),
            origin: "claude",
            group: "installed",
            name: displayName,
            description: description || "No description provided.",
            version,
            author: analysis.manifest.author || (marketplace ? marketplace.owner : ""),
            marketplace: entry.marketplace || (marketplace ? marketplace.name : ""),
            marketplaceName: marketplace ? marketplace.name : entry.marketplace || "",
            marketplaceDir: marketplace ? marketplace.dir : "",
            inClaude: true,
            inOpenCode: openCodeEntry !== null,
            openCodeEntry,
            installPath: entry.installPath,
            installedAt: entry.installedAt,
            lastUpdated: entry.lastUpdated,
            gitCommitSha: entry.gitCommitSha,
            scopes: entry.scopes,
            installTarget,
            installable: installTarget !== null,
            source,
            permissions: analysis.permissions,
            components: analysis.components,
            imports: analysis.imports,
            warnings: analysis.warnings.slice(),
            catalog: null,
        };
        item.searchText = makeSearchText([
            item.name,
            item.description,
            item.author,
            item.marketplace,
            item.source.label,
            item.source.repo,
            item.permissions.labels.join(" "),
            item.installPath,
        ]);
        usedInstallKeys[slug(entry.name) + "|" + slug(marketplace ? marketplace.name : entry.marketplace || "")] = true;
        installedItems.push(item);
    }

    installedItems.sort((a, b) => a.name.localeCompare(b.name) || a.marketplace.localeCompare(b.marketplace));

    const marketplaceItems = [];
    for (const marketplace of marketplaces) {
        const entries = (Array.isArray(marketplace.plugins) ? marketplace.plugins : [])
            .slice()
            .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
        for (const entry of entries) {
            const key = slug(entry.name) + "|" + slug(marketplace.name);
            if (usedInstallKeys[key]) {
                continue;
            }
            let analysis = analyzePlugin({ scanned: false, manifestText: "", counts: {} });
            if (entry.source.kind === "local" && entry.source.localPath) {
                const detail = detailFor(directoryDetails, entry.source.localPath);
                analysis = analyzeFromDetail(detail);
            }
            const name = entry.name;
            const openCodeEntry = findOpenCodeInstall(name, marketplace.name, opencodeInstalled);
            const description = mergeDescription(entry.description, analysis.manifest.description);
            let installTarget = null;
            if (entry.source.kind === "local" && entry.source.localPath) {
                installTarget = { kind: "marketplace", dir: marketplace.dir, pluginName: entry.name };
            } else if (entry.source.kind === "github" || entry.source.kind === "git") {
                const url =
                    entry.source.url ||
                    (entry.source.repo ? githubUrl(entry.source.repo) : "");
                if (url) {
                    installTarget = {
                        kind: "remote",
                        url,
                        repo: entry.source.repo || extractGithubRepo(url),
                        path: entry.source.path || "",
                        ref: entry.source.ref || "",
                        pluginName: entry.name,
                        cacheKey: "marketplace-" + (entry.source.repo || entry.name),
                    };
                }
            }
            const source = {
                kind: entry.source.kind,
                label: "Claude marketplace · " + marketplace.name,
                detail: (entry.source.label || "Plugin source") + " · " + displayPath(marketplace.dir, home),
                url: entry.source.url || (entry.source.repo ? "https://github.com/" + entry.source.repo : ""),
                repo: entry.source.repo || "",
                marketplaceDir: marketplace.dir,
                localPath: entry.source.localPath || "",
                sourceLabel: entry.source.label || "",
            };
            const item = {
                key: "claude-marketplace:" + slug(marketplace.name) + ":" + slug(entry.name),
                origin: "claude",
                group: "marketplace",
                name,
                description: description || "No description provided.",
                version: entry.version || analysis.manifest.version || "",
                author: analysis.manifest.author || marketplace.owner || "",
                marketplace: marketplace.name,
                marketplaceName: marketplace.name,
                marketplaceDir: marketplace.dir,
                inClaude: false,
                inOpenCode: openCodeEntry !== null,
                openCodeEntry,
                installPath: "",
                installedAt: "",
                lastUpdated: "",
                gitCommitSha: "",
                scopes: [],
                installTarget,
                installable: installTarget !== null,
                source,
                permissions: analysis.permissions,
                components: analysis.components,
                imports: analysis.imports,
                warnings: analysis.warnings.slice(),
                catalog: null,
            };
            item.searchText = makeSearchText([
                item.name,
                item.description,
                item.author,
                item.marketplace,
                marketplace.description,
                item.source.label,
                item.source.detail,
                item.source.repo,
                item.permissions.labels.join(" "),
            ]);
            marketplaceItems.push(item);
        }
    }

    const summaries = marketplaces.map((marketplace) => {
        let installedCount = 0;
        for (const entry of installed) {
            if (slug(entry.marketplace) === slug(marketplace.name) || slug(entry.marketplace) === slug(posixBasename(marketplace.dir || ""))) {
                installedCount += 1;
            }
        }
        return {
            name: marketplace.name,
            description: marketplace.description,
            owner: marketplace.owner,
            dir: displayPath(marketplace.dir, home),
            rawDir: marketplace.dir,
            pluginCount: marketplace.plugins.length,
            installedCount,
        };
    });
    summaries.sort((a, b) => a.name.localeCompare(b.name));

    return {
        installed: installedItems,
        marketplace: marketplaceItems,
        marketplaces: summaries,
    };
}

// --- Community catalogue (mods.aidojo.si, the catalogue behind hellosverre/mod-store) ------------

function accessLabel(label) {
    const text = String(label == null ? "" : label);
    return text.startsWith("other:") ? "also uses " + text.slice("other:".length).trim() : text;
}

function slimCatalogRecord(record) {
    if (!isRecord(record) || record.kind !== "mod" || record.archived === true) {
        return null;
    }
    const marketplaces = Array.isArray(record.marketplaces) ? record.marketplaces : [];
    let root = null;
    for (const item of marketplaces) {
        if (isRecord(item) && item.path === ".claude-plugin/marketplace.json" && item.status !== "failed") {
            root = item;
            break;
        }
    }
    const repo = String(record.repo == null ? "" : record.repo);
    return {
        id: String(record.id == null ? "" : record.id),
        name: String(record.name == null ? "" : record.name),
        repo,
        description: String(record.description == null ? "" : record.description).slice(0, 240),
        author: String(record.author == null ? repo.split("/")[0] : record.author),
        url: String(record.url == null ? "https://github.com/" + repo : record.url),
        stars: Number(record.stars == null ? 0 : record.stars) || 0,
        createdAt: String(record.createdAt == null ? "" : record.createdAt),
        level: Number(record.reach && record.reach.level != null ? record.reach.level : 2),
        levelName: String(record.reach && record.reach.name != null ? record.reach.name : "unknown"),
        labels: Array.isArray(record.reach && record.reach.labels)
            ? record.reach.labels.map(accessLabel)
            : [],
        sees: Array.isArray(record.sees) ? record.sees.filter((item) => typeof item === "string") : [],
        draws: Array.isArray(record.draws) ? record.draws.filter((item) => typeof item === "string") : [],
        validate: String(record.validate && record.validate.status != null ? record.validate.status : "unknown"),
        marketplace: root ? String(root.name == null ? "" : root.name) : null,
    };
}

function slimCatalog(payload) {
    if (!isRecord(payload) || !Array.isArray(payload.mods)) {
        return { generated: "", claudeVersion: "", mods: [] };
    }
    const mods = [];
    const seen = {};
    for (const record of payload.mods) {
        const slim = slimCatalogRecord(record);
        if (!slim || seen[slim.id]) {
            continue;
        }
        seen[slim.id] = true;
        mods.push(slim);
    }
    return {
        generated: String(payload.generated == null ? "" : payload.generated),
        claudeVersion: String(payload.claudeVersion == null ? "" : payload.claudeVersion),
        mods,
    };
}

function sanitizeCachedMods(list) {
    const out = [];
    if (!Array.isArray(list)) {
        return out;
    }
    const seen = {};
    for (const raw of list) {
        if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") {
            continue;
        }
        if (seen[raw.id]) {
            continue;
        }
        seen[raw.id] = true;
        out.push({
            id: raw.id,
            name: raw.name,
            repo: asString(raw.repo),
            description: asString(raw.description),
            author: asString(raw.author),
            url: asString(raw.url),
            stars: Number(raw.stars) || 0,
            createdAt: asString(raw.createdAt),
            level: Number.isFinite(Number(raw.level)) ? Number(raw.level) : 2,
            levelName: asString(raw.levelName) || "unknown",
            labels: Array.isArray(raw.labels) ? raw.labels.filter((item) => typeof item === "string") : [],
            sees: Array.isArray(raw.sees) ? raw.sees.filter((item) => typeof item === "string") : [],
            draws: Array.isArray(raw.draws) ? raw.draws.filter((item) => typeof item === "string") : [],
            validate: asString(raw.validate) || "unknown",
            marketplace: typeof raw.marketplace === "string" && raw.marketplace !== "" ? raw.marketplace : null,
        });
    }
    return out;
}

function communityLevel(level) {
    const index = typeof level === "number" && Math.floor(level) === level && level >= 0 && level < CATALOG_LEVELS.length ? level : 2;
    return CATALOG_LEVELS[index];
}

function communityLabels(mod) {
    const labels = Array.isArray(mod && mod.labels) ? mod.labels : [];
    if (labels.length > 0) {
        return labels;
    }
    return mod && mod.level === 0 ? ["Draw only"] : ["Catalogue lists no details for this mod."];
}

function communitySearchText(mod) {
    return makeSearchText([
        mod.name,
        mod.description,
        mod.author,
        mod.repo,
        mod.marketplace || "",
        mod.levelName || "",
        (mod.labels || []).join(" "),
        (mod.sees || []).join(" "),
    ]);
}

function communityItem(mod, opencodeInstalled) {
    const marketplace = mod && mod.marketplace ? String(mod.marketplace) : "";
    const repo = mod && mod.repo ? String(mod.repo) : "";
    const openCodeEntry = matchCommunityInstall(mod || {}, opencodeInstalled || []);
    const installTarget =
        marketplace && repo
            ? {
                  kind: "community",
                  repo,
                  pluginName: mod.name,
                  marketplaceName: marketplace,
                  cacheKey: "marketplace-" + repo,
              }
            : null;
    const item = {
        key: "community:" + String(mod && mod.id ? mod.id : mod && mod.name ? mod.name : ""),
        origin: "community",
        group: "community",
        name: mod && mod.name ? String(mod.name) : "",
        description: (mod && mod.description) || "No description provided.",
        version: "",
        author: (mod && mod.author) || "",
        marketplace,
        marketplaceName: marketplace,
        marketplaceDir: "",
        inClaude: false,
        inOpenCode: openCodeEntry !== null,
        openCodeEntry,
        installPath: "",
        installTarget,
        installable: installTarget !== null,
        source: {
            kind: "github",
            label: "Community catalogue · " + repo,
            detail: repo,
            url: (mod && mod.url) || (repo ? "https://github.com/" + repo : ""),
            repo,
            marketplaceDir: "",
            localPath: "",
            sourceLabel: "",
        },
        permissions: {
            level: mod && Number.isFinite(Number(mod.level)) ? Number(mod.level) : 2,
            labels: communityLabels(mod || {}),
            source: "catalog",
        },
        components: null,
        imports: null,
        warnings: [],
        catalog: {
            id: mod && mod.id ? String(mod.id) : "",
            name: mod && mod.name ? String(mod.name) : "",
            repo,
            url: (mod && mod.url) || "",
            stars: (mod && mod.stars) || 0,
            level: mod && mod.level != null ? mod.level : 2,
            levelName: (mod && mod.levelName) || "",
            labels: mod && Array.isArray(mod.labels) ? mod.labels : [],
            validate: (mod && mod.validate) || "unknown",
            marketplace: marketplace || null,
        },
        stars: (mod && mod.stars) || 0,
        createdAt: (mod && mod.createdAt) || "",
        level: mod && mod.level != null ? mod.level : 2,
        levelName: (mod && mod.levelName) || "",
        sees: mod && Array.isArray(mod.sees) ? mod.sees : [],
        draws: mod && Array.isArray(mod.draws) ? mod.draws : [],
        validate: (mod && mod.validate) || "unknown",
        repo,
    };
    item.searchText = makeSearchText([
        item.name,
        item.description,
        item.author,
        item.repo,
        item.marketplace,
        item.levelName,
        item.permissions.labels.join(" "),
        item.sees.join(" "),
        item.draws.join(" "),
    ]);
    return item;
}

function splitWords(query) {
    return String(query == null ? "" : query)
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
}

function filterItemsByQuery(items, query) {
    const words = splitWords(query);
    const list = Array.isArray(items) ? items : [];
    if (words.length === 0) {
        return list.slice();
    }
    return list.filter((item) => {
        const text = item && typeof item.searchText === "string" ? item.searchText : communitySearchText(item || {});
        return words.every((word) => text.includes(word));
    });
}

function selectCommunity(mods, options) {
    const opts = isRecord(options) ? options : {};
    const query = asString(opts.query);
    const filter = asString(opts.filter) || "all";
    const sort = asString(opts.sort) || "stars";
    const words = splitWords(query);
    const kept = [];
    for (const mod of Array.isArray(mods) ? mods : []) {
        if (!isRecord(mod)) {
            continue;
        }
        if (filter === "installable" && !mod.marketplace) {
            continue;
        }
        if (filter === "safe" && mod.level !== 0) {
            continue;
        }
        if (filter === "pane" && !(Array.isArray(mod.draws) && mod.draws.includes("Pane"))) {
            continue;
        }
        if (filter === "band" && !(Array.isArray(mod.draws) && mod.draws.includes("AbovePrompt"))) {
            continue;
        }
        if (words.length > 0) {
            const hay = communitySearchText(mod);
            if (!words.every((word) => hay.includes(word))) {
                continue;
            }
        }
        kept.push(mod);
    }
    const order = {
        stars: (a, b) => (Number(b.stars) || 0) - (Number(a.stars) || 0) || String(a.name).localeCompare(String(b.name)),
        new: (a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")),
        name: (a, b) => String(a.name).localeCompare(String(b.name)),
    };
    const compare = order[sort] || order.stars;
    kept.sort(compare);
    if (sort !== "stars") {
        return kept;
    }
    // Stars belong to a repo: take each repo's best first, then its second, and so on.
    const seen = new Map();
    const turn = new Map();
    for (const mod of kept) {
        const count = seen.get(mod.repo) || 0;
        seen.set(mod.repo, count + 1);
        turn.set(mod, count);
    }
    return kept.sort((a, b) => turn.get(a) - turn.get(b) || compare(a, b));
}

function searchCommunity(mods, query) {
    const words = splitWords(query);
    if (words.length === 0) {
        return Array.isArray(mods) ? mods : [];
    }
    return (Array.isArray(mods) ? mods : []).filter((mod) => {
        const hay = communitySearchText(mod);
        return words.every((word) => hay.includes(word));
    });
}

function paginate(list, page, pageSize) {
    const items = Array.isArray(list) ? list : [];
    const size = countOf(pageSize) || 20;
    const pages = Math.max(1, Math.ceil(items.length / size));
    const requested = Number(page);
    const current = Math.min(Math.max(0, Number.isFinite(requested) ? Math.floor(requested) : 0), pages - 1);
    const start = current * size;
    return {
        page: current,
        pages,
        total: items.length,
        items: items.slice(start, start + size),
        from: items.length === 0 ? 0 : start + 1,
        to: Math.min(items.length, start + size),
    };
}

// --- Catalogue <-> local item enrichment ---------------------------------------------------------

function buildCatalogIndex(mods) {
    const byRepo = new Map();
    const byName = new Map();
    for (const mod of Array.isArray(mods) ? mods : []) {
        if (!isRecord(mod)) {
            continue;
        }
        const nameKey = slug(mod.name);
        const repoKey = String(mod.repo || "").toLowerCase();
        const full = repoKey + "|" + nameKey;
        const existing = byRepo.get(full);
        if (!existing || (Number(mod.stars) || 0) > (Number(existing.stars) || 0)) {
            byRepo.set(full, mod);
        }
        const list = byName.get(nameKey) || [];
        list.push(mod);
        byName.set(nameKey, list);
    }
    return { byRepo, byName };
}

function findCatalogMatch(item, index) {
    if (!index || !item) {
        return null;
    }
    const nameKey = slug(item.name);
    const repos = [];
    if (item.source && item.source.repo) {
        repos.push(String(item.source.repo).toLowerCase());
    }
    if (item.source && item.source.url) {
        const fromUrl = extractGithubRepo(item.source.url);
        if (fromUrl) {
            repos.push(fromUrl.toLowerCase());
        }
    }
    if (item.source && item.source.sourceLabel) {
        const fromSource = extractGithubRepo(item.source.sourceLabel);
        if (fromSource) {
            repos.push(fromSource.toLowerCase());
        }
    }
    for (const repo of repos) {
        const direct = index.byRepo.get(repo + "|" + nameKey);
        if (direct) {
            return direct;
        }
    }
    const named = index.byName.get(nameKey);
    if (named && named.length === 1) {
        return named[0];
    }
    if (named && named.length > 1) {
        for (const mod of named) {
            if (item.marketplace && slug(mod.marketplace || "") === slug(item.marketplace)) {
                return mod;
            }
        }
        for (const mod of named) {
            if (repos.includes(String(mod.repo || "").toLowerCase())) {
                return mod;
            }
        }
    }
    return null;
}

function enrichOne(item, index) {
    const match = index ? findCatalogMatch(item, index) : null;
    if (!match) {
        return item;
    }
    const next = Object.assign({}, item, {
        catalog: {
            id: match.id,
            name: match.name,
            repo: match.repo,
            url: match.url,
            stars: match.stars,
            level: match.level,
            levelName: match.levelName,
            labels: match.labels,
            validate: match.validate,
            marketplace: match.marketplace,
        },
    });
    if (!next.source) {
        next.source = { label: "", detail: "", url: "", repo: "" };
    }
    if (!next.source.url && match.url) {
        next.source = Object.assign({}, next.source, { url: match.url });
    }
    if (!next.permissions || next.permissions.level < 0 || next.permissions.source === "unknown") {
        const labels = communityLabels(match);
        next.permissions = {
            level: match.level,
            labels,
            source: "catalog",
        };
    }
    next.searchText = makeSearchText([
        next.searchText || "",
        match.name,
        match.repo,
        (match.labels || []).join(" "),
    ]);
    return next;
}

function enrichClaudeCatalog(catalog, index) {
    if (!catalog) {
        return { installed: [], marketplace: [], marketplaces: [] };
    }
    return {
        installed: (catalog.installed || []).map((item) => enrichOne(item, index)),
        marketplace: (catalog.marketplace || []).map((item) => enrichOne(item, index)),
        marketplaces: catalog.marketplaces || [],
    };
}

// --- GitHub sources ------------------------------------------------------------------------------

function extractGithubRepo(value) {
    const text = trim(value);
    if (!text) {
        return "";
    }
    const match = /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/#?]|$)/i.exec(text);
    if (match) {
        return match[1] + "/" + match[2];
    }
    const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(text);
    if (shorthand) {
        return shorthand[1] + "/" + shorthand[2];
    }
    return "";
}

function githubUrl(repo) {
    const clean = extractGithubRepo(repo);
    return clean ? "https://github.com/" + clean + ".git" : "";
}

function sanitizeCacheKey(value) {
    let hash = 5381;
    const text = String(value == null ? "" : value);
    for (let i = 0; i < text.length; i++) {
        hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
    }
    const safe = text
        .replace(/[^A-Za-z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 48) || "repo";
    return safe + "-" + hash.toString(16).padStart(8, "0");
}

function drawPlaces(draws) {
    if (!Array.isArray(draws)) {
        return [];
    }
    const out = [];
    for (const raw of draws) {
        const label = DRAW_PLACES[String(raw)] || String(raw);
        if (label && !out.includes(label)) {
            out.push(label);
        }
    }
    return out;
}

module.exports = {
    CATALOG_LEVELS,
    DRAW_PLACES,
    accessLabel,
    analyzePlugin,
    asString,
    buildCatalogIndex,
    buildClaudeCatalog,
    communityItem,
    communityLabels,
    communityLevel,
    communitySearchText,
    displayCommand,
    displayPath,
    drawPlaces,
    enrichClaudeCatalog,
    extractGithubRepo,
    filterItemsByQuery,
    findCatalogMatch,
    findOpenCodeInstall,
    firstLine,
    githubUrl,
    isRecord,
    joinPath,
    matchCommunityInstall,
    normalizeOpenCodeState,
    normalizePath,
    normalizeServerPlugins,
    paginate,
    parseEnvOutput,
    parseInspectOutput,
    parseInstalledPlugins,
    parseJsonText,
    parseMarketplaceManifest,
    parseRepoCliOutput,
    posixBasename,
    posixDirname,
    sanitizeCacheKey,
    sanitizeCachedMods,
    searchCommunity,
    selectCommunity,
    shellQuote,
    shortText,
    slimCatalog,
    slimCatalogRecord,
    slug,
    splitWords,
    trim,
    utf8Length,
};
