// Classic Claude Code `hooks/hooks.json` parsing (event -> matcher -> command hooks), function-hook
// `modules` references, matcher evaluation and a bounded command-hook runner.

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import {
  normalizeClaudeHookEvent,
  type ClaudeHookEvent,
  type ClaudeHookInput,
} from "./events"

export interface ClaudeCommandHookSpec {
  readonly type: "command"
  readonly command: string
  /** Claude Code timeout in seconds (default 600s in Claude Code; the runner applies its own default). */
  readonly timeoutSeconds?: number
  readonly statusMessage?: string
  readonly async?: boolean
  readonly once?: boolean
  readonly raw: Readonly<Record<string, unknown>>
}

export interface ClaudeUnsupportedHookSpec {
  readonly type: "unsupported"
  readonly originalType?: string
  readonly raw: Readonly<Record<string, unknown>>
}

export type ClaudeHookSpec = ClaudeCommandHookSpec | ClaudeUnsupportedHookSpec

export interface ClaudeClassicHookEntry {
  /** Canonical event when recognized, otherwise the raw key from hooks.json. */
  readonly event: string
  readonly canonicalEvent?: ClaudeHookEvent
  readonly matcher?: string
  readonly hooks: readonly ClaudeHookSpec[]
}

export interface ParsedHooksConfig {
  readonly description?: string
  /** Module specifiers exactly as written in hooks.json (`"modules": ["./register.tsx"]`). */
  readonly modules: readonly string[]
  readonly classic: readonly ClaudeClassicHookEntry[]
  readonly events: Readonly<Record<string, readonly ClaudeClassicHookEntry[]>>
  readonly unknownEvents: readonly string[]
  readonly warnings: readonly string[]
}

