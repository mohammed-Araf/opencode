# Panda fork status

Repo: `/Users/araf/Documents/Projects/OpenCode` (branch `panda-core`, pushed to `mohammed-Araf/opencode`)

## Built & verified

### Core / server
- Built-in `off` reasoning variant for `opencode-go/deepseek-v4.1-flash`.
- No project restored (scratch sessions, `no_project` flag, picker row, home default).
- Built-in server plugins: `opencode.panda` (`panda.rpc` tool, helper never auto-started), `opencode.panda-peer` (OpenCode↔OpenCode pairing, signed `/api/panda-peer/v1` wire routes, file transfer), `opencode.adhd` (i-have-adhd port, off by default), `opencode.claude-runtime` (loads installed Claude Code plugins/mods, bridges hooks/commands).
- Claude compatibility backend + CLI: `opencode claude-plugin list/install/uninstall` (marketplaces + plugin manifests).
- Panda usage helpers (`packages/panda-usage`) + OpenCode Go/Console dashboard links.

### Desktop app
- Browser: agent tab auto-focus + visible Figma-style agent cursor overlay (pointer glide, labels, click ripples, focus rings, typing preview) across legacy `browser_*` tools and RPC actions.
- Files: auto-follow opens/highlights files in the right panel/file tree.
- Panda:
  - Sidebar toggle + `Ctrl+Alt+P`, grey off / colored on, OFF by default, manual only.
  - Overlay helper (`packages/panda-helper/.build/panda-helper`) with drawing primitives, stickers, bubbles, timers/alarms, sounds, expanded animation catalog, attention/wake-word state machine (off by default, push-to-talk, stop phrases).
  - Auto-reactions to live session/tool activity while on (throttled thinking/working/found/error/celebrate/sleepy).
  - Helper binary bundled into packaged apps (`Contents/Resources/panda-helper`) and discovered at runtime.
- New built-in desktop plugins:
  - `store`: Store settings page, `/store`, sidebar button; Claude installed/local plugins + install/uninstall via CLI; community catalog (mods.aidojo.si, 10,410 mods); OpenCode plugins.
  - `usage`: explicit OpenCode Go dashboard and Usage dashboard buttons + URL fallbacks.
  - `savvy-progress`: live progress bar above composer, Agents panel, `/agents-info`, `savvy-progress_progress` / `savvy-progress_step` tools.
  - `cache-tax`: cache warmth/countdown pill, cold-send cost warning, `/keepwarm`, `/cache-tax`, keep-warm pings.
- Prebaked plugin records regenerated (`tables-check` ok: 22/22 native, 14/14 web).
- Phone pairing untouched; regression tests added.

### Packages added
- `packages/panda-core` (attention, reactions, helper client, interaction)
- `packages/panda-helper` (Swift overlay/voice helper)
- `packages/plugin-panda` (`panda.rpc` built-in)
- `packages/plugin-panda-peer` (paired peers)
- `packages/plugin-adhd` (i-have-adhd port)
- `packages/plugin-claude-runtime` (Claude runtime compatibility + built-in plugin)
- `packages/panda-usage` (usage normalization/dashboard helpers)
- `packages/panda-mod-cache-tax` (cache-tax pure model + desktop plugin tests)
- `packages/panda-store-catalog` (community catalog backend: ranged fetch/cache/search/install plans)
- `packages/claude-compat` (marketplace discovery + install/uninstall)

## Verification run
- `panda-core`: 61 tests
- `plugin-panda`: 4 tests; `plugin-panda-peer`: 20; `plugin-adhd`: 32; `plugin-claude-runtime`: 78; `panda-mod-cache-tax`: 95; `panda-store-catalog`: 70; `panda-usage`: 27; `claude-compat`: 14.
- Desktop plugin tests: pairing 40, usage 12, savvy-progress 25, store 24, panda 17, helper verify 15/15.
- Server: pairing 4, panda-peer integration 1; core plugin smoke tests 5; core typecheck clean.
- Desktop guardrails: 14/14 pass.
- Rust: browser agent-cursor tests 3/3; `cargo check -p opencode-feature-browser -p opencode-desktop --tests` pass; full `release-thin` app build with embedded plugins succeeds.
- Built CLI: `packages/cli/dist/cli-darwin-arm64/bin/opencode` (`opencode v2.7.0-panda.2`); temp-home server smoke verified `/api/info` and `/api/experimental/flag` (`no_project:true`, full_codemode/mcp_apps/sidebar_multi_select/side_threads true).

## Rebuild / run
- CLI: `cd packages/cli && OPENCODE_VERSION=2.7.0-panda.2 OPENCODE_CHANNEL=dev bun run build --single --skip-web-ui`
- Desktop app: `OPENCODE_RUNE_VERSION=2.7.0-panda.2 OPENCODE_RUNE_BUILD_CHANNEL=stable OPENCODE_RUNE_PROFILE=release-thin OPENCODE_RUNE_TARGET=aarch64-apple-darwin OPENCODE_RUNE_BUNDLE_CLI=0 OPENCODE_RUNE_PGO_USE=0 OPENCODE_RUNE_KEEP_SYMBOLS=1 OPENCODE_RUNE_LAYERS=0 bash packages/desktop/apps/desktop/scripts/build-app.sh <OUT>`, then place the built CLI at `OpenCode.app/Contents/Resources/opencode-cli`, write `2.7.0-panda.2` to `opencode-cli.version`, and ad-hoc sign the bundle (`codesign --force --deep --sign -`).
- Dev server from source: `bun run --cwd packages/cli src/index.ts serve --service --port 49374`; verify `curl -s http://127.0.0.1:49374/api/experimental/flag` shows `no_project:true`.
- Panda helper: `packages/panda-helper/.build/panda-helper` (started only when Panda toggle enabled; port 43123).
- Claude runtime safe defaults: `OPENCODE_CLAUDE_RUN_HOOKS=1` enables classic shell hooks; `OPENCODE_CLAUDE_DISABLE_MODS=1` disables function-hook mods.

## Known limitations
- Claude function-hook mods load and register commands, but their terminal `ui.render` output is not natively rendered in the desktop UI (native ports exist for Savvy Progress, Cache Tax, and partial filetree via auto-follow).
- Cache-tax TTL is estimated (default 5m; set via `/cache-tax ttl 1h`) and cold-send warning is a toast at submit, not a hard block.
- Panda auto-reactions are soft state feedback (no draw/sound) and use fixed cooldowns.
- Savvy-progress does not rewrite worker briefs; workers only report steps if they call `savvy-progress_step`.
