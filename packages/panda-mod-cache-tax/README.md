# Panda mod: Cache Tax

A port of the Cache Tax mod (reference: `claude-code-mods/cache-tax` 2.3.1) to OpenCode:
prompt-cache warmth and expiry countdown, token/cost accounting from real usage events,
once-per-episode warnings when the cache is about to expire or a cold send is paying extra,
and a keepwarm window that pings through OpenCode's real session generate endpoint.

The pure TypeScript model lives in `src/` with no runtime dependencies; the built-in desktop
plugin in `packages/desktop/plugins/cache-tax/` is a thin host around the same model.

## Real data vs. estimated model

OpenCode exposes no client API for a provider's prompt-cache TTL or whether a server-side
cache entry is actually still alive. The model is therefore explicit about what it knows:

| Figure | Source |
| --- | --- |
| Step token counts and step cost | Real `session.step.ended` / `session.step.failed` events (`tokens`, `cost`). |
| Session cost and cumulative tokens | Real `session.usage.updated` events and `Session.cost` / `Session.usage`; shown separately as "OpenCode session totals". |
| Warmth clock start | Real request time: the event timestamp, or `Session.usageCreated` when a session is first opened. |
| Keep-alive receipt | Real reply from `POST /api/session/:id/generate` (transient, does not mutate history, its tokens and cost count toward the session totals). |
| **Warmth, expiry countdown, TTL** | **Estimated**: every usage refreshes an assumed cache lifetime `ttlMs` (default **5 minutes**, OpenCode's fallback for explicit prompt caches in `packages/core/src/plugin/warming.ts`). Change it with `/cache-tax ttl 1h` or the plugin option `{ "ttl": "1h" }`. |
| **Cold rewrite / warm turn / ping cost** | **Estimated** at list prices ported from Cache Tax 2.3.1 (October 2026). Unknown models show `n/a`; the real reported cost is always kept alongside. |

A warm ping proves the cache was warm at that moment (`cache read > 0` and `cache write < 10%`
of the read); a ping that reads nothing or writes at least a tenth of what it read stops
keepwarm and marks the cache cold. Prefix changes, edits or provider behaviour can still
invalidate a cache before its TTL; only the next request or ping can prove it.

OpenCode also has its own server-side warming plugin (`warming` in config, implemented in
`packages/core/src/plugin/warming.ts`). This mod is independent of it and does not toggle it:
its keepwarm window lives in the plugin and sends keep-alive prompts via `session.generate`.

## Estimation model

- **TTL**: default 5m, must be longer than 1m. The expiring state starts `min(60s, ttl / 5)`
  before expiry.
- **Default ping period**: `floor(ttl * 5/6)`, at least 1m and shorter than the TTL — 50m for
  a 1h cache (as in the reference mod) and 4m10s for the 5m default. Any period from 1m up to
  just under the TTL is accepted (`/keepwarm 6h every 2m`).
- **Keepwarm window**: 6h by default; `/keepwarm 90m` sets a custom window; `always` makes
  every usage event (each turn that reaches the cache) leave at least 6h of window at the
  default period, bringing back a stopped window, stretching a shorter one, keeping a longer
  one the user set, and resetting a testing period.
- **Auto keepwarm**: a detected cold write arms 3h (6h with `always`) at the current period if
  the window is not already longer. A cold write is a step after the clock went cold with
  `cacheWrite > 0`, or a full rewrite (`cacheWrite >= 50%` of the previous context above
  20k tokens). In the desktop plugin, auto-arming is skipped (and the receipt only suggests
  keepwarm) when the server is not live/writable or the session has no context.
- **Ping safety**: one ping at a time, never when the session is busy (held until idle), never
  before the first turn, after compaction, or once the cache is cold/expired. Warm pings reset
  the clock; cold reads/writes and request errors stop keepwarm with the reason. Results that
  arrive after `/keepwarm off`, compaction or a new window are ignored.
- **Warnings**: the expiring warning fires once per warm episode; the cold-send warning fires
  once per cold episode for contexts of at least 50,000 tokens. Both reset on the next usage
  event, compaction or clear.
- **Accounting**: observed steps (token sums, estimated cost, reported cost, unpriced steps),
  paid cold writes, ping receipts and counts, plus the authoritative OpenCode session totals.
- **Compaction / subagents**: `session.compaction.ended` resets the estimate to unknown and
  clears context; the first step after it is not scored as a cold write. Subagent sessions
  (`parentId`) are ignored.

## Pure module API

```ts
import { CacheTaxTracker, CacheTaxTimer, parseDuration, fmtDuration, fmtShort, fmtUsd, fmtTok } from "@opencode/panda-mod-cache-tax"

const tracker = new CacheTaxTracker({ ttlMs: 5 * 60_000 }) // or 60 * 60_000 for a 1h cache
const result = tracker.recordUsage(now, {
  model: "claude-fable-5-1",
  input: 2, output: 10, reasoning: 0,
  cacheRead: 200_000, cacheWrite: 500, // or cache: { read, write }
  costUsd: 0.05,                        // real reported cost, optional
})
// result: { miss?, autoArmed, warmth }

tracker.warmth(now)        // "unknown" | "warm" | "expiring" | "cold"
tracker.remainingMs(now)   // estimated ms until expiry
tracker.beforeSend(now)    // cold-send warning at most once per cold episode, or null
tracker.tick(now)          // TrackerEvent[]: expiring | cold | ping-due | keepwarm-expired
tracker.nextWakeAt(now)    // next scheduled wake strictly after now, or null
tracker.arm(now, { windowMs, everyMs })
tracker.beginPing(now)     // PingToken | null
tracker.recordPingResult(now, token, { ok: true, usage })
tracker.noteCompaction()
tracker.statusCard(now)    // plain-text English card
tracker.snapshot(now)      // structured state for localized hosts
```

`CacheTaxTimer` drives `tick`/`nextWakeAt` with an injectable `TimerApi` (`now`, `setTimeout`,
`clearTimeout`) for deterministic tests; the desktop plugin uses the same loop with
`task.delay` in seconds.

## Desktop plugin

`packages/desktop/plugins/cache-tax/` adds:

- A composer pill above the session composer: `warm · 4m` (success), `expiring · 1m`
  (warning), `cold · $4.01` (danger), or `cache ?` (unknown/waiting). Hidden for an empty new
  session with no usage and no keepwarm.
- A popover card with state, model, context, cold rewrite/warm turn estimates, keepwarm state,
  next ping, last ping receipt, break-even, real OpenCode session totals, observed steps, cold
  writes paid, the estimation disclaimer, and actions: Keep warm 1h, Keep warm 6h, Ping now,
  Always keep warm, Stop keepwarm, Copy report.
- Commands (also slash commands):
  - `/cache-tax` — show the card; `/cache-tax ttl 5m|1h` — set the assumed TTL;
    `/cache-tax warn on|off` — toggle toasts; `/cache-tax copy` — copy the report.
  - `/keepwarm` — arm 6h; `/keepwarm 90m`; `/keepwarm 6h every 2m`;
    `/keepwarm always`; `/keepwarm off`; `/keepwarm status`; `/keepwarm ping`.
- Toasts: expiring soon (with Keep warm 1h action), cold send, cold write paid, keepwarm
  on/off/stopped, ping receipt, TTL/warning confirmations.

### Plugin limitations

- **Warn, not refuse**: the desktop plugin API has no pre-send hook; `Composer.Submitted` is
  non-blocking, so a cold-send warning is a toast shown as the prompt is submitted (the pure
  model's `beforeSend` is warn-once and could be used by a host that can block a send, as the
  reference mod does).
- **TTL is not read from the model catalog**: the desktop `Models.Get` info has no `cache.ttl`,
  so users with 1h caches must set `/cache-tax ttl 1h` (or plugin option `ttl`). A wrong TTL
  makes warmth estimates wrong.
- **Keepwarm feasibility**: requires a live, writable server (`server-write` capability) and a
  session with context; `POST /api/session/:id/generate` must exist on the server. If a ping is
  not possible, the plugin stops keepwarm with the localized reason instead of pinging.
- **Persistence**: TTL, warnings and `always` are stored globally (`ttlMs`, `warn`, `always`);
  a session's keepwarm window and receipts are in memory for the window's lifetime and reset on
  plugin reload or app restart.
- **List prices** are the reference mod's October 2026 table; actual billing can differ.
  Unknown/local models show `n/a` for estimates while real reported cost still appears.
- **i18n**: `locales/en.json` only. The plugin i18n guardrail passes; the generated prebaked
  plugin records (`apps/desktop/src/plugin_host/runtime/prebaked_en.json` and
  `apps/desktop/assets/web-plugin-records-en.json`) are existing files outside this mod and
  must be regenerated by the integrator when embedding the new built-in plugin.

## Files

| File | Purpose |
| --- | --- |
| `src/format.ts` | Duration parsing/formatting, compact countdowns, money and token formatting. |
| `src/pricing.ts` | List-price table, cold/warm/ping estimates, break-even. |
| `src/tracker.ts` | Warmth state machine, accounting, warnings, keepwarm window, ping results, card. |
| `src/timer.ts` | Injectable timer driver for `tick`/`nextWakeAt`. |
| `src/index.ts` | Re-exports. |
| `packages/desktop/plugins/cache-tax/engine.js` | CommonJS mirror of the pure model (built-in plugins can only require files in their own folder). |
| `packages/desktop/plugins/cache-tax/controller.js` | Per-session trackers, event wiring, timers, warnings, keepwarm via `/generate`, commands, menu/pill state. |
| `packages/desktop/plugins/cache-tax/menu.js` | Popover UI. |
| `packages/desktop/plugins/cache-tax/init.js` | Plugin setup: services, pill, commands, options. |
| `packages/desktop/plugins/cache-tax/plugin.toml`, `icons/cache-tax.svg`, `locales/en.json` | Manifest, icon, English catalog. |

## Tests

```sh
cd packages/panda-mod-cache-tax
bun test          # 95 tests: pricing/format, tracker, timers, plugin engine parity, plugin controller, plugin setup/menu
bun run typecheck # tsc --noEmit
```

The tests cover timers, warmth transitions, cold-write scoring, auto-keepwarm, ping safety,
stale results, `always`, commands, warnings once per episode, plugin controller behavior with
fake host services, plugin setup/menu rendering with mocked host modules, i18n key/placeholder
coverage, and parity between the TypeScript model and the desktop plugin's CommonJS engine.