export interface ClaudeModuleRef {
  readonly raw: string
  readonly resolved: string
  readonly exists: boolean
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function parseHookSpec(value: unknown, warnings: string[], context: string): ClaudeHookSpec | undefined {
  const raw = record(value)
  if (!raw) {
    warnings.push(`${context}: hook entry must be an object`)
    return undefined
  }
  const originalType = typeof raw.type === "string" ? raw.type : undefined
  if (originalType === "command" || (originalType === undefined && typeof raw.command === "string")) {
    if (typeof raw.command !== "string" || raw.command.trim() === "") {
      warnings.push(`${context}: command hook requires a non-empty command`)
      return undefined
    }
    const timeout = raw.timeout
    const timeoutSeconds =
      typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : undefined
    return {
      type: "command",
      command: raw.command,
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      ...(typeof raw.statusMessage === "string" ? { statusMessage: raw.statusMessage } : {}),
      ...(raw.async === true ? { async: true } : {}),
      ...(raw.once === true ? { once: true } : {}),
      raw,
    }
  }
  warnings.push(`${context}: unsupported hook type ${originalType === undefined ? "(missing)" : JSON.stringify(originalType)}`)
  return { type: "unsupported", ...(originalType !== undefined ? { originalType } : {}), raw }
}

function parseClassicEventEntries(
  eventKey: string,
  rawEntries: unknown,
  warnings: string[],
): ClaudeClassicHookEntry[] {
  const canonicalEvent = normalizeClaudeHookEvent(eventKey)
  const event = canonicalEvent ?? eventKey
  if (!Array.isArray(rawEntries)) {
    warnings.push(`hooks.${eventKey}: expected an array of hook entries`)
    return []
  }
  const result: ClaudeClassicHookEntry[] = []
  rawEntries.forEach((item, index) => {
    const context = `hooks.${eventKey}[${index}]`
    const rawItem = record(item)
    if (!rawItem) {
      warnings.push(`${context}: expected an object`)
      return
    }
    if (Array.isArray(rawItem.hooks)) {
      const matcher = typeof rawItem.matcher === "string" ? rawItem.matcher : undefined
      const hooks = rawItem.hooks
        .map((hook, hookIndex) => parseHookSpec(hook, warnings, `${context}.hooks[${hookIndex}]`))
        .filter((hook): hook is ClaudeHookSpec => hook !== undefined)
      if (hooks.length === 0) return
      result.push({
        event,
        ...(canonicalEvent ? { canonicalEvent } : {}),
        ...(matcher !== undefined ? { matcher } : {}),
        hooks,
      })
      return
    }
    // Tolerate a bare hook definition without a matcher wrapper, as older configs and tests use.
    const bare = parseHookSpec(rawItem, warnings, context)
    if (!bare) return
    result.push({
      event,
      ...(canonicalEvent ? { canonicalEvent } : {}),
      hooks: [bare],
    })
  })
  return result
}

/**
 * Parses a Claude Code hooks.json / manifest `hooks` object. Handles both classic configs
 * (`{ "hooks": { "PreToolUse": [...] } }`), top-level event maps (`{ "PreToolUse": [...] }`) and
 * function-hook mods (`{ "modules": ["./register.tsx"] }`), including files that declare both.
 */
export function parseHooksConfig(raw: unknown): ParsedHooksConfig {
  const source = record(raw)
  if (!source) {
    return {
      modules: [],
      classic: [],
      events: {},
      unknownEvents: [],
      warnings: ["hooks config must be a JSON object"],
    }
  }
  const warnings: string[] = []
  const description = typeof source.description === "string" ? source.description : undefined
  const modules: string[] = []
  if (source.modules !== undefined) {
    if (!Array.isArray(source.modules)) warnings.push("hooks.modules: expected an array of module paths")
    else {
      source.modules.forEach((item: unknown, index) => {
        if (typeof item === "string" && item.trim() !== "") modules.push(item.trim())
        else warnings.push(`hooks.modules[${index}]: expected a non-empty string path`)
      })
    }
  }

  const nested = record(source.hooks)
  const eventSource: Record<string, unknown> = nested ?? source
  const classic: ClaudeClassicHookEntry[] = []
  const unknownEvents: string[] = []
  for (const [key, value] of Object.entries(eventSource)) {
    if (!nested && (key === "description" || key === "modules")) continue
    if (Array.isArray(value) || (typeof value === "object" && value !== null)) {
      const canonical = normalizeClaudeHookEvent(key)
      if (!canonical) {
        unknownEvents.push(key)
        warnings.push(`hooks.${key}: unknown Claude hook event`)
      }
      classic.push(...parseClassicEventEntries(key, value, warnings))
      continue
    }
    warnings.push(`hooks.${key}: expected an array of hook entries`)
  }

  const events: Record<string, ClaudeClassicHookEntry[]> = {}
  for (const entry of classic) {
    const list = events[entry.event] ?? []
    list.push(entry)
    events[entry.event] = list
  }

  return {
    ...(description !== undefined ? { description } : {}),
    modules,
    classic,
    events,
    unknownEvents,
    warnings,
  }
}

/** Resolves function-hook module specifiers relative to the hooks.json directory. */
export function resolveHookModules(modules: readonly string[], baseDir: string): ClaudeModuleRef[] {
  return modules.map((raw) => {
    const resolved = path.resolve(baseDir, raw)
    const found = [resolved, `${resolved}.ts`, `${resolved}.tsx`, `${resolved}.js`, `${resolved}.mjs`, `${resolved}.cjs`].find(
      (candidate) => existsSync(candidate),
    )
    return { raw, resolved: found ?? resolved, exists: found !== undefined }
  })
}

/** True when the config has any classic command hooks, function-hook modules, or both. */
export function hooksKind(config: ParsedHooksConfig): "none" | "classic" | "function-modules" | "both" {
  const classic = config.classic.some((entry) => entry.hooks.some((hook) => hook.type === "command"))
  const modules = config.modules.length > 0
  if (classic && modules) return "both"
  if (classic) return "classic"
  if (modules) return "function-modules"
  return "none"
}

// ---------------------------------------------------------------------------
// Matchers

export function compileClaudeMatcher(matcher: string): RegExp | undefined {
  const trimmed = matcher.trim()
  if (trimmed === "" || trimmed === "*") return undefined
  try {
    // Claude Code matchers are case-sensitive regular expressions matched against the whole value.
    return new RegExp(`^(?:${trimmed})$`)
  } catch {
    return undefined
  }
}

/** Whether a Claude hook matcher selects `value`. Empty, missing and `*` match everything. */
export function matchesClaudeMatcher(matcher: string | undefined, value: string | undefined): boolean {
  if (matcher === undefined || matcher.trim() === "" || matcher.trim() === "*") return true
  if (value === undefined) return false
  const expression = compileClaudeMatcher(matcher)
  if (!expression) return matcher === value
  return expression.test(value)
}

/** The payload field a classic hook matcher is tested against, per Claude Code event rules. */
export function matcherValueForEvent(event: ClaudeHookEvent, payload: Readonly<Record<string, unknown>>): string | undefined {
  const stringField = (key: string): string | undefined => {
    const value = payload[key]
    return typeof value === "string" ? value : undefined
  }
  switch (event) {
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
    case "PermissionRequest":
      return stringField("tool_name")
    case "SessionStart":
      return stringField("source")
    case "SessionEnd":
      return stringField("reason")
    case "PreCompact":
      return stringField("trigger")
    case "Notification":
      return stringField("notification_type") ?? stringField("type")
    case "SubagentStart":
    case "SubagentStop":
      return stringField("agent_type")
    default:
      return undefined
  }
}

/** Whether a parsed classic hook entry applies to an event payload. Events without a matcher field ignore it. */
export function matchesClassicHookEntry(
  entry: ClaudeClassicHookEntry,
  event: ClaudeHookEvent,
  payload: Readonly<Record<string, unknown>>,
): boolean {
  const matchesEvent =
    entry.canonicalEvent === event || entry.event === event || entry.event.toLowerCase() === event.toLowerCase()
  if (!matchesEvent) return false
  const value = matcherValueForEvent(event, payload)
  if (value === undefined) return true
  return matchesClaudeMatcher(entry.matcher, value)
}

// ---------------------------------------------------------------------------
// Command hook runner

export interface CommandHookRunOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Exposed to the command as CLAUDE_PLUGIN_ROOT. */
  readonly pluginRoot?: string
  /** Exposed to the command as CLAUDE_PROJECT_DIR. */
  readonly projectDir?: string
  /** Overrides the spec's timeout (seconds) or the 60s default. */
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
}

