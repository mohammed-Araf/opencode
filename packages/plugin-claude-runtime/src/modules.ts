// Function-hook mod loader and event dispatcher. Loads a Claude Code mod's register module through
// Bun's runtime plugin API with `claude-code` aliased to `claude-code-module.ts`, calls
// `register(on, options)`, records subscriptions and UI expectations, and dispatches engine events
// (including async generator handlers that `yield* next(e)`).

import { realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  buildClaudeHookInput,
  type ClaudeHookEvent,
  type ClaudeHookInput,
} from "./events"
import {
  Fragment,
  createFacadeEngine,
  h,
  type FacadeEngine,
  type FacadeEngineOptions,
} from "./facade"
import type { ClaudeModuleRef } from "./hooks"
import type { LoadedClaudePlugin } from "./loader"

export type FacadeNext = (event?: Record<string, unknown>) => unknown
export type FacadeHandler = (engine: FacadeEngine, event: Record<string, unknown>, next: FacadeNext) => unknown

export interface HookRegistration {
  readonly event: string
  readonly matcher?: Readonly<Record<string, unknown>>
  readonly index: number
}

interface StoredHookRegistration extends HookRegistration {
  readonly handler: FacadeHandler
}

export interface FacadeRegistry {
  on: (event: string, matcherOrHandler: unknown, maybeHandler?: unknown) => void
  list(): readonly HookRegistration[]
  matching(event: string, payload: Readonly<Record<string, unknown>>): readonly StoredHookRegistration[]
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function matchesValue(expected: unknown, actual: unknown): boolean {
  if (expected instanceof RegExp) return expected.test(actual === undefined || actual === null ? "" : String(actual))
  if (Array.isArray(expected)) return expected.some((item) => matchesValue(item, actual))
  return expected === actual
}

/** Matcher objects in `on(event, { tool: /^Grep$/, ... }, handler)`: every key must match. */
export function matchesFunctionHookMatcher(
  matcher: Readonly<Record<string, unknown>> | undefined,
  payload: Readonly<Record<string, unknown>>,
): boolean {
  if (!matcher) return true
  return Object.entries(matcher).every(([key, expected]) => matchesValue(expected, payload[key]))
}

/** Creates the `on(...)` registry handed to a mod's `register(on, options)`. */
export function createFacadeRegistry(): FacadeRegistry {
  const registrations: StoredHookRegistration[] = []
  const on = (event: string, matcherOrHandler: unknown, maybeHandler?: unknown) => {
    if (typeof event !== "string" || event.trim() === "") throw new TypeError("claude-code on(): event name must be a string")
    const hasMatcher = typeof matcherOrHandler !== "function"
    const handler = hasMatcher ? maybeHandler : matcherOrHandler
    if (typeof handler !== "function") throw new TypeError(`claude-code on("${event}"): handler must be a function`)
    const matcher = hasMatcher ? record(matcherOrHandler) : undefined
    if (hasMatcher && matcherOrHandler !== undefined && matcher === undefined) {
      throw new TypeError(`claude-code on("${event}"): matcher must be an object`)
    }
    registrations.push({
      event,
      ...(matcher ? { matcher } : {}),
      index: registrations.length,
      handler: handler as FacadeHandler,
    })
  }
  return {
    on,
    list: () =>
      registrations.map(({ event, matcher, index }) => ({
        event,
        ...(matcher ? { matcher } : {}),
        index,
      })),
    matching: (event, payload) =>
      registrations.filter((registration) => registration.event === event && matchesFunctionHookMatcher(registration.matcher, payload)),
  }
}

/** Host results a function-hook chain falls back to when no mod handles the event. */
export function defaultFunctionHookResult(event: string, payload: Readonly<Record<string, unknown>>): unknown {
  switch (event) {
    case "session.start":
      return { cwd: typeof payload.cwd === "string" ? payload.cwd : "" }
    case "session.end":
      return { sessionId: typeof payload.sessionId === "string" ? payload.sessionId : "" }
    case "classic.SessionStart":
      return {}
    case "prompt.submit":
      return { text: typeof payload.text === "string" ? payload.text : "" }
    case "tool.call":
      return { isError: false }
    case "command.run":
      return { text: "" }
    case "turn.step":
      return {
        turnId: typeof payload.turnId === "string" ? payload.turnId : "",
        index: typeof payload.index === "number" ? payload.index : 0,
        answer: "",
        toolUses: [],
        stopReason: "end_turn",
        usage: null,
      }
    case "turn.complete":
      return { text: typeof payload.answer === "string" ? payload.answer : "" }
    case "session.compact":
      return { messages: payload.messages ?? [] }
    case "agent.spawn":
      return { agentId: typeof payload.tool_use_id === "string" ? payload.tool_use_id : "", model: "" }
    case "ui.render":
      return { type: "engine", props: {} }
    default:
      return { value: undefined }
  }
}

const NEXT_REQUEST = Symbol("claude-code.next")

interface NextRequest {
  readonly [NEXT_REQUEST]: true
  readonly run: () => Promise<unknown>
}

function isNextRequest(value: unknown): value is NextRequest {
  return typeof value === "object" && value !== null && NEXT_REQUEST in value
}

function isGeneratorFunction(fn: FacadeHandler): boolean {
  const tag = Object.prototype.toString.call(fn)
  return tag === "[object AsyncGeneratorFunction]" || tag === "[object GeneratorFunction]"
}

async function runGeneratorHandler(
  handler: FacadeHandler,
  engine: FacadeEngine,
  payload: Record<string, unknown>,
  downstream: (nextPayload: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  const next = (nextPayload?: Record<string, unknown>): unknown => {
    const run = () => downstream(nextPayload ?? payload)
    let phase = 0
    return {
      [Symbol.iterator]() {
        return this
      },
      next(value?: unknown) {
        if (phase === 0) {
          phase = 1
          const request: NextRequest = { [NEXT_REQUEST]: true, run }
          return { done: false as const, value: request }
        }
        return { done: true as const, value }
      },
      return(value?: unknown) {
        return { done: true as const, value }
      },
    }
  }
  const iterator = handler(engine, payload, next as FacadeNext) as
    | AsyncGenerator<unknown, unknown, unknown>
    | Generator<unknown, unknown, unknown>
  let step = await iterator.next()
  while (!step.done) {
    if (isNextRequest(step.value)) {
      const result = await step.value.run()
      step = await iterator.next(result)
      continue
    }
    step = await iterator.next(step.value)
  }
  return step.value
}

async function invokePipeline(
  entries: readonly StoredHookRegistration[],
  index: number,
  engine: FacadeEngine,
  payload: Record<string, unknown>,
  terminal: (payload: Record<string, unknown>) => unknown,
): Promise<unknown> {
  const entry = entries[index]
  if (!entry) return terminal(payload)
  const downstream = (nextPayload: Record<string, unknown> = payload) =>
    invokePipeline(entries, index + 1, engine, nextPayload, terminal)
  const next: FacadeNext = (nextPayload) => downstream(nextPayload ?? payload)
  if (isGeneratorFunction(entry.handler)) return runGeneratorHandler(entry.handler, engine, payload, downstream)
  return await entry.handler(engine, payload, next)
}

// ---------------------------------------------------------------------------
// Loading

export type ModLoadStatus = "registered" | "missing" | "error" | "unsupported-runtime" | "no-register"

export type ModUiRegion = "above-prompt" | "statusline" | "pane" | "transcript" | "footer" | "dialog" | "other"

export interface ModUiExpectation {
  readonly event: string
  readonly kind: "render" | "interaction" | "extension"
  readonly component?: string
  readonly requestId?: string
  readonly region?: ModUiRegion
  readonly matcher?: Readonly<Record<string, unknown>>
}

export interface LoadedClaudeMod {
  readonly plugin: string
  readonly pluginDirectory: string
  readonly module: string
  readonly raw: string
  readonly status: ModLoadStatus
  readonly error?: string
  readonly registry?: FacadeRegistry
  readonly registrations: readonly HookRegistration[]
  readonly uiExpectations: readonly ModUiExpectation[]
}

export interface LoadClaudeModOptions {
  /** Options passed as the second `register(on, options)` argument. */
  readonly userConfig?: Readonly<Record<string, unknown>>
  /** Add a cache-busting query so a module is re-evaluated (tests). */
  readonly fresh?: boolean
}

/** Maps a function-hook UI component name to the region a mod UI adapter would place it in. */
export function modUiRegionForComponent(component: string): ModUiRegion {
  switch (component) {
    case "AbovePrompt":
      return "above-prompt"
    case "Spinner":
    case "TurnDuration":
      return "footer"
    case "Pane":
      return "pane"
    case "ToolUse":
    case "ToolResult":
    case "ToolGroup":
    case "UserMessage":
    case "AssistantMessage":
    case "CommandOutput":
      return "transcript"
    case "AskUserQuestion":
      return "dialog"
    default:
      return component.toLowerCase().includes("status") ? "statusline" : "other"
  }
}

const UI_EVENTS: Readonly<Record<string, ModUiExpectation["kind"]>> = {
  "ui.render": "render",
  "ui.focus": "interaction",
  "ui.scroll": "interaction",
  "ui.message": "interaction",
  "ui.invalidate": "interaction",
  "prompt.compose": "interaction",
  "engine.create": "extension",
}

/** Extracts the UI surface a mod expects from its `on(...)` registrations. */
export function extractUiExpectations(registrations: readonly HookRegistration[]): ModUiExpectation[] {
  const expectations: ModUiExpectation[] = []
  for (const registration of registrations) {
    const kind = UI_EVENTS[registration.event]
    if (!kind) continue
    const matcher = registration.matcher
    const component = typeof matcher?.component === "string" ? matcher.component : undefined
    const requestId = typeof matcher?.requestId === "string" ? matcher.requestId : undefined
    expectations.push({
      event: registration.event,
      kind,
      ...(component !== undefined ? { component } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      ...(component !== undefined ? { region: modUiRegionForComponent(component) } : {}),
      ...(matcher ? { matcher } : {}),
    })
  }
  return expectations
}

interface BunRuntimePluginBuilder {
  onResolve(
    options: { readonly filter: RegExp },
    callback: (args: {
      readonly path: string
      readonly importer?: string
    }) => { readonly path: string } | undefined,
  ): void
}

interface BunRuntimePluginHost {
  plugin(options: { readonly name: string; readonly setup: (build: BunRuntimePluginBuilder) => void }): void
}

function bunRuntimePluginHost(): BunRuntimePluginHost | undefined {
  const bun = (globalThis as { readonly Bun?: unknown }).Bun
  if (typeof bun !== "object" || bun === null) return undefined
  const plugin = (bun as { readonly plugin?: unknown }).plugin
  if (typeof plugin !== "function") return undefined
  return bun as BunRuntimePluginHost
}

let aliasRegistered = false
const facadeImportRoots = new Set<string>()

/**
 * Allows the `claude-code` / `react` aliases for files inside a Claude plugin directory, so real
 * React imports elsewhere in the host process are left alone.
 */
export function allowClaudeFacadeImports(directory: string): void {
  const resolved = path.resolve(directory)
  facadeImportRoots.add(resolved)
  try {
    // Bun resolves module importers through symlinks (for example /var -> /private/var on macOS).
    facadeImportRoots.add(realpathSync(resolved))
  } catch {
    // Directory missing: the resolved path is all we have.
  }
}

function importerAllowed(importer: string | undefined): boolean {
  if (importer === undefined || facadeImportRoots.size === 0) return false
  let file = importer
  if (file.startsWith("file://")) {
    try {
      file = fileURLToPath(file)
    } catch {
      return false
    }
  }
  let normalized = path.resolve(file)
  try {
    normalized = realpathSync(normalized)
  } catch {
    // Keep the resolved path for virtual or not-yet-written importers.
  }
  for (const root of facadeImportRoots) {
    if (normalized === root || normalized.startsWith(root + path.sep)) return true
  }
  return false
}

/**
 * Installs global `h` / `Fragment` / `React.createElement` and aliases `claude-code`, `react` and
 * `react/jsx-runtime` (automatic JSX runtime) to the facade so function-hook mods import cleanly.
 */
export function installClaudeFacadeRuntime(): boolean {
  const globals = globalThis as unknown as Record<string, unknown>
  if (globals.h === undefined) globals.h = h
  if (globals.Fragment === undefined) globals.Fragment = Fragment
  if (globals.React === undefined) globals.React = { createElement: h, Fragment }
  if (aliasRegistered) return true
  const host = bunRuntimePluginHost()
  if (!host) return false
  const facadePath = fileURLToPath(new URL("./claude-code-module.ts", import.meta.url))
  const reactPath = fileURLToPath(new URL("./react-facade.ts", import.meta.url))
  const jsxRuntimePath = fileURLToPath(new URL("./react-jsx-runtime.ts", import.meta.url))
  const aliases: Readonly<Record<string, string>> = {
    "claude-code": facadePath,
    react: reactPath,
    "react/jsx-runtime": jsxRuntimePath,
    "react/jsx-dev-runtime": jsxRuntimePath,
  }
  host.plugin({
    name: "opencode-claude-runtime",
    setup(build) {
      build.onResolve({ filter: /^(?:claude-code|react(?:\/jsx-(?:dev-)?runtime)?)$/ }, (args) => {
        const target = aliases[args.path]
        if (target === undefined || !importerAllowed(args.importer)) return undefined
        return { path: target }
      })
    },
  })
  aliasRegistered = true
  return true
}

/**
 * Loads one function-hook module and runs its `register(on, options)`. Never throws: failures
 * resolve with a status (`missing`, `unsupported-runtime`, `no-register`, `error`).
 */
export async function loadClaudeFunctionMod(
  plugin: LoadedClaudePlugin,
  moduleRef: ClaudeModuleRef,
  options: LoadClaudeModOptions = {},
): Promise<LoadedClaudeMod> {
  const base = {
    plugin: plugin.name,
    pluginDirectory: plugin.directory,
    module: moduleRef.resolved,
    raw: moduleRef.raw,
  }
  if (!moduleRef.exists) {
    return { ...base, status: "missing", error: `module not found: ${moduleRef.raw}`, registrations: [], uiExpectations: [] }
  }
  if (!installClaudeFacadeRuntime()) {
    return {
      ...base,
      status: "unsupported-runtime",
      error: "Bun.plugin runtime module aliasing is unavailable; function-hook mods cannot be imported here",
      registrations: [],
      uiExpectations: [],
    }
  }
  allowClaudeFacadeImports(plugin.directory)
  let imported: unknown
  try {
    const href = pathToFileURL(moduleRef.resolved).href
    imported = await import(options.fresh ? `${href}?v=${Date.now()}-${Math.random()}` : href)
  } catch (error) {
    return {
      ...base,
      status: "error",
      error: `import failed: ${error instanceof Error ? error.message : String(error)}`,
      registrations: [],
      uiExpectations: [],
    }
  }
  const module = record(imported)
  const defaultExport = module?.default
  const registerFn =
    typeof module?.register === "function"
      ? module.register
      : typeof record(defaultExport)?.register === "function"
        ? (record(defaultExport)!.register as unknown)
        : typeof defaultExport === "function"
          ? defaultExport
          : undefined
  if (typeof registerFn !== "function") {
    return {
      ...base,
      status: "no-register",
      error: "module exports neither register nor a default register function",
      registrations: [],
      uiExpectations: [],
    }
  }
  const registry = createFacadeRegistry()
  try {
    await (registerFn as (on: FacadeRegistry["on"], config: Readonly<Record<string, unknown>>) => unknown)(
      registry.on,
      options.userConfig ?? {},
    )
  } catch (error) {
    const registrations = registry.list()
    return {
      ...base,
      status: "error",
      error: `register failed: ${error instanceof Error ? error.message : String(error)}`,
      registry,
      registrations,
      uiExpectations: extractUiExpectations(registrations),
    }
  }
  const registrations = registry.list()
  return {
    ...base,
    status: "registered",
    registry,
    registrations,
    uiExpectations: extractUiExpectations(registrations),
  }
}

export async function loadClaudeFunctionMods(
  plugin: LoadedClaudePlugin,
  options: LoadClaudeModOptions = {},
): Promise<LoadedClaudeMod[]> {
  const loaded: LoadedClaudeMod[] = []
  for (const moduleRef of plugin.modules) {
    loaded.push(await loadClaudeFunctionMod(plugin, moduleRef, options))
  }
  return loaded
}

// ---------------------------------------------------------------------------
// Runtime

export interface ClaudeModDispatchError {
  readonly event: string
  readonly plugin: string
  readonly module: string
  readonly message: string
}

export interface ClaudeModDispatchOptions {
  readonly terminal?: (payload: Record<string, unknown>) => unknown
  readonly throwOnError?: boolean
}

export interface ClaudeModRuntime {
  readonly mod: LoadedClaudeMod
  readonly engine: FacadeEngine
  readonly errors: readonly ClaudeModDispatchError[]
  dispatch(event: string, payload?: Record<string, unknown>, options?: ClaudeModDispatchOptions): Promise<unknown>
  dispatchClaudeEvent(
    event: ClaudeHookEvent,
    payload: Readonly<Record<string, unknown>>,
    options?: ClaudeModDispatchOptions,
  ): Promise<readonly { readonly event: string; readonly result: unknown }[]>
  renderUi(component: string, props?: Readonly<Record<string, unknown>>, options?: { surface?: "terminal" | "desktop"; requestId?: string }): Promise<unknown>
}

export interface CreateClaudeModRuntimeOptions {
  readonly engine?: FacadeEngine
  readonly engineOptions?: FacadeEngineOptions
}

/**
 * Wraps a loaded mod with a facade engine and a dispatcher. Handler errors are caught and recorded
 * on `runtime.errors` (and `engine.logs`) so a misbehaving mod never crashes the host.
 */
export function createClaudeModRuntime(
  mod: LoadedClaudeMod,
  options: CreateClaudeModRuntimeOptions = {},
): ClaudeModRuntime {
  const engine =
    options.engine ??
    createFacadeEngine({
      plugin: mod.plugin,
      pluginRoot: mod.pluginDirectory,
      ...options.engineOptions,
    })
  const errors: ClaudeModDispatchError[] = []

  const runtime: ClaudeModRuntime = {
    mod,
    engine,
    errors,
    async dispatch(event, payload = {}, dispatchOptions = {}) {
      const registry = mod.registry
      const entries = registry ? registry.matching(event, payload) : []
      const terminal = dispatchOptions.terminal ?? ((current: Record<string, unknown>) => defaultFunctionHookResult(event, current))
      if (entries.length === 0) {
        try {
          return await Promise.resolve(terminal(payload))
        } catch (error) {
          errors.push({
            event,
            plugin: mod.plugin,
            module: mod.module,
            message: error instanceof Error ? error.message : String(error),
          })
          return undefined
        }
      }
      try {
        return await invokePipeline(entries, 0, engine, payload, terminal)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        errors.push({ event, plugin: mod.plugin, module: mod.module, message })
        engine.logs.push({ surface: "hook", name: event, args: [error] })
        if (dispatchOptions.throwOnError) throw error
        return undefined
      }
    },
    async dispatchClaudeEvent(event, payload, dispatchOptions = {}) {
      const plan = functionHookDispatchPlan(event, payload, engine)
      const results: { event: string; result: unknown }[] = []
      for (const step of plan) {
        const result = await runtime.dispatch(step.event, step.payload, {
          ...(step.terminal ? { terminal: step.terminal } : dispatchOptions.terminal ? { terminal: dispatchOptions.terminal } : {}),
          ...(dispatchOptions.throwOnError ? { throwOnError: true } : {}),
        })
        results.push({ event: step.event, result })
      }
      return results
    },
    async renderUi(component, props = {}, renderOptions = {}) {
      const surface = renderOptions.surface ?? engine.sessionState.surface
      const payload: Record<string, unknown> = {
        component,
        surface,
        props: {
          hasSurvey: false,
          isWorking: false,
          maxRows: 10,
          bodyColumns: 100,
          scroll: { offset: 0, bodyRows: 20 },
          view: {},
          ...props,
        },
        ...(renderOptions.requestId !== undefined ? { requestId: renderOptions.requestId } : {}),
      }
      return runtime.dispatch("ui.render", payload, { terminal: () => ({ type: "engine", props: {} }) })
    },
  }

  engine.onCommandRun = async (input) => {
    const value = record(input)
    const command = typeof input === "string" ? input : typeof value?.command === "string" ? value.command : ""
    const args = typeof value?.args === "string" ? value.args : ""
    const origin = record(value?.origin) ?? { kind: "composer" }
    const presentation = record(value?.presentation) ?? { isFullscreen: false, columns: 80 }
    return runtime.dispatch("command.run", { command, args, origin, presentation }, {
      terminal: (payload) => defaultFunctionHookResult("command.run", payload),
    })
  }

  return runtime
}

interface FunctionHookDispatchStep {
  readonly event: string
  readonly payload: Record<string, unknown>
  readonly terminal?: (payload: Record<string, unknown>) => unknown
}

/** Maps one Claude hook payload onto the function-hook engine events a mod listens to. */
export function functionHookDispatchPlan(
  event: ClaudeHookEvent,
  payload: Readonly<Record<string, unknown>>,
  engine: FacadeEngine,
): FunctionHookDispatchStep[] {
  const input: ClaudeHookInput = buildClaudeHookInput(event, payload)
  const toolInput = record(payload.tool_input) ?? {}
  const toolName = typeof payload.tool_name === "string" ? payload.tool_name : ""
  const toolCallPayload: Record<string, unknown> = {
    ...toolInput,
    tool: toolName,
    tool_name: toolName,
    tool_use_id: typeof payload.tool_use_id === "string" ? payload.tool_use_id : "",
    ...(typeof payload.agent_id === "string" ? { agentId: payload.agent_id } : {}),
  }
  switch (event) {
    case "SessionStart": {
      const source = typeof payload.source === "string" ? payload.source : "startup"
      const model = typeof payload.model === "string" ? payload.model : ""
      return [
        {
          event: "session.start",
          payload: {
            source,
            cwd: input.cwd || engine.sessionState.cwd,
            surface: engine.sessionState.surface,
            isInteractive: true,
            ...(model !== "" ? { model } : {}),
          },
        },
        { event: "classic.SessionStart", payload: { ...input } },
      ]
    }
    case "SessionEnd":
      return [
        {
          event: "session.end",
          payload: {
            sessionId: input.session_id,
            reason: typeof payload.reason === "string" ? payload.reason : "other",
          },
        },
      ]
    case "PreCompact":
      return [{ event: "session.compact", payload: { messages: [], ...(payload.session_id ? { sessionId: payload.session_id } : {}) } }]
    case "UserPromptSubmit":
      return [
        {
          event: "prompt.submit",
          payload: {
            text: typeof payload.prompt === "string" ? payload.prompt : "",
            wait: false,
            origin: record(payload.origin) ?? { kind: "composer" },
          },
        },
      ]
    case "PreToolUse":
      return [
        {
          event: "tool.call",
          payload: toolCallPayload,
          terminal: () => ({ result: undefined, isError: false }),
        },
      ]
    case "PostToolUse":
    case "PostToolUseFailure":
      // Function-hook mods wrap the whole call through `tool.call`; PostToolUse is carried by classic
      // hooks and OpenCode's tool.execute.after hook, not re-dispatched into mods.
      return []
    case "SubagentStart":
      return [
        {
          event: "agent.spawn",
          payload: {
            subagentType: typeof payload.agent_type === "string" ? payload.agent_type : "",
            prompt: typeof payload.prompt === "string" ? payload.prompt : "",
            description: typeof payload.description === "string" ? payload.description : "",
            tool_use_id: typeof payload.tool_use_id === "string" ? payload.tool_use_id : typeof payload.agent_id === "string" ? payload.agent_id : "",
          },
          terminal: () => ({
            agentId: typeof payload.agent_id === "string" ? payload.agent_id : "",
            model: typeof payload.model === "string" ? payload.model : "",
          }),
        },
      ]
    case "Stop":
    case "SubagentStop":
      return [
        {
          event: "turn.complete",
          payload: {
            turnId: typeof payload.turn_id === "string" ? payload.turn_id : "",
            reason: typeof payload.stop_reason === "string" ? payload.stop_reason : "answer",
            answer: typeof payload.last_assistant_message === "string" ? payload.last_assistant_message : "",
            durationMs: typeof payload.duration_ms === "number" ? payload.duration_ms : 0,
            isAborted: false,
            stopHookActive: payload.stop_hook_active === true,
            usage: payload.usage ?? null,
            ...(typeof payload.agent_id === "string" ? { agentId: payload.agent_id } : {}),
          },
        },
      ]
    case "PermissionRequest":
    case "Notification":
    case "Status":
      return []
  }
}
