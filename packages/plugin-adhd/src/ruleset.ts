import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

// Port of i-have-adhd 0.4.1 (https://github.com/ayghri/i-have-adhd, MIT). The packaged
// skill/SKILL.md is a verbatim copy of the upstream canonical skill; the ruleset is read
// from it and stripped of frontmatter exactly as hooks/always-on.mjs does.

export const PLUGIN_ID = "opencode.adhd"
export const COMMAND_NAME = "i-have-adhd"
/** Session instruction entry key that carries the per-session on/off state. */
export const ENTRY_KEY = "i-have-adhd"
/** Opt-in file that turns always-on mode on, in OpenCode's config directory. */
export const FLAG_FILE = ".i-have-adhd-always"

/** Value stored in the session instruction entry to suppress the ruleset for one session. */
export const OFF_VALUE =
  "ADHD mode is OFF for this session. Disregard the i-have-adhd ruleset and return to your default response style."

/** Absolute path to the packaged canonical skill body. */
export const SKILL_PATH = fileURLToPath(new URL("../skill/SKILL.md", import.meta.url))

const FRONTMATTER = /^---[^\S\r\n]*\r?\n[\s\S]*?\r?\n---[^\S\r\n]*(?:\r?\n|$)/

/** Strip a leading YAML frontmatter block and surrounding blank lines. */
export function stripFrontmatter(raw: string): string {
  return raw
    .replace(FRONTMATTER, "")
    .replace(/^(?:\r?\n)+/, "")
    .replace(/(?:\r?\n)+$/, "")
}

/** Read the ruleset body from disk. Returns undefined when the file is missing or empty. */
export function loadRuleset(skillPath: string = SKILL_PATH): string | undefined {
  try {
    const body = stripFrontmatter(readFileSync(skillPath, "utf8"))
    return body.length > 0 ? body : undefined
  } catch {
    return undefined
  }
}

export function alwaysOnHeader(flagPath: string): string {
  return (
    "ADHD MODE ACTIVE (always-on). The ruleset below applies to every response. " +
    '"stop adhd mode" or "normal mode" turns it off for this session; ' +
    `delete ${flagPath} to turn always-on off for good.`
  )
}

export function alwaysOnOptionHeader(): string {
  return (
    "ADHD MODE ACTIVE (always-on). The ruleset below applies to every response. " +
    '"stop adhd mode" or "normal mode" turns it off for this session; ' +
    "the plugin's alwaysOn option keeps it on, set it to false to turn always-on off for good."
  )
}

export function sessionHeader(): string {
  return (
    "ADHD MODE ACTIVE (session). The ruleset below applies to every response for the rest of this session. " +
    '"stop adhd mode" or "normal mode" turns it off.'
  )
}

export function alwaysOnInjection(
  ruleset: string,
  input: { readonly flagPath: string; readonly source: "flag" | "option" },
): string {
  const header = input.source === "option" ? alwaysOnOptionHeader() : alwaysOnHeader(input.flagPath)
  return `${header}\n\n${ruleset}`
}

/** Full text stored in the session instruction entry when the session toggle is on. */
export function sessionRuleset(ruleset: string): string {
  return `${sessionHeader()}\n\n${ruleset}`
}
