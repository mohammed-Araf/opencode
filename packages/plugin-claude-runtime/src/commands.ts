// Claude Code slash commands (`commands/**/*.md`): YAML-ish frontmatter, argument metadata,
// `$ARGUMENTS` / `$1` / `$ARGUMENTS[0]` expansion and an OpenCode command projection.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

export type FrontmatterValue = string | readonly string[] | boolean

export interface ClaudeCommand {
  readonly kind: "command"
  readonly name: string
  readonly description: string
  readonly file: string
  readonly relativePath: string
  readonly template: string
  readonly argumentHint?: string
  readonly allowedTools: readonly string[]
  readonly model?: string
  readonly disableModelInvocation: boolean
  readonly frontmatter: Readonly<Record<string, FrontmatterValue>>
}

export interface OpenCodeCommandProjection {
  readonly name: string
  readonly description: string
  readonly template: string
  readonly argumentHint?: string
  readonly model?: string
}

interface ParsedFrontmatter {
  readonly data: Record<string, FrontmatterValue>
  readonly body: string
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1)
  }
  return trimmed
}

const STRING_ONLY_KEYS = new Set([
  "argument-hint",
  "argumentHint",
  "description",
  "model",
  "name",
  "disable-model-invocation",
  "disableModelInvocation",
])

function parseScalar(key: string, value: string): FrontmatterValue {
  const trimmed = value.trim()
  if (trimmed === "true") return true
  if (trimmed === "false") return false
  // Only list-like keys treat `[a, b]` as YAML inline arrays; `argument-hint: [pr] [--fast]` is a string.
  if (!STRING_ONLY_KEYS.has(key) && trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((item) => unquote(item))
      .filter((item) => item !== "")
  }
  return unquote(trimmed)
}

/**
 * Parses a leading `---` YAML-ish frontmatter block. Supports scalars, booleans, inline arrays
 * (`[Read, Write]`), block lists (`- Read`) and `|` / `>` block scalars. Unknown YAML features are
 * left as plain strings; malformed frontmatter is treated as body text.
 */
export function parseClaudeFrontmatter(text: string): ParsedFrontmatter {
  const match = /^---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n---[^\S\r\n]*(?:\r?\n|$)([\s\S]*)$/.exec(text)
  if (!match) return { data: {}, body: text }
  const data: Record<string, FrontmatterValue> = {}
  const lines = match[1]!.split(/\r?\n/)
  let index = 0
  while (index < lines.length) {
    const line = lines[index]!
    index++
    if (line.trim() === "" || line.trim().startsWith("#")) continue
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!pair) continue
    const key = pair[1]!
    const rawValue = pair[2]!.trim()
    if (rawValue === "|" || rawValue === ">") {
      const collected: string[] = []
      while (index < lines.length && (/^\s+/.test(lines[index]!) || lines[index]!.trim() === "")) {
        collected.push(lines[index]!.replace(/^\s+/, ""))
        index++
      }
      data[key] = rawValue === ">" ? collected.join(" ").trim() : collected.join("\n").trim()
      continue
    }
    if (rawValue === "") {
      const items: string[] = []
      while (index < lines.length) {
        const next = lines[index]!
        const item = /^\s*-\s+(.*)$/.exec(next)
        if (!item) break
        items.push(unquote(item[1]!))
        index++
      }
      if (items.length > 0) data[key] = items
      else data[key] = ""
      continue
    }
    data[key] = parseScalar(key, rawValue)
  }
  return { data, body: match[2] ?? "" }
}

function frontmatterString(data: Readonly<Record<string, FrontmatterValue>>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = data[key]
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

function frontmatterBoolean(data: Readonly<Record<string, FrontmatterValue>>, ...keys: string[]): boolean {
  for (const key of keys) {
    const value = data[key]
    if (typeof value === "boolean") return value
    if (typeof value === "string") {
      const lowered = value.trim().toLowerCase()
      if (lowered === "true") return true
      if (lowered === "false") return false
    }
  }
  return false
}

function frontmatterList(
  data: Readonly<Record<string, FrontmatterValue>>,
  ...keys: string[]
): readonly string[] {
  for (const key of keys) {
    const value = data[key]
    if (Array.isArray(value)) return value.map((item) => item.trim()).filter((item) => item !== "")
    if (typeof value === "string" && value.trim() !== "") {
      // Claude Code accepts both YAML lists and comma-separated tool lists.
      return value
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "")
    }
  }
  return []
}

function firstBodyLine(body: string): string {
  return (
    body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== "" && !line.startsWith("#")) ?? ""
  )
}

