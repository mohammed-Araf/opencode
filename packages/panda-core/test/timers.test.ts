import { describe, expect, test } from "bun:test"
import { TimerError, TimerScheduler, nextOccurrence, parseClockTime, parseDuration } from "../src/timers"

describe("Panda timers", () => {
  test("parses durations and clock times", () => {
    expect(parseDuration("10m")).toBe(600_000)
    expect(parseDuration("1h 30m")).toBe(5_400_000)
    expect(parseDuration("45s")).toBe(45_000)
    expect(() => parseDuration("0m")).toThrow(TimerError)
    expect(parseClockTime("7:30 pm")).toBe((19 * 60 + 30) * 60_000)
    expect(parseClockTime("07:05")).toBe((7 * 60 + 5) * 60_000)
    expect(parseClockTime("12:00 am")).toBe(0)
  })

  test("fires timers once and runs actions", () => {
    let now = 1_000
    const scheduler = new TimerScheduler({ now: () => now })
    const timer = scheduler.create({
      label: "tea",
      durationMs: 60_000,
      actions: [{ type: "sound", sound: "chime" }, { type: "bubble", text: "Tea is ready!" }],
    })
    expect(scheduler.tick()).toEqual([])
    now = 61_000
    expect(scheduler.tick().map((item) => item.id)).toEqual([timer.id])
    expect(scheduler.tick()).toEqual([])
    expect(scheduler.list()).toEqual([])
  })

  test("pause, resume, snooze and cancel", () => {
    let now = 0
    const scheduler = new TimerScheduler({ now: () => now })
    const timer = scheduler.create({ id: "t1", durationMs: 10_000 })
    now = 4_000
    scheduler.pause("t1")
    now = 100_000
    expect(scheduler.tick()).toEqual([])
    scheduler.resume("t1")
    expect(timer.dueAt).toBe(106_000)
    now = 105_999
    expect(scheduler.tick()).toEqual([])
    now = 106_000
    expect(scheduler.tick().map((item) => item.id)).toEqual(["t1"])
  })

  test("daily alarm repeats and uses next local occurrence", () => {
    const localMidnight = new Date(2026, 11, 30).getTime()
    const due = nextOccurrence(parseClockTime("07:30"), localMidnight + 8 * 3_600_000)
    expect(new Date(due).getDate()).toBe(31)
    const scheduler = new TimerScheduler({ now: () => due })
    const alarm = scheduler.create({ kind: "alarm", dueAt: due, repeatDaily: true, label: "wake" })
    expect(scheduler.tick().map((item) => item.id)).toEqual([alarm.id])
    expect(alarm.dueAt).toBe(due + 86_400_000)
    expect(scheduler.tick()).toEqual([])
  })

  test("serializes and restores pending timers", () => {
    let now = 500
    const scheduler = new TimerScheduler({ now: () => now })
    scheduler.create({ id: "x", durationMs: 5_000, label: "stretch" })
    const restored = TimerScheduler.restore(JSON.parse(JSON.stringify(scheduler.serialize())), { now: () => now })
    expect(restored.list().map((item) => item.id)).toEqual(["x"])
    expect(restored.list()[0].dueAt).toBe(5_500)
  })
})
