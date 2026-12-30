// Runtime host: combines loaded plugins, classic command hooks, function-hook mod runtimes,
// statusLine sources and usage rendering behind one `handleClaudeEvent` entry point that returns
// an OpenCode-facing outcome.

import {
  buildClaudeHookInput,
  hookOutputToOpenCodeOutcome,
  mergeOpenCodeHookOutcomes,
  parseClaudeHookOutput,
  type ClaudeHookContext,
  type ClaudeHookEvent,
  type ClaudeHookInput,
  type NormalizedClaudeHookOutput,
  type OpenCodeHookOutcome,
} from "./events"
import {
  matchesClassicHookEntry,
  runCommandHook,
  type ClaudeCommandHookSpec,
  type CommandHookRunResult,
} from "./hooks"
import {
  defaultUserConfig,
  loadClaudeRuntimeSnapshot,
  resolveClaudeStatusLine,
  type ClaudeRuntimeSnapshot,
  type ClaudeStatusLineSource,
  type LoadClaudeRuntimeOptions,
  type LoadedClaudePlugin,
} from "./loader"
import {
  createClaudeModRuntime,
  loadClaudeFunctionMod,
  type ClaudeModDispatchError,
  type ClaudeModRuntime,
  type LoadedClaudeMod,
} from "./modules"
import type { FacadeEngineOptions } from "./facade"
import {
  normalizeStatusLineUsage,
  renderStatusLineUsage,
  type NormalizedStatusLineUsage,
  type StatusLineRenderOptions,
  type StatusLineUsageInput,
} from "./usage"

export interface ClaudeClassicHookResult {
  readonly plugin: string
  readonly command: string
  readonly hook: ClaudeCommandHookSpec
  readonly run?: CommandHookRunResult
  readonly output?: NormalizedClaudeHookOutput
}

export interface ClaudeModEventResult {
  readonly plugin: string
  readonly module: string
  readonly results: readonly { readonly event: string; readonly result: unknown }[]
  readonly errors: readonly ClaudeModDispatchError[]
}

export interface ClaudeHookExecutionResult {
  readonly event: ClaudeHookEvent
  readonly payload: ClaudeHookInput
  readonly classic: readonly ClaudeClassicHookResult[]
  readonly mods: readonly ClaudeModEventResult[]
  readonly outputs: readonly NormalizedClaudeHookOutput[]
  readonly outcome: OpenCodeHookOutcome
}

export interface ClaudeRuntimeHostOptions {
  readonly configDir?: string
  readonly projectDir?: string
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Execute classic command hooks (default true). When false, classic definitions are parsed but not run. */
  readonly runClassicHooks?: boolean
  /** Load and register function-hook modules (default true). */
  readonly loadMods?: boolean
  /** Per-plugin option overrides merged over manifest `userConfig` defaults. */
  readonly userConfig?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  /** Facade engine options applied to every mod runtime (e.g. `manualTimers: true`). */
  readonly engineOptions?: FacadeEngineOptions
  /** Override how classic command hooks execute (tests, sandboxing). */
  readonly commandRunner?: (
    spec: ClaudeCommandHookSpec,
    input: ClaudeHookInput,
    plugin: LoadedClaudePlugin,
  ) => Promise<CommandHookRunResult>
  readonly statusLineSources?: readonly ClaudeStatusLineSource[]
  readonly warnings?: readonly string[]
}

