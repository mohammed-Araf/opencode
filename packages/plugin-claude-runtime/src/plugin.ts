// Built-in OpenCode Effect plugin: loads installed Claude Code plugins from ~/.claude on startup,
// projects their commands and function-hook mod commands into OpenCode's command registry, and
// bridges OpenCode tool / session / permission hooks and event-stream events into the Claude host.

import os from "node:os"
import path from "node:path"
import type { CommandDefinition, CommandInvocation } from "@opencode/plugin/effect/command"
import type { PermissionEvaluation } from "@opencode/plugin/effect/permission"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionContext, SessionHooks, SessionIdle } from "@opencode/plugin/effect/session"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { Tool } from "@opencode/schema/tool"
import { Cause, Effect, Stream } from "effect"
import { createOpenCodeHookBridge, type OpenCodeHookBridge } from "./bridge"
import { expandClaudeCommand, toOpenCodeCommand } from "./commands"
import type { OpenCodeHookOutcome } from "./events"
import { setFacadeSession } from "./facade"
import {
  createClaudeRuntimeHost,
  loadClaudeRuntimeHost,
  type ClaudeHookExecutionResult,
  type ClaudeRuntimeHost,
} from "./host"
import type { ClaudeModDispatchError, ClaudeModRuntime } from "./modules"

export const PLUGIN_ID = "opencode.claude-runtime"

/** Environment variable enabling classic shell hook execution (disabled by default for safety). */
export const RUN_CLASSIC_HOOKS_ENV = "OPENCODE_CLAUDE_RUN_HOOKS"
/** Environment variable that disables function-hook mod loading when set to `1` / `true`. */
export const DISABLE_MODS_ENV = "OPENCODE_CLAUDE_DISABLE_MODS"
/** Environment variable that includes plugins disabled in `enabledPlugins` when set to `1` / `true`. */
export const INCLUDE_DISABLED_ENV = "OPENCODE_CLAUDE_INCLUDE_DISABLED"
/** Claude Code standard config directory override (`settings.json`, `plugins/installed_plugins.json`). */
export const CLAUDE_CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR"

const DEFAULT_MAX_STOP_CONTINUATIONS = 3
const PENDING_CONTEXT_LIMIT = 40
const MAX_CONTEXT_CHARS = 20_000

export interface ClaudeRuntimePluginResolvedOptions {
  /** Claude config directory (default `$CLAUDE_CONFIG_DIR` or `~/.claude`). */
  readonly configDir: string
  /** Project directory for `.claude/settings*.json` and classic hook cwd (defaults to the Location directory). */
  readonly projectDir?: string
  /** Execute classic shell hooks (default false; enable with option or `OPENCODE_CLAUDE_RUN_HOOKS=1`). */
  readonly runClassicHooks: boolean
  /** Load function-hook mods (default true; disable with option or `OPENCODE_CLAUDE_DISABLE_MODS=1`). */
  readonly loadMods: boolean
  /** Include plugins disabled in `enabledPlugins` (default false). */
  readonly includeDisabled: boolean
  /** Cap on automatic Stop-hook continuations per user prompt (default 3). */
  readonly maxStopContinuations: number
}

function truthyFlag(value: string | undefined): boolean {
  return value === "1" || value === "true"
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

/** Resolves plugin options and environment flags. Classic shell hooks are off by default. */
export function parseClaudeRuntimePluginOptions(
  input: Readonly<Record<string, unknown>> | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = os.homedir(),
): ClaudeRuntimePluginResolvedOptions {
  const configDir =
    nonEmpty(input?.configDir) ?? nonEmpty(env[CLAUDE_CONFIG_DIR_ENV]) ?? path.join(home, ".claude")
  const projectDir = nonEmpty(input?.projectDir)
  const runClassicHooks =
    typeof input?.runClassicHooks === "boolean" ? input.runClassicHooks : truthyFlag(env[RUN_CLASSIC_HOOKS_ENV])
  const loadMods =
    typeof input?.loadMods === "boolean" ? input.loadMods : !truthyFlag(env[DISABLE_MODS_ENV])
  const includeDisabled =
    typeof input?.includeDisabled === "boolean"
      ? input.includeDisabled
      : truthyFlag(env[INCLUDE_DISABLED_ENV])
  const maxOption = input?.maxStopContinuations
  const maxStopContinuations =
    typeof maxOption === "number" && Number.isFinite(maxOption) && maxOption >= 0
      ? Math.floor(maxOption)
      : DEFAULT_MAX_STOP_CONTINUATIONS
  return {
    configDir,
    ...(projectDir !== undefined ? { projectDir } : {}),
    runClassicHooks,
    loadMods,
    includeDisabled,
    maxStopContinuations,
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function pluginSlug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "claude"
  )
}

function sanitizeCommandName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_:-]/g, "_") || "command"
}

