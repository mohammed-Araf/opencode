import { describe, expect, test } from "bun:test"
import {
  HelperError,
  PandaHelperClient,
  arrowRequest,
  attentionStateFromHelper,
  buildDrawRequest,
  circleRequest,
  cloudRequest,
  highlightRequest,
  pandaStateRequest,
  pointerRequest,
  type HelperRequest,
  type HelperResponse,
} from "../src/helper"
import { PandaInteraction, helperStateForAnimation } from "../src/interaction"
import { SceneError } from "../src/scene"
import { getAnimation } from "../src/reactions"

function recorder(responses?: (request: HelperRequest) => Record<string, unknown> | undefined) {
  const calls: HelperRequest[] = []
  const client = new PandaHelperClient({
    transport: async (request) => {
      calls.push(request)
      const extra = responses?.(request) ?? {}
      return { ok: true, ...extra } satisfies HelperResponse
    },
  })
  return { calls, client }
}

describe("Panda helper client: draw primitives, timers, sounds, events", () => {
  test("builds validated draw.create requests for pointer, arrow, highlight, circle and cloud", () => {
    expect(pointerRequest({ id: "p1", x: 10, y: 20, ttlMs: 4000 })).toEqual({
      method: "draw.create",
      params: { id: "p1", kind: "pointer", x: 10, y: 20, layer: 0, ttlMs: 4000 },
    })
    expect(arrowRequest({ id: "a1", from: [0, 0], to: [100, 50] })).toEqual({
      method: "draw.create",
      params: { id: "a1", kind: "arrow", points: [[0, 0], [100, 50]], layer: 0 },
    })
    expect(highlightRequest({ id: "h1", x: 5, y: 6, w: 70, h: 30, style: { fill: "#fff3a3" } }).params).toMatchObject({
      kind: "highlight",
      x: 5,
      y: 6,
      w: 70,
      h: 30,
      style: { fill: "#fff3a3" },
    })
    expect(circleRequest({ id: "c1", x: 50, y: 60, r: 25, animation: { kind: "draw_in", durationMs: 300 } }).params).toMatchObject({
      kind: "circle",
      x: 50,
      y: 60,
      r: 25,
      animation: { kind: "draw_in", durationMs: 300 },
    })
    expect(cloudRequest({ id: "cl1", x: 40, y: 40, text: "Here!" }).params).toMatchObject({
      kind: "cloud",
      x: 40,
      y: 40,
      text: "Here!",
    })
  })

  test("rejects invalid drawings with the same rules as Scene", () => {
    expect(() => buildDrawRequest({ id: "x", kind: "triangle" as never })).toThrow(SceneError)
    expect(() => buildDrawRequest({ id: "x", kind: "text", x: 0, y: 0, text: "  " })).toThrow(SceneError)
    expect(() => buildDrawRequest({ id: "x", kind: "sticker", asset: "" })).toThrow(SceneError)
    expect(() => buildDrawRequest({ id: "x", kind: "arrow", points: [[0, 0]] })).toThrow(SceneError)
    expect(() => buildDrawRequest({ id: "", kind: "rect", x: 0, y: 0, w: 5, h: 5 })).toThrow(SceneError)
  })

  test("pandaStateRequest and client convenience calls shape the expected RPC methods", async () => {
    const { calls, client } = recorder()
    expect(pandaStateRequest("listening", { bubble: "Hi", options: ["a"], pointAt: { x: 3, y: 4 } })).toEqual({
      method: "panda.state",
      params: { state: "listening", bubble: "Hi", options: ["a"], pointAt: { x: 3, y: 4 }, pointMs: 4000 },
    })
    await client.pandaState("typing")
    await client.pandaAsk("Which one?", { options: ["A", "B"], pointAt: { x: 1, y: 2 } })
    await client.drawCreate({ id: "c1", kind: "circle", x: 1, y: 2, r: 3 })
    await client.stickerShow({ id: "s1", asset: "panda-happy", x: 5, y: 6 })
    await client.drawClear({ kind: "pointer" })
    await client.soundPlay("chime", 0.5)
    await client.timerStart({ label: "tea", duration: "5m", actions: [{ type: "sound", sound: "chime" }] })
    await client.alarmSet({ time: "7:30", label: "wake up", repeatDaily: true })
    await client.timerPause("timer_1")
    await client.timerResume("timer_1")
    await client.timerSnooze("timer_1", 3)
    await client.timerCancel("timer_1")
    await client.alarmCancel("alarm_1")
    await client.attentionConfig({ name: "Mochi" })
    await client.attentionEnable({ listen: true })
    await client.attentionToggle()
    await client.attentionPushToTalk("open YouTube")
    await client.attentionStop()
    await client.attentionDisable()
    expect(calls.map((call) => call.method)).toEqual([
      "panda.state",
      "panda.ask",
      "draw.create",
      "sticker.show",
      "draw.clear",
      "sound.play",
      "timer.start",
      "alarm.set",
      "timer.pause",
      "timer.resume",
      "timer.snooze",
      "timer.cancel",
      "alarm.cancel",
      "attention.config",
      "attention.enable",
      "attention.toggle",
      "attention.ptt",
      "attention.stop",
      "attention.disable",
    ])
    expect(calls[0]).toEqual({ method: "panda.state", params: { state: "typing" } })
    expect(calls[1].params).toEqual({ text: "Which one?", options: ["A", "B"], pointAt: { x: 1, y: 2 } })
    expect(calls[2].params).toEqual({ id: "c1", kind: "circle", x: 1, y: 2, r: 3, layer: 0 })
    expect(calls[3].params).toMatchObject({ id: "s1", kind: "sticker", asset: "panda-happy", x: 5, y: 6 })
    expect(calls[4].params).toEqual({ kind: "pointer" })
    expect(calls[5].params).toEqual({ sound: "chime", volume: 0.5 })
    expect(calls[6].params).toEqual({ label: "tea", duration: "5m", actions: [{ type: "sound", sound: "chime" }] })
    expect(calls[7].params).toEqual({ time: "7:30", label: "wake up", repeatDaily: true })
    expect(calls[10].params).toEqual({ id: "timer_1", minutes: 3 })
    expect(calls[13].params).toEqual({ name: "Mochi" })
    expect(calls[14].params).toEqual({ listen: true })
    expect(calls[16].params).toEqual({ text: "open YouTube" })
  })

  test("surfaces helper errors with their code", async () => {
    const client = new PandaHelperClient({
      transport: async () => ({ ok: false, error: "invalid_duration" }),
    })
    await expect(client.timerStart({ duration: "0m" })).rejects.toMatchObject({ code: "invalid_duration" })
    try {
      await client.pandaState("idle")
      throw new Error("expected failure")
    } catch (error) {
      expect(error).toBeInstanceOf(HelperError)
      expect((error as HelperError).code).toBe("invalid_duration")
    }
  })

  test("drains the helper event queue: list then ack each event", async () => {
    const { calls, client } = recorder((request) => {
      if (request.method === "events.list") {
        return {
          events: [
            { id: "evt_1", type: "open_url", url: "https://example.com" },
            { id: "evt_2", type: "play_media", query: "lofi" },
          ],
        }
      }
      return undefined
    })
    const events = await client.drainEvents()
    expect(events.map((event) => event.id)).toEqual(["evt_1", "evt_2"])
    expect(calls.map((call) => [call.method, call.params])).toEqual([
      ["events.list", {}],
      ["events.ack", { id: "evt_1" }],
      ["events.ack", { id: "evt_2" }],
    ])
  })

  test("attention state decoded from helper responses", () => {
    expect(attentionStateFromHelper({ state: "off" })).toBe("off")
    expect(attentionStateFromHelper({ state: "listening" })).toBe("listening")
    expect(attentionStateFromHelper({ state: "capturing" })).toBe("capturing")
    expect(attentionStateFromHelper({ enabled: false })).toBe("off")
    expect(attentionStateFromHelper({ enabled: true, busy: true })).toBe("processing")
    expect(attentionStateFromHelper({ enabled: true, listening: true })).toBe("listening")
    expect(attentionStateFromHelper({ enabled: true })).toBe("idle")
  })
})

