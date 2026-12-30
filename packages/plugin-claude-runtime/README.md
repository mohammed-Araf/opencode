# @opencode/plugin-claude-runtime

Claude Code runtime compatibility layer for OpenCode. It loads Claude plugins (classic command
hooks, function-hook mods, slash commands, `statusLine` definitions and UI expectations), maps
Claude hook events onto OpenCode plugin hooks / event names, runs function-hook mods through a
`claude-code` compatibility facade, and renders a normalized status line from
`@opencode/panda-usage`.

The package is wired into the OpenCode server as a built-in plugin (`opencode.claude-runtime`) in
`packages/core/src/plugin/internal.ts` and `packages/core/package.json`; runtime dependencies are
`@opencode/panda-usage`, `@opencode/plugin`, `@opencode/schema` and `effect`.

## Modules

| Module | What it does |
| --- | --- |
| `events` | Claude hook event catalog (`CLAUDE_HOOK_EVENTS`), OpenCode mapping tables (`CLAUDE_EVENT_MAP`, `OPENCODE_HOOK_TO_CLAUDE`, `OPENCODE_EVENT_TO_CLAUDE`, `FUNCTION_HOOK_EVENT_TO_CLAUDE`), hook stdin payload builders, OpenCode event → Claude payload mapping, hook stdout normalization (`parseClaudeHookOutput`), OpenCode outcome conversion and merging. |
| `hooks` | Parses `hooks/hooks.json` (classic `hooks` entries, function-hook `modules`, both together), resolves module paths, evaluates Claude matchers (`Edit`, `Edit\|Write`, regex, per-event fields), and runs classic command hooks with stdin JSON, env (`CLAUDE_PLUGIN_ROOT`, `CLAUDE_PROJECT_DIR`), timeouts and bounded output. |
| `commands` | Parses Claude command markdown frontmatter (`description`, `argument-hint`, `allowed-tools`, `model`, `disable-model-invocation`), scans nested command dirs, expands `$ARGUMENTS`, `$ARGUMENTS[n]`, `$1..$N`, `${CLAUDE_PLUGIN_ROOT}`, and projects commands into OpenCode command definitions. |
| `statusline` | Validates `statusLine` configs (`{ type: "command", command, padding? }`), extracts them from settings, parses ANSI / 256-color / truecolor / OSC 8 output into plain text + segments + links, and runs a status line command with JSON on stdin. |
| `usage` | Normalized status line usage model built on `@opencode/panda-usage`: Go rolling/weekly/monthly meters, Console budgets, session tokens + cost + cache hit, context gauge (or token fallback), OpenCode Console / Go dashboard URLs, plain + ANSI rendering, and Claude-compatible `Status` stdin JSON. |
| `plugin` | Built-in OpenCode Effect plugin (`opencode.claude-runtime`, registered in `packages/core/src/plugin/internal.ts`). Loads the host on startup, projects markdown + mod commands into OpenCode, and bridges OpenCode tool/session/permission/event hooks into the host with safe defaults. |
| `loader` | Loads one plugin directory (`.claude-plugin/plugin.json`, fallback root `plugin.json`), installed plugins from `installed_plugins.json` + `enabledPlugins` (cache-scan fallback), and `statusLine` sources (plugin manifest/settings, user, project, project-local) by precedence. |
| `facade` | The `claude-code` compatibility facade: `atom`, `memberOf`, `read`, `update`, `h`, `Fragment`, element tables (`Box`, `Text`, `Button`, `Svg`, `Image`, ...) and an in-memory `$` engine (`clock`, `store`, `state`, `env`, `config`, `settings`, `session`, `ui`, `tool`, `command`, `model.fork`, `process`, `fs`, `http`) with logging proxy stubs. |
| `modules` | Loads function-hook mods through `Bun.plugin` with `claude-code`, `react`, `react/jsx-runtime` aliased to the facade, calls `register(on, options)`, records subscriptions and UI expectations, and dispatches events (matchers, `next` chains, async generator `yield* next(e)`). |
| `host` | `createClaudeRuntimeHost` / `loadClaudeRuntimeHost`: combines classic hooks and mod runtimes behind `handleClaudeEvent`, returning normalized outputs and a merged OpenCode outcome (deny > block > ask > allow > continue). |
| `bridge` | OpenCode-facing bridge (`preToolUse`, `postToolUse`, `permissionRequest`, `userPromptSubmit`, `sessionStart`, `sessionEnd`, `stop`, `preCompact`, `handleEvent`) over the host. |

## Event mapping

