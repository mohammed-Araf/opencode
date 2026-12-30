# @opencode/plugin-adhd

OpenCode V2 server plugin port of [`i-have-adhd`](https://github.com/ayghri/i-have-adhd) 0.4.1 (MIT, © 2026 Ayoub Ghriss).
It shapes assistant output for an ADHD reader: lead with the next action, number multi-step work, end with one
concrete next step, suppress tangents, restate state every turn, give specific time estimates, make wins visible,
use a matter-of-fact tone for errors, cap lists at 5 items, and skip preamble, recap and closing pleasantries.

The full ruleset is the packaged copy of the upstream canonical skill at [`skill/SKILL.md`](./skill/SKILL.md)
(verbatim from the installed mod; its MIT license ships as [`LICENSE.i-have-adhd`](./LICENSE.i-have-adhd)).

## Enable the plugin

The package is standalone and is not wired into core. Add it to your OpenCode config (`~/.config/opencode/opencode.json`
or a project `opencode.json`):

```json
{
  "plugins": [{ "package": "/absolute/path/to/packages/plugin-adhd" }]
}
```

`plugins` entries take `{ "package": "...", "options": { ... } }`. Symlinking the package directory into
`~/.config/opencode/plugins/` also works. The package exports `src/index.ts` directly, so there is no build step.

## Turn it on and off

**Default: OFF.** This matches the mod's opt-in always-on flag. The flag is separate from the Claude flag: the Claude
hook reads `~/.claude/.i-have-adhd-always`, this plugin reads OpenCode's config directory.

- **Always-on flag file:** `$OPENCODE_CONFIG_DIR/.i-have-adhd-always`, else
  `${XDG_CONFIG_HOME:-~/.config}/opencode/.i-have-adhd-always`.

  ```sh
  mkdir -p ~/.config/opencode && touch ~/.config/opencode/.i-have-adhd-always
  ```

  The flag is checked on every request, so creating or deleting it takes effect on the next message.

- **Plugin options** (override the flag):

  | Option              | Meaning                                                                                         |
  | ------------------- | ----------------------------------------------------------------------------------------------- |
  | `alwaysOn: true`    | Force always-on even without the flag file.                                                     |
  | `alwaysOn: false`   | Never inject always-on, even when the flag file exists. Per-session `/i-have-adhd` still works. |
  | `flagPath: "/path"` | Use a different opt-in flag file.                                                               |

- **Per-session slash command** (`/i-have-adhd`):

  | Invocation                          | Effect                                                                                 |
  | ----------------------------------- | -------------------------------------------------------------------------------------- |
  | `/i-have-adhd` or `/i-have-adhd on` | Turn the ruleset on for the current session.                                           |
  | `/i-have-adhd off`                  | Turn it off for this session, even under the always-on flag.                           |
  | `/i-have-adhd toggle`               | Flip the session between on and off.                                                   |
  | `/i-have-adhd status`               | Show the current mode (`off`, on for this session, or always-on with the flag/option). |
  | `/i-have-adhd <text>`               | Turn the mode on for this session and send `<text>` as your prompt.                    |

  Toggle/status invocations leave a short transcript notice and do not spend a model turn.

- **Say `stop adhd mode` or `normal mode`** (exact phrase, optional trailing punctuation, case-insensitive). The plugin
  remembers the off choice for that session, including sessions that were on through the always-on flag. Other prompts
  containing those words are left alone.

## How it works

- **Always-on injection** uses `ctx.session.hook("context", ...)`: when the flag/option is active and the session has no
  explicit entry, one text system part is appended with the `ADHD MODE ACTIVE (always-on). ...` header and the stripped
  ruleset. Other requests (compaction, title, generate) are not hooked.
- **Session state** is a session instruction entry (`ctx.session.instructions.entry`, key `i-have-adhd`). On stores the
  header + ruleset, so it survives restarts and compaction. Off under always-on stores an explicit OFF marker so the
  context hook stops injecting for that session; otherwise the entry is removed and OpenCode tells the model the context
  no longer applies.
- **Stop phrases** are handled in `ctx.session.hook("prompt", ...)` before admission.
- **No tool changes.** The plugin never edits tools, messages or request options, and failures in its hooks are logged
  and swallowed so requests and prompts are never blocked.

## Differences from upstream 0.4.1

- Uses OpenCode's config directory for the flag instead of `~/.claude`.
- The session toggle is real plugin state (instruction entry) rather than only instructions the model is asked to obey;
  `stop adhd mode` / `normal mode` are detected by the plugin.
- The ruleset is not registered as a separately invokable skill; `/i-have-adhd` drives it.
- Leading blank lines after frontmatter are trimmed when stripping the skill body.

## Layout

| File                  | Purpose                                                                    |
| --------------------- | -------------------------------------------------------------------------- |
| `src/index.ts`        | Effect plugin definition: context/prompt hooks and `/i-have-adhd`.         |
| `src/adhd.ts`         | Pure option, flag, mode, stop-phrase and command parsing helpers.          |
| `src/ruleset.ts`      | Packaged skill loading, frontmatter stripping and injection text builders. |
| `skill/SKILL.md`      | Canonical ruleset copied from i-have-adhd 0.4.1.                           |
| `test/adhd.test.ts`   | Unit tests for ruleset, flag, mode and parsing helpers.                    |
| `test/plugin.test.ts` | Hook/command tests against an in-memory plugin context.                    |

## Verification

```sh
cd packages/plugin-adhd
bun test
bun run typecheck
```
