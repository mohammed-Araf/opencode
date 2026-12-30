import { describe, expect, test } from "bun:test"
import { CacheTaxTimer, CacheTaxTracker, type TimerApi, type TrackerEvent, type UsageInput } from "../src"

const MIN = 60_000
const HOUR = 60 * MIN
const START = 1_000_000

const usage = (over: Partial<UsageInput> = {}): UsageInput => ({
  model: "claude-fable-5-1",
  input: 2,
  output: 10,
  cacheRead: 200_000,
  cacheWrite: 500,
  ...over,
})

class FakeTimers implements TimerApi {
  time = START
  private nextId = 1
  private queue: Array<{ id: number; at: number; fn: () => void }> = []

  now(): number {
    return this.time
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++
    this.queue.push({ id, at: this.time + Math.max(0, ms), fn })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.queue = this.queue.filter((t) => t.id !== handle)
  }

  get pending(): number {
    return this.queue.length
  }

  advance(ms: number): void {
    const target = this.time + ms
    for (;;) {
      this.queue.sort((a, b) => a.at - b.at || a.id - b.id)
      const next = this.queue[0]
      if (!next || next.at > target) break
      this.queue.shift()
      this.time = next.at
      next.fn()
    }
    this.time = target
  }

  /** Simulates the host sleeping: moves the clock without firing timers. */
  jump(ms: number): void {
    this.time += ms
  }
}