| Claude hook event | OpenCode plugin hook(s) | OpenCode event stream | Function-hook event(s) |
| --- | --- | --- | --- |
| `PreToolUse` | `tool.execute.before` | — | `tool.call` |
| `PostToolUse` | `tool.execute.after` | `session.tool.success` | — (mods wrap the call through `tool.call` at PreToolUse) |
| `PostToolUseFailure` | `tool.execute.after` (failed) | `session.tool.failed` | — |
| `PermissionRequest` | `permission.evaluate` | `permission.asked` | — |
| `UserPromptSubmit` | `session.prompt` | `session.inbox.delivered` | `prompt.submit`, `prompt.compose` |
| `Notification` | — | `permission.asked`, `session.idle` | — |
| `Stop` / `SubagentStop` | `session.experimental.idle` | `session.execution.succeeded`, `session.idle` | `turn.complete` |
| `SubagentStart` | — | `session.created` (with `parentID`) | `agent.spawn` |
| `PreCompact` | — | `session.compaction.started` | `session.compact` |
| `SessionStart` | `session.context` | `session.created`, `session.execution.started` | `session.start`, `classic.SessionStart` |
| `SessionEnd` | — | `session.deleted`, `session.execution.interrupted` | `session.end` |
| `Status` | — | — | `ui.render` (or classically the status line usage model) |

Classic exit codes follow Claude Code: `0` parses JSON stdout (or keeps plain text), `2` blocks
with stderr as the reason, any other exit is a non-blocking error. `hookSpecificOutput`
(`permissionDecision`, `updatedInput`, `additionalContext`, `updatedMCPToolOutput`), top-level
`decision: "block"`, `continue`, `stopReason`, `suppressOutput` and `systemMessage` are normalized.

## Built-in OpenCode plugin (`@opencode/plugin-claude-runtime` default export)

