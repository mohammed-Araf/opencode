import { afterEach, describe, expect, test } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const engine = require("../../desktop/plugins/cache-tax/engine.js")
const controllerMod = require("../../desktop/plugins/cache-tax/controller.js")
const en = require("../../desktop/plugins/cache-tax/locales/en.json")

const MIN = 60_000
const HOUR = 60 * MIN
const START = 1_000_000

class Sig {
  private cbs: Array<(...args: any[]) => void> = []
  Connect(cb: (...args: any[]) => void) {
    this.cbs.push(cb)
    return { Connected: true, Disconnect: () => { this.cbs = this.cbs.filter((c) => c !== cb) } }
  }
  Fire(...args: any[]) {
    for (const cb of [...this.cbs]) cb(...args)
  }
}

class FakeTask {
  private nextId = 1
  private timers: Array<{ id: number; at: number; cb: () => void }> = []
  constructor(private readonly clock: { now: number }) {}
  delay(seconds: number, cb: () => void) {
    const id = this.nextId++
    this.timers.push({ id, at: this.clock.now + Math.max(0, seconds * 1000), cb })
    return { id, cancel: () => this.cancel({ id }) }
  }
  cancel(handle: any) {
    const id = typeof handle === "number" ? handle : handle && handle.id
    this.timers = this.timers.filter((t) => t.id !== id)
  }
  spawn(cb: () => void) {
    cb()
    return { cancel: () => {} }
  }
  advance(ms: number) {
    const target = this.clock.now + ms
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id)
      const next = this.timers[0]
      if (!next || next.at > target) break
      this.timers.shift()
      this.clock.now = next.at
      next.cb()
    }
    this.clock.now = target
  }
  get pending() {
    return this.timers.length
  }
}

const harnesses: Array<{ missingKeys: string[]; badTemplates: string[] }> = []

afterEach(() => {
  for (const h of harnesses.splice(0)) {
    expect(h.missingKeys).toEqual([])
    expect(h.badTemplates).toEqual([])
  }
})

type SessionOver = Record<string, any>