export interface CommandHookRunResult {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly durationMs: number
  readonly error?: string
}

const DEFAULT_HOOK_TIMEOUT_MS = 60_000
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024

/**
 * Runs one classic command hook through the shell, writing the hook payload JSON on stdin. Never
 * rejects: spawn failures and timeouts resolve with `error` / `timedOut` set.
 */
export function runCommandHook(
  spec: ClaudeCommandHookSpec | string,
  input: ClaudeHookInput | string,
  options: CommandHookRunOptions = {},
): Promise<CommandHookRunResult> {
  const command = typeof spec === "string" ? spec : spec.command
  const timeoutMs =
    options.timeoutMs ??
    (typeof spec === "string" ? undefined : spec.timeoutSeconds !== undefined ? spec.timeoutSeconds * 1000 : undefined) ??
    DEFAULT_HOOK_TIMEOUT_MS
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const stdin = typeof input === "string" ? input : JSON.stringify(input)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    ...(options.pluginRoot !== undefined ? { CLAUDE_PLUGIN_ROOT: options.pluginRoot } : {}),
    ...(options.projectDir !== undefined ? { CLAUDE_PROJECT_DIR: options.projectDir } : {}),
  }
  const started = Date.now()
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let stdoutBytes = 0
    let stderrBytes = 0
    let timedOut = false
    let settled = false
    let child: ReturnType<typeof spawn>
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null, error?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exitCode,
        signal,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - started,
        ...(error !== undefined ? { error } : {}),
      })
    }
    const timer = setTimeout(() => {
      timedOut = true
      child?.kill("SIGKILL")
    }, timeoutMs)
    timer.unref?.()
    try {
      child = spawn(command, {
        cwd: options.cwd,
        env,
        shell: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
    } catch (error) {
      finish(null, null, error instanceof Error ? error.message : String(error))
      return
    }
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk
      if (stdoutBytes >= maxBytes) return
      const remaining = maxBytes - stdoutBytes
      stdout += buffer.subarray(0, remaining).toString("utf8")
      stdoutBytes += Math.min(buffer.length, remaining)
    })
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk
      if (stderrBytes >= maxBytes) return
      const remaining = maxBytes - stderrBytes
      stderr += buffer.subarray(0, remaining).toString("utf8")
      stderrBytes += Math.min(buffer.length, remaining)
    })
    child.on("error", (error) => finish(null, null, error.message))
    child.on("close", (code, signal) => {
      finish(code, signal, timedOut ? `hook timed out after ${timeoutMs}ms` : undefined)
    })
    child.stdin?.on("error", () => undefined)
    child.stdin?.end(stdin)
  })
}
