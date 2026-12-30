import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { FLAG_FILE, OFF_VALUE, alwaysOnInjection, sessionRuleset } from "./ruleset.js"

export type Env = Readonly<Record<string, string | undefined>>

export interface AdhdOptions {
  readonly alwaysOn?: boolean
  readonly flagPath?: string
}

/** Keep only supported option values; anything else is ignored. */
export function parseOptions(input: Record<string, unknown> | undefined): AdhdOptions {
  const options: { alwaysOn?: boolean; flagPath?: string } = {}
  if (typeof input?.alwaysOn === "boolean") options.alwaysOn = input.alwaysOn
  if (typeof input?.flagPath === "string" && input.flagPath.length > 0) options.flagPath = input.flagPath
  return options
}

export interface AlwaysOnState {
  readonly active: boolean
  readonly source: "flag" | "option" | "none"
  readonly flagPath: string
}

/** Resolve the opt-in flag the same way OpenCode resolves its global config directory. */
export function resolveFlagPath(
  options: AdhdOptions = {},
  env: Env = process.env,
  home: string = os.homedir(),
): string {
  if (options.flagPath) return options.flagPath
  const base = env.XDG_CONFIG_HOME || path.join(home, ".config")
  const configDir = env.OPENCODE_CONFIG_DIR || path.join(base, "opencode")
  return path.join(configDir, FLAG_FILE)
}

/**
 * Always-on is off by default. An explicit `alwaysOn` plugin option overrides the flag;
 * otherwise the flag file must exist. The file is checked on every call so creating or
 * deleting it takes effect on the next request.
 */
export function alwaysOnState(
  options: AdhdOptions = {},
  env: Env = process.env,
  home: string = os.homedir(),
  exists: (file: string) => boolean = existsSync,
): AlwaysOnState {
  const flagPath = resolveFlagPath(options, env, home)
  if (options.alwaysOn !== undefined) {
    return { active: options.alwaysOn, source: options.alwaysOn ? "option" : "none", flagPath }
  }
  let active = false
  try {
    active = exists(flagPath)
  } catch {
    active = false
  }
  return { active, source: active ? "flag" : "none", flagPath }
}

export type Mode = "always-on" | "session" | "off"

/**
 * Resolve the effective mode for one session:
 * - an instruction entry holding OFF_VALUE turns the mode off (overrides always-on);
 * - any other non-empty string entry turns it on for this session;
 * - otherwise the always-on flag/option decides.
 */
export function resolveMode(entryValue: unknown, alwaysOn: boolean): Mode {
  if (typeof entryValue === "string" && entryValue.length > 0) return entryValue === OFF_VALUE ? "off" : "session"
  return alwaysOn ? "always-on" : "off"
}

/** Text to append to the system prompt for the always-on mode. */
export function injectionText(state: AlwaysOnState, ruleset: string): string {
  return alwaysOnInjection(ruleset, { flagPath: state.flagPath, source: state.source === "option" ? "option" : "flag" })
}

/** Session instruction entry value for the on state. */
export function sessionValue(ruleset: string): string {
  return sessionRuleset(ruleset)
}

const STOP_PHRASES = new Set([
  "stop adhd mode",
  "disable adhd mode",
  "turn off adhd mode",
  "adhd mode off",
  "stop i-have-adhd",
  "normal mode",
])

/** Whether a user prompt is an explicit request to return to the default style. */
export function isStopPhrase(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/g, "")
    .replace(/\s+/g, " ")
  return STOP_PHRASES.has(normalized)
}

export type CommandAction =
  | { readonly kind: "on" }
  | { readonly kind: "off" }
  | { readonly kind: "toggle" }
  | { readonly kind: "status" }
  | { readonly kind: "prompt"; readonly text: string }

/** Parse the slash command argument text. Bare /i-have-adhd turns the mode on; free text is sent as a prompt. */
export function parseCommand(input: string): CommandAction {
  const text = input.trim()
  const control = text.toLowerCase()
  if (control === "" || control === "on") return { kind: "on" }
  if (control === "off" || isStopPhrase(text)) return { kind: "off" }
  if (control === "toggle") return { kind: "toggle" }
  if (control === "status") return { kind: "status" }
  return { kind: "prompt", text }
}

export function describeMode(mode: Mode, state: AlwaysOnState): string {
  if (mode === "always-on") {
    return state.source === "option"
      ? "ADHD mode is on (always-on via plugin option)."
      : `ADHD mode is on (always-on flag: ${state.flagPath}).`
  }
  if (mode === "session") return "ADHD mode is on for this session."
  return "ADHD mode is off."
}
