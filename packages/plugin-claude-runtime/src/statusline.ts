// Claude Code statusLine configuration (`settings.json` / plugin manifest), parsing of the
// ANSI / OSC 8 output a status line command writes on stdout, and a bounded command runner.

import { runCommandHook } from "./hooks"

export interface ClaudeStatusLineConfig {
  readonly type: "command"
  readonly command: string
  readonly padding?: number
  readonly raw: Readonly<Record<string, unknown>>
}

export interface StatusLineConfigResult {
  readonly config?: ClaudeStatusLineConfig
  readonly errors: readonly string[]
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Validates a `statusLine` object (`{ type: "command", command, padding? }`). */
export function parseStatusLineConfig(raw: unknown): StatusLineConfigResult {
  const value = record(raw)
  if (!value) return { errors: ["statusLine must be an object"] }
  const errors: string[] = []
  if (value.type !== "command") {
    errors.push(`unsupported statusLine type ${typeof value.type === "string" ? JSON.stringify(value.type) : "(missing)"}`)
  }
  const command = typeof value.command === "string" ? value.command.trim() : ""
  if (command === "") errors.push("statusLine.command must be a non-empty string")
  const padding = value.padding
  const paddingValue =
    typeof padding === "number" && Number.isFinite(padding) && padding >= 0 ? Math.round(padding) : undefined
  if (padding !== undefined && paddingValue === undefined) errors.push("statusLine.padding must be a non-negative number")
  if (errors.length > 0) return { errors }
  return {
    config: {
      type: "command",
      command,
      ...(paddingValue !== undefined ? { padding: paddingValue } : {}),
      raw: value,
    },
    errors,
  }
}

/** Reads `statusLine` out of a parsed `settings.json` object. Missing statusLine is not an error. */
export function statusLineFromSettings(settings: unknown): StatusLineConfigResult {
  const value = record(settings)
  if (!value) return { errors: ["settings must be a JSON object"] }
  if (value.statusLine === undefined) return { errors: [] }
  return parseStatusLineConfig(value.statusLine)
}

export interface StatusLineSegment {
  readonly text: string
  readonly fg?: string
  readonly bg?: string
  readonly bold?: boolean
  readonly dim?: boolean
  readonly underline?: boolean
  readonly href?: string
}

export interface ParsedStatusLineOutput {
  readonly raw: string
  /** First displayed line with ANSI / OSC sequences removed. */
  readonly plain: string
  /** Every line, right-trimmed and with empty lines dropped. */
  readonly lines: readonly string[]
  /** Styled spans of the first line. */
  readonly segments: readonly StatusLineSegment[]
  readonly links: readonly { readonly text: string; readonly url: string }[]
  readonly hasAnsi: boolean
}

const STANDARD_FG: Readonly<Record<number, string>> = {
  30: "black",
  31: "red",
  32: "green",
  33: "yellow",
  34: "blue",
  35: "magenta",
  36: "cyan",
  37: "white",
  90: "bright-black",
  91: "bright-red",
  92: "bright-green",
  93: "bright-yellow",
  94: "bright-blue",
  95: "bright-magenta",
  96: "bright-cyan",
  97: "bright-white",
}

const STANDARD_BG: Readonly<Record<number, string>> = {
  40: "black",
  41: "red",
  42: "green",
  43: "yellow",
  44: "blue",
  45: "magenta",
  46: "cyan",
  47: "white",
  100: "bright-black",
  101: "bright-red",
  102: "bright-green",
  103: "bright-yellow",
  104: "bright-blue",
  105: "bright-magenta",
  106: "bright-cyan",
  107: "bright-white",
}

interface StyleState {
  fg?: string
  bg?: string
  bold: boolean
  dim: boolean
  underline: boolean
  href?: string
}

function hexByte(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0")
}

function colorFromParams(params: readonly number[], index: number, standard: Readonly<Record<number, string>>): {
  readonly color: string | undefined
  readonly consumed: number
} {
  const code = params[index]
  if (code === undefined) return { color: undefined, consumed: 0 }
  if (code === 38 || code === 48) {
    const mode = params[index + 1]
    if (mode === 5) {
      const n = params[index + 2]
      return { color: n === undefined ? undefined : `ansi256(${n})`, consumed: 3 }
    }
    if (mode === 2) {
      const r = params[index + 2]
      const g = params[index + 3]
      const b = params[index + 4]
      if (r === undefined || g === undefined || b === undefined) return { color: undefined, consumed: 5 }
      return { color: `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`, consumed: 5 }
    }
    return { color: undefined, consumed: 2 }
  }
  return { color: standard[code], consumed: 1 }
}

function applySgr(style: StyleState, rawParams: string): StyleState {
  const next: StyleState = { ...style }
  const params = rawParams === "" ? [0] : rawParams.split(";").map((part) => (part === "" ? 0 : Number.parseInt(part, 10) || 0))
  let index = 0
  while (index < params.length) {
    const code = params[index]!
    if (code === 0) {
      delete next.fg
      delete next.bg
      next.bold = false
      next.dim = false
      next.underline = false
      index++
      continue
    }
    if (code === 1) {
      next.bold = true
      index++
      continue
    }
    if (code === 2) {
      next.dim = true
      index++
      continue
    }
    if (code === 4) {
      next.underline = true
      index++
      continue
    }
    if (code === 22) {
      next.bold = false
      next.dim = false
      index++
      continue
    }
    if (code === 24) {
      next.underline = false
      index++
      continue
    }
    if (code === 39) {
      delete next.fg
      index++
      continue
    }
    if (code === 49) {
      delete next.bg
      index++
      continue
    }
    if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      next.fg = STANDARD_FG[code]
      index++
      continue
    }
    if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      next.bg = STANDARD_BG[code]
      index++
      continue
    }
    if (code === 38 || code === 48) {
      const parsed = colorFromParams(params, index, code === 38 ? STANDARD_FG : STANDARD_BG)
      if (code === 38) {
        if (parsed.color !== undefined) next.fg = parsed.color
      } else if (parsed.color !== undefined) next.bg = parsed.color
      index += Math.max(1, parsed.consumed)
      continue
    }
    index++
  }
  return next
}