function commandResultText(result: unknown): string | undefined {
  if (typeof result === "string") return result
  const value = record(result)
  if (!value) return undefined
  for (const key of ["text", "drop", "deny"] as const) {
    if (typeof value[key] === "string") return value[key]
  }
  return undefined
}

function textContentOf(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function contentArray(content: Tool.Result["content"]): Tool.Content[] {
  if (content === undefined) return []
  if (typeof content === "string") return [{ type: "text", text: content }]
  return [...content]
}

function applyPostToolUseResult(result: Tool.Result, outcome: OpenCodeHookOutcome): Tool.Result {
  const blockReason =
    outcome.effect === "block" || outcome.effect === "deny" ? outcome.reason : undefined
  const notes = [outcome.additionalContext, blockReason].filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  )
  if (outcome.updatedOutput !== undefined) {
    return {
      ...result,
      content: [
        { type: "text", text: textContentOf(outcome.updatedOutput) },
        ...notes.map((text) => ({ type: "text" as const, text })),
      ],
    }
  }
  if (notes.length === 0) return result
  return {
    ...result,
    content: [...contentArray(result.content), ...notes.map((text) => ({ type: "text" as const, text }))],
  }
}

function errorExtraText(outcome: OpenCodeHookOutcome): string | undefined {
  const notes = [
    ...(outcome.additionalContext ? [outcome.additionalContext] : []),
    ...(outcome.effect === "block" || outcome.effect === "deny"
      ? outcome.reason
        ? [outcome.reason]
        : []
      : []),
  ]
  return notes.length > 0 ? notes.join("\n\n") : undefined
}

