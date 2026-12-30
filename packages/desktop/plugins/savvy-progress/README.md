# Savvy Progress

A built-in OpenCode desktop plugin ported from the Savvy Progress Claude Code mod: a live
progress bar in the composer's `composer.before` slot and an **Agents** side panel of running,
finished and planned subagents and tasks, with step progress, context fill, tokens, cost and
time when available.

It is deliberately unobtrusive by default: the bar only draws while there is live activity for
the routed session and the panel never opens by itself. The whole plugin can still be switched
off in Settings › Plugins, and its two rows there toggle the bar and auto-open separately.

## What drives it

Everything shown is real data from the session, not a simulation:

- **Subagents** are the routed session's child sessions (`Sessions`), with their agent, variant
  (effort), model, provider, title, busy/error state, token usage and cost. Running and finished
  sections are always populated from these.
- **Run timing** comes from `session.execution.started/succeeded/failed/interrupted` server
  events, falling back to session `created`/`updated` timestamps when events were missed.
- **Cumulative tokens and cost** come from `session.usage.updated` events (cost and token totals
  as the server reports them). When no usage event was observed yet, the row shows the last
  step's token count from `Session.usage` and the session's `cost`.
- **Context fill** is the last step's tokens over the model's `contextLimit` from `Models`.
- **Live todo progress** comes from the main agent's `todowrite` tool input
  (`session.tool.called`); while the session is busy the bar shows `Tasks done/total` and the
  panel lists the tasks (pending, in progress, completed, cancelled).
- **Reported flow and worker steps** come from two optional MCP tools, the same contract as the
  original mod (see below). They are additive: the bar works without them from subagents/todos.

### Bar priority

1. A flow reported with `savvy-progress_progress` (with its title, phase, accepted/planned
   count and planned tasks; dismissible).
2. Otherwise, while any subagent of the session is running (`Agents done/total`).
3. Otherwise, while the session is busy and its todo list has open items (`Tasks done/total`).
4. Otherwise nothing is drawn.

## Optional reporting tools

The tools are registered on the app's client MCP server (`rune`) under these names:

- **`savvy-progress_progress`** — main session only. Fields: `title`, `total`, `done`, `phase`
  (`plan` | `design` | `delegate` | `review` | `close`), `finished`, and `tasks`
  (`[{ title, tier, after }]`, matching descriptions to subagent titles). A call from a subagent
  is ignored. Out-of-schema input is clamped (200 tasks, 20 dependencies, 120-char titles,
  known phases/tiers only).
- **`savvy-progress_step`** — subagents only. Fields: `done`, `total`, `note`; reports progress
  on the calling child session's own row. A call from a main session is ignored.

## Commands and entries

- `/agents-info` (with optional arguments) toggles the Agents panel for the routed session;
  `/agents-info open` opens it, `/agents-info close` closes it. The palette command
  `savvy-progress.agents-info` does the same.
- The bar's crew button (`×N`) toggles the panel; its `×` dismisses a reported flow.
- The sidebar footer task button toggles the panel and shows the crew count and a running dot.
- The panel is also a normal side-panel launcher (the `+` menu / New tab view) and has a narrow
  window menu entry.

## Settings

Stored in the plugin's persistent `prefs` store and seeded from plugin options (`showBar`,
`autoOpen`) on first run:

- **Progress bar above the composer** — default on (only visible with live activity).
- **Open the agents panel automatically** — default off. When on, the panel opens once when a
  subagent starts in the routed session or a plan with tasks is reported for it.

## Limitations

The OpenCode plugin API does not expose every hook the Claude Code mod used, so some pieces are
best-effort:

- There is no `agent.spawn` prompt hook, so worker briefs are not rewritten to ask for
  `savvy-progress_step`; workers report steps only when they choose to call the tool. Rows
  without step reports fall back to the grey context-fill bar.
- Planned tasks come from either the reported flow's `tasks` or the main agent's `todowrite`
  list; OpenCode has no separate plan store.
- Cost is the server's reported USD total for the child sessions (no separate built-in price
  table), and token totals are cumulative only after `session.usage.updated` events are seen;
  otherwise they are the last step's token count.
- `progress`/`step` calls from a window land in one window's plugin half; the reported flow,
  steps, todos, runs and usage are kept in a process-wide in-memory `Store` so every window sees
  them, and they reset on app restart (preferences persist).
- No network access and no privileged capabilities are requested.

## Files and checks

- `plugin.toml`, `init.js`, `derive.js` (pure helpers), `locales/en.json`
- `tests/derive.test.mjs`, `tests/window.test.mjs`, `tests/harness.mjs`, `tests/helpers.mjs`
- Run the tests with `node --test packages/desktop/plugins/savvy-progress/tests/*.test.mjs` from
  the repository root.
