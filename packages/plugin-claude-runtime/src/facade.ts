// The `claude-code` compatibility facade for Claude Code function-hook mods: atoms
// (`atom` / `read` / `update` / `memberOf`), JSX (`h` / `Fragment`), element builders and an
// in-memory engine (`$`) with functional clock/store/session/UI/tool/command stubs, plus logging
// proxies for engine surfaces that are not emulated.

import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs"

export interface AtomMeta {
  readonly plugin: string
  readonly key: string
  readonly requestId?: string
  readonly [key: string]: unknown
}

export interface Atom<T = unknown> {
  readonly __claudeCodeAtom: true
  readonly meta: AtomMeta
  readonly initial: T
  readonly type?: string
}

export function atom<T>(meta: AtomMeta, initial: T, type?: string): Atom<T> {
  return {
    __claudeCodeAtom: true,
    meta,
    initial,
    ...(type !== undefined ? { type } : {}),
  }
}

export function memberOf<T>(base: Atom<T>, extra: Readonly<Record<string, unknown>>): Atom<T> {
  return { ...base, meta: { ...base.meta, ...extra } }
}

function atomKey(meta: AtomMeta): string {
  return `${meta.plugin}\u0000${meta.key}\u0000${meta.requestId === undefined ? "" : String(meta.requestId)}`
}

function isAtomMeta(value: unknown): value is AtomMeta {
  const candidate = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
  return typeof candidate?.plugin === "string" && typeof candidate?.key === "string"
}

function isAtom(value: unknown): value is Atom<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __claudeCodeAtom?: unknown }).__claudeCodeAtom === true
  )
}

function resolveAtomTarget<T>(target: Atom<T> | AtomMeta): { readonly meta: AtomMeta; readonly initial: T } {
  if (isAtom(target)) return { meta: target.meta, initial: target.initial as T }
  if (isAtomMeta(target)) return { meta: target, initial: undefined as T }
  throw new TypeError("claude-code facade: expected an atom or { plugin, key } state reference")
}

interface AtomHost {
  readonly atoms?: Map<string, unknown>
  readonly stateMap?: Map<string, unknown>
}

function stateStoreOf($: unknown): Map<string, unknown> | undefined {
  const host = $ as AtomHost | null
  return host?.stateMap ?? host?.atoms
}

export async function read<T>($: unknown, target: Atom<T> | AtomMeta): Promise<T> {
  const store = stateStoreOf($)
  const resolved = resolveAtomTarget(target)
  const key = atomKey(resolved.meta)
  return store?.has(key) ? (store.get(key) as T) : resolved.initial
}

export async function update<T>(
  $: unknown,
  target: Atom<T> | AtomMeta,
  updater: T | ((previous: T) => T),
): Promise<T> {
  const store = stateStoreOf($)
  const resolved = resolveAtomTarget(target)
  const previous = await read<T>($, target)
  const next = typeof updater === "function" ? (updater as (previous: T) => T)(previous) : updater
  store?.set(atomKey(resolved.meta), next)
  return next
}

// ---------------------------------------------------------------------------
// JSX runtime (classic `h` + `Fragment`, as the mods' tsconfig declares)

export interface FacadeElement {
  readonly type: unknown
  readonly props: Readonly<Record<string, unknown>>
}

export const Fragment: unique symbol = Symbol.for("claude-code.Fragment")

export function h(type: unknown, props: Readonly<Record<string, unknown>> | null, ...children: unknown[]): unknown {
  const merged: Record<string, unknown> = { ...(props ?? {}) }
  if (children.length === 1) merged.children = children[0]
  else if (children.length > 1) merged.children = children
  if (typeof type === "function") return (type as (props: Record<string, unknown>) => unknown)(merged)
  return { type: typeof type === "symbol" ? type : String(type), props: merged }
}

export type ElementBuilder = (props?: Readonly<Record<string, unknown>>) => FacadeElement

function elementBuilder(type: string): ElementBuilder {
  return (props = {}) => ({ type, props: { ...props } })
}