function setup(options: { session?: SessionOver | null; live?: boolean; writable?: boolean; ttlMs?: number; enOnly?: boolean } = {}) {
  const clock = { now: START }
  const fakeTask = new FakeTask(clock)
  ;(globalThis as any).task = fakeTask
  const missingKeys: string[] = []
  const badTemplates: string[] = []
  const harness = { missingKeys, badTemplates }
  harnesses.push(harness)

  const I18n = {
    T(key: string, args?: Record<string, any>) {
      if (!(key in en)) {
        missingKeys.push(key)
        return key
      }
      let out = String((en as Record<string, string>)[key])
      for (const m of out.matchAll(/\{\{([^{}]+)\}\}/g)) {
        const name = m[1]!
        if (args == null || !(name in args)) badTemplates.push(`${key}:${name}`)
      }
      if (args != null) out = out.replace(/\{\{([^{}]+)\}\}/g, (_, name) => String(args[name] ?? ""))
      return out
    },
    Number(n: number) {
      return n.toLocaleString("en-US")
    },
    Locale() {
      return { id: "en" }
    },
  }

  const storeValues = new Map<string, any>()
  const Store = {
    Value(name: string, def: any) {
      if (!storeValues.has(name)) storeValues.set(name, def)
      let version = 0
      return {
        Get: () => storeValues.get(name),
        Set: (v: any) => {
          storeValues.set(name, v)
          version++
        },
        Version: () => version,
        Changed: new Sig(),
      }
    },
  }

  const sessions = new Map<string, any>()
  const key = (id: string, server?: string) => `${server || "local"}\n${id}`
  const changedSignal = new Sig()
  const routedSignal = new Sig()
  let routed: any = null

  function defaultSession(over: SessionOver = {}) {
    return {
      id: "S1",
      serverId: "local",
      directory: "/work",
      title: "Session",
      busy: false,
      cost: 0.25,
      usage: { input: 2, output: 10, reasoning: 0, cacheRead: 200_000, cacheWrite: 500 },
      usageProviderId: "anthropic",
      usageModelId: "claude-fable-5-1",
      usageMessageId: "msg_1",
      usageCreated: clock.now - 30_000,
      providerId: "anthropic",
      modelId: "claude-fable-5-1",
      ...over,
    }
  }

  if (options.session !== null) {
    routed = defaultSession(options.session || {})
    sessions.set(key(routed.id, routed.serverId), routed)
  }

  const Sessions = {
    Get(id: string, server?: string) {
      if (server) return sessions.get(key(id, server)) || null
      for (const s of sessions.values()) if (s.id === id) return s
      return null
    },
    Routed: () => routed,
    Changed: changedSignal,
    RoutedChanged: routedSignal,
  }

  const toasts: any[] = []
  const Toast = {
    Show(spec: any) {
      toasts.push({ kind: "show", ...spec })
      return { Dismiss() {}, Update() {} }
    },
    Info(title: string, description?: string) {
      toasts.push({ kind: "info", title, description })
      return { Dismiss() {}, Update() {} }
    },
    Success(title: string, description?: string) {
      toasts.push({ kind: "success", title, description })
      return { Dismiss() {}, Update() {} }
    },
    Error(title: string, description?: string) {
      toasts.push({ kind: "error", title, description })
      return { Dismiss() {}, Update() {} }
    },
  }

  const server = {
    live: options.live !== false,
    writable: options.writable !== false,
    events: new Map<string, Sig>(),
    requests: [] as any[],
    responses: [] as any[],
    IsLive: () => server.live,
    CanWrite: () => server.writable,
    EncodeUri: (text: string) => encodeURIComponent(text),
    OnEvent(prefix: string) {
      let sig = server.events.get(prefix)
      if (!sig) {
        sig = new Sig()
        server.events.set(prefix, sig)
      }
      return sig
    },
    emit(type: string, data: any, serverId = "local") {
      server.events.get(type)?.Fire({ type, data, server: serverId, serverId })
    },
    async RequestAsync(method: string, path: string, body?: any, opts?: any) {
      server.requests.push({ method, path, body, opts })
      const next = server.responses.shift()
      if (typeof next === "function") return next()
      return next || { ok: false, status: 500, error: "no scripted response", json: null }
    },
  }

  const Composer = { Submitted: new Sig() }
  const Disposing = new Sig()
  const copied: string[] = []
  const System = {
    Now: () => clock.now,
    CopyText: (text: string) => copied.push(text),
  }
  const changed = {
    count: 0,
    Fire() {
      changed.count++
    },
    Version() {
      return changed.count
    },
  }

  const controller = controllerMod.create({
    ctx: { Disposing },
    I18n,
    Sessions,
    Server: server,
    Toast,
    Store,
    System,
    Composer,
    changed,
    defaultTtlMs: options.ttlMs ?? engine.DEFAULT_TTL_MS,
  })

  function patch(id: string, over: SessionOver, serverId = "local") {
    const cur = sessions.get(key(id, serverId))
    const next = { ...cur, ...over }
    sessions.set(key(id, serverId), next)
    if (routed && routed.id === id && routed.serverId === serverId) routed = next
    changedSignal.Fire(next)
    return next
  }

  function route(session: any | null) {
    routed = session
    if (session) sessions.set(key(session.id, session.serverId), session)
    routedSignal.Fire(session)
  }

  function step(over: SessionOver = {}, extra: SessionOver = {}) {
    const t = over.tokens || {}
    const tokens = {
      input: t.input ?? 2,
      output: t.output ?? 10,
      reasoning: t.reasoning ?? 0,
      cache: {
        read: t.cache && t.cache.read != null ? t.cache.read : (t.read ?? 200_000),
        write: t.cache && t.cache.write != null ? t.cache.write : (t.write ?? 500),
      },
    }
    server.emit("session.step.ended", {
      sessionID: over.sessionID || "S1",
      assistantMessageID: over.assistantMessageID || `msg_${Math.random().toString(36).slice(2)}`,
      finish: "stop",
      cost: over.cost ?? 0.05,
      tokens,
      ...extra,
    }, over.serverId || "local")
  }

  return {
    controller,
    clock,
    fakeTask,
    server,
    sessions,
    toasts,
    copied,
    storeValues,
    changed,
    missingKeys,
    badTemplates,
    patch,
    route,
    step,
    defaultSession,
    Composer,
    Disposing,
    Sessions,
    System,
    key,
  }
}

