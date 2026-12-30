// Host-side data access for the Store plugin: reads local Claude Code and OpenCode files through
// the supervised Process service, fetches the community catalogue through Http, caches it in the
// plugin's own data folder, and runs install/uninstall through the existing `claude-plugin` CLI.

"use strict";

const helper = require("./helper.js");

const CATALOG_URL = "https://mods.aidojo.si/mods.json";
const CATALOG_CACHE_FILE = "community-catalog.json";
const CATALOG_MAX_AGE_MS = 6 * 60 * 60 * 1000;
// The host caps one text response at 16 MiB; the catalogue is larger and supports Range.
const CHUNK_BYTES = 8000000;

const INSPECT_SCRIPT = [
    'c=$1',
    '[ -d "$c" ] || { echo "exists:0"; exit 0; }',
    'echo "exists:1"',
    '[ -f "$c/.claude-plugin/plugin.json" ] && echo "manifest:.claude-plugin/plugin.json"',
    '[ -f "$c/plugin.json" ] && echo "rootmanifest:plugin.json"',
    '[ -f "$c/.mcp.json" ] && echo "mcpfile:.mcp.json"',
    '[ -f "$c/hooks/hooks.json" ] && echo "hooksfile:hooks/hooks.json"',
    'if [ -d "$c/commands" ]; then n=0; for f in "$c"/commands/*.md; do [ -f "$f" ] && n=$((n+1)); done; echo "commands:$n"; fi',
    'if [ -d "$c/agents" ]; then n=0; for f in "$c"/agents/*.md; do [ -f "$f" ] && n=$((n+1)); done; echo "agents:$n"; fi',
    'if [ -d "$c/skills" ]; then n=0; for f in "$c"/skills/*/SKILL.md "$c"/skills/*/*/SKILL.md; do [ -f "$f" ] && n=$((n+1)); done; echo "skills:$n"; fi',
    "exit 0",
].join("\n");

const READ_FIRST_SCRIPT = 'b=$1; shift; for r in "$@"; do f="$b/$r"; if [ -f "$f" ]; then cat "$f"; exit 0; fi; done; exit 1';

const ENV_SCRIPT = 'printf "%s\\n" "$HOME" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}"';

const MARKETPLACE_DIRS_SCRIPT = [
    'p="$1/plugins/marketplaces"',
    '[ -d "$p" ] || exit 0',
    'for d in "$p"/*; do',
    '  [ -d "$d" ] || continue',
    '  if [ -f "$d/.claude-plugin/marketplace.json" ] || [ -f "$d/marketplace.json" ]; then printf "%s\\n" "$d"; fi',
    "done",
    "exit 0",
].join("\n");

const FIND_REPO_CLI_SCRIPT = [
    'b=$(command -v bun 2>/dev/null || true)',
    'if [ -z "$b" ] && [ -x "$HOME/.bun/bin/bun" ]; then b="$HOME/.bun/bin/bun"; fi',
    'if [ -z "$b" ] && [ -x /opt/homebrew/bin/bun ]; then b=/opt/homebrew/bin/bun; fi',
    '[ -n "$b" ] || exit 0',
    'if [ -n "$OPENCODE_DESKTOP_CLI_DEV" ] && [ -f "$OPENCODE_DESKTOP_CLI_DEV/src/index.ts" ]; then printf "%s\\n%s\\n" "$OPENCODE_DESKTOP_CLI_DEV" "$b"; exit 0; fi',
    'd=$(pwd -P 2>/dev/null) || exit 0',
    "i=0",
    'while [ "$i" -le 8 ]; do',
    '  if [ -f "$d/packages/cli/src/index.ts" ]; then printf "%s\\n%s\\n" "$d/packages/cli" "$b"; exit 0; fi',
    '  n=$(dirname "$d")',
    '  [ "$n" = "$d" ] && break',
    '  d="$n"; i=$((i+1))',
    "done",
    "exit 0",
].join("\n");

