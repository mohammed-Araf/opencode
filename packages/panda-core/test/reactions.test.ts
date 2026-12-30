import { describe, expect, test } from "bun:test"
import {
  ANIMATIONS,
  INTENT_EVENT,
  REACTION_INTENTS,
  ReactionSelector,
  animationsForIntent,
  assessBoredom,
  getAnimation,
  listAnimations,
  type PandaAnimation,
} from "../src/reactions"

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

describe("Panda animation catalog", () => {
  test("covers every requested intent category with a deterministic rotation list", () => {
    expect(REACTION_INTENTS).toEqual([
      "listening",
      "thinking",
      "working",
      "typing",
      "dictation",
      "found",
      "arrow",
      "pointing",
      "confused",
      "sad",
      "angry",
      "shy",
      "apologetic",
      "blocked",
      "error",
      "sleepy",
      "celebrate",
    ])
    for (const intent of REACTION_INTENTS) {
      const animations = animationsForIntent(intent)
      expect(animations.length).toBeGreaterThanOrEqual(3)
      for (const animation of animations) expect(animation.category).toBe(intent)
      expect(INTENT_EVENT[intent]).toBeString()
    }
    expect(listAnimations().length).toBeGreaterThanOrEqual(80)
  })

  test("catalog entries are self-consistent", () => {
    for (const [key, animation] of Object.entries(ANIMATIONS)) {
      expect(animation.id).toBe(key as PandaAnimation)
      expect(getAnimation(key as PandaAnimation)).toBe(animation)
      expect(animation.priority).toBeGreaterThanOrEqual(0)
      expect(animation.priority).toBeLessThanOrEqual(100)
      expect(animation.durationMs).toBeGreaterThanOrEqual(0)
      expect(animation.cooldownMs).toBeGreaterThanOrEqual(0)
      // question.cloud is a pinned bubble that stays until answered, so 0 means "no auto-expiry"
      if (animation.loop && animation.id !== "question.cloud") expect(animation.durationMs).toBeGreaterThan(0)
    }
    // spot check the expanded catalog ids exist with the right category
    expect(getAnimation("work.focus").category).toBe("working")
    expect(getAnimation("arrow.draw").category).toBe("arrow")
    expect(getAnimation("apology.bow").category).toBe("apologetic")
    expect(getAnimation("error.trip").category).toBe("error")
    expect(getAnimation("shy.peek").category).toBe("shy")
    expect(getAnimation("sad.tear").category).toBe("sad")
    expect(getAnimation("angry.huff").category).toBe("angry")
    expect(getAnimation("blocked.push").category).toBe("blocked")
    expect(getAnimation("sleepy.nod_off").category).toBe("sleepy")
    expect(getAnimation("celebrate.cheer").category).toBe("celebrate")
    expect(getAnimation("typing.fast").category).toBe("typing")
    expect(getAnimation("dictation.mic_listening").category).toBe("dictation")
    expect(getAnimation("found.sparkle").category).toBe("found")
    expect(getAnimation("point.reach").category).toBe("pointing")
    expect(getAnimation("confused.question_mark").category).toBe("confused")
  })

  test("selectIntent picks the first animation of each category on a fresh selector", () => {
    for (const intent of REACTION_INTENTS) {
      const selector = new ReactionSelector({ now: () => 0 })
      const selection = selector.selectIntent(intent)
      expect(selection).not.toBeNull()
      expect(selection?.intent).toBe(intent)
      expect(selection?.event).toBe(INTENT_EVENT[intent])
      expect(selection?.animation.category).toBe(intent)
      expect(selection?.animation.id).toBe(animationsForIntent(intent)[0].id)
    }
  })

  test("rotates through listening variants without immediate repeats", () => {
    const selector = new ReactionSelector({ now: () => 0 })
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const selection = selector.selectIntent("listening")
      if (!selection) throw new Error("expected a selection")
      expect(selection.animation.category).toBe("listening")
      ids.push(selection.animation.id)
      selector.release()
    }
    expect(ids).toEqual(["listen.lean", "listen.curious", "listen.ear_cup", "listen.nod", "listen.lean"])
  })

  test("skips animations on cooldown", () => {
    let now = 0
    const selector = new ReactionSelector({ now: () => now })
    const first = selector.selectIntent("confused")
    expect(first?.animation.id).toBe("confused.tilt")
    selector.release()
    now = 100
    expect(selector.selectIntent("confused")?.animation.id).toBe("confused.look_around")
    selector.release()
    now = 200
    expect(selector.selectIntent("confused")?.animation.id).toBe("confused.question_mark")
    selector.release()
    now = 300
    expect(selector.selectIntent("confused")?.animation.id).toBe("confused.scratch_head")
  })
})

