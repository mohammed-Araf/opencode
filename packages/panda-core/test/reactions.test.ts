import { describe, expect, test } from "bun:test"
import { ReactionSelector, assessBoredom } from "../src/reactions"

describe("Panda reactions", () => {
  test("picks animation and explains evidence-based boredom", () => {
    const notBored = assessBoredom({ waitingMs: 0, samePageMs: 0, repeatSteps: 0, idleMs: 0, taskKind: "code", userActiveRecently: true })
    expect(notBored.bored).toBe(false)
    const bored = assessBoredom({ waitingMs: 120_000, samePageMs: 0, repeatSteps: 0, idleMs: 0, taskKind: "waiting", userActiveRecently: false })
    expect(bored.bored).toBe(true)
    expect(bored.reason).toContain("waiting")
    const ask = assessBoredom({ waitingMs: 0, samePageMs: 0, repeatSteps: 0, idleMs: 0, taskKind: "form", userActiveRecently: true })
    expect(ask.bored).toBe(false)
  })

  test("rotates variants and respects cooldowns", () => {
    let now = 0
    const selector = new ReactionSelector({ now: () => now })
    const first = selector.select("task.completed")
    expect(first?.animation.id).toBe("celebrate.confetti")
    selector.release()
    now = 100
    const second = selector.select("task.completed")
    expect(second?.animation.id).toBe("celebrate.dance")
    selector.release()
    now = 200
    const third = selector.select("task.completed")
    expect(third?.animation.id).toBe("success.hop")
    selector.release()
    now = 3000
    const fourth = selector.select("task.completed")
    expect(fourth?.animation.id).toBe("celebrate.confetti")
  })

  test("question bubble is non-interruptible until answered", () => {
    const selector = new ReactionSelector({ now: () => 0 })
    const q = selector.select("question.asked")
    expect(q?.animation.id).toBe("question.cloud")
    expect(selector.select("task.completed")).toBeNull()
    const a = selector.select("question.answered")
    expect(a?.animation.id).toBe("success.hop")
  })
})