describe("Panda interaction orchestrator", () => {
  test("ignores ambient speech while off and never touches the helper", async () => {
    const { calls, client } = recorder()
    const interaction = new PandaInteraction({ helper: client, now: () => 0 })
    const outcome = interaction.handleSpeech("Panda open YouTube")
    expect(outcome.update).toMatchObject({ state: "off", event: "ignored", reason: "off" })
    expect(outcome.requests).toEqual([])
    expect(outcome.selection).toBeUndefined()
    expect(await interaction.flush(outcome.requests)).toEqual([])
    expect(calls).toEqual([])
  })

  test("wake + command flows through attention, reactions and helper state", async () => {
    let now = 0
    const { calls, client } = recorder()
    const interaction = new PandaInteraction({ helper: client, now: () => now })
    interaction.attention.enable(now)

    // Ambient sentence while enabled: no requests.
    expect(interaction.handleSpeech("I saw a panda at the zoo", 100).requests).toEqual([])

    const command = interaction.handleSpeech("Hey Panda, open YouTube", 200)
    expect(command.update).toMatchObject({ state: "processing", event: "command", command: "open YouTube" })
    expect(command.selection?.animation.id).toBe("think.chin_tap")
    expect(command.requests).toEqual([{ method: "panda.state", params: { state: "thinking" } }])
    expect(await interaction.flush(command.requests)).toEqual([{ ok: true }])
    expect(calls).toEqual([{ method: "panda.state", params: { state: "thinking" } }])

    now = 900
    interaction.attention.finishCommand({ now })

    // Wake only: overlay listens; wake.perk pins the stage briefly.
    const wake = interaction.handleSpeech("Panda", 1000)
    expect(wake.update).toMatchObject({ state: "listening", event: "wake", mode: "wake" })
    expect(wake.selection?.animation.id).toBe("wake.perk")
    expect(wake.requests).toEqual([{ method: "panda.state", params: { state: "listening" } }])

    // Speaking before wake.perk finishes still switches the overlay to thinking, even if no new
    // animation is released yet (non-interruptible hold).
    const early = interaction.handleSpeech("find the save button", 1100)
    expect(early.update).toMatchObject({ event: "command", command: "find the save button" })
    expect(early.selection).toBeUndefined()
    expect(early.requests).toEqual([{ method: "panda.state", params: { state: "thinking" } }])

    now = 2500
    interaction.attention.finishCommand({ now })
    const wakeAgain = interaction.handleSpeech("Panda", now)
    expect(wakeAgain.selection?.animation.id).toBe("listen.lean")
    now = 4000
    const timeout = interaction.tick(4000 + 12_000)
    expect(timeout?.update).toMatchObject({ state: "idle", event: "timeout" })
    expect(timeout?.requests).toEqual([{ method: "panda.state", params: { state: "idle" } }])
  })

  test("stop phrase cancels attention and mirrors idle to the overlay", () => {
    let now = 0
    const interaction = new PandaInteraction({ now: () => now })
    const enabled = interaction.manualToggle(0)
    expect(enabled.update).toMatchObject({ state: "listening", event: "listening", mode: "manual" })
    expect(enabled.selection?.animation.id).toBe("listen.lean")
    expect(enabled.requests).toEqual([{ method: "panda.state", params: { state: "listening" } }])
    now = 100
    const stop = interaction.handleSpeech("Stop please!", 100)
    expect(stop.update).toMatchObject({ state: "idle", event: "stop", stopPhrase: "stop" })
    expect(stop.selection?.animation.id).toBe("stop.bow")
    expect(stop.requests).toEqual([{ method: "panda.state", params: { state: "idle", bubble: "Okay." } }])
    const closed = interaction.manualToggle(200)
    expect(closed.update).toMatchObject({ state: "listening", event: "listening" })
    const closedAgain = interaction.manualToggle(300)
    expect(closedAgain.update).toMatchObject({ state: "idle", event: "attention.closed" })
    expect(closedAgain.requests).toEqual([{ method: "panda.state", params: { state: "idle" } }])
  })

  test("push-to-talk shortcut emits a thinking reaction", () => {
    const interaction = new PandaInteraction({ now: () => 0 })
    expect(interaction.pushToTalk("play music", 0).update).toMatchObject({ event: "ignored", reason: "off" })
    interaction.attention.enable(0)
    const ptt = interaction.pushToTalk("play music", 10)
    expect(ptt.update).toMatchObject({ state: "processing", event: "command", command: "play music", mode: "ptt" })
    expect(ptt.selection?.animation.id).toBe("think.chin_tap")
    expect(ptt.requests).toEqual([{ method: "panda.state", params: { state: "thinking" } }])
  })

  test("onEvent draws a pointer and passes pointAt for found targets", () => {
    const interaction = new PandaInteraction({ now: () => 0 })
    const found = interaction.onEvent("target.found.pointing", { pointAt: { x: 120, y: 240 } })
    expect(found.selection?.animation.id).toBe("found.pointing")
    expect(found.requests).toEqual([
      { method: "panda.state", params: { state: "pointing", pointAt: { x: 120, y: 240 }, pointMs: 4000 } },
      { method: "draw.create", params: { id: "pointer_1", kind: "pointer", x: 120, y: 240, layer: 0, ttlMs: 4000 } },
    ])
    // bubble from the animation definition is forwarded
    const fresh = new PandaInteraction({ now: () => 0 })
    const sparkle = fresh.selectIntent("found", { pointAt: { x: 10, y: 20 }, pointMs: 2500 })
    expect(sparkle.selection?.animation.id).toBe("found.circle_walk_point")
    expect(sparkle.requests[0]).toEqual({
      method: "panda.state",
      params: {
        state: "found",
        bubble: "See, it's here!",
        pointAt: { x: 10, y: 20 },
        pointMs: 2500,
      },
    })
    expect(sparkle.requests[1]).toEqual({
      method: "draw.create",
      params: { id: "pointer_1", kind: "pointer", x: 10, y: 20, layer: 0, ttlMs: 2500 },
    })
  })

  test("arrow intent draws an arrow primitive and sets the arrow overlay state", () => {
    const interaction = new PandaInteraction({ now: () => 0 })
    const arrow = interaction.selectIntent("arrow", { arrow: { from: [10, 20], to: [110, 220] } })
    expect(arrow.selection?.animation.id).toBe("arrow.draw")
    expect(arrow.requests).toEqual([
      { method: "panda.state", params: { state: "arrow" } },
      {
        method: "draw.create",
        params: { id: "arrow_1", kind: "arrow", points: [[10, 20], [110, 220]], layer: 0, ttlMs: 4000 },
      },
    ])
  })

  test("every intent maps to a helper overlay state", () => {
    let now = 0
    for (const intent of [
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
    ] as const) {
      const interaction = new PandaInteraction({ now: () => 0 })
      const outcome = interaction.selectIntent(intent)
      expect(outcome.selection?.animation.category).toBe(intent)
      expect(outcome.requests[0].method).toBe("panda.state")
      expect(outcome.requests[0].params.state).toBe(intent === "dictation" ? "dictation" : intent)
    }
    expect(helperStateForAnimation(getAnimation("work.focus"))).toBe("working")
    expect(helperStateForAnimation(getAnimation("stop.bow"))).toBe("idle")
    expect(helperStateForAnimation(getAnimation("bored.yawn"))).toBe("sleepy")
    expect(helperStateForAnimation(getAnimation("bored.explain"))).toBe("sleepy")
  })

  test("reaction priority blocks a lower-priority overlay update", () => {
    let now = 0
    const interaction = new PandaInteraction({ now: () => now })
    const typing = interaction.selectIntent("typing")
    expect(typing.selection?.animation.id).toBe("typing.indicator")
    expect(typing.requests[0]).toEqual({ method: "panda.state", params: { state: "typing" } })
    const blocked = interaction.selectIntent("thinking")
    expect(blocked.selection).toBeNull()
    expect(blocked.requests).toEqual([])
    const forced = interaction.selectIntent("thinking", { force: true })
    expect(forced.selection?.animation.id).toBe("think.chin_tap")
    expect(forced.requests).toEqual([{ method: "panda.state", params: { state: "thinking" } }])
    now = 5000
    expect(interaction.selectIntent("typing", { force: true }).requests[0].params.state).toBe("typing")
  })

  test("boredom check forwards the reason as the overlay bubble", () => {
    const interaction = new PandaInteraction({ now: () => 0 })
    const bored = interaction.onBoredom({
      waitingMs: 120_000,
      samePageMs: 0,
      repeatSteps: 0,
      idleMs: 0,
      taskKind: "waiting",
      userActiveRecently: false,
    })
    expect(bored.boredom.bored).toBe(true)
    expect(bored.selection.animation.id).toBe("bored.yawn")
    expect(bored.requests).toEqual([
      { method: "panda.state", params: { state: "sleepy", bubble: bored.boredom.reason } },
    ])
    const calm = new PandaInteraction({ now: () => 0 }).onBoredom({
      waitingMs: 0,
      samePageMs: 0,
      repeatSteps: 0,
      idleMs: 0,
      taskKind: "code",
      userActiveRecently: true,
    })
    expect(calm.boredom.bored).toBe(false)
    expect(calm.requests).toEqual([{ method: "panda.state", params: { state: "idle", bubble: calm.boredom.reason } }])
  })
})