describe("Panda reaction selector: priorities, anti-repetition and boredom", () => {
  test("higher priority reactions interrupt, lower priority reactions are blocked", () => {
    const selector = new ReactionSelector({ now: () => 0 })
    expect(selector.selectIntent("thinking")?.animation.id).toBe("think.chin_tap")
    // typing (56) interrupts thinking (20)
    expect(selector.selectIntent("typing")?.animation.id).toBe("typing.indicator")
    // thinking (20) cannot interrupt typing (56)
    expect(selector.selectIntent("thinking")).toBeNull()
    // error.trip (56) ties priority and replaces typing.indicator
    expect(selector.selectIntent("error")?.animation.id).toBe("error.trip")
    // celebrate (54) is below error.trip (56)
    expect(selector.selectIntent("celebrate")).toBeNull()
    // force bypasses the priority gate
    expect(selector.selectIntent("celebrate", { force: true })?.animation.id).toBe("celebrate.confetti")
    // and now sad (35) is blocked by celebrate.confetti (54)
    expect(selector.selectIntent("sad")).toBeNull()
  })

  test("non-interruptible animations pin the stage until their duration elapses", () => {
    let now = 0
    const selector = new ReactionSelector({ now: () => now })
    expect(selector.select("wake.detected")?.animation.id).toBe("wake.perk")
    expect(selector.selectIntent("listening")).toBeNull()
    now = 649
    expect(selector.selectIntent("listening")).toBeNull()
    now = 650
    expect(selector.selectIntent("listening")?.animation.id).toBe("listen.lean")
    // looping listening stays held until released (no priority bypass for equal priority? it's interruptible and allowed)
    const stopped = selector.select("user.stop")
    expect(stopped?.animation.id).toBe("stop.bow")
    expect(selector.select("user.stop", { force: true })?.animation.id).toBe("stop.bow")
  })

  test("held one-shot animations expire based on duration", () => {
    let now = 0
    const selector = new ReactionSelector({ now: () => now })
    expect(selector.selectIntent("error")?.animation.id).toBe("error.trip")
    expect(selector.current()?.animation.id).toBe("error.trip")
    now = 1399
    expect(selector.current()?.animation.id).toBe("error.trip")
    expect(selector.selectIntent("celebrate")).toBeNull()
    now = 1400
    expect(selector.current()).toBeUndefined()
    expect(selector.selectIntent("celebrate")?.animation.id).toBe("celebrate.confetti")
  })

  test("anti-repetition avoids recent animations even across events", () => {
    const selector = new ReactionSelector({ now: () => 0 })
    const ids: string[] = []
    for (let i = 0; i < 4; i++) {
      const selection = selector.select("typing.active")
      if (!selection) throw new Error("expected a selection")
      ids.push(selection.animation.id)
      selector.release()
    }
    expect(ids).toEqual(["typing.indicator", "typing.fast", "typing.cursor_blink", "typing.indicator"])
  })

  test("recentWindow option controls how much history is avoided", () => {
    const selector = new ReactionSelector({ now: () => 0, recentWindow: 0 })
    const ids: string[] = []
    for (let i = 0; i < 4; i++) {
      const selection = selector.select("typing.active")
      if (!selection) throw new Error("expected a selection")
      ids.push(selection.animation.id)
      selector.release()
    }
    expect(ids).toEqual(["typing.indicator", "typing.fast", "typing.cursor_blink", "typing.indicator"])
  })

  test("explicit event mappings still resolve to expanded animations", () => {
    const selector = new ReactionSelector({ now: () => 0 })
    expect(selector.select("stage.working")?.animation.id).toBe("work.focus")
    selector.release()
    expect(selector.select("target.found.pointing")?.animation.id).toBe("found.pointing")
    selector.release()
    expect(selector.select("user.sad")?.animation.id).toBe("fail.sad")
    selector.release()
    expect(selector.select("user.angry")?.animation.id).toBe("angry.huff")
    selector.release()
    expect(selector.select("user.shy")?.animation.id).toBe("thanks.shy")
    selector.release()
    expect(selector.select("error.occurred")?.animation.id).toBe("error.trip")
    selector.release()
    expect(selector.select("apology.made")?.animation.id).toBe("apology.bow")
    selector.release()
    expect(selector.select("arrow.drawn")?.animation.id).toBe("arrow.draw")
  })

  test("boredom reaction explains its reason and rotates animations", () => {
    let now = 0
    const selector = new ReactionSelector({ now: () => now })
    const bored = {
      waitingMs: 120_000,
      samePageMs: 0,
      repeatSteps: 0,
      idleMs: 0,
      taskKind: "waiting" as const,
      userActiveRecently: false,
    }
    const first = selector.markBored(bored)
    expect(first.event).toBe("user.bored")
    expect(first.animation.id).toBe("bored.yawn")
    expect(first.bubble).toContain("waiting")
    now = 1000
    const second = selector.markBored(bored)
    expect(second.animation.id).toBe("wait.yawn")
    expect(second.bubble).toContain("waiting")
    const calm = { waitingMs: 0, samePageMs: 0, repeatSteps: 0, idleMs: 0, taskKind: "code" as const, userActiveRecently: true }
    now = 2000
    const third = selector.markBored(calm)
    expect(third.animation.id).toBe("idle.blink")
    expect(third.bubble).toContain("Not at all")
    const fourth = selector.markBored(calm)
    expect(fourth.animation.id).toBe("idle.sit")
  })

  test("assessBoredom gives an explicit reason for both bored and not bored", () => {
    const slowlyBored = assessBoredom({
      waitingMs: 60_000,
      samePageMs: 0,
      repeatSteps: 0,
      idleMs: 0,
      taskKind: "form",
      userActiveRecently: true,
    })
    expect(slowlyBored.bored).toBe(true)
    expect(slowlyBored.reason).toContain("waiting")
    const partly = assessBoredom({
      waitingMs: 35_000,
      samePageMs: 0,
      repeatSteps: 0,
      idleMs: 0,
      taskKind: "code",
      userActiveRecently: true,
    })
    expect(partly.bored).toBe(false)
    expect(partly.reason).toContain("Not really")
    const repeats = assessBoredom({
      waitingMs: 0,
      samePageMs: 50_000,
      repeatSteps: 5,
      idleMs: 0,
      taskKind: "code",
      userActiveRecently: false,
    })
    expect(repeats.bored).toBe(true)
    expect(repeats.reason).toContain("same page")
  })
})