`src/plugin.ts` exports the Effect plugin `opencode.claude-runtime` (wired into
`packages/core/src/plugin/internal.ts`'s `post` list and `packages/core/package.json`). On activation it:

1. Calls `loadClaudeRuntimeHost` for enabled installed plugins in `$CLAUDE_CONFIG_DIR` (or
   `~/.claude`), with `runClassicHooks: false` by default. Missing `~/.claude` yields an empty host
   and activation still succeeds.
2. Projects every markdown command from loaded plugins as `<plugin-slug>:<command>` into OpenCode's
   command registry (`ctx.command.transform` / `editor.add`; expansion uses `$ARGUMENTS`, `$1..$N`,
   `${CLAUDE_PLUGIN_ROOT}` and forwards to `ctx.session.prompt`).
3. Exposes function-hook mod commands (for example `keepwarm`, `cache-tax`, `agents-info`,
   `filetree`, `skin`) as OpenCode commands once the mod's `session.start` has run. Session start
   happens on `session.created`, or lazily on the first prompt/tool/permission/idle hook; newly
   registered mod commands are added and `ctx.command.reload()` refreshes the registry. Running a
   mod command dispatches `command.run` to the owning mod and posts its text output as a
   `resume: false` synthetic notice.
4. Bridges OpenCode hooks/events into the host:
   - `tool.execute.before` → `PreToolUse`: deny/block fails the call with `Tool.Error`; `updatedInput`
     replaces `event.input`; `ask` is logged and continued without a prompt.
   - `tool.execute.after` → `PostToolUse` / `PostToolUseFailure`: `updatedOutput` replaces result
     content, `additionalContext` is appended to result content or error message.
   - `session.prompt` → `UserPromptSubmit`: `additionalContext` is queued and injected as a system
     part by `session.hook("context")`.
   - `session.hook("experimental.idle")` → `Stop`: block/deny admits the reason as a synthetic
     continuation (capped by `maxStopContinuations`, default 3; `stop_hook_active` is set after the
     first continuation).
   - `permission.evaluate` → `PermissionRequest`: explicit allow/deny/ask overrides the effect.
   - Event stream: `session.created` → `SessionStart` (or `SubagentStart` when `parentID` is set),
     `session.compaction.started` → `PreCompact`, `session.execution.interrupted` / `session.deleted`
     → `SessionEnd`.
5. Swallows errors and timeouts from host calls, mod handlers and classic hooks: they are logged via
   `Effect.logWarning` and never fail plugin activation or the triggering operation.

Options (`ctx.options`) and environment variables:

| Option | Environment | Default |
| --- | --- | --- |
| `configDir` | `CLAUDE_CONFIG_DIR` | `~/.claude` |
| `projectDir` | — | `ctx.location.directory` |
| `runClassicHooks` | `OPENCODE_CLAUDE_RUN_HOOKS=1` | `false` (classic shell hooks disabled for safety) |
| `loadMods` | `OPENCODE_CLAUDE_DISABLE_MODS=1` | `true` |
| `includeDisabled` | `OPENCODE_CLAUDE_INCLUDE_DISABLED=1` | `false` |
| `maxStopContinuations` | — | `3` |

## Usage

### Library: load plugins, run hooks, bridge to OpenCode

```ts
import {
  createOpenCodeHookBridge,
  loadClaudeRuntimeHost,
} from "@opencode/plugin-claude-runtime"

const host = await loadClaudeRuntimeHost({
  configDir: path.join(os.homedir(), ".claude"), // installed plugins + user settings
  projectDir: "/path/to/project", // optional project .claude/settings*.json statusLine
  // runClassicHooks: true (default) executes classic command hooks through the shell
  // engineOptions: { manualTimers: true } for deterministic tests
})
const bridge = createOpenCodeHookBridge(host)

// Wire these into an OpenCode plugin:
//   ctx.tool.hook("execute.before", ...)  -> bridge.preToolUse(...)
//   ctx.tool.hook("execute.after", ...)   -> bridge.postToolUse(...)
//   ctx.session.hook("prompt", ...)       -> bridge.userPromptSubmit(...)
//   ctx.session.hook("experimental.idle") -> bridge.stop(...)
//   ctx.event.subscribe(...)              -> bridge.handleEvent(event)
const outcome = await bridge.preToolUse({ sessionID, tool: "Bash", id: "call_1", input: { command } })
if (outcome.effect === "deny" || outcome.effect === "block") throw new Error(outcome.reason ?? "blocked by Claude hook")
if (outcome.updatedInput !== undefined) event.input = outcome.updatedInput
```

`host.handleClaudeEvent(event, fields, context)` accepts any Claude hook event with fields and
returns `{ event, payload, classic, mods, outputs, outcome }`.

### Status line usage with `@opencode/panda-usage`

```ts
import {
  createClaudeStatusLineInput,
  normalizeStatusLineUsage,
  renderStatusLineUsage,
} from "@opencode/plugin-claude-runtime"

const usage = normalizeStatusLineUsage({
  limits, // GET /api/experimental/usage/limits payload ({ location, data } or bare UsageLimits.Info)
  session: sessionUsageInput, // { tokens, reportedCost?, costs?, contextTokens? }
  context: contextUsage, // SessionContextUsage.Info, optional
  contextLimit: 200_000, // token fallback gauge when context is absent
})
// usage.go.rolling / weekly / monthly, usage.go.summary, usage.budgets, usage.session, usage.context
// usage.goUrl -> https://opencode.ai/console/<workspace>/go, usage.dashboardUrl -> workspace overview

renderStatusLineUsage(usage)
// "Go 5h 42% · Go wk 85% · Go mo 100% limited · Budget $15/$20 75% · Budget $487.50/$500 97.5% · $0.687 · 70.3k tok · ctx 36% · https://opencode.ai/console/wrk_panda/go"

const stdin = createClaudeStatusLineInput(usage, { sessionID, cwd, model: { id, displayName } })
// Claude Code Status payload: hook_event_name, session_id, transcript_path, cwd, model,
// workspace, version, output_style, cost, context, exceeds_200k_tokens, plus `opencode` links.
```

`statusLine` sources resolve in increasing precedence: plugin manifest/settings → user
`~/.claude/settings.json` → project `.claude/settings.json` → `.claude/settings.local.json` →
`extraSettingsFiles`. The last source wins (`resolveClaudeStatusLine`).

## Function-hook mods (`hooks.json` `{ "modules": [...] }`)

`loadClaudeFunctionMod` installs `Bun.plugin` resolvers for `claude-code`, `react` and
`react/jsx-runtime`/`react/jsx-dev-runtime`, sets global `h` / `Fragment` / `React`, imports the
module (TypeScript/TSX is transpiled by Bun), calls `register(on, options)` with manifest
`userConfig` defaults, and records every `on(event, matcher?, handler)` registration.

Handlers receive `($, event, next)`:
- plain async handlers: `await next(e)` calls the next matching mod or the host fallback;
- async generator handlers: `const result = yield* next(e)` is supported (used by `turn.step`);
- errors are caught and recorded on `runtime.errors` (or `engine.logs`) instead of reaching the host.

Facade API: `atom(meta, initial)`, `memberOf(atom, extra)`, `read($, atom | meta)`,
`update($, atom | meta, updater)` share one state map per engine with `$.state.get/set`.
`$.clock` (`now`, `every`, `after`, `sleep`, manual `advance`), `$.store`, `$.env`, `$.config`,
`$.settings`, `$.session`, `$.ui` (`resolve`, `log`, `status`, `invalidate`, `toast`, `copy`,
`open`, `close`, `panes`, ...), `$.tool.register/list`, `$.command.register/list/run` and
`$.fs` are functional. Unknown surfaces return a logging proxy stub (`{ value: undefined }`).

### Real installed mods on this machine

Tested by `test/real-mods.test.ts` against `~/.claude/plugins/cache/*/*/*` (read-only; classic
command hooks are not executed):

| Plugin | Kind | Status | Runnable through the facade |
| --- | --- | --- | --- |
| `savvy-progress@claude-kit` 1.2.1 | function-hooks | loaded + registered (10 handlers, 2 UI expectations) | `session.start`, `command.run agents-info`, `tool.call` (`mcp__savvy-progress__progress` / `step`, `Agent`, `agent.spawn`), `turn.step` generator, `turn.complete`, `ui.render` AbovePrompt + Pane (terminal + desktop). |
| `cache-tax@claude-code-mods` 2.3.1 | function-hooks | loaded + registered (11 handlers, 1 UI expectation) | `session.start`, `classic.SessionStart`, `/keepwarm`, `/cache-tax`, `prompt.submit` guard, `turn.step`, `turn.complete`, `session.compact`, AbovePrompt band. Ping timer logs `model.fork` (returns `null`), so no real API ping is sent. |
| `filetree@claude-code-filetree` 0.5.1 | function-hooks | loaded + registered (13 handlers, 4 UI expectations) | `session.start`, `/filetree`, Pane render; `fs` reads the real filesystem, `process.run` is a safe stub (exit 127), so git/find/ffmpeg side effects are skipped. |
| `skins@hellosverre-mods` 0.5.15 | function-hooks | loaded + registered (26 handlers, 15 UI expectations) | `session.start`, `/skin list`, `ui.render` hooks; `process.run` and `http.fetch` are stubs, so no network/theme probing or real rendering. |
| `i-have-adhd@i-have-adhd` 0.4.1 | classic hooks | loaded (1 classic `SessionStart` command, matcher `startup\|resume\|clear\|compact`) | Parsed and mapped; command runs only when `host.handleClaudeEvent` is called with `runClassicHooks` enabled. |

Exact counts are asserted in `test/real-mods.test.ts`; mods without a manifest name fall back to
the installed record name.

## Limitations

- Only the Bun runtime can load function-hook modules (`Bun.plugin`); elsewhere they report status
  `unsupported-runtime` while classic hooks/commands/statusLine still work. The `claude-code` /
  `react` / `react/jsx-runtime` aliases only apply to imports whose importer is inside a Claude
  plugin directory, so other host imports of React are unaffected.
- OpenCode's `session.prompt` hook has no cancellation channel. A `UserPromptSubmit` block/drop is
  logged, shown as a synthetic notice (`Claude hook blocked this prompt: ...`), and the prompt still
  proceeds. PreToolUse `permissionDecision: "ask"` is logged and treated as continue.
- Mod-registered commands appear after a session initializes that mod (first `session.created` or
  hook); they are not listed before any session exists. Mod-registered tools are captured in the
  facade engine but are not yet projected as OpenCode tools.
- Mod facade session state only tracks `id` and `cwd` per event; context tokens/model reported by
  `$.session.usage()`/`$.session.model()` stay at engine defaults unless a mod sets them via other
  facade state.
- Built-in plugin function-hook mods run with real timers and can start their own background polls
  (for example filetree/skins). Set `OPENCODE_CLAUDE_DISABLE_MODS=1` to load only markdown commands
  and classic hooks.
- The facade is not a full Claude Code UI engine: `ui.render` handlers execute and return facade
  element trees (or engine placeholders), but there is no native rendering, terminal image/SVG
  rasterization, or interaction loop (`ui.focus`/`scroll`/`message` only log calls).
- `model.fork` returns `null`, `process.run` exits 127 with an explanatory stderr, `http.fetch`
  rejects, and unknown engine surfaces return logging proxy stubs instead of throwing.
- Function-hook mods see `tool.call` around tool execution (mapped from `PreToolUse`); `PostToolUse`
  is not re-dispatched to mods because they wrap the call in `tool.call` already.
- `statusLine` commands are not spawned automatically by the host; use `runStatusLineCommand` with
  the payload from `createClaudeStatusLineInput`, or render through `renderStatusLineUsage`.
- Classic hook commands use the user's shell (`spawn(..., { shell: true })`); only enable
  `runClassicHooks` for plugins you trust.

## Tests

```sh
cd packages/plugin-claude-runtime
bun test
bun run typecheck
```

78 tests across 10 files cover event mapping, payload/output normalization, hooks.json parsing,
matchers, command-hook runner, command frontmatter/expansion, statusLine config/output parsing and
runner, panda-usage-backed usage normalization/rendering, plugin/installed discovery, facade
engine, module loading/dispatch, host merging, the OpenCode bridge, the built-in Effect plugin
hooked through a fake OpenCode context (commands, tool/prompt/stop/permission hooks, event stream,
classic-hook flag, error logging), and the real installed mods. Two core smoke tests in
`packages/core/test/plugin/claude-runtime.test.ts` boot an `Instance` and prove the builtin loads,
activates, registers projected Claude commands, and tolerates a missing `~/.claude`.