export interface UiElementTable {
  readonly surface: string
  readonly Box: ElementBuilder
  readonly Text: ElementBuilder
  readonly Button: ElementBuilder
  readonly Span: ElementBuilder
  readonly Link: ElementBuilder
  readonly Svg?: ElementBuilder
  readonly Image: ElementBuilder
  readonly [key: string]: unknown
}

const COMMON_ELEMENTS = ["Box", "Text", "Button", "Span", "Link", "Image", "Fragment", "Markdown", "Code", "Input"] as const

/** Element table returned by `$.ui.resolve(event)`; `Svg` exists only on non-terminal surfaces. */
export function createUiElementTable(surface: string): UiElementTable {
  const target: Record<string, unknown> = { surface }
  for (const name of COMMON_ELEMENTS) target[name] = elementBuilder(name)
  if (surface !== "terminal") target.Svg = elementBuilder("Svg")
  const cache = new Map<string, ElementBuilder>()
  return new Proxy(target, {
    get(object, property) {
      if (typeof property !== "string" || property in object || property === "then") {
        return (object as Record<PropertyKey, unknown>)[property]
      }
      const existing = cache.get(property)
      if (existing) return existing
      const created = elementBuilder(property)
      cache.set(property, created)
      return created
    },
  }) as unknown as UiElementTable
}

// ---------------------------------------------------------------------------
// Engine types

export interface FacadeTimer {
  cancel(): void
}

export interface FacadeClock {
  now(): Promise<number>
  every(ms: number, callback: () => unknown): FacadeTimer
  after(ms: number, callback: () => unknown): FacadeTimer
  sleep(ms: number): Promise<void>
  /** Advances a manual clock; in real-timer mode this waits `ms` real milliseconds. */
  advance(ms: number): Promise<void>
}

export interface FacadeLogEntry {
  readonly surface: string
  readonly name: string
  readonly args: readonly unknown[]
}

export interface FacadePane {
  readonly id: string
  readonly title?: string
  readonly isShown: boolean
}

export interface FacadeRegisteredTool {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
  readonly isDeferred?: boolean
  readonly raw: Readonly<Record<string, unknown>>
}

export interface FacadeRegisteredCommand {
  readonly name: string
  readonly description?: string
  readonly argumentHint?: string
  readonly immediate?: boolean
  readonly raw: Readonly<Record<string, unknown>>
}

export interface FacadeSessionState {
  id: string
  cwd: string
  model: string
  contextTokens: number
  contextWindow: number
  startedAt: number
  surface: "terminal" | "desktop"
  isInteractive: boolean
}

export interface FacadeConfigRow {
  readonly key: string
  readonly label: string
  readonly kind: "choice" | "string" | "boolean"
  readonly value: unknown
  readonly provider: { readonly plugin: string; readonly tier: string }
  readonly isLocked: boolean
}

export interface FacadeUi {
  resolve(event?: Readonly<Record<string, unknown>>): UiElementTable
  log(text: unknown, options?: unknown): Promise<{ value: undefined }>
  status(text: string | undefined): Promise<{ value: undefined }>
  invalidate(what?: string): Promise<{ value: undefined }>
  toast(text: unknown): Promise<{ value: undefined }>
  copy(input: unknown): Promise<{ isCopied: boolean }>
  open(input: unknown): Promise<{ value: { isPlaced: boolean } }>
  close(input: unknown): Promise<{ value: undefined }>
  panes(): Promise<readonly FacadePane[]>
  focus(input?: unknown): Promise<{ value: undefined }>
  scroll(input?: unknown): Promise<{ value: undefined }>
  message(input?: unknown): Promise<{ value: undefined }>
  blit(input?: unknown): Promise<{ value: undefined }>
}

export interface FacadeProcessResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

export interface FacadeFsEntry {
  readonly name: string
  readonly kind: "dir" | "file" | "link"
  readonly mtimeMs: number
  readonly size: number
  readonly isLink: boolean
}

export interface FacadeFsStat {
  readonly kind: "dir" | "file" | "link"
  readonly mtimeMs: number
  readonly size: number
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly isLink: boolean
}