const CLONE_SCRIPT = [
    'dir=$1; url=$2',
    'g=$(command -v git 2>/dev/null || true)',
    '[ -z "$g" ] && [ -x /usr/bin/git ] && g=/usr/bin/git',
    '[ -z "$g" ] && [ -x /opt/homebrew/bin/git ] && g=/opt/homebrew/bin/git',
    '[ -n "$g" ] || { echo "git was not found" >&2; exit 127; }',
    'mkdir -p "$(dirname "$dir")"',
    'rm -rf "$dir"',
    'exec "$g" clone --depth 1 --single-branch "$url" "$dir"',
].join("\n");

function messageOf(error) {
    return error && typeof error.message === "string" ? error.message : String(error);
}

function actionFailure(text) {
    return { ok: false, code: undefined, stdout: "", stderr: "", error: text, timedOut: false };
}

function create(host) {
    const services = host || {};
    const Process = services.Process;
    const Http = services.Http;
    const App = services.App;
    const Plugins = services.Plugins;
    const System = services.System;

    let cliCached = null;
    let envCached = null;

    function now() {
        try {
            if (System && typeof System.Now === "function") {
                return System.Now();
            }
        } catch (error) {
            // Fall through to the wall clock.
        }
        return Date.now();
    }

    function dataDir() {
        try {
            if (App && typeof App.PluginDataDir === "function") {
                const dir = App.PluginDataDir();
                if (typeof dir === "string" && dir !== "") {
                    return dir;
                }
            }
        } catch (error) {
            // Fall through.
        }
        return "";
    }

    function tempDir() {
        try {
            if (App && typeof App.TempDir === "function") {
                const dir = App.TempDir();
                if (typeof dir === "string" && dir !== "") {
                    return dir;
                }
            }
        } catch (error) {
            // Fall through.
        }
        return "";
    }

    async function run(spec) {
        if (!Process || typeof Process.RunAsync !== "function") {
            return actionFailure("The Process service is not available.");
        }
        try {
            const out = await Process.RunAsync(Object.assign({ timeout: 20 }, spec));
            return out || actionFailure("The process returned no output.");
        } catch (error) {
            return actionFailure(messageOf(error));
        }
    }

    async function readFile(path, timeout) {
        const out = await run({ program: "/bin/cat", args: [path], timeout: timeout || 5 });
        if (!out.ok) {
            return null;
        }
        return typeof out.stdout === "string" ? out.stdout : "";
    }

    async function runShell(script, args, timeout) {
        return await run({ program: "/bin/sh", args: ["-c", script, "store"].concat(args || []), timeout: timeout || 8 });
    }

    async function readFirstFile(dir, candidates) {
        const out = await runShell(READ_FIRST_SCRIPT, [dir].concat(candidates), 6);
        if (!out.ok) {
            return null;
        }
        return typeof out.stdout === "string" && out.stdout !== "" ? out.stdout : null;
    }

    // --- Local inventory -------------------------------------------------------------------------

    async function loadEnv() {
        if (envCached) {
            return envCached;
        }
        const out = await runShell(ENV_SCRIPT, [], 5);
        const parsed = helper.parseEnvOutput(out.stdout);
        if (!parsed.home) {
            throw new Error(out.error || out.stderr || "Could not read the home directory.");
        }
        envCached = parsed;
        return envCached;
    }

    function makeInspector() {
        const cache = {};
        return async function inspect(dir) {
            if (!dir) {
                return null;
            }
            if (Object.prototype.hasOwnProperty.call(cache, dir)) {
                return cache[dir];
            }
            const promise = (async () => {
                const out = await runShell(INSPECT_SCRIPT, [dir], 6);
                const markers = helper.parseInspectOutput(out.stdout);
                if (!markers.exists) {
                    return { exists: false, scanned: false, dir, manifestFile: "", manifestText: null, hooksText: null, mcpText: null, counts: markers.counts, hasHooksFile: false, hasMcpFile: false };
                }
                const manifestPath = markers.manifestFile ? helper.joinPath(dir, markers.manifestFile) : "";
                const hooksPath = markers.files.hooks ? helper.joinPath(dir, markers.files.hooks) : "";
                const mcpPath = markers.files.mcp ? helper.joinPath(dir, markers.files.mcp) : "";
                const results = await Promise.all([
                    manifestPath ? readFile(manifestPath, 5) : Promise.resolve(null),
                    hooksPath ? readFile(hooksPath, 5) : Promise.resolve(null),
                    mcpPath ? readFile(mcpPath, 5) : Promise.resolve(null),
                ]);
                return {
                    exists: true,
                    scanned: true,
                    dir,
                    manifestFile: markers.manifestFile,
                    manifestText: results[0],
                    hooksText: results[1],
                    mcpText: results[2],
                    counts: markers.counts,
                    hasHooksFile: !!markers.files.hooks,
                    hasMcpFile: !!markers.files.mcp,
                };
            })();
            cache[dir] = promise;
            return await promise;
        };
    }

    async function loadLocal() {
        const errors = [];
        let env;
        try {
            env = await loadEnv();
        } catch (error) {
            env = { home: "", claudeDir: "", opencodeDir: "" };
            errors.push("Could not read the home directory: " + messageOf(error));
        }
        const claudePluginsDir = helper.joinPath(env.claudeDir || "", "plugins");
        const installedPath = helper.joinPath(claudePluginsDir, "installed_plugins.json");
        const knownPath = helper.joinPath(claudePluginsDir, "known_marketplaces.json");
        const opencodeStatePath = helper.joinPath(env.opencodeDir || "", "claude-plugins/claude-plugins.json");

        const serverPromise = (async () => {
            try {
                if (!Plugins || typeof Plugins.ListAsync !== "function") {
                    return { ok: false, list: [], error: "The Plugins service is not available." };
                }
                const list = await Plugins.ListAsync();
                return { ok: true, list: Array.isArray(list) ? list : [], error: "" };
            } catch (error) {
                return { ok: false, list: [], error: messageOf(error) };
            }
        })();

        const [installedText, knownText, opencodeText, dirsOut, serverResult, cli] = await Promise.all([
            readFile(installedPath, 5),
            readFile(knownPath, 5),
            readFile(opencodeStatePath, 5),
            runShell(MARKETPLACE_DIRS_SCRIPT, [claudePluginsDir], 5),
            serverPromise,
            resolveCli(),
        ]);

        let installedRaw = null;
        if (installedText !== null) {
            const parsed = helper.parseJsonText(installedText);
            if (parsed.ok) {
                installedRaw = parsed.value;
            } else {
                errors.push("installed_plugins.json is not valid JSON.");
            }
        }
        let knownRaw = null;
        if (knownText !== null) {
            const parsed = helper.parseJsonText(knownText);
            if (parsed.ok && helper.isRecord(parsed.value)) {
                knownRaw = parsed.value;
            }
        }
        let opencodeRaw = null;
        if (opencodeText !== null) {
            const parsed = helper.parseJsonText(opencodeText);
            if (parsed.ok) {
                opencodeRaw = parsed.value;
            } else {
                errors.push("OpenCode's claude-plugins.json is not valid JSON.");
            }
        }

        const installed = helper.parseInstalledPlugins(installedRaw);
        const opencodeImported = helper.normalizeOpenCodeState(opencodeRaw);

        const dirs = [];
        const addDir = (dir) => {
            if (typeof dir === "string" && dir !== "" && !dirs.includes(dir)) {
                dirs.push(dir);
            }
        };
        if (knownRaw) {
            for (const item of Object.values(knownRaw)) {
                if (helper.isRecord(item) && typeof item.installLocation === "string") {
                    addDir(item.installLocation);
                }
            }
        }
        for (const line of String(dirsOut.stdout || "").split(/\r?\n/)) {
            if (line.trim() !== "") {
                addDir(line.trim());
            }
        }

        const marketplaceResults = await Promise.all(
            dirs.map(async (dir) => {
                const text = await readFirstFile(dir, [".claude-plugin/marketplace.json", "marketplace.json"]);
                if (text === null) {
                    return null;
                }
                const parsed = helper.parseJsonText(text);
                if (!parsed.ok) {
                    errors.push("Marketplace at " + helper.displayPath(dir, env.home) + " is not valid JSON.");
                    return null;
                }
                const result = helper.parseMarketplaceManifest(parsed.value, dir, helper.posixBasename(dir));
                if (!result.ok) {
                    errors.push("Marketplace at " + helper.displayPath(dir, env.home) + ": " + result.error + ".");
                    return null;
                }
                return result.marketplace;
            }),
        );
        const marketplaces = marketplaceResults.filter((item) => item !== null).sort((a, b) => a.name.localeCompare(b.name));

        const inspect = makeInspector();
        const dirsToInspect = [];
        const addInspect = (dir) => {
            if (typeof dir === "string" && dir !== "" && !dirsToInspect.includes(dir)) {
                dirsToInspect.push(dir);
            }
        };
        for (const entry of installed) {
            addInspect(entry.installPath);
        }
        for (const marketplace of marketplaces) {
            for (const entry of marketplace.plugins) {
                if (entry.source.kind === "local" && entry.source.localPath) {
                    addInspect(entry.source.localPath);
                }
            }
        }
        const inspected = await Promise.all(dirsToInspect.map((dir) => inspect(dir)));
        const detailsByPath = {};
        for (let i = 0; i < dirsToInspect.length; i += 1) {
            if (inspected[i]) {
                detailsByPath[dirsToInspect[i]] = inspected[i];
            }
        }
        const installedDetails = {};
        for (const entry of installed) {
            if (entry.installPath && detailsByPath[entry.installPath]) {
                installedDetails[entry.installPath] = detailsByPath[entry.installPath];
            }
        }

        const base = helper.buildClaudeCatalog({
            installed,
            installedDetails,
            marketplaces,
            directoryDetails: detailsByPath,
            opencodeInstalled: opencodeImported,
            home: env.home,
        });

        return {
            env,
            base,
            home: env.home,
            claudeDir: env.claudeDir,
            opencodeDir: env.opencodeDir,
            opencodeInstalled: opencodeImported,
            serverPlugins: helper.normalizeServerPlugins(serverResult.list),
            serverError: serverResult.ok ? "" : serverResult.error,
            cli,
            errors,
            loadedAt: now(),
        };
    }

    // --- CLI resolution and commands -------------------------------------------------------------

    async function resolveCli() {
        if (cliCached) {
            return cliCached;
        }
        let hostCli = null;
        try {
            if (App && typeof App.CliCommand === "function") {
                hostCli = App.CliCommand();
            }
        } catch (error) {
            hostCli = null;
        }
        let hostArgs = [];
        if (hostCli && typeof hostCli.program === "string" && hostCli.program !== "") {
            hostArgs = Array.isArray(hostCli.args) ? hostCli.args.filter((arg) => typeof arg === "string") : [];
            const looksLikeForkCli =
                hostArgs.some((arg) => /src[\\/]index\.ts$/.test(arg)) || /opencode-cli/i.test(helper.posixBasename(hostCli.program));
            if (looksLikeForkCli) {
                cliCached = {
                    program: hostCli.program,
                    args: hostArgs,
                    kind: "host",
                    display: helper.displayCommand(hostCli.program, hostArgs),
                };
                return cliCached;
            }
        }
        const repoOut = await runShell(FIND_REPO_CLI_SCRIPT, [], 5);
        const repo = helper.parseRepoCliOutput(repoOut.stdout);
        if (repo) {
            const args = ["run", "--cwd", repo.dir, "src/index.ts"];
            cliCached = {
                program: repo.bun,
                args,
                kind: "repo",
                display: "bun run --cwd packages/cli src/index.ts",
            };
            return cliCached;
        }
        if (hostCli && typeof hostCli.program === "string" && hostCli.program !== "") {
            cliCached = {
                program: hostCli.program,
                args: hostArgs,
                kind: "host",
                display: helper.displayCommand(hostCli.program, hostArgs),
            };
            return cliCached;
        }
        cliCached = { program: "opencode", args: [], kind: "path", display: "opencode" };
        return cliCached;
    }

    function cliArgsFor(cli, subArgs) {
        return (cli && Array.isArray(cli.args) ? cli.args : []).concat(subArgs);
    }

    async function runCli(cli, subArgs, timeout) {
        const spec = { program: (cli && cli.program) || "opencode", args: cliArgsFor(cli, subArgs), timeout: timeout || 90 };
        const out = await run(spec);
        const output = [out.stdout, out.stderr].filter((part) => typeof part === "string" && part.trim() !== "").join("\n").trim();
        return {
            ok: out.ok === true,
            code: out.code,
            timedOut: out.timedOut === true,
            error: out.error || "",
            output,
            command: helper.displayCommand(spec.program, spec.args),
        };
    }

    function explainFailure(result) {
        if (!result) {
            return "The command did not run.";
        }
        if (result.timedOut) {
            return "Timed out.";
        }
        if (result.output) {
            const lines = result.output.split(/\r?\n/).filter((line) => line.trim() !== "");
            const tail = lines.slice(-4).join(" ");
            return helper.shortText(tail, 500);
        }
        if (result.error) {
            return result.error;
        }
        if (result.code !== undefined && result.code !== null) {
            return "Exited with code " + result.code + ".";
        }
        return "The command failed.";
    }

    function explainCloneFailure(out) {
        if (out && out.error) {
            return out.error;
        }
        return explainFailure({
            timedOut: out && out.timedOut,
            output: [out && out.stdout, out && out.stderr].filter((part) => typeof part === "string" && part.trim() !== "").join("\n").trim(),
            code: out && out.code,
        });
    }

    function finishAction(result, verb) {
        if (result.ok) {
            const text = helper.firstLine(result.output) || verb + " succeeded.";
            return { ok: true, message: text, command: result.command, output: result.output };
        }
        return { ok: false, message: explainFailure(result), command: result.command, output: result.output };
    }

    // --- Install / uninstall through claude-plugin -------------------------------------------------

    function repoForUrl(url) {
        const fromUrl = helper.extractGithubRepo(url);
        if (fromUrl) {
            return fromUrl;
        }
        return "";
    }

    function validRemoteUrl(url) {
        return /^https:\/\/[^\s]+$/i.test(url) || /^git@[A-Za-z0-9.-]+:[^\s]+$/.test(url);
    }

    function safeRelativeSubpath(value) {
        const text = helper.trim(value);
        if (text === "") {
            return "";
        }
        if (text.startsWith("/") || text.split("/").includes("..")) {
            return null;
        }
        return helper.normalizePath(text);
    }

    function cloneDirFor(kind, key) {
        const base = dataDir() || tempDir() || "/tmp";
        return helper.joinPath(base, "repos", kind + "-" + helper.sanitizeCacheKey(key));
    }

    async function cloneRepo(url, dir) {
        const out = await runShell(CLONE_SCRIPT, [dir, url], 180);
        if (out.ok) {
            return { ok: true, dir, message: "" };
        }
        return { ok: false, dir, message: explainCloneFailure(out) };
    }

    async function readMarketplaceFromDir(dir) {
        const text = await readFirstFile(dir, [".claude-plugin/marketplace.json", "marketplace.json"]);
        if (text === null) {
            return { ok: false, error: "No .claude-plugin/marketplace.json found." };
        }
        const parsed = helper.parseJsonText(text);
        if (!parsed.ok) {
            return { ok: false, error: "Marketplace manifest is not valid JSON." };
        }
        return helper.parseMarketplaceManifest(parsed.value, dir, helper.posixBasename(dir));
    }

    async function directoryHasFile(dir, rel) {
        const text = await readFile(helper.joinPath(dir, rel), 5);
        return text !== null;
    }

    async function installRemoteTarget(target, cli, displayName) {
        const url = helper.trim(target.url) || (target.repo ? helper.githubUrl(target.repo) : "");
        if (!validRemoteUrl(url)) {
            return { ok: false, message: "Unsupported or missing repository URL.", command: "" };
        }
        const subpath = safeRelativeSubpath(target.path);
        if (subpath === null) {
            return { ok: false, message: "Unsafe plugin path in marketplace source.", command: "" };
        }
        const key = target.cacheKey || target.repo || repoForUrl(url) || url;
        const dir = cloneDirFor("repo", key);
        const cloned = await cloneRepo(url, dir);
        if (!cloned.ok) {
            return { ok: false, message: "Could not clone " + url + ": " + cloned.message, command: "git clone --depth 1 " + url };
        }
        const pluginDir = subpath ? helper.joinPath(dir, subpath) : dir;
        if (!(await directoryHasFile(pluginDir, ".claude-plugin/plugin.json")) && !(await directoryHasFile(pluginDir, "plugin.json"))) {
            if (await directoryHasFile(pluginDir, ".claude-plugin/marketplace.json")) {
                const subArgs = target.pluginName
                    ? ["claude-plugin", "install", pluginDir, target.pluginName]
                    : ["claude-plugin", "install", pluginDir];
                const result = await runCli(cli, subArgs, 90);
                return finishAction(result, "Installed " + (displayName || target.pluginName || "plugin"));
            }
            return {
                ok: false,
                message: "The cloned repository has no Claude plugin or marketplace manifest" + (subpath ? " at " + subpath : "") + ".",
                command: "",
            };
        }
        const result = await runCli(cli, ["claude-plugin", "install", pluginDir], 90);
        return finishAction(result, "Installed " + (displayName || target.pluginName || "plugin"));
    }

    async function installCommunityTarget(target, cli, displayName) {
        const repo = helper.extractGithubRepo(target.repo || "");
        if (!repo) {
            return { ok: false, message: "This mod does not name a GitHub marketplace repository.", command: "" };
        }
        const url = helper.githubUrl(repo);
        const dir = cloneDirFor("marketplace", target.cacheKey || repo);
        const cloned = await cloneRepo(url, dir);
        if (!cloned.ok) {
            return { ok: false, message: "Could not clone " + repo + ": " + cloned.message, command: "git clone --depth 1 " + url };
        }
        const marketplace = await readMarketplaceFromDir(dir);
        if (!marketplace.ok) {
            return { ok: false, message: "Could not read " + repo + "'s marketplace: " + marketplace.error, command: "" };
        }
        const wanted = String(target.pluginName || target.name || "");
        let entry = null;
        for (const candidate of marketplace.marketplace.plugins) {
            if (candidate.name === wanted) {
                entry = candidate;
                break;
            }
        }
        if (!entry) {
            for (const candidate of marketplace.marketplace.plugins) {
                if (helper.slug(candidate.name) === helper.slug(wanted)) {
                    entry = candidate;
                    break;
                }
            }
        }
        if (!entry) {
            return {
                ok: false,
                message: "Plugin " + wanted + " is not listed in " + repo + "'s marketplace.",
                command: "",
            };
        }
        if (entry.source.kind === "local") {
            const result = await runCli(cli, ["claude-plugin", "install", dir, entry.name], 90);
            return finishAction(result, "Installed " + (displayName || entry.name));
        }
        if (entry.source.kind === "github" || entry.source.kind === "git") {
            const remoteTarget = {
                kind: "remote",
                url: entry.source.url || (entry.source.repo ? helper.githubUrl(entry.source.repo) : ""),
                repo: entry.source.repo,
                path: entry.source.path,
                ref: entry.source.ref,
                pluginName: entry.name,
                cacheKey: entry.source.repo || entry.name,
            };
            return await installRemoteTarget(remoteTarget, cli, displayName || entry.name);
        }
        return { ok: false, message: "Plugin " + entry.name + " uses an unsupported marketplace source.", command: "" };
    }

    function taskFor(item) {
        if (!item || !item.installTarget) {
            return null;
        }
        return { name: item.name || "plugin", installTarget: item.installTarget };
    }

    async function installTask(task, cliOverride) {
        if (!task || !task.installTarget) {
            return { ok: false, message: "This item cannot be installed from the Store.", command: "" };
        }
        const cli = cliOverride || (await resolveCli());
        const target = task.installTarget;
        const displayName = task.name || "plugin";
        if (target.kind === "directory") {
            const result = await runCli(cli, ["claude-plugin", "install", target.dir], 90);
            return finishAction(result, "Installed " + displayName);
        }
        if (target.kind === "marketplace") {
            const result = await runCli(cli, ["claude-plugin", "install", target.dir, target.pluginName], 90);
            return finishAction(result, "Installed " + displayName);
        }
        if (target.kind === "community") {
            return await installCommunityTarget(target, cli, displayName);
        }
        if (target.kind === "remote") {
            return await installRemoteTarget(target, cli, displayName);
        }
        return { ok: false, message: "Unsupported install target.", command: "" };
    }

    async function uninstallEntry(entry, cliOverride) {
        if (!entry || !entry.name) {
            return { ok: false, message: "No OpenCode installation to remove.", command: "" };
        }
        const cli = cliOverride || (await resolveCli());
        const result = await runCli(cli, ["claude-plugin", "uninstall", entry.name], 60);
        return finishAction(result, "Uninstalled " + entry.name);
    }

    function previewTask(task, cli) {
        if (!task || !task.installTarget) {
            return "";
        }
        const prefix = cli && cli.display ? cli.display : "opencode";
        const target = task.installTarget;
        if (target.kind === "directory") {
            return prefix + " claude-plugin install " + helper.shellQuote(target.dir);
        }
        if (target.kind === "marketplace") {
            return prefix + " claude-plugin install " + helper.shellQuote(target.dir) + " " + helper.shellQuote(target.pluginName);
        }
        if (target.kind === "community") {
            const url = helper.githubUrl(target.repo || "");
            return (
                "git clone --depth 1 " +
                helper.shellQuote(url || target.repo || "") +
                " <cache> && " +
                prefix +
                " claude-plugin install <checkout> " +
                helper.shellQuote(target.pluginName || task.name || "")
            );
        }
        if (target.kind === "remote") {
            const url = helper.trim(target.url) || (target.repo ? helper.githubUrl(target.repo) : "");
            return (
                "git clone --depth 1 " +
                helper.shellQuote(url || "") +
                " <cache> && " +
                prefix +
                " claude-plugin install <checkout>" +
                (target.path ? "/" + target.path : "")
            );
        }
        return "";
    }

    function previewUninstall(entry, cli) {
        const prefix = cli && cli.display ? cli.display : "opencode";
        const name = entry && entry.name ? entry.name : "plugin";
        return prefix + " claude-plugin uninstall " + helper.shellQuote(name);
    }

    // --- Community catalogue ---------------------------------------------------------------------

    async function fetchCatalogText() {
        if (!Http || typeof Http.FetchAsync !== "function") {
            throw new Error("The Http service is not available.");
        }
        let text = "";
        let total = Infinity;
        let start = 0;
        let guard = 0;
        while (start < total && guard < 80) {
            guard += 1;
            const headers = {
                Range: "bytes=" + start + "-" + (start + CHUNK_BYTES - 1),
                "Accept-Encoding": "identity",
            };
            let res = null;
            let lastError = "";
            for (let attempt = 0; attempt < 2; attempt += 1) {
                try {
                    res = await Http.FetchAsync({ url: CATALOG_URL, method: "GET", headers, timeout: 60 });
                    if (res && res.ok) {
                        break;
                    }
                    lastError =
                        (res && (res.error || (res.status ? "HTTP " + res.status : ""))) || "No response from the catalogue.";
                } catch (error) {
                    lastError = messageOf(error);
                }
                res = null;
            }
            if (!res) {
                throw new Error(lastError || "Could not fetch the catalogue.");
            }
            if (res.status === 200) {
                if (typeof res.text === "string" && res.text !== "") {
                    return res.text;
                }
                throw new Error("The catalogue response was empty.");
            }
            if (res.status !== 206) {
                throw new Error("HTTP " + res.status);
            }
            const range = String((res.headers && (res.headers["content-range"] || res.headers["Content-Range"])) || "");
            const match = /\/(\d+)\s*$/.exec(range);
            if (!match) {
                throw new Error("The catalogue response had no Content-Range total.");
            }
            total = Number(match[1]);
            const isLast = start + CHUNK_BYTES >= total;
            let whole = typeof res.text === "string" ? res.text : "";
            if (!isLast) {
                whole = whole.replace(/\uFFFD+$/, "");
            }
            if (whole === "") {
                throw new Error("Empty catalogue chunk at byte " + start + ".");
            }
            text += whole;
            start += isLast ? CHUNK_BYTES : helper.utf8Length(whole);
        }
        return text;
    }

    async function fetchCatalog() {
        const text = await fetchCatalogText();
        const parsed = helper.parseJsonText(text);
        if (!parsed.ok) {
            throw new Error("The catalogue is not valid JSON.");
        }
        const slim = helper.slimCatalog(parsed.value);
        if (slim.mods.length === 0) {
            throw new Error("The catalogue contained no mods.");
        }
        return slim;
    }

    async function readCatalogCache() {
        try {
            if (!App || typeof App.ReadDataFileAsync !== "function") {
                return null;
            }
            const text = await App.ReadDataFileAsync(CATALOG_CACHE_FILE);
            if (!text) {
                return null;
            }
            const parsed = helper.parseJsonText(text);
            if (!parsed.ok || !helper.isRecord(parsed.value)) {
                return null;
            }
            const mods = helper.sanitizeCachedMods(parsed.value.mods);
            if (mods.length === 0) {
                return null;
            }
            return {
                at: Number(parsed.value.at) || 0,
                generated: typeof parsed.value.generated === "string" ? parsed.value.generated : "",
                mods,
            };
        } catch (error) {
            return null;
        }
    }

    async function writeCatalogCache(payload) {
        try {
            if (!App || typeof App.WriteDataFileAsync !== "function") {
                return false;
            }
            await App.WriteDataFileAsync(
                CATALOG_CACHE_FILE,
                JSON.stringify({ version: 1, at: payload.at, generated: payload.generated, mods: payload.mods }),
            );
            return true;
        } catch (error) {
            return false;
        }
    }

    return {
        loadEnv,
        loadLocal,
        resolveCli,
        taskFor,
        installTask,
        uninstallEntry,
        previewTask,
        previewUninstall,
        fetchCatalog,
        fetchCatalogText,
        readCatalogCache,
        writeCatalogCache,
        dataDir,
        now,
        catalogMaxAgeMs: CATALOG_MAX_AGE_MS,
    };
}

module.exports = {
    CATALOG_URL,
    CATALOG_CACHE_FILE,
    CATALOG_MAX_AGE_MS,
    CHUNK_BYTES,
    create,
};
