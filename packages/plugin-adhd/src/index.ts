import type { CommandInvocation } from "@opencode/plugin/effect/command"
import { define, type Context } from "@opencode/plugin/effect/plugin"
import type { SessionContext, SessionHooks } from "@opencode/plugin/effect/session"
import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import {
  alwaysOnState,
  describeMode,
  injectionText,
  isStopPhrase,
  parseCommand,
  parseOptions,
  resolveMode,
  sessionValue,
  type AdhdOptions,
  type AlwaysOnState,
} from "./adhd.js"
import { COMMAND_NAME, ENTRY_KEY, OFF_VALUE, PLUGIN_ID, loadRuleset } from "./ruleset.js"

function entryOf(ctx: Context, sessionID: Session.ID) {
  return ctx.session.instructions.entry
    .list({ sessionID })
    .pipe(Effect.map((entries) => entries.find((entry) => entry.key === ENTRY_KEY)?.value as unknown))
}

function enable(ctx: Context, sessionID: Session.ID, ruleset: string) {
  return ctx.session.instructions.entry
    .put({ sessionID, key: ENTRY_KEY, value: sessionValue(ruleset) })
    .pipe(Effect.asVoid)
}

/**
 * Turn the mode off for one session. Under an always-on flag/option an explicit OFF entry is stored so the
 * context hook stops injecting for this session; otherwise the entry is removed and the model is told it no
 * longer applies.
 */
function disable(ctx: Context, sessionID: Session.ID, state: AlwaysOnState) {
  return (
    state.active
      ? ctx.session.instructions.entry.put({ sessionID, key: ENTRY_KEY, value: OFF_VALUE })
      : ctx.session.instructions.entry.remove({ sessionID, key: ENTRY_KEY })
  ).pipe(Effect.asVoid)
}

/** Show a short transcript notice without starting a model turn. */
function notice(ctx: Context, sessionID: Session.ID, text: string) {
  return ctx.session
    .synthetic({ sessionID, text, description: text, resume: false, metadata: { source: "adhd" } })
    .pipe(Effect.ignore)
}

function runCommand(
  ctx: Context,
  options: AdhdOptions,
  ruleset: string | undefined,
  input: CommandInvocation,
): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    if (ruleset === undefined) {
      return yield* Effect.fail(
        new Error("i-have-adhd: packaged skill/SKILL.md is missing or empty; reinstall @opencode/plugin-adhd."),
      )
    }
    const action = parseCommand(input.prompt.text)
    const state = alwaysOnState(options)
    const sessionID = input.sessionID

    if (action.kind === "status") {
      const entry = yield* entryOf(ctx, sessionID)
      yield* notice(ctx, sessionID, describeMode(resolveMode(entry, state.active), state))
      return
    }
    if (action.kind === "on") {
      yield* enable(ctx, sessionID, ruleset)
      yield* notice(ctx, sessionID, "ADHD mode is on for this session.")
      return
    }
    if (action.kind === "off") {
      yield* disable(ctx, sessionID, state)
      yield* notice(ctx, sessionID, "ADHD mode is off for this session.")
      return
    }
    if (action.kind === "toggle") {
      const entry = yield* entryOf(ctx, sessionID)
      if (resolveMode(entry, state.active) === "off") {
        yield* enable(ctx, sessionID, ruleset)
        yield* notice(ctx, sessionID, "ADHD mode is on for this session.")
      } else {
        yield* disable(ctx, sessionID, state)
        yield* notice(ctx, sessionID, "ADHD mode is off for this session.")
      }
      return
    }

    // Free text after /i-have-adhd turns the mode on and is sent as the user's prompt.
    yield* enable(ctx, sessionID, ruleset)
    yield* ctx.session.prompt({ ...input.prompt, sessionID, text: action.text, delivery: input.delivery })
  })
}

/** "stop adhd mode" / "normal mode" in a user prompt turns the mode off for that session. */
function onPrompt(ctx: Context, options: AdhdOptions, event: SessionHooks["prompt"]): Effect.Effect<void> {
  if (!isStopPhrase(event.prompt.text)) return Effect.void
  return Effect.gen(function* () {
    const state = alwaysOnState(options)
    const entry = yield* entryOf(ctx, event.sessionID)
    if (resolveMode(entry, state.active) === "off") return
    yield* disable(ctx, event.sessionID, state)
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("i-have-adhd: failed to turn off for session", { sessionID: event.sessionID, cause }),
    ),
  )
}

/**
 * Always-on mode is injected as a system part on each primary request. When the session instruction entry
 * already carries the ruleset (session toggle on) or the OFF value, nothing is appended: never inject twice
 * and never fight an explicit per-session choice. Tools and messages are left untouched.
 */
function onContext(ctx: Context, options: AdhdOptions, ruleset: string, event: SessionContext): Effect.Effect<void> {
  return Effect.gen(function* () {
    const state = alwaysOnState(options)
    if (!state.active) return
    const entry = yield* entryOf(ctx, event.sessionID)
    if (resolveMode(entry, true) !== "always-on") return
    event.system.push({ type: "text", text: injectionText(state, ruleset) })
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("i-have-adhd: failed to inject the ruleset", { sessionID: event.sessionID, cause }),
    ),
  )
}

export const plugin = define({
  id: PLUGIN_ID,
  effect: Effect.fn("AdhdPlugin")(function* (ctx) {
    const options = parseOptions(ctx.options)
    const ruleset = loadRuleset()

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: COMMAND_NAME,
        description:
          "Turn ADHD-friendly output shaping on for this session; args: on, off, toggle, status, or text to send with the mode on",
        execute: (input) => runCommand(ctx, options, ruleset, input),
      })
    })

    yield* ctx.session.hook("prompt", (event) => (ruleset === undefined ? Effect.void : onPrompt(ctx, options, event)))
    yield* ctx.session.hook("context", (event) =>
      ruleset === undefined ? Effect.void : onContext(ctx, options, ruleset, event),
    )
  }),
})

export default plugin
export { COMMAND_NAME, ENTRY_KEY, OFF_VALUE, PLUGIN_ID } from "./ruleset.js"