function segmentStyle(style: StyleState): Omit<StatusLineSegment, "text"> {
  return {
    ...(style.fg !== undefined ? { fg: style.fg } : {}),
    ...(style.bg !== undefined ? { bg: style.bg } : {}),
    ...(style.bold ? { bold: true } : {}),
    ...(style.dim ? { dim: true } : {}),
    ...(style.underline ? { underline: true } : {}),
    ...(style.href !== undefined ? { href: style.href } : {}),
  }
}

function sameStyle(a: Omit<StatusLineSegment, "text">, b: Omit<StatusLineSegment, "text">): boolean {
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.underline === b.underline &&
    a.href === b.href
  )
}

/**
 * Parses a status line command's stdout: strips CSI (SGR colors, cursor codes) and OSC sequences,
 * splits lines, builds styled segments and OSC 8 hyperlinks for the first (displayed) line.
 */
export function parseStatusLineOutput(raw: string): ParsedStatusLineOutput {
  const lines: string[] = []
  let currentLine = ""
  const segments: StatusLineSegment[] = []
  const links: { text: string; url: string }[] = []
  let style: StyleState = { bold: false, dim: false, underline: false }
  let lineIndex = 0
  let hasAnsi = false

  const pushText = (text: string) => {
    if (text === "") return
    if (lineIndex === 0) {
      const styleOnly = segmentStyle(style)
      const previous = segments[segments.length - 1]
      const before = previous && sameStyle(previous, styleOnly) ? previous : undefined
      const linkOpen = style.href !== undefined
      if (before) segments[segments.length - 1] = { ...before, text: before.text + text }
      else segments.push({ ...styleOnly, text })
      if (linkOpen && style.href !== undefined) {
        const lastLink = links[links.length - 1]
        if (lastLink && lastLink.url === style.href) links[links.length - 1] = { url: lastLink.url, text: lastLink.text + text }
        else links.push({ text, url: style.href })
      }
    }
    currentLine += text
  }

  const finishLine = () => {
    lines.push(currentLine.replace(/\s+$/, ""))
    currentLine = ""
    lineIndex++
  }

  let index = 0
  while (index < raw.length) {
    const char = raw[index]!
    if (char === "\n") {
      finishLine()
      index++
      continue
    }
    if (char === "\r") {
      index++
      continue
    }
    if (char !== "\x1b" && char !== "\u009b") {
      const nextEscape = raw.slice(index + 1).search(/[\x1b\u009b\n\r]/)
      const end = nextEscape === -1 ? raw.length : index + 1 + nextEscape
      pushText(raw.slice(index, end))
      index = end
      continue
    }
    hasAnsi = true
    // CSI: ESC [ params final-byte (or C1 0x9b)
    if (raw[index + 1] === "[" || char === "\u009b") {
      const start = char === "\u009b" ? index + 1 : index + 2
      let cursor = start
      while (cursor < raw.length && /[0-9;?]/.test(raw[cursor]!)) cursor++
      const final = raw[cursor]
      const params = raw.slice(start, cursor)
      if (final === "m") style = applySgr(style, params)
      index = cursor < raw.length ? cursor + 1 : raw.length
      continue
    }
    // OSC: ESC ] ... (BEL or ST)
    if (raw[index + 1] === "]") {
      let cursor = index + 2
      while (cursor < raw.length) {
        if (raw[cursor] === "\x07") {
          cursor++
          break
        }
        if (raw[cursor] === "\x1b" && raw[cursor + 1] === "\\") {
          cursor += 2
          break
        }
        cursor++
      }
      const bodyEnd = raw[cursor - 1] === "\x07" ? cursor - 1 : raw.slice(index, cursor).endsWith("\x1b\\") ? cursor - 2 : cursor
      const payload = raw.slice(index + 2, bodyEnd)
      const parts = payload.split(";")
      if (parts[0] === "8") {
        const url = parts.slice(2).join(";")
        if (url === "") delete style.href
        else style.href = url
      }
      index = cursor
      continue
    }
    // Other two-byte escape sequences: skip ESC + one character.
    index += 2
  }
  finishLine()

  const cleaned = lines.map((line) => line.replace(/\s+$/, "")).filter((line) => line !== "")
  return {
    raw,
    plain: cleaned[0] ?? "",
    lines: cleaned,
    segments,
    links,
    hasAnsi,
  }
}

/** Removes ANSI CSI / OSC sequences, keeping plain text and the non-empty line structure. */
export function stripTerminalCodes(text: string): string {
  return parseStatusLineOutput(text).lines.join("\n")
}

export interface StatusLineRunOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
}

export interface StatusLineRunResult {
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly error?: string
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly output: ParsedStatusLineOutput
}

/**
 * Runs a classic `statusLine` command through the shell with the Claude status JSON payload on
 * stdin and parses its stdout (ANSI styles, OSC 8 links, first line as `plain`).
 */
export async function runStatusLineCommand(
  config: ClaudeStatusLineConfig,
  input: unknown,
  options: StatusLineRunOptions = {},
): Promise<StatusLineRunResult> {
  const payload = typeof input === "string" ? input : JSON.stringify(input)
  const run = await runCommandHook(config.command, payload, options)
  return {
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    ...(run.error !== undefined ? { error: run.error } : {}),
    stdout: run.stdout,
    stderr: run.stderr,
    durationMs: run.durationMs,
    output: parseStatusLineOutput(run.stdout),
  }
}