function commandName(relativePath: string, data: Readonly<Record<string, FrontmatterValue>>): string {
  const explicit = frontmatterString(data, "name")
  if (explicit) return explicit
  return relativePath.replace(/\\/g, "/").replace(/\.md$/i, "").replace(/\//g, ":")
}

export function parseClaudeCommandFile(file: string, baseDir: string): ClaudeCommand {
  const content = readFileSync(file, "utf8")
  const parsed = parseClaudeFrontmatter(content)
  const relativePath = path.relative(baseDir, file).split(path.sep).join("/")
  const template = parsed.body.replace(/^\r?\n+/, "").replace(/\s+$/, "")
  const description = frontmatterString(parsed.data, "description") ?? firstBodyLine(parsed.body)
  const argumentHint = frontmatterString(parsed.data, "argument-hint", "argumentHint")
  const model = frontmatterString(parsed.data, "model")
  return {
    kind: "command",
    name: commandName(relativePath, parsed.data),
    description,
    file: path.resolve(file),
    relativePath,
    template,
    ...(argumentHint !== undefined ? { argumentHint } : {}),
    allowedTools: frontmatterList(parsed.data, "allowed-tools", "allowedTools"),
    ...(model !== undefined ? { model } : {}),
    disableModelInvocation: frontmatterBoolean(parsed.data, "disable-model-invocation", "disableModelInvocation"),
    frontmatter: parsed.data,
  }
}

function markdownFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir).sort()) {
    if (entry.startsWith(".")) continue
    const full = path.join(dir, entry)
    const stats = statSync(full)
    if (stats.isDirectory()) files.push(...markdownFiles(full))
    else if (stats.isFile() && entry.toLowerCase().endsWith(".md")) files.push(full)
  }
  return files
}

/** Loads every `.md` command under a directory (or a single `.md` file). Missing paths yield `[]`. */
export function loadClaudeCommands(dirOrFile: string, baseDir = dirOrFile): ClaudeCommand[] {
  if (!existsSync(dirOrFile)) return []
  const stats = statSync(dirOrFile)
  if (stats.isFile()) {
    if (!dirOrFile.toLowerCase().endsWith(".md")) return []
    return [parseClaudeCommandFile(dirOrFile, baseDir)]
  }
  return markdownFiles(dirOrFile)
    .map((file) => parseClaudeCommandFile(file, baseDir))
    .sort((left, right) => left.name.localeCompare(right.name))
}

/** Splits command arguments like a tiny shell: whitespace separates, quotes group, backslash escapes. */
export function tokenizeClaudeCommandArgs(raw: string): string[] {
  const tokens: string[] = []
  let current = ""
  let quote: '"' | "'" | undefined
  let started = false
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]!
    if (quote === "'") {
      if (char === "'") quote = undefined
      else current += char
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = undefined
      else if (char === "\\" && index + 1 < raw.length) current += raw[++index]!
      else current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      started = true
      continue
    }
    if (char === "\\" && index + 1 < raw.length) {
      current += raw[++index]!
      started = true
      continue
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current)
        current = ""
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

export interface ExpandClaudeCommandOptions {
  /** Replaces `${CLAUDE_PLUGIN_ROOT}` when provided. */
  readonly pluginRoot?: string
}

/**
 * Expands Claude Code placeholders: `$ARGUMENTS`, `$ARGUMENTS[n]`, `$1`..`$N` (split shell-like) and
 * `${CLAUDE_PLUGIN_ROOT}`. Unknown positions expand to an empty string, as in Claude Code.
 */
export function expandClaudeCommand(
  command: ClaudeCommand | string,
  rawArgs = "",
  options: ExpandClaudeCommandOptions = {},
): string {
  const template = typeof command === "string" ? command : command.template
  const args = rawArgs.trim()
  const tokens = tokenizeClaudeCommandArgs(args)
  let expanded = template
  if (options.pluginRoot !== undefined) {
    expanded = expanded.replaceAll("${CLAUDE_PLUGIN_ROOT}", options.pluginRoot)
  }
  expanded = expanded.replace(/\$ARGUMENTS\[(\d+)\]/g, (_match, index: string) => tokens[Number(index)] ?? "")
  expanded = expanded.replace(/\$(\d+)/g, (_match, index: string) => tokens[Number(index) - 1] ?? "")
  return expanded.replaceAll("$ARGUMENTS", args)
}

/** Projects a Claude command into the fields OpenCode command registries consume. */
export function toOpenCodeCommand(
  command: ClaudeCommand,
  options: { readonly namespace?: string } = {},
): OpenCodeCommandProjection {
  const name = options.namespace ? `${options.namespace}:${command.name}` : command.name
  return {
    name,
    description: command.description,
    template: command.template,
    ...(command.argumentHint !== undefined ? { argumentHint: command.argumentHint } : {}),
    ...(command.model !== undefined ? { model: command.model } : {}),
  }
}