const warmPingResponse = {
  ok: true,
  status: 200,
  json: { data: { text: "OK", tokens: { input: 2, output: 1, reasoning: 0, cache: { read: 200_000, write: 0 } }, cost: 0.05 } },
}

const coldPingResponse = {
  ok: true,
  status: 200,
  json: { data: { text: "OK", tokens: { input: 2, output: 1, reasoning: 0, cache: { read: 0, write: 180_000 } }, cost: 3.6 } },
}

describe("Cache Tax desktop controller", () => {
  test("seeds from the routed session's real usage and renders an honest pill and menu", () => {
    const h = setup()
    const pill = h.controller.pillState("S1")
    expect(pill).toEqual({
      label: "warm · 4m",
      icon: "cache-tax",
      tone: "success",
      title: "Cache Tax (estimated): warm, 4m left",
    })
    const menu = h.controller.menuView("S1")
    expect(menu.title).toBe("Cache Tax")
    expect(menu.badge).toBe("estimated")
    expect(menu.note).toContain("OpenCode exposes no prompt-cache TTL API")
    const rows = Object.fromEntries(menu.rows.map((r: any) => [r.key, r.value]))
    expect(rows.state).toBe("warm, 4m left")
    expect(rows.model).toBe("claude-fable-5-1")
    expect(rows.context).toBe("200,502")
    expect(rows.cold).toBe("$4.01 (warm $0.05)")
    expect(rows.keepwarm).toBe("off (/keepwarm to arm it for 6h00m)")
    expect(rows.session).toBe("$0.25 · 201k tokens")
    expect(rows.observed).toBe("1 steps · 201k tokens · $0.06")
    expect(rows.coldWrites).toBe("0 · $0.00 est.")
    expect(menu.canPingNow).toBe(false)
    expect(menu.armed).toBe(false)
  })

  test("warns once at the expiring mark, turns cold at expiry, and warns once on a cold send", () => {
    const h = setup()
    expect(h.toasts).toEqual([])
    // usageCreated = START - 30s, TTL 5m, expiring lead 60s → warn at START + 3m30s.
    h.fakeTask.advance(3 * MIN + 30_000 - 1)
    expect(h.toasts).toEqual([])
    h.fakeTask.advance(1)
    expect(h.toasts).toHaveLength(1)
    expect(h.toasts[0].title).toBe("Prompt cache expires soon (estimated)")
    expect(h.toasts[0].description).toContain("About 1m left on the assumed 5m cache")
    expect(h.toasts[0].description).toContain("201k tokens")
    expect(h.toasts[0].actions[0].label).toBe("Keep warm 1h")
    expect(h.controller.pillState("S1")).toMatchObject({ label: "expiring · 1m", tone: "warning" })

    h.fakeTask.advance(MIN)
    expect(h.controller.pillState("S1")).toMatchObject({ label: "cold · $4.01", tone: "danger" })
    expect(h.toasts).toHaveLength(1)

    h.fakeTask.advance(5 * MIN)
    expect(h.toasts).toHaveLength(1)

    h.Composer.Submitted.Fire({ sessionId: "S1", directory: "/work", mode: "default" })
    expect(h.toasts).toHaveLength(2)
    expect(h.toasts[1].title).toBe("Sending with a cold prompt cache (estimated)")
    expect(h.toasts[1].description).toContain("This send may re-write up to 201k tokens at about $4.01; a warm turn would cost about $0.05.")
    h.Composer.Submitted.Fire({ sessionId: "S1", directory: "/work", mode: "default" })
    expect(h.toasts).toHaveLength(2)

    // A real step makes the cache warm again; after the next expiry, the warning returns.
    h.step({ tokens: { read: 200_000, write: 500 }, cost: 0.05 })
    expect(h.controller.pillState("S1")).toMatchObject({ label: "warm · 5m", tone: "success" })
    h.fakeTask.advance(5 * MIN + 1000)
    h.Composer.Submitted.Fire({ sessionId: "S1", mode: "default" })
    expect(h.toasts.filter((t) => t.title === "Sending with a cold prompt cache (estimated)")).toHaveLength(2)
  })

  test("the expiring toast's Keep warm 1h action arms a window and a ping uses the real generate endpoint", async () => {
    const h = setup()
    h.fakeTask.advance(3 * MIN + 30_000)
    expect(h.toasts[0].actions[0].label).toBe("Keep warm 1h")
    h.toasts[0].actions[0].run()
    expect(h.toasts[1].title).toContain("keepwarm on for 1h00m")
    const menu = h.controller.menuView("S1")
    const rows = Object.fromEntries(menu.rows.map((r: any) => [r.key, r.value]))
    expect(rows.keepwarm).toContain("on, 1h00m left")
    // The last request was 3m30s ago, so the first ping (4m10s after it) is 10s away.
    expect(rows.nextPing).toBe("10s")
    expect(menu.armed).toBe(true)
    expect(menu.canPingNow).toBe(true)

    h.server.responses.push(warmPingResponse)
    // Default 5m TTL: ping period is 4m10s from the last usage (30s before START).
    h.fakeTask.advance(4 * MIN + 10_000 - (3 * MIN + 30_000))
    await Promise.resolve()
    await Promise.resolve()
    expect(h.server.requests).toHaveLength(1)
    expect(h.server.requests[0].method).toBe("POST")
    expect(h.server.requests[0].path).toBe("/api/session/S1/generate")
    expect(h.server.requests[0].body).toEqual({ prompt: engine.PING_PROMPT })
    expect(h.server.requests[0].opts).toMatchObject({ server: "local", directory: "/work" })

    const after = h.controller.menuView("S1")
    const afterRows = Object.fromEntries(after.rows.map((r: any) => [r.key, r.value]))
    expect(afterRows.lastPing).toBe("read 200k · wrote 0 · $0.05")
    expect(afterRows.nextPing).toBe("4m")
    expect(h.controller.pillState("S1")).toMatchObject({ label: "warm · 5m", tone: "success" })
  })

  test("a ping that finds the cache gone stops keepwarm and reports the receipt", async () => {
    const h = setup()
    h.controller.keepwarmCommand("1h")
    h.toasts.length = 0
    h.server.responses.push(coldPingResponse)
    h.fakeTask.advance(4 * MIN + 10_000 - 30_000)
    await Promise.resolve()
    await Promise.resolve()
    const stopped = h.toasts.filter((t) => t.title === "keepwarm stopped")
    expect(stopped).toHaveLength(1)
    expect(stopped[0].description).toContain("the ping read 0 and wrote 180k tokens ($3.60), the cache was already gone")
    const menu = h.controller.menuView("S1")
    const rows = Object.fromEntries(menu.rows.map((r: any) => [r.key, r.value]))
    expect(rows.keepwarm).toContain("stopped, the ping read 0")
    expect(rows.lastPing).toBe("read 0 · wrote 180k · $3.60")
    expect(h.controller.pillState("S1")).toMatchObject({ tone: "danger" })
    expect(menu.canPingNow).toBe(false)
  })

  test("a failed ping stops keepwarm with the HTTP error", async () => {
    const h = setup()
    h.controller.keepwarmCommand("1h")
    h.toasts.length = 0
    h.server.responses.push({ ok: false, status: 429, error: "rate limited", json: null })
    h.fakeTask.advance(4 * MIN + 10_000 - 30_000)
    await Promise.resolve()
    await Promise.resolve()
    const stopped = h.toasts.filter((t) => t.title === "keepwarm stopped")
    expect(stopped).toHaveLength(1)
    expect(stopped[0].description).toContain("the ping failed")
    expect(h.controller.menuView("S1").armed).toBe(false)
  })

  test("a cold write is scored from session.step.ended and auto-arms keepwarm when feasible", () => {
    const h = setup()
    h.controller.cacheTaxCommand("ttl 1h")
    expect(h.toasts.at(-1).title).toContain("Assumed cache TTL set to 1h00m")
    h.fakeTask.advance(2 * HOUR)
    h.toasts.length = 0
    h.step({ tokens: { read: 0, write: 200_000 }, cost: 4.0 })
    expect(h.toasts).toHaveLength(1)
    expect(h.toasts[0].title).toBe("Cold cache write paid (estimated)")
    expect(h.toasts[0].description).toBe("About 200k tokens re-written for ~$4.00. Keeping warm for 3h00m so it is not paid again; /keepwarm off to stop.")
    const menu = h.controller.menuView("S1")
    const rows = Object.fromEntries(menu.rows.map((r: any) => [r.key, r.value]))
    expect(rows.coldWrites).toBe("1 · $4.00 est.")
    expect(rows.keepwarm).toContain("on, 3h00m left")
    expect(rows.keepwarm).toContain("ping in 50m")
    expect(menu.armed).toBe(true)
    expect(h.controller.pillState("S1")).toMatchObject({ label: "warm · 1h", tone: "success" })
  })

  test("a cold write does not auto-arm when the server cannot be written; it suggests instead", () => {
    const h = setup({ writable: false })
    h.fakeTask.advance(2 * HOUR)
    h.toasts.length = 0
    h.step({ tokens: { read: 0, write: 200_000 }, cost: 4.0 })
    expect(h.toasts[0].description).toBe("About 200k tokens re-written for ~$4.00. Send a message or /keepwarm to warm the cache again.")
    expect(h.controller.menuView("S1").armed).toBe(false)
    h.controller.keepwarmCommand("ping")
    expect(h.toasts.at(-1).title).toContain("keepwarm is not armed")
  })

  test("compaction resets the estimate and the next step is not scored as a cold write", () => {
    const h = setup()
    h.fakeTask.advance(HOUR)
    h.server.emit("session.compaction.ended", { sessionID: "S1", reason: "auto" })
    expect(h.controller.pillState("S1")).toMatchObject({ label: "cache ?" })
    expect(h.controller.pillState("S1").tone).toBeUndefined()
    const menu = h.controller.menuView("S1")
    expect(menu.rows.find((r: any) => r.key === "state").value).toBe("reset by compaction, waiting for a turn")
    h.toasts.length = 0
    h.step({ tokens: { read: 0, write: 150_000 }, cost: 3.0 })
    const after = h.controller.menuView("S1")
    const rows = Object.fromEntries(after.rows.map((r: any) => [r.key, r.value]))
    expect(rows.coldWrites).toBe("0 · $0.00 est.")
    expect(rows.state).toBe("warm, 5m left")
  })

  test("keepwarm commands validate input, roll with always, and off clears the window and always", () => {
    const h = setup()
    h.controller.keepwarmCommand("6h every 60m")
    expect(h.toasts.at(-1).title).toBe("every takes a period from 1m to 4m (shorter than the assumed 5m TTL)")
    expect(h.controller.menuView("S1").armed).toBe(false)

    h.controller.keepwarmCommand("90m")
    expect(h.toasts.at(-1).title).toContain("keepwarm on for 1h30m; a ping 4m after each idle stretch")
    expect(h.controller.menuView("S1").armed).toBe(true)

    h.controller.keepwarmCommand("6h every 2m")
    expect(h.toasts.at(-1).title).toContain("a ping 2m after each idle stretch")
    expect(h.controller.trackerFor("S1").keepwarmEvery).toBe(2 * MIN)

    h.controller.keepwarmCommand("always")
    expect(h.storeValues.get("always")).toBe(true)
    expect(h.toasts.at(-1).title).toContain("keepwarm always on: each turn keeps the cache warm until 6h00m after it")
    const before = h.clock.now
    h.fakeTask.advance(10 * MIN)
    h.step({ tokens: { read: 200_000, write: 500 } })
    const tracker = h.controller.trackerFor("S1")
    expect(tracker.keepwarmDeadline).toBe(h.clock.now + 6 * HOUR)
    expect(tracker.keepwarmEvery).toBe(250_000)

    h.controller.keepwarmCommand("off")
    expect(h.toasts.at(-1).title).toBe("keepwarm is off, and always is off for every session from its next turn")
    expect(h.storeValues.get("always")).toBe(false)
    expect(h.controller.menuView("S1").armed).toBe(false)
    expect(h.clock.now).toBeGreaterThan(before)

    h.controller.keepwarmCommand("soon")
    expect(h.toasts.at(-1).title).toBe("keepwarm takes a window such as 6h or 90m, or always, off, status or ping")
    h.controller.keepwarmCommand("status")
    expect(h.toasts.at(-1).title).toBe("Cache Tax (estimated)")
  })

  test("manual ping now is forced before the period and refused with a reason when not feasible", async () => {
    const h = setup()
    h.controller.keepwarmCommand("ping")
    expect(h.toasts.at(-1).title).toBe("No ping sent: keepwarm is not armed")
    h.controller.keepwarmCommand("1h")
    h.toasts.length = 0
    h.server.responses.push(warmPingResponse)
    h.controller.keepwarmCommand("ping")
    await Promise.resolve()
    await Promise.resolve()
    expect(h.server.requests).toHaveLength(1)
    expect(h.toasts[0].title).toBe("Ping sent; the receipt will show what the cache read")
    expect(h.toasts[1].title).toBe("Cache stayed warm")
    expect(h.toasts[1].description).toBe("The ping read 200k tokens from cache ($0.05 est.).")

    h.controller.keepwarmCommand("off")
    h.controller.keepwarmCommand("ping")
    expect(h.toasts.at(-1).title).toBe("No ping sent: keepwarm is not armed")
  })

  test("a busy session holds the ping until it goes idle again", async () => {
    const h = setup()
    h.controller.keepwarmCommand("1h")
    h.toasts.length = 0
    h.patch("S1", { busy: true })
    expect(h.controller.menuView("S1").rows.find((r: any) => r.key === "keepwarm").value).toContain("session busy, ping held")
    h.fakeTask.advance(4 * MIN + 10_000 - 30_000)
    await Promise.resolve()
    expect(h.server.requests).toHaveLength(0)
    h.server.responses.push(warmPingResponse)
    h.patch("S1", { busy: false })
    await Promise.resolve()
    await Promise.resolve()
    expect(h.server.requests).toHaveLength(1)
  })

  test("subagent sessions are ignored, usage.updated feeds real totals, and deleted sessions drop state", () => {
    const h = setup()
    const before = h.controller.menuView("S1").rows.find((r: any) => r.key === "coldWrites").value
    h.sessions.set(h.key("child"), h.defaultSession({ id: "child", parentId: "S1" }))
    h.fakeTask.advance(2 * HOUR)
    h.step({ sessionID: "child", assistantMessageID: "c1", tokens: { read: 0, write: 200_000 } })
    h.step({ sessionID: "child", assistantMessageID: "c2", tokens: { read: 0, write: 200_000 } })
    expect(h.controller.menuView("S1").rows.find((r: any) => r.key === "coldWrites").value).toBe(before)
    expect(h.server.requests).toHaveLength(0)

    h.server.emit("session.usage.updated", {
      sessionID: "S1",
      cost: 5.5,
      tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 200_000, write: 200_000 } },
    })
    const rows = Object.fromEntries(h.controller.menuView("S1").rows.map((r: any) => [r.key, r.value]))
    expect(rows.session).toBe("$5.50 · 400k tokens")

    h.server.emit("session.deleted", { sessionID: "S1" })
    expect(h.controller.trackerFor("S1")).toBeNull()
    h.route(null)
    expect(h.controller.pillState("S1")).toBeNull()
  })

  test("a step arriving after seeding with the same message id is not double-counted", () => {
    const h = setup()
    const stepsBefore = h.controller.menuView("S1").rows.find((r: any) => r.key === "observed").value
    h.step({ assistantMessageID: "msg_1" })
    expect(h.controller.menuView("S1").rows.find((r: any) => r.key === "observed").value).toBe(stepsBefore)
    h.step({ assistantMessageID: "msg_2" })
    expect(h.controller.menuView("S1").rows.find((r: any) => r.key === "observed").value).toMatch(/^2 steps/)
  })

  test("warn off silences toasts without consuming warnings; ttl validation and copy work", () => {
    const h = setup()
    h.controller.cacheTaxCommand("warn off")
    expect(h.toasts.at(-1).title).toBe("Cache warnings off")
    h.fakeTask.advance(3 * MIN + 30_000)
    expect(h.toasts.filter((t) => t.title === "Prompt cache expires soon (estimated)")).toHaveLength(0)
    h.fakeTask.advance(2 * MIN)
    h.Composer.Submitted.Fire({ sessionId: "S1", mode: "default" })
    expect(h.toasts.filter((t) => t.title === "Sending with a cold prompt cache (estimated)")).toHaveLength(0)
    h.controller.cacheTaxCommand("warn on")
    h.Composer.Submitted.Fire({ sessionId: "S1", mode: "default" })
    expect(h.toasts.filter((t) => t.title === "Sending with a cold prompt cache (estimated)")).toHaveLength(1)

    h.controller.cacheTaxCommand("ttl 1m")
    expect(h.toasts.at(-1).title).toBe("ttl takes a duration longer than 1m, such as 5m or 1h")
    h.controller.cacheTaxCommand("ttl 1h")
    expect(h.controller.trackerFor("S1").ttlMs).toBe(HOUR)
    expect(h.storeValues.get("ttlMs")).toBe(HOUR)

    h.controller.cacheTaxCommand("copy")
    expect(h.copied).toHaveLength(1)
    expect(h.copied[0]).toContain("state: warm")
    expect(h.toasts.at(-1).title).toBe("Cache report copied")
    h.controller.cacheTaxCommand("warn maybe")
    expect(h.toasts.at(-1).title).toBe("/cache-tax warn takes on or off")
    h.controller.cacheTaxCommand("")
    expect(h.toasts.at(-1).title).toBe("Cache Tax (estimated)")
  })

  test("menu actions and routed session changes keep state consistent", () => {
    const h = setup()
    h.controller.actionFor("S1", "local", "keep6h")
    expect(h.controller.menuView("S1").armed).toBe(true)
    h.controller.actionFor("S1", "local", "stop")
    expect(h.controller.menuView("S1").armed).toBe(false)
    h.controller.actionFor("S1", "local", "always")
    expect(h.storeValues.get("always")).toBe(true)
    h.controller.actionFor("S1", "local", "keep1h")
    expect(h.toasts.at(-1).title).toContain("Always is on, so your next turn makes it at least 6h00m at one ping per 4m")
    h.controller.actionFor("S1", "local", "copy")
    expect(h.copied.at(-1)).toContain("keepwarm: on")

    const s2 = h.defaultSession({ id: "S2", usageCreated: h.clock.now - 1000, usageMessageId: "m2", cost: 1.0 })
    h.route(s2)
    expect(h.controller.pillState("S1")).toBeNull()
    expect(h.controller.pillState("S2")).toMatchObject({ label: "warm · 4m", tone: "success" })
    expect(h.controller.menuView("S1")).toBeNull()
    expect(h.controller.menuView("S2").rows.find((r: any) => r.key === "session").value).toBe("$1.00 · 201k tokens")

    h.route(null)
    expect(h.controller.pillState("S2")).toBeNull()
    h.controller.cacheTaxCommand("")
    expect(h.toasts.at(-1).title).toBe("Open a session first")
  })

  test("an empty new session shows no pill until usage or keepwarm exists", () => {
    const h = setup({ session: null })
    expect(h.controller.pillState("S1")).toBeNull()
    const empty = h.defaultSession({ id: "S1", usage: undefined, usageCreated: undefined, usageMessageId: undefined, cost: 0 })
    h.route(empty)
    expect(h.controller.pillState("S1")).toBeNull()
    h.controller.keepwarmCommand("")
    expect(h.controller.pillState("S1")).toMatchObject({ label: "cache ?" })
    expect(h.controller.menuView("S1").rows.find((r: any) => r.key === "state").value).toBe("no request yet")
    expect(h.controller.menuView("S1").rows.find((r: any) => r.key === "keepwarm").value).toBe("on, 6h00m left · waiting for the first turn")
  })
})
