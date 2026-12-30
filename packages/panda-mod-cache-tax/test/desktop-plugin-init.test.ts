import { describe, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const en = require("../../desktop/plugins/cache-tax/locales/en.json")

function stack(kind: string, a: any, b?: any, c?: any) {
  if (b == null || Array.isArray(b)) return { kind, props: a, children: b }
  return { kind, props: { ...a, ...b }, children: c }
}

const ui = {
  row: (a: any, b?: any, c?: any) => stack("row", a, b, c),
  col: (a: any, b?: any, c?: any) => stack("col", a, b, c),
  text: (content: any, a?: any, b?: any, ...args: any[]) => ({
    kind: "text",
    content,
    props: b && typeof b === "object" ? { ...a, ...b } : a,
    args,
  }),
  icon: (name: any, a?: any, b?: any) => ({ kind: "icon", name, props: b && typeof b === "object" ? { ...a, ...b } : a }),
  badge: (props: any) => ({ kind: "badge", props }),
  divider: (props: any) => ({ kind: "divider", props }),
  button: (props: any) => ({ kind: "button", props }),
}

let setupFn: ((ctx: any) => void) | null = null
mock.module("@opencode/plugin", () => ({
  defineWindow: (fn: (ctx: any) => void) => {
    setupFn = fn
    return fn
  },
}))
mock.module("@opencode/ui", () => ui)

// Load the plugin entry after the host modules are mocked; defineWindow captures the setup function.
require("../../desktop/plugins/cache-tax/init.js")

const START = 1_000_000

class Sig {
  private cbs: Array<(...args: any[]) => void> = []
  Connect(cb: (...args: any[]) => void) {
    this.cbs.push(cb)
    return { Connected: true, Disconnect: () => {} }
  }
  Fire(...args: any[]) {
    for (const cb of [...this.cbs]) cb(...args)
  }
}

function flatten(node: any, out: any[] = []): any[] {
  if (node == null) return out
  if (Array.isArray(node)) {
    for (const n of node) flatten(n, out)
    return out
  }
  if (typeof node === "object") {
    out.push(node)
    if (node.children) flatten(node.children, out)
  }
  return out
}

function boot() {
  const clock = { now: START }
  const fakeTask = {
    delay() {
      return { cancel() {} }
    },
    cancel() {},
    spawn(cb: () => void) {
      cb()
      return { cancel() {} }
    },
  }
  ;(globalThis as any).task = fakeTask

  const missing: string[] = []
  const I18n = {
    T(key: string, args?: Record<string, any>) {
      if (!(key in en)) {
        missing.push(key)
        return key
      }
      let out = String((en as Record<string, string>)[key])
      if (args) out = out.replace(/\{\{([^{}]+)\}\}/g, (_, name) => String(args[name] ?? ""))
      return out
    },
    Number: (n: number) => n.toLocaleString("en-US"),
    Locale: () => ({ id: "en" }),
  }

  const store = new Map<string, any>()
  const Store = {
    Value(name: string, def: any) {
      if (!store.has(name)) store.set(name, def)
      return {
        Get: () => store.get(name),
        Set: (v: any) => store.set(name, v),
        Version: () => 0,
        Changed: new Sig(),
      }
    },
  }

  const session = {
    id: "S1",
    serverId: "local",
    directory: "/work",
    title: "Session",
    busy: false,
    cost: 0.25,
    usage: { input: 2, output: 10, reasoning: 0, cacheRead: 200_000, cacheWrite: 500 },
    usageModelId: "claude-fable-5-1",
    usageMessageId: "m1",
    usageCreated: clock.now - 30_000,
    modelId: "claude-fable-5-1",
  }
  const Sessions = {
    Get: (id: string) => (id === "S1" ? session : null),
    Routed: () => session,
    Changed: new Sig(),
    RoutedChanged: new Sig(),
  }

  const toasts: any[] = []
  const Toast = {
    Show: (spec: any) => {
      toasts.push(spec)
      return { Dismiss() {}, Update() {} }
    },
    Info: (title: string, description?: string) => {
      toasts.push({ title, description })
      return { Dismiss() {}, Update() {} }
    },
    Success: (title: string, description?: string) => {
      toasts.push({ title, description })
      return { Dismiss() {}, Update() {} }
    },
    Error: (title: string, description?: string) => {
      toasts.push({ title, description })
      return { Dismiss() {}, Update() {} }
    },
  }

  const events = new Map<string, Sig>()
  const requests: any[] = []
  const Server = {
    IsLive: () => true,
    CanWrite: () => true,
    EncodeUri: encodeURIComponent,
    OnEvent(prefix: string) {
      let sig = events.get(prefix)
      if (!sig) {
        sig = new Sig()
        events.set(prefix, sig)
      }
      return sig
    },
    RequestAsync: async (method: string, path: string, body?: any) => {
      requests.push({ method, path, body })
      return {
        ok: true,
        status: 200,
        json: { data: { text: "OK", tokens: { input: 2, output: 1, reasoning: 0, cache: { read: 200_000, write: 0 } }, cost: 0.05 } },
      }
    },
  }

  const copied: string[] = []
  const System = {
    Now: () => clock.now,
    CopyText: (text: string) => copied.push(text),
  }
  const Composer = { Submitted: new Sig() }
  const Popover = { closes: 0, Close() { this.closes++ } }
  const App = { PluginOptions: () => ({ ttl: "1h" }) }

  const services: Record<string, any> = { I18n, Sessions, Server, Toast, Store, System, Composer, Popover, App }
  const commands: any[] = []
  const pills: any[] = []
  let version = 0
  const ctx = {
    GetService(name: string) {
      return services[name]
    },
    CreateSignal() {
      return {
        Fire() {
          version++
        },
        Version() {
          return version
        },
        Connect: () => ({ Connected: true, Disconnect() {} }),
      }
    },
    AddComposerPill(spec: any) {
      pills.push(spec)
      return { Withdraw() {}, Refresh() {} }
    },
    AddCommand(spec: any) {
      commands.push(spec)
      return { Withdraw() {}, Refresh() {} }
    },
    Disposing: new Sig(),
  }

  if (!setupFn) throw new Error("defineWindow was not called")
  setupFn(ctx)

  return { clock, toasts, requests, copied, Popover, commands, pills, missing, store, events, Composer }
}

describe("Cache Tax desktop plugin setup (init.js + menu.js)", () => {
  test("registers the pill and both slash commands, and seeds TTL from plugin options", () => {
    const h = boot()
    expect(h.pills).toHaveLength(1)
    expect(h.pills[0].id).toBe("cache-tax")
    expect(h.commands.map((c) => c.id)).toEqual(["card", "keepwarm"])
    expect(h.commands[0].slash).toEqual({ name: "cache-tax", arguments: true })
    expect(h.commands[1].slash).toEqual({ name: "keepwarm", arguments: true })
    expect(h.commands.every((c) => c.requiresSession === true)).toBe(true)

    const pill = h.pills[0].show({ sessionId: "S1", directory: "/work" })
    expect(pill).toMatchObject({ icon: "cache-tax", tone: "success", label: "warm · 59m" })
    expect(pill.title).toContain("Cache Tax (estimated)")
    expect(h.pills[0].show({ sessionId: "S2", directory: "/work" })).toBeNull()
    expect(h.missing).toEqual([])
  })

  test("renders the popover menu and wires its buttons through the controller", () => {
    const h = boot()
    const view = {
      dark: true,
      reducedMotion: false,
      Memo(_key: string, _version: any, build: () => any) {
        return build()
      },
      Handler: (fn: any) => fn,
    }
    const tree = h.pills[0].renderMenu(view, { sessionId: "S1", directory: "/work" })
    expect(tree.kind).toBe("col")
    const nodes = flatten(tree)
    expect(nodes.find((n) => n.kind === "icon").name).toBe("cache-tax")
    expect(nodes.find((n) => n.kind === "badge").props.text).toBe("estimated")
    const texts = nodes.filter((n) => n.kind === "text").map((n) => n.content)
    expect(texts).toContain("Cache Tax")
    expect(texts).toContain("OpenCode session")
    expect(texts).toContain("$0.25 · 201k tokens")
    expect(texts.some((t) => String(t).includes("OpenCode exposes no prompt-cache TTL API"))).toBe(true)

    const buttons = nodes.filter((n) => n.kind === "button")
    const labels = buttons.map((b) => b.props.text)
    expect(labels).toEqual(["Keep warm 1h", "Keep warm 6h", "Always keep warm", "Copy report"])
    const keep1h = buttons.find((b) => b.props.text === "Keep warm 1h")
    keep1h.props.onPress()
    expect(h.Popover.closes).toBe(1)
    expect(h.toasts.at(-1).title).toContain("keepwarm on for 1h00m")

    const after = flatten(h.pills[0].renderMenu(view, { sessionId: "S1", directory: "/work" }))
    const afterButtons = after.filter((n) => n.kind === "button").map((b) => b.props.text)
    expect(afterButtons).toContain("Ping now")
    expect(afterButtons).toContain("Stop keepwarm")
    const copy = after.find((n) => n.kind === "button" && n.props.text === "Copy report")
    copy.props.onPress()
    expect(h.copied).toHaveLength(1)
    expect(h.copied[0]).toContain("keepwarm: on, 1h00m left")

    const stop = after.find((n) => n.kind === "button" && n.props.text === "Stop keepwarm")
    stop.props.onPress()
    expect(h.toasts.at(-1).title).toBe("keepwarm is off")
  })

  test("commands run through the registered handlers and copy the report", () => {
    const h = boot()
    const card = h.commands.find((c) => c.id === "card")
    const keepwarm = h.commands.find((c) => c.id === "keepwarm")
    card.run("")
    expect(h.toasts.at(-1).title).toBe("Cache Tax (estimated)")
    expect(h.toasts.at(-1).description).toContain("model: claude-fable-5-1")
    expect(h.toasts.at(-1).description).toContain("state: warm")
    expect(h.toasts.at(-1).actions.map((a: any) => a.label)).toEqual(["Keep warm 1h", "Copy report"])

    keepwarm.run("90m")
    expect(h.toasts.at(-1).title).toContain("keepwarm on for 1h30m")
    keepwarm.run("status")
    expect(h.toasts.at(-1).title).toBe("Cache Tax (estimated)")
    keepwarm.run("off")
    expect(h.toasts.at(-1).title).toBe("keepwarm is off")
    expect(h.missing).toEqual([])
  })
})