function modelId(value: unknown): string | undefined {
  const model = record(value)
  return typeof model?.id === "string" ? model.id : undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function causeText(cause: Cause.Cause<unknown>): string {
  try {
    return errorText(Cause.squash(cause))
  } catch {
    return "unknown cause"
  }
}

export const plugin = define({
  id: PLUGIN_ID,
  effect: Effect.fn("ClaudeRuntimePlugin")(function* (ctx) {
    const options = parseClaudeRuntimePluginOptions(ctx.options, process.env)
    const projectDir = options.projectDir ?? String(ctx.location.directory)

    const loadedHost = yield* Effect.tryPromise({
      try: () =>
        loadClaudeRuntimeHost({
          configDir: options.configDir,
          projectDir,
          includeDisabled: options.includeDisabled,
          runClassicHooks: options.runClassicHooks,
          loadMods: options.loadMods,
          engineOptions: { cwd: projectDir },
        }),
      catch: (error) => error,
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `claude-runtime: failed to load Claude plugin host; continuing with no plugins: ${causeText(cause)}`,
        ).pipe(Effect.as(undefined)),
      ),
    )
    const host: ClaudeRuntimeHost =
      loadedHost ??
      (yield* Effect.promise(() =>
        createClaudeRuntimeHost([], {
          projectDir,
          cwd: projectDir,
          runClassicHooks: false,
          loadMods: false,
          engineOptions: { cwd: projectDir },
        }),
      ))

    for (const warning of host.warnings) yield* Effect.logWarning(`claude-runtime: ${warning}`)
    if (host.plugins.length > 0 || host.mods.length > 0) {
      yield* Effect.logDebug(
        `claude-runtime loaded ${host.plugins.length} plugin(s), ${host.mods.length} mod(s) from ${options.configDir}`,
      )
    }

    const bridge: OpenCodeHookBridge = createOpenCodeHookBridge(host)
    const initializedSessions = new Set<string>()
    const pendingContexts = new Map<string, string[]>()
    const stopContinuations = new Map<string, number>()
    const commandDefs = new Map<string, CommandDefinition>()
    const commandOwners = new Map<string, { readonly runtime: ClaudeModRuntime; readonly modName: string }>()
    const seenModCommands = new Set<string>()

    const syncSession = (sessionID?: string) => {
      if (sessionID === undefined || sessionID === "") return
      for (const runtime of host.runtimes) {
        setFacadeSession(runtime.engine, { id: sessionID, cwd: projectDir })
      }
    }

    const queueContext = (sessionID: string, text: string) => {
      if (text.trim() === "") return
      const list = pendingContexts.get(sessionID) ?? []
      list.push(text.length > MAX_CONTEXT_CHARS ? text.slice(0, MAX_CONTEXT_CHARS) : text)
      while (list.length > PENDING_CONTEXT_LIMIT) list.shift()
      pendingContexts.set(sessionID, list)
    }

    const clearSession = (sessionID: string) => {
      initializedSessions.delete(sessionID)
      pendingContexts.delete(sessionID)
      stopContinuations.delete(sessionID)
    }

    const logHostResult = (result: ClaudeHookExecutionResult | undefined, label: string): Effect.Effect<void> => {
      if (result === undefined) return Effect.void
      const warnings: Effect.Effect<void>[] = []
      for (const classic of result.classic) {
        if (classic.output?.error !== undefined) {
          warnings.push(
            Effect.logWarning(
              `claude-runtime: ${label} classic hook failed (${classic.plugin} ${classic.command}): ${classic.output.error}`,
            ),
          )
        }
      }
      for (const mod of result.mods) {
        for (const error of mod.errors) {
          warnings.push(
            Effect.logWarning(
              `claude-runtime: ${label} mod handler failed (${error.plugin} ${error.event}): ${error.message}`,
            ),
          )
        }
      }
      return warnings.length === 0 ? Effect.void : Effect.forEach(warnings, (warning) => warning, { discard: true })
    }

    const logRuntimeErrors = (
      runtime: ClaudeModRuntime,
      before: number,
      label: string,
    ): Effect.Effect<void> => {
      const fresh: readonly ClaudeModDispatchError[] = runtime.errors.slice(before)
      if (fresh.length === 0) return Effect.void
      return Effect.forEach(
        fresh,
        (error) =>
          Effect.logWarning(
            `claude-runtime: ${label} mod handler failed (${error.plugin} ${error.event}): ${error.message}`,
          ),
        { discard: true },
      )
    }

    const runHost = <A>(work: () => Promise<A>, label: string): Effect.Effect<A | undefined> =>
      Effect.tryPromise({ try: work, catch: (error) => error }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`claude-runtime: ${label} failed: ${causeText(cause)}`).pipe(Effect.as(undefined)),
        ),
      )

    /** Runs one bridge call, logging mod handler failures and classic hook errors reported in its outcome. */
    const runBridge = (
      work: () => Promise<OpenCodeHookOutcome>,
      label: string,
    ): Effect.Effect<OpenCodeHookOutcome | undefined> =>
      Effect.gen(function* () {
        const before = new Map(host.runtimes.map((runtime) => [runtime, runtime.errors.length] as const))
        const outcome = yield* runHost(work, label)
        for (const [runtime, count] of before) yield* logRuntimeErrors(runtime, count, label)
        if (outcome?.error !== undefined) {
          yield* Effect.logWarning(`claude-runtime: ${label} hook reported an error: ${outcome.error}`)
        }
        return outcome
      })

    const refreshModCommands: Effect.Effect<void> = Effect.gen(function* () {
      if (!options.loadMods) return
      let changed = false
      for (const runtime of host.runtimes) {
        for (const [modName, registered] of runtime.engine.commands) {
          const seenKey = `${runtime.mod.plugin}\u0000${runtime.mod.module}\u0000${modName}`
          if (seenModCommands.has(seenKey)) continue
          seenModCommands.add(seenKey)
          const baseName = sanitizeCommandName(modName)
          let opencodeName = baseName
          if (commandDefs.has(opencodeName)) opencodeName = `${pluginSlug(runtime.mod.plugin)}:${baseName}`
          if (commandDefs.has(opencodeName)) {
            yield* Effect.logWarning(
              `claude-runtime: skipping duplicate mod command ${modName} from ${runtime.mod.plugin}`,
            )
            continue
          }
          const description =
            registered.description && registered.description.trim() !== ""
              ? registered.description
              : `Claude command from ${runtime.mod.plugin}`
          const fullDescription =
            registered.argumentHint && !description.includes(registered.argumentHint)
              ? `${description} — args: ${registered.argumentHint}`
              : description
          const definition: CommandDefinition = {
            name: opencodeName,
            description: fullDescription,
            execute: (input) => executeModCommand(runtime, modName, opencodeName, input),
          }
          commandDefs.set(opencodeName, definition)
          commandOwners.set(opencodeName, { runtime, modName })
          changed = true
        }
      }
      if (changed) yield* ctx.command.reload()
    })

    const ensureSession = (sessionID: string, source = "startup"): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (initializedSessions.has(sessionID)) return
        initializedSessions.add(sessionID)
        syncSession(sessionID)
        const result = yield* runHost(
          () => host.handleClaudeEvent("SessionStart", { source }, { sessionID, cwd: projectDir }),
          "SessionStart",
        )
        yield* logHostResult(result, "SessionStart")
        if (result === undefined) {
          initializedSessions.delete(sessionID)
          return
        }
        yield* refreshModCommands
      })

    const executeModCommand = (
      runtime: ClaudeModRuntime,
      modName: string,
      opencodeName: string,
      input: CommandInvocation,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* ensureSession(input.sessionID)
        syncSession(input.sessionID)
        const before = runtime.errors.length
        const result = yield* runHost(
          () =>
            runtime.dispatch("command.run", {
              command: modName,
              args: input.prompt.text,
              origin: { kind: "composer" },
              presentation: { isFullscreen: false, columns: 80 },
            }),
          `command /${opencodeName}`,
        )
        yield* logRuntimeErrors(runtime, before, `command /${opencodeName}`)
        const text = commandResultText(result)
        if (text !== undefined && text.trim() !== "") {
          yield* ctx.session
            .synthetic({
              sessionID: input.sessionID,
              text,
              description: `/${opencodeName}`,
              resume: false,
              metadata: { source: "claude-runtime", plugin: runtime.mod.plugin, command: modName },
            })
            .pipe(Effect.ignore)
        }
        yield* refreshModCommands
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`claude-runtime: command /${opencodeName} failed: ${causeText(cause)}`).pipe(Effect.asVoid),
        ),
      )

    // Project markdown commands shipped by loaded Claude plugins under `<plugin-slug>:<command>`.
    for (const plugin of host.plugins) {
      for (const command of plugin.commands) {
        const projected = toOpenCodeCommand(command, { namespace: pluginSlug(plugin.name) })
        const name = sanitizeCommandName(projected.name)
        if (commandDefs.has(name)) continue
        commandDefs.set(name, {
          name,
          description:
            projected.description !== "" ? projected.description : `Claude command from ${plugin.name}`,
          execute: (input) =>
            Effect.gen(function* () {
              const text = expandClaudeCommand(command, input.prompt.text, { pluginRoot: plugin.directory })
              yield* ctx.session
                .prompt({
                  ...input.prompt,
                  sessionID: input.sessionID,
                  text,
                  delivery: input.delivery,
                })
                .pipe(Effect.asVoid)
            }),
        })
      }
    }
    yield* ctx.command.transform((editor) => {
      for (const definition of commandDefs.values()) editor.add(definition)
    })

    const handleOpenCodeEvent = (event: { readonly type: string; readonly data?: unknown }): Effect.Effect<void> =>
      Effect.gen(function* () {
        const data = record(event.data) ?? {}
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
        if (sessionID === undefined || sessionID === "") return
        switch (event.type) {
          case "session.created": {
            const parentID = typeof data.parentID === "string" ? data.parentID : undefined
            if (parentID !== undefined && parentID !== "") {
              syncSession(parentID)
              const result = yield* runHost(
                () =>
                  host.handleClaudeEvent(
                    "SubagentStart",
                    {
                      agent_id: sessionID,
                      agent_type: typeof data.agent === "string" ? data.agent : "",
                      ...(modelId(data.model) !== undefined ? { model: modelId(data.model) } : {}),
                    },
                    { sessionID: parentID, cwd: projectDir },
                  ),
                "SubagentStart",
              )
              yield* logHostResult(result, "SubagentStart")
              return
            }
            yield* ensureSession(sessionID, "startup")
            return
          }
          case "session.compaction.started": {
            syncSession(sessionID)
            const result = yield* runHost(
              () =>
                host.handleClaudeEvent(
                  "PreCompact",
                  { trigger: data.reason === "auto" ? "auto" : "manual" },
                  { sessionID, cwd: projectDir },
                ),
              "PreCompact",
            )
            yield* logHostResult(result, "PreCompact")
            yield* refreshModCommands
            return
          }
          case "session.execution.interrupted":
          case "session.deleted": {
            syncSession(sessionID)
            const reason =
              event.type === "session.execution.interrupted" && typeof data.reason === "string"
                ? data.reason
                : "other"
            const result = yield* runHost(
              () => host.handleClaudeEvent("SessionEnd", { reason }, { sessionID, cwd: projectDir }),
              "SessionEnd",
            )
            yield* logHostResult(result, "SessionEnd")
            clearSession(sessionID)
            return
          }
          default:
            return
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`claude-runtime: event handling failed (${event.type}): ${causeText(cause)}`).pipe(
            Effect.asVoid,
          ),
        ),
      )

    yield* ctx.event
      .subscribe({
        types: ["session.created", "session.compaction.started", "session.execution.interrupted", "session.deleted"],
      })
      .pipe(
        Stream.runForEach((event) => handleOpenCodeEvent(event)),
        Effect.forkScoped({ startImmediately: true }),
      )

    yield* ctx.session.hook("context", (event: SessionContext) =>
      Effect.sync(() => {
        const pending = pendingContexts.get(event.sessionID)
        if (!pending || pending.length === 0) return
        pendingContexts.delete(event.sessionID)
        event.system.push({
          type: "text",
          text: `Claude hook context:\n\n${pending.join("\n\n")}`,
        })
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`claude-runtime: context injection failed: ${causeText(cause)}`).pipe(Effect.asVoid),
        ),
      ),
    )

    yield* ctx.session.hook("prompt", (event: SessionHooks["prompt"]) =>
      Effect.gen(function* () {
        stopContinuations.delete(event.sessionID)
        yield* ensureSession(event.sessionID)
        syncSession(event.sessionID)
        const outcome = yield* runBridge(
          () =>
            bridge.userPromptSubmit({
              sessionID: event.sessionID,
              prompt: event.prompt.text,
              cwd: projectDir,
            }),
          "UserPromptSubmit",
        )
        if (!outcome) return
        if (outcome.additionalContext !== undefined) queueContext(event.sessionID, outcome.additionalContext)
        if (outcome.effect === "block" || outcome.effect === "deny") {
          const reason = outcome.reason ?? "blocked by Claude UserPromptSubmit hook"
          yield* Effect.logWarning(
            `claude-runtime: UserPromptSubmit hook blocked a prompt for ${event.sessionID} (OpenCode prompt hooks cannot cancel; showing notice): ${reason}`,
          )
          yield* ctx.session
            .synthetic({
              sessionID: event.sessionID,
              text: `Claude hook blocked this prompt: ${reason}`,
              description: "Claude hook notice",
              resume: false,
              metadata: { source: "claude-runtime", blocked: true },
            })
            .pipe(Effect.ignore)
        }
        if (outcome.systemMessage !== undefined) yield* Effect.logInfo(`claude-runtime: ${outcome.systemMessage}`)
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`claude-runtime: UserPromptSubmit handling failed: ${causeText(cause)}`).pipe(Effect.asVoid),
        ),
      ),
    )

    yield* ctx.session.hook("experimental.idle", (event: SessionIdle) =>
      Effect.gen(function* () {
        if (event.background.length > 0) return
        yield* ensureSession(event.sessionID)
        syncSession(event.sessionID)
        const count = stopContinuations.get(event.sessionID) ?? 0
        const outcome = yield* runBridge(
          () => bridge.stop({ sessionID: event.sessionID, stopHookActive: count > 0, cwd: projectDir }),
          "Stop",
        )
        if (!outcome) return
        if (outcome.additionalContext !== undefined) queueContext(event.sessionID, outcome.additionalContext)
        if (outcome.effect !== "block" && outcome.effect !== "deny") return
        const reason = outcome.reason ?? outcome.systemMessage
        if (reason === undefined || reason.trim() === "") {
          yield* Effect.logWarning(`claude-runtime: Stop hook blocked without a reason for ${event.sessionID}`)
          return
        }
        if (count >= options.maxStopContinuations) {
          yield* Effect.logWarning(
            `claude-runtime: Stop hook continuation limit reached for ${event.sessionID} (${options.maxStopContinuations}): ${reason}`,
          )
          return
        }
        stopContinuations.set(event.sessionID, count + 1)
        yield* ctx.session
          .synthetic({
            sessionID: event.sessionID,
            text: reason,
            description: "Claude Stop hook",
            metadata: { source: "claude-runtime", hook: "Stop" },
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                `claude-runtime: failed to admit Stop hook continuation: ${causeText(cause)}`,
              ).pipe(Effect.asVoid),
            ),
          )
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`claude-runtime: Stop handling failed: ${causeText(cause)}`).pipe(Effect.asVoid),
        ),
      ),
    )

    yield* ctx.permission.hook("evaluate", (event: PermissionEvaluation) =>
      Effect.gen(function* () {
        yield* ensureSession(event.sessionID)
        syncSession(event.sessionID)
        const outcome = yield* runBridge(
          () =>
            bridge.permissionRequest({
              sessionID: event.sessionID,
              tool: event.action,
              input: { resources: event.resources, metadata: event.metadata },
              cwd: projectDir,
            }),
          "PermissionRequest",
        )
        if (!outcome) return
        if (outcome.additionalContext !== undefined) queueContext(event.sessionID, outcome.additionalContext)
        if (outcome.effect === "deny") {
          event.effect = "deny"
          if (outcome.reason !== undefined) event.message = outcome.reason
          return
        }
        if (outcome.effect === "ask") {
          event.effect = "ask"
          if (outcome.reason !== undefined) event.message = outcome.reason
          return
        }
        if (outcome.effect === "allow") event.effect = "allow"
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`claude-runtime: PermissionRequest handling failed: ${causeText(cause)}`).pipe(Effect.asVoid),
        ),
      ),
    )

    yield* ctx.tool.hook("execute.before", (event: ToolHooks["execute.before"]) =>
      Effect.gen(function* () {
        yield* ensureSession(event.sessionID)
        syncSession(event.sessionID)
        const outcome = yield* runBridge(
          () =>
            bridge.preToolUse({
              sessionID: event.sessionID,
              tool: event.tool,
              id: String(event.id),
              input: event.input,
              cwd: projectDir,
            }),
          `PreToolUse ${event.tool}`,
        )
        if (!outcome) return
        if (outcome.additionalContext !== undefined) queueContext(event.sessionID, outcome.additionalContext)
        if (outcome.systemMessage !== undefined) yield* Effect.logInfo(`claude-runtime: ${outcome.systemMessage}`)
        if (outcome.effect === "deny" || outcome.effect === "block") {
          return yield* Effect.fail(
            new Tool.Error({
              message: outcome.reason ?? "Blocked by Claude PreToolUse hook",
              metadata: { source: "claude-runtime", tool: event.tool },
            }),
          )
        }
        if (outcome.updatedInput !== undefined) event.input = outcome.updatedInput
        if (outcome.effect === "ask") {
          yield* Effect.logWarning(
            `claude-runtime: PreToolUse hook requested ask for ${event.tool} in ${event.sessionID}; continuing without a prompt (${outcome.reason ?? "no reason"})`,
          )
        }
      }).pipe(
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause)
          if (error instanceof Tool.Error) return Effect.fail(error)
          return Effect.logWarning(`claude-runtime: PreToolUse handling failed: ${causeText(cause)}`).pipe(Effect.asVoid)
        }),
      ),
    )

    yield* ctx.tool.hook("execute.after", (event: ToolHooks["execute.after"]) =>
      Effect.gen(function* () {
        yield* ensureSession(event.sessionID)
        syncSession(event.sessionID)
        const status = event.status
        const outcome = yield* runBridge(
          () =>
            status === "completed"
              ? bridge.postToolUse({
                  sessionID: event.sessionID,
                  tool: event.tool,
                  id: String(event.id),
                  input: event.input,
                  status: "completed",
                  result: {
                    output: event.result.output,
                    content: event.result.content,
                    metadata: event.result.metadata,
                  },
                  cwd: projectDir,
                })
              : bridge.postToolUse({
                  sessionID: event.sessionID,
                  tool: event.tool,
                  id: String(event.id),
                  input: event.input,
                  status: "error",
                  error: event.error.message,
                  cwd: projectDir,
                }),
          status === "completed" ? `PostToolUse ${event.tool}` : `PostToolUseFailure ${event.tool}`,
        )
        if (!outcome) return
        if (outcome.additionalContext !== undefined) queueContext(event.sessionID, outcome.additionalContext)
        if (outcome.systemMessage !== undefined) yield* Effect.logInfo(`claude-runtime: ${outcome.systemMessage}`)
        if (event.status === "completed") {
          const updated = applyPostToolUseResult(event.result, outcome)
          if (updated !== event.result) event.result = updated
          return
        }
        const extra = errorExtraText(outcome)
        if (extra !== undefined) {
          event.error = new Tool.Error({
            message: `${event.error.message}\n\n${extra}`,
            ...(event.error.error !== undefined ? { error: event.error.error } : {}),
            ...(event.error.metadata !== undefined ? { metadata: event.error.metadata } : {}),
          })
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`claude-runtime: PostToolUse handling failed: ${causeText(cause)}`).pipe(Effect.asVoid),
        ),
      ),
    )
  }),
})

export default plugin