export interface FacadeEngine {
  readonly atoms: Map<string, unknown>
  /** Shared atom / `$.state` map keyed by plugin, key and requestId. */
  readonly stateMap: Map<string, unknown>
  readonly logs: FacadeLogEntry[]
  readonly tools: Map<string, FacadeRegisteredTool>
  readonly commands: Map<string, FacadeRegisteredCommand>
  readonly panes: Map<string, FacadePane>
  readonly statusHistory: Array<string | undefined>
  readonly resolvedUIs: Array<{ readonly component?: string; readonly surface: string }>
  readonly sessionState: FacadeSessionState
  readonly plugin: { readonly root: string }
  readonly store: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<{ value: undefined }>
    delete(key: string): Promise<{ value: undefined }>
    keys(): Promise<string[]>
  }
  readonly state: {
    get(key: string | AtomMeta): Promise<{ value: unknown }>
    set(key: string | AtomMeta, value: unknown): Promise<{ value: undefined }>
  }
  readonly clock: FacadeClock
  readonly env: { get(name: string): Promise<string | undefined> }
  readonly config: { list(): Promise<readonly FacadeConfigRow[]> }
  readonly settings: { read(): Promise<Record<string, unknown>> }
  readonly session: {
    id(): Promise<string>
    cwd(): Promise<string>
    model(): Promise<string>
    usage(): Promise<{
      startedAt: number
      context: { window: number; tokens: number }
      rateLimits: readonly unknown[]
    }>
    surfaces(): Promise<readonly string[]>
  }
  readonly ui: FacadeUi
  readonly tool: {
    register(definition: Readonly<Record<string, unknown>>): Promise<{ value: { name: string } }>
    list(): Promise<readonly FacadeRegisteredTool[]>
  }
  readonly command: {
    register(definition: Readonly<Record<string, unknown>>): Promise<{ value: { command: string; name: string } }>
    list(): Promise<readonly { readonly name: string; readonly description: string; readonly argumentHint?: string; readonly source: "plugin" }[]>
    run(input: unknown): Promise<unknown>
  }
  readonly model: { fork(options?: Readonly<Record<string, unknown>>): Promise<null> }
  readonly process: {
    run(args: unknown, options?: unknown): Promise<FacadeProcessResult>
    spawn(args: unknown, options?: unknown): Promise<null>
  }
  readonly fs: {
    read(file: string): Promise<string>
    stat(file: string): Promise<FacadeFsStat>
    list(dir: string): Promise<readonly FacadeFsEntry[]>
  }
  readonly http: { fetch(input: unknown, init?: unknown): Promise<Response> }
  onCommandRun?: (input: unknown) => Promise<unknown>
}