describe("CacheTaxTimer", () => {
  test("fires the expiring warning at the lead mark and cold at expiry, once each", () => {
    const timers = new FakeTimers()
    const tracker = new CacheTaxTracker({ ttlMs: HOUR })
    const seen: Array<{ at: number; events: TrackerEvent[] }> = []
    const timer = new CacheTaxTimer(tracker, timers, (events, at) => seen.push({ at, events: [...events] }))
    tracker.recordUsage(START, usage())
    timer.start()
    expect(seen).toEqual([])
    expect(timers.pending).toBe(1)

    timers.advance(59 * MIN - 1)
    expect(seen).toEqual([])
    timers.advance(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.at).toBe(START + 59 * MIN)
    expect(seen[0]!.events.map((e) => e.type)).toEqual(["expiring"])

    timers.advance(MIN - 1)
    expect(seen).toHaveLength(1)
    timers.advance(1)
    expect(seen).toHaveLength(2)
    expect(seen[1]!.at).toBe(START + 60 * MIN)
    expect(seen[1]!.events.map((e) => e.type)).toEqual(["cold"])

    timers.advance(5 * HOUR)
    expect(seen).toHaveLength(2)
    expect(timers.pending).toBe(0)
    timer.stop()
  })

  test("a new usage event cancels the old wake and restarts the countdown", () => {
    const timers = new FakeTimers()
    const tracker = new CacheTaxTracker({ ttlMs: HOUR })
    const seen: Array<{ at: number; events: TrackerEvent[] }> = []
    const timer = new CacheTaxTimer(tracker, timers, (events, at) => seen.push({ at, events: [...events] }))
    tracker.recordUsage(START, usage())
    timer.start()
    timers.advance(30 * MIN)
    tracker.recordUsage(timers.now(), usage())
    timer.reschedule()
    timers.advance(58 * MIN)
    expect(seen).toEqual([])
    timers.advance(MIN)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.at).toBe(START + 30 * MIN + 59 * MIN)
    expect(seen[0]!.events.map((e) => e.type)).toEqual(["expiring"])
    timer.stop()
  })

  test("a keepwarm loop pings every period, resets on a warm receipt and ends at the deadline", () => {
    const timers = new FakeTimers()
    const tracker = new CacheTaxTracker({ ttlMs: HOUR })
    const seen: TrackerEvent[] = []
    let pings = 0
    const timer = new CacheTaxTimer(tracker, timers, (events, at) => {
      for (const e of events) {
        seen.push(e)
        if (e.type === "ping-due") {
          pings += 1
          const token = tracker.beginPing(at)
          expect(token).not.toBeNull()
          const out = tracker.recordPingResult(at + 500, token, { ok: true, usage: { cacheRead: 200_000, cacheWrite: 0 } })
          expect(out.warm).toBe(true)
        }
      }
    })
    tracker.recordUsage(START, usage())
    tracker.arm(START, { windowMs: 3 * HOUR })
    timer.start()

    // Each receipt lands 500ms after its ping, so the next ping is 50m after the receipt.
    timers.advance(50 * MIN + 1000)
    expect(pings).toBe(1)
    timers.advance(50 * MIN + 1000)
    expect(pings).toBe(2)
    timers.advance(50 * MIN + 1000)
    expect(pings).toBe(3)
    // The deadline is 3h from START; the third ping resets the cache clock, so no expiry
    // warning arrives before the window itself ends.
    timers.advance(29 * MIN)
    expect(pings).toBe(3)
    expect(seen.filter((e) => e.type === "keepwarm-expired")).toHaveLength(0)
    timers.advance(MIN)
    expect(seen.filter((e) => e.type === "keepwarm-expired")).toHaveLength(1)
    expect(tracker.keepwarmArmed).toBe(false)
    timers.advance(HOUR)
    expect(pings).toBe(3)
    timer.stop()
  })

  test("a keepwarm window without a turn still expires at its deadline", () => {
    const timers = new FakeTimers()
    const tracker = new CacheTaxTracker({ ttlMs: HOUR })
    const seen: TrackerEvent[] = []
    const timer = new CacheTaxTimer(tracker, timers, (events) => seen.push(...events))
    tracker.arm(START, { windowMs: 10 * MIN })
    timer.start()
    timers.advance(10 * MIN)
    expect(seen.map((e) => e.type)).toEqual(["keepwarm-expired"])
    expect(tracker.keepwarmArmed).toBe(false)
    timer.stop()
  })

  test("a busy session holds the ping; rescheduling after idle sends it late", () => {
    const timers = new FakeTimers()
    const tracker = new CacheTaxTracker({ ttlMs: HOUR })
    const seen: TrackerEvent[] = []
    const timer = new CacheTaxTimer(tracker, timers, (events, at) => {
      for (const e of events) {
        seen.push(e)
        if (e.type === "ping-due") tracker.beginPing(at)
      }
    })
    tracker.recordUsage(START, usage())
    tracker.arm(START, { windowMs: 6 * HOUR })
    timer.start()
    timers.advance(40 * MIN)
    tracker.setBusy(true)
    timer.reschedule()
    timers.advance(15 * MIN)
    expect(seen.some((e) => e.type === "ping-due")).toBe(false)
    expect(tracker.pingInFlight).toBe(false)
    tracker.setBusy(false)
    timer.reschedule()
    expect(seen.filter((e) => e.type === "ping-due")).toHaveLength(1)
    expect(tracker.pingInFlight).toBe(true)
    timer.stop()
  })

  test("a host that slept past expiry reports cold without a stale expiring warning", () => {
    const timers = new FakeTimers()
    const tracker = new CacheTaxTracker({ ttlMs: HOUR })
    const seen: TrackerEvent[] = []
    const timer = new CacheTaxTimer(tracker, timers, (events) => seen.push(...events))
    tracker.recordUsage(START, usage())
    timer.start()
    timers.jump(2 * HOUR)
    timer.reschedule()
    expect(seen.map((e) => e.type)).toEqual(["cold"])
    expect(tracker.warmth(timers.now())).toBe("cold")
    timer.stop()
  })

  test("stop cancels the pending wake", () => {
    const timers = new FakeTimers()
    const tracker = new CacheTaxTracker({ ttlMs: HOUR })
    const seen: TrackerEvent[] = []
    const timer = new CacheTaxTimer(tracker, timers, (events) => seen.push(...events))
    tracker.recordUsage(START, usage())
    tracker.arm(START, { windowMs: 6 * HOUR })
    timer.start()
    expect(timers.pending).toBe(1)
    timer.stop()
    expect(timers.pending).toBe(0)
    timers.advance(7 * HOUR)
    expect(seen).toEqual([])
  })
})