export interface ClaudeRuntimeHost {
  readonly plugins: readonly LoadedClaudePlugin[]
  readonly mods: readonly LoadedClaudeMod[]
  readonly runtimes: readonly ClaudeModRuntime[]
  readonly statusLineSources: readonly ClaudeStatusLineSource[]
  readonly statusLine?: ClaudeStatusLineSource
  readonly warnings: readonly string[]
  handleClaudeEvent(
    event: ClaudeHookEvent,
    fields?: Readonly<Record<string, unknown>>,
    context?: ClaudeHookContext,
  ): Promise<ClaudeHookExecutionResult>
  modRuntime(pluginName: string): ClaudeModRuntime | undefined
  statusLineUsage(input?: StatusLineUsageInput): NormalizedStatusLineUsage
  renderStatusLine(input?: StatusLineUsageInput, options?: StatusLineRenderOptions): string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Converts a function-hook result (e.g. `{ drop }`, `{ deny }`, `{ result }`) into an OpenCode hook outcome. */
export function modResultToOutcome(
  event: ClaudeHookEvent,
  results: readonly { readonly event: string; readonly result: unknown }[],
): OpenCodeHookOutcome | undefined {
  const outcomes: OpenCodeHookOutcome[] = []
  for (const item of results) {
    const value = record(item.result)
    if (!value) continue
    const deny = typeof value.deny === "string" ? value.deny : undefined
    const drop = typeof value.drop === "string" ? value.drop : undefined
    const blockReason =
      typeof value.block === "string" ? value.block : value.block === true ? (typeof value.reason === "string" ? value.reason : "blocked by mod") : undefined
    const updatedInput = value.updatedInput
    const updatedOutput = value.updatedOutput
    const additionalContext = typeof value.additionalContext === "string" ? value.additionalContext : undefined
    if (deny !== undefined) {
      const blockingEvent = event === "Stop" || event === "SubagentStop" || event === "UserPromptSubmit"
      outcomes.push({ effect: blockingEvent ? "block" : "deny", continue: false, reason: deny })
      continue
    }
    if (drop !== undefined) {
      outcomes.push({ effect: "block", continue: false, reason: drop })
      continue
    }
    if (blockReason !== undefined) {
      outcomes.push({ effect: "block", continue: false, reason: blockReason })
      continue
    }
    if (
      updatedInput !== undefined ||
      updatedOutput !== undefined ||
      additionalContext !== undefined ||
      value.continue === false
    ) {
      outcomes.push({
        effect: event === "PreToolUse" && updatedInput !== undefined ? "allow" : "continue",
        continue: value.continue !== false,
        ...(updatedInput !== undefined ? { updatedInput } : {}),
        ...(updatedOutput !== undefined ? { updatedOutput } : {}),
        ...(additionalContext !== undefined ? { additionalContext } : {}),
      })
    }
  }
  return outcomes.length > 0 ? mergeOpenCodeHookOutcomes(outcomes) : undefined
}

/** Loads plugins, function-hook mods, classic hooks and statusLine sources into a runtime host. */
export async function createClaudeRuntimeHost(
  plugins: readonly LoadedClaudePlugin[],
  options: ClaudeRuntimeHostOptions = {},
): Promise<ClaudeRuntimeHost> {
  const warnings = [...(options.warnings ?? [])]
  const mods: LoadedClaudeMod[] = []
  const runtimes: ClaudeModRuntime[] = []
  if (options.loadMods !== false) {
    for (const plugin of plugins) {
      const baseOptions = defaultUserConfig(plugin.userConfig)
      const overrides = options.userConfig?.[plugin.name]
      const userConfig = { ...baseOptions, ...(overrides ?? {}) }
      for (const moduleRef of plugin.modules) {
        const mod = await loadClaudeFunctionMod(plugin, moduleRef, { userConfig })
        mods.push(mod)
        if (mod.status !== "registered") {
          warnings.push(`${plugin.name}: ${moduleRef.raw}: ${mod.status}${mod.error ? ` (${mod.error})` : ""}`)
        }
        if (mod.registry) {
          runtimes.push(
            createClaudeModRuntime(mod, {
              ...(options.engineOptions ? { engineOptions: options.engineOptions } : {}),
            }),
          )
        }
      }
    }
  }
  const statusLineSources = options.statusLineSources ?? []
  const statusLine = resolveClaudeStatusLine(statusLineSources)
  const classicEnabled = options.runClassicHooks !== false
  const cwd = options.cwd ?? options.projectDir

  const host: ClaudeRuntimeHost = {
    plugins,
    mods,
    runtimes,
    statusLineSources,
    ...(statusLine ? { statusLine } : {}),
    warnings,
    async handleClaudeEvent(event, fields = {}, context = {}) {
      const payload = buildClaudeHookInput(event, fields, context)
      const classic: ClaudeClassicHookResult[] = []
      const modsResults: ClaudeModEventResult[] = []
      const outputs: NormalizedClaudeHookOutput[] = []
      const outcomes: OpenCodeHookOutcome[] = []

      if (classicEnabled) {
        for (const plugin of plugins) {
          const entries = plugin.hooks.events[event] ?? []
          for (const entry of entries) {
            if (!matchesClassicHookEntry(entry, event, payload)) continue
            for (const hook of entry.hooks) {
              if (hook.type !== "command") continue
              const run = options.commandRunner
                ? await options.commandRunner(hook, payload, plugin)
                : await runCommandHook(hook, payload, {
                    ...(cwd !== undefined || payload.cwd !== "" ? { cwd: payload.cwd || cwd } : {}),
                    ...(options.env !== undefined ? { env: options.env } : {}),
                    pluginRoot: plugin.directory,
                    ...(options.projectDir !== undefined ? { projectDir: options.projectDir } : {}),
                  })
              const exitCode = run.timedOut ? 124 : (run.exitCode ?? 1)
              const parsed = parseClaudeHookOutput(event, run.stdout, { exitCode, stderr: run.stderr })
              const output = run.error !== undefined ? { ...parsed, error: run.error } : parsed
              classic.push({ plugin: plugin.name, command: hook.command, hook, run, output })
              outputs.push(output)
              outcomes.push(hookOutputToOpenCodeOutcome(event, output))
            }
          }
        }
      }

      for (const runtime of runtimes) {
        const before = runtime.errors.length
        const results = await runtime.dispatchClaudeEvent(event, payload)
        const errors = runtime.errors.slice(before)
        modsResults.push({ plugin: runtime.mod.plugin, module: runtime.mod.module, results, errors })
        const outcome = modResultToOutcome(event, results)
        if (outcome) outcomes.push(outcome)
      }

      return {
        event,
        payload,
        classic,
        mods: modsResults,
        outputs,
        outcome: mergeOpenCodeHookOutcomes(outcomes),
      }
    },
    modRuntime(pluginName) {
      return runtimes.find((runtime) => runtime.mod.plugin === pluginName)
    },
    statusLineUsage(input = {}) {
      return normalizeStatusLineUsage(input)
    },
    renderStatusLine(input = {}, renderOptions) {
      return renderStatusLineUsage(normalizeStatusLineUsage(input), renderOptions)
    },
  }
  return host
}

export interface LoadClaudeRuntimeHostOptions extends LoadClaudeRuntimeOptions, ClaudeRuntimeHostOptions {}

/** Loads a snapshot from disk and builds a runtime host in one call. */
export async function loadClaudeRuntimeHost(options: LoadClaudeRuntimeHostOptions = {}): Promise<ClaudeRuntimeHost> {
  const snapshot: ClaudeRuntimeSnapshot = loadClaudeRuntimeSnapshot(options)
  return createClaudeRuntimeHost(snapshot.plugins, {
    ...options,
    statusLineSources: snapshot.statusLineSources,
    warnings: snapshot.warnings,
  })
}