export interface FacadeEngineOptions {
  readonly plugin?: string
  readonly pluginRoot?: string
  readonly cwd?: string
  readonly sessionID?: string
  readonly model?: string
  readonly contextTokens?: number
  readonly contextWindow?: number
  readonly startedAt?: number
  readonly theme?: string
  readonly surface?: "terminal" | "desktop"
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Settings returned by `$.settings.read()`. */
  readonly settings?: Readonly<Record<string, unknown>>
  /** External store used by `$.store.*`. */
  readonly store?: Map<string, unknown>
  /** Fixed epoch milliseconds or a `now()` function for the clock. */
  readonly now?: number | (() => number)
  /** Use manually advanced timers (`$.clock.advance(ms)`) instead of real timers. */
  readonly manualTimers?: boolean
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Sets fields on the facade session state (id, cwd, model, context, surface). */
export function setFacadeSession(engine: FacadeEngine, patch: Partial<FacadeSessionState>): void {
  Object.assign(engine.sessionState, patch)
}

function stubNamespace(path: string, logs: FacadeLogEntry[]): unknown {
  const callable = function () {
    // Replaced by the Proxy apply trap.
  }
  const proxy: unknown = new Proxy(callable, {
    apply(_target, _thisArg, args) {
      logs.push({ surface: "unknown", name: path, args: [...args] })
      return { value: undefined }
    },
    get(target, property) {
      if (property === "then") return undefined
      if (property === Symbol.toPrimitive || property === "toString") return () => `[facade stub ${path}]`
      if (property in target) return (target as unknown as Record<PropertyKey, unknown>)[property]
      if (typeof property !== "string") return undefined
      return stubNamespace(`${path}.${property}`, logs)
    },
  })
  return proxy
}

/**
 * Creates the `$` engine handed to function-hook mod handlers. All state is in memory; every
 * stubbed or logged surface call is appended to `engine.logs`.
 */
export function createFacadeEngine(options: FacadeEngineOptions = {}): FacadeEngine {
  const logs: FacadeLogEntry[] = []
  const stateMap = new Map<string, unknown>()
  const atoms = stateMap
  const store = options.store ?? new Map<string, unknown>()
  const tools = new Map<string, FacadeRegisteredTool>()
  const commands = new Map<string, FacadeRegisteredCommand>()
  const panes = new Map<string, FacadePane>()
  const statusHistory: Array<string | undefined> = []
  const resolvedUIs: Array<{ readonly component?: string; readonly surface: string }> = []
  const manual = options.manualTimers === true
  let manualNow =
    manual && typeof options.now !== "number" && options.now !== undefined ? options.now() : manual ? (options.now as number) : 0
  const nowValue = manual
    ? () => manualNow
    : typeof options.now === "function"
      ? options.now
      : () => Date.now()

  interface TimerEntry {
    readonly id: number
    due: number
    readonly every?: number
    readonly callback: () => unknown
    cancelled: boolean
    handle?: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>
  }
  const timers = new Map<number, TimerEntry>()
  let nextTimerID = 1

  const removeTimer = (entry: TimerEntry) => {
    entry.cancelled = true
    timers.delete(entry.id)
    if (entry.handle !== undefined) {
      if (entry.every !== undefined) clearInterval(entry.handle)
      else clearTimeout(entry.handle)
    }
  }
  const makeTimer = (entry: TimerEntry): FacadeTimer => ({
    cancel() {
      removeTimer(entry)
    },
  })
  const schedule = (ms: number, callback: () => unknown, repeat: boolean): FacadeTimer => {
    const delay = Math.max(0, Number.isFinite(ms) ? ms : 0)
    const entry: TimerEntry = {
      id: nextTimerID++,
      due: nowValue() + delay,
      ...(repeat ? { every: Math.max(1, delay) } : {}),
      callback,
      cancelled: false,
    }
    timers.set(entry.id, entry)
    if (!manual) {
      if (repeat) {
        const handle = setInterval(() => {
          if (!entry.cancelled) void callback()
        }, entry.every)
        handle.unref?.()
        entry.handle = handle
      } else {
        const handle = setTimeout(() => {
          timers.delete(entry.id)
          entry.cancelled = true
          void callback()
        }, delay)
        handle.unref?.()
        entry.handle = handle
      }
    }
    return makeTimer(entry)
  }

  const advance = async (ms: number): Promise<void> => {
    if (!manual) {
      await new Promise<void>((resolve) => {
        const handle = setTimeout(resolve, Math.max(0, ms))
        handle.unref?.()
      })
      return
    }
    const target = manualNow + Math.max(0, ms)
    for (;;) {
      const due = [...timers.values()]
        .filter((entry) => !entry.cancelled && entry.due <= target)
        .sort((left, right) => left.due - right.due || left.id - right.id)[0]
      if (!due) break
      manualNow = Math.max(manualNow, due.due)
      if (due.every !== undefined) {
        due.due += due.every
      } else {
        timers.delete(due.id)
        due.cancelled = true
      }
      try {
        const result = due.callback()
        if (result instanceof Promise) await result
      } catch (error) {
        logs.push({ surface: "clock", name: "timer-error", args: [error] })
      }
    }
    manualNow = target
  }

  const clock: FacadeClock = {
    now: async () => nowValue(),
    every: (ms, callback) => schedule(ms, callback, true),
    after: (ms, callback) => schedule(ms, callback, false),
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        schedule(ms, resolve, false)
      }),
    advance,
  }

  const surface = options.surface ?? "terminal"
  const sessionState: FacadeSessionState = {
    id: options.sessionID ?? "session",
    cwd: options.cwd ?? process.cwd(),
    model: options.model ?? "",
    contextTokens: options.contextTokens ?? 0,
    contextWindow: options.contextWindow ?? 200_000,
    startedAt: options.startedAt ?? nowValue(),
    surface,
    isInteractive: true,
  }

  const ui: FacadeUi = {
    resolve(event) {
      const eventRecord = record(event)
      const uiSurface = typeof eventRecord?.surface === "string" ? eventRecord.surface : sessionState.surface
      const component = typeof eventRecord?.component === "string" ? eventRecord.component : undefined
      resolvedUIs.push({ ...(component !== undefined ? { component } : {}), surface: uiSurface })
      return createUiElementTable(uiSurface)
    },
    async log(text, opts) {
      logs.push({ surface: "ui", name: "log", args: [text, opts] })
      return { value: undefined }
    },
    async status(text) {
      statusHistory.push(text)
      logs.push({ surface: "ui", name: "status", args: [text] })
      return { value: undefined }
    },
    async invalidate(what) {
      logs.push({ surface: "ui", name: "invalidate", args: [what] })
      return { value: undefined }
    },
    async toast(text) {
      logs.push({ surface: "ui", name: "toast", args: [text] })
      return { value: undefined }
    },
    async copy(input) {
      logs.push({ surface: "ui", name: "copy", args: [input] })
      return { isCopied: false }
    },
    async open(input) {
      const value = record(input)
      const id = typeof value?.id === "string" ? value.id : "pane"
      panes.set(id, { id, ...(typeof value?.title === "string" ? { title: value.title } : {}), isShown: true })
      logs.push({ surface: "ui", name: "open", args: [input] })
      return { value: { isPlaced: true } }
    },
    async close(input) {
      const id = record(input)?.id
      if (typeof id === "string") panes.delete(id)
      logs.push({ surface: "ui", name: "close", args: [input] })
      return { value: undefined }
    },
    async panes() {
      return [...panes.values()]
    },
    async focus(input) {
      logs.push({ surface: "ui", name: "focus", args: [input] })
      return { value: undefined }
    },
    async scroll(input) {
      logs.push({ surface: "ui", name: "scroll", args: [input] })
      return { value: undefined }
    },
    async message(input) {
      logs.push({ surface: "ui", name: "message", args: [input] })
      return { value: undefined }
    },
    async blit(input) {
      logs.push({ surface: "ui", name: "blit", args: [input] })
      return { value: undefined }
    },
  }

  const stateKey = (key: string | AtomMeta): string => (isAtomMeta(key) ? atomKey(key) : `state:${key}`)

  const engine: FacadeEngine = {
    atoms,
    stateMap,
    logs,
    tools,
    commands,
    panes,
    statusHistory,
    resolvedUIs,
    sessionState,
    plugin: { root: options.pluginRoot ?? "" },
    store: {
      async get(key) {
        return store.get(key)
      },
      async set(key, value) {
        store.set(key, value)
        return { value: undefined }
      },
      async delete(key) {
        store.delete(key)
        return { value: undefined }
      },
      async keys() {
        return [...store.keys()]
      },
    },
    state: {
      async get(key) {
        return { value: stateMap.get(stateKey(key)) }
      },
      async set(key, value) {
        stateMap.set(stateKey(key), value)
        return { value: undefined }
      },
    },
    clock,
    env: {
      async get(name) {
        return options.env !== undefined ? options.env[name] : process.env[name]
      },
    },
    config: {
      async list() {
        return [
          {
            key: "theme",
            label: "Theme",
            kind: "choice",
            value: options.theme ?? "dark",
            provider: { plugin: "engine", tier: "core" },
            isLocked: false,
          },
        ]
      },
    },
    settings: {
      async read() {
        return { ...(options.settings ?? {}) }
      },
    },
    session: {
      async id() {
        return sessionState.id
      },
      async cwd() {
        return sessionState.cwd
      },
      async model() {
        return sessionState.model
      },
      async usage() {
        return {
          startedAt: sessionState.startedAt,
          context: { window: sessionState.contextWindow, tokens: sessionState.contextTokens },
          rateLimits: [],
        }
      },
      async surfaces() {
        return [sessionState.surface]
      },
    },
    ui,
    tool: {
      async register(definition) {
        const value = record(definition) ?? {}
        const name = typeof value.name === "string" ? value.name : "tool"
        tools.set(name, {
          name,
          ...(typeof value.description === "string" ? { description: value.description } : {}),
          ...(value.inputSchema !== undefined ? { inputSchema: value.inputSchema } : {}),
          ...(typeof value.isDeferred === "boolean" ? { isDeferred: value.isDeferred } : {}),
          raw: value,
        })
        logs.push({ surface: "tool", name: "register", args: [value] })
        return { value: { name } }
      },
      async list() {
        return [...tools.values()]
      },
    },
    command: {
      async register(definition) {
        const value = record(definition) ?? {}
        const name = typeof value.name === "string" ? value.name : "command"
        commands.set(name, {
          name,
          ...(typeof value.description === "string" ? { description: value.description } : {}),
          ...(typeof value.argumentHint === "string" ? { argumentHint: value.argumentHint } : {}),
          ...(typeof value.immediate === "boolean" ? { immediate: value.immediate } : {}),
          raw: value,
        })
        logs.push({ surface: "command", name: "register", args: [value] })
        return { value: { command: name, name } }
      },
      async list() {
        return [...commands.values()].map((command) => ({
          name: command.name,
          description: command.description ?? "",
          ...(command.argumentHint !== undefined ? { argumentHint: command.argumentHint } : {}),
          source: "plugin" as const,
        }))
      },
      async run(input) {
        logs.push({ surface: "command", name: "run", args: [input] })
        if (engine.onCommandRun) return engine.onCommandRun(input)
        return { text: "" }
      },
    },
    model: {
      async fork(forkOptions) {
        logs.push({ surface: "model", name: "fork", args: [forkOptions] })
        return null
      },
    },
    process: {
      async run(args, procOptions) {
        logs.push({ surface: "process", name: "run", args: [args, procOptions] })
        return {
          exitCode: 127,
          stdout: "",
          stderr: "process.run is unavailable in the Claude compatibility facade",
          timedOut: false,
        }
      },
      async spawn(args, procOptions) {
        logs.push({ surface: "process", name: "spawn", args: [args, procOptions] })
        return null
      },
    },
    fs: {
      async read(file) {
        return readFileSync(file, "utf8")
      },
      async stat(file) {
        const stats = lstatSync(file)
        const isLink = stats.isSymbolicLink()
        const target = isLink ? statSync(file) : stats
        return {
          kind: isLink ? "link" : target.isDirectory() ? "dir" : "file",
          mtimeMs: target.mtimeMs,
          size: target.size,
          isFile: target.isFile(),
          isDirectory: target.isDirectory(),
          isLink,
        }
      },
      async list(dir) {
        return readdirSync(dir)
          .sort()
          .map((name) => {
            const stats = lstatSync(`${dir}/${name}`)
            const isLink = stats.isSymbolicLink()
            const target = isLink ? statSync(`${dir}/${name}`) : stats
            return {
              name,
              kind: isLink ? ("link" as const) : target.isDirectory() ? ("dir" as const) : ("file" as const),
              mtimeMs: target.mtimeMs,
              size: target.size,
              isLink,
            }
          })
      },
    },
    http: {
      async fetch(input, init) {
        logs.push({ surface: "http", name: "fetch", args: [input, init] })
        throw new Error("http.fetch is not available in the Claude compatibility facade")
      },
    },
  }

  const stubs = new Map<string, unknown>()
  return new Proxy(engine, {
    get(target, property) {
      if (typeof property !== "string" || property in target) {
        return (target as unknown as Record<PropertyKey, unknown>)[property]
      }
      const cached = stubs.get(property)
      if (cached) return cached
      const created = stubNamespace(property, logs)
      stubs.set(property, created)
      return created
    },
  })
}

/** Engine convenience for tests: last UI status text written by the mod. */
export function lastFacadeStatus(engine: FacadeEngine): string | undefined {
  return engine.statusHistory[engine.statusHistory.length - 1]
}
