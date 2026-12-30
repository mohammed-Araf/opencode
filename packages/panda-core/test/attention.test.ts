import { describe, expect, test } from "bun:test"
import {
  AttentionStateMachine,
  PANDA_WAKE_ALIASES,
  defaultStopPhrases,
  findStopPhrase,
  parseWakePhrase,
  type AttentionConfigInput,
} from "../src/attention"

function machine(options?: { enabled?: boolean; config?: AttentionConfigInput }) {
  let now = 0
  const attention = new AttentionStateMachine({ now: () => now, enabled: options?.enabled, config: options?.config })
  return {
    attention,
    setNow(value: number) {
      now = value
    },
    advance(ms: number) {
      now += ms
    },
    now: () => now,
  }
}

describe("Panda attention: power and wake word", () => {
  test("is off by default and ignores everything until enabled", () => {
    const { attention } = machine()
    expect(attention.snapshot().state).toBe("off")
    expect(attention.snapshot().enabled).toBe(false)
    expect(attention.handleSpeech("Panda open YouTube")).toMatchObject({ state: "off", event: "ignored", reason: "off" })
    expect(attention.pushToTalk("open YouTube")).toMatchObject({ state: "off", event: "ignored", reason: "off" })
    expect(attention.pressPushToTalk()).toMatchObject({ state: "off", event: "ignored", reason: "off" })
    expect(attention.enable()).toMatchObject({ state: "idle", event: "idle" })
    expect(attention.snapshot().enabled).toBe(true)
    expect(attention.handleSpeech("Panda open YouTube")).toMatchObject({
      state: "processing",
      event: "command",
      command: "open YouTube",
      mode: "wake",
    })
  })

  test("default wake word is Panda with greetings, punctuation and possessive", () => {
    const { attention } = machine({ enabled: true })
    expect(attention.handleSpeech("Panda open YouTube")).toMatchObject({ event: "command", command: "open YouTube", wakeWord: "Panda" })
    expect(attention.finishCommand({ now: 1000 }).state).toBe("idle")
    expect(attention.handleSpeech("Hey Panda, open YouTube", 2000)).toMatchObject({ event: "command", command: "open YouTube" })
    expect(attention.finishCommand({ now: 3000 }).state).toBe("idle")
    expect(attention.handleSpeech("Panda's play music", 4000)).toMatchObject({ event: "command", command: "play music" })
    expect(attention.finishCommand({ now: 5000 }).state).toBe("idle")
    expect(attention.handleSpeech("okay pando, stop the music", 6000)).toMatchObject({
      event: "command",
      command: "stop the music",
      wakeWord: "Panda",
    })
  })

  test("wake alone opens a listening window and the next utterance is a command", () => {
    const { attention } = machine({ enabled: true })
    expect(attention.handleSpeech("Panda", 100)).toMatchObject({ state: "listening", event: "wake", mode: "wake" })
    expect(attention.snapshot(100).attentionRemainingMs).toBe(12_000)
    expect(attention.handleSpeech("open YouTube", 500)).toMatchObject({
      state: "processing",
      event: "command",
      command: "open YouTube",
      mode: "wake",
    })
    expect(attention.finishCommand({ now: 600 }).state).toBe("idle")
  })

  test("ignores ambient speech that mentions the name or is unrelated", () => {
    const { attention } = machine({ enabled: true })
    expect(attention.handleSpeech("I saw a panda at the zoo")).toMatchObject({ state: "idle", event: "ignored", reason: "no_wake_word" })
    expect(attention.handleSpeech("Hey, did you see the panda?")).toMatchObject({ event: "ignored", reason: "no_wake_word" })
    expect(attention.handleSpeech("banda open YouTube")).toMatchObject({ event: "ignored", reason: "no_wake_word" })
    expect(attention.handleSpeech("stop")).toMatchObject({ event: "ignored", reason: "no_wake_word" })
    expect(attention.handleSpeech("   ")).toMatchObject({ event: "ignored", reason: "empty" })
    expect(attention.snapshot().state).toBe("idle")
    // Listening window expiry: later ambient speech is ignored again, tick reports the timeout.
    expect(attention.handleSpeech("Panda", 1000).event).toBe("wake")
    expect(attention.tick(12_999)).toBeNull()
    expect(attention.tick(13_000)).toMatchObject({ state: "idle", event: "timeout", reason: "attention_timeout" })
    expect(attention.handleSpeech("open YouTube", 13_100)).toMatchObject({ event: "ignored", reason: "no_wake_word" })
  })

  test("lazy timeout: speech after the listening window is treated as ambient", () => {
    const { attention } = machine({ enabled: true })
    attention.handleSpeech("Panda", 0)
    expect(attention.handleSpeech("open YouTube", 12_000)).toMatchObject({ state: "idle", event: "ignored", reason: "no_wake_word" })
  })

  test("repeating the wake word refreshes the listening window", () => {
    const { attention } = machine({ enabled: true })
    attention.handleSpeech("Panda", 0)
    expect(attention.handleSpeech("Panda?", 8000)).toMatchObject({ state: "listening", event: "wake" })
    expect(attention.snapshot(8000).attentionRemainingMs).toBe(12_000)
    expect(attention.handleSpeech("open YouTube", 19_000)).toMatchObject({ event: "command", command: "open YouTube" })
  })

  test("misheard Latin wake words are tolerated only when the first letter matches", () => {
    const { attention } = machine({ enabled: true })
    expect(attention.handleSpeech("Pando open YouTube")).toMatchObject({ event: "command", command: "open YouTube" })
    attention.finishCommand({ now: 100 })
    expect(attention.handleSpeech("Pandaa open YouTube", 200)).toMatchObject({ event: "command", command: "open YouTube" })
    attention.finishCommand({ now: 300 })
    expect(attention.handleSpeech("Banda open YouTube", 400)).toMatchObject({ event: "ignored", reason: "no_wake_word" })
    expect(attention.handleSpeech("pandora open YouTube", 500)).toMatchObject({ event: "ignored", reason: "no_wake_word" })
    expect(attention.handleSpeech("pnda open YouTube", 600)).toMatchObject({ event: "command", command: "open YouTube" })
  })

  test("localised wake words work when the name is Panda", () => {
    const { attention } = machine({ enabled: true })
    expect(PANDA_WAKE_ALIASES).toContain("पांडा")
    expect(attention.wakeWords()).toContain("पांडा")
    expect(attention.handleSpeech("पांडा खोलो")).toMatchObject({ event: "command", mode: "wake" })
  })

  test("name and wake words are configurable", () => {
    const { attention } = machine({ enabled: true })
    attention.configure({ name: "Mochi" })
    expect(attention.snapshot().name).toBe("Mochi")
    expect(attention.wakeWords()).toContain("Mochi")
    expect(attention.wakeWords()).not.toContain("Panda")
    expect(attention.handleSpeech("Panda open YouTube")).toMatchObject({ event: "ignored", reason: "no_wake_word" })
    expect(attention.handleSpeech("Hey Mochi, open YouTube")).toMatchObject({ event: "command", command: "open YouTube" })
    attention.finishCommand({ now: 100 })
    attention.configure({ wakeWords: ["Jarvis", "little bear"] })
    expect(attention.handleSpeech("Jarvis open YouTube", 200)).toMatchObject({ event: "command", command: "open YouTube" })
    attention.finishCommand({ now: 300 })
    expect(attention.handleSpeech("little bear play music", 400)).toMatchObject({ event: "command", command: "play music" })
    attention.finishCommand({ now: 500 })
    expect(findStopPhrase("Mochi stop", { name: "Mochi" })).toBeDefined()
    expect(findStopPhrase("Panda stop", { name: "Mochi" })).toBeUndefined()
  })

  test("parseWakePhrase exposes pure wake parsing", () => {
    expect(parseWakePhrase("Panda")).toEqual({ wakeWord: "Panda", command: "" })
    expect(parseWakePhrase("Hey Panda, find the button")).toEqual({ wakeWord: "Panda", command: "find the button" })
    expect(parseWakePhrase("Hey there Panda")).toBeNull()
    expect(parseWakePhrase("Panda open YouTube", { fuzzyWake: false })).toEqual({ wakeWord: "Panda", command: "open YouTube" })
    expect(parseWakePhrase("Pando open YouTube", { fuzzyWake: false })).toBeNull()
  })
})

describe("Panda attention: stop phrase", () => {
  test("stop phrase cancels listening and processing without being mistaken for a command", () => {
    const { attention } = machine({ enabled: true })
    attention.handleSpeech("Panda", 0)
    expect(attention.handleSpeech("stop", 100)).toMatchObject({ state: "idle", event: "stop", stopPhrase: "stop" })
    attention.handleSpeech("Panda", 200)
    expect(attention.handleSpeech("stop it please", 300)).toMatchObject({ state: "idle", event: "stop", stopPhrase: "stop it" })
    expect(attention.handleSpeech("Panda never mind", 400)).toMatchObject({ state: "idle", event: "stop", reason: "stop_phrase" })
    attention.handleSpeech("Panda open YouTube", 500)
    expect(attention.snapshot(500).state).toBe("processing")
    expect(attention.handleSpeech("Panda, cancel", 600)).toMatchObject({ state: "idle", event: "stop" })
    expect(attention.finishCommand({ now: 700 }).state).toBe("idle")
  })

  test("commands that merely start with stop are still commands", () => {
    const { attention } = machine({ enabled: true })
    attention.handleSpeech("Panda", 0)
    expect(attention.handleSpeech("stop the timer", 100)).toMatchObject({ event: "command", command: "stop the timer" })
  })

  test("findStopPhrase and custom stop phrases", () => {
    expect(findStopPhrase("Stop!")).toBe("stop")
    expect(findStopPhrase("Panda, stop please")).toBe("stop")
    expect(findStopPhrase("pando stop now")).toBe("stop")
    expect(findStopPhrase("that's enough")).toBeDefined()
    expect(findStopPhrase("never mind")).toBe("never mind")
    expect(findStopPhrase("stop the timer")).toBeUndefined()
    expect(findStopPhrase("enough")).toBe("enough")
    expect(findStopPhrase("okay", { stopPhrases: ["halt"] })).toBeUndefined()
    expect(findStopPhrase("Halt!", { stopPhrases: ["halt"] })).toBe("halt")
    expect(defaultStopPhrases("Mochi")).toContain("stop mochi")

    const { attention } = machine({ enabled: true, config: { stopPhrases: ["halt"] } })
    attention.handleSpeech("Panda", 0)
    expect(attention.handleSpeech("halt", 100)).toMatchObject({ event: "stop", stopPhrase: "halt" })
    attention.handleSpeech("Panda", 200)
    expect(attention.handleSpeech("stop", 300)).toMatchObject({ event: "command", command: "stop" })
  })
})

describe("Panda attention: push-to-talk, manual toggle, follow-up", () => {
  test("push-to-talk captures speech while held and emits one command on release", () => {
    const { attention } = machine({ enabled: true })
    expect(attention.pressPushToTalk(0)).toMatchObject({ state: "capturing", event: "capture.start", mode: "ptt" })
    expect(attention.handleSpeech("open YouTube", 100)).toMatchObject({ state: "capturing", event: "captured", text: "open YouTube" })
    expect(attention.handleSpeech("and play music", 200)).toMatchObject({ event: "captured" })
    expect(attention.releasePushToTalk(300)).toMatchObject({
      state: "processing",
      event: "command",
      command: "open YouTube and play music",
      mode: "ptt",
    })
    expect(attention.finishCommand({ now: 400 }).state).toBe("idle")
    expect(attention.pushToTalk("set a timer", 500)).toMatchObject({ event: "command", command: "set a timer", mode: "ptt" })
    expect(attention.finishCommand({ now: 600 }).state).toBe("idle")
  })

  test("push-to-talk release merges transcript, handles empty release and stop phrases", () => {
    const { attention } = machine({ enabled: true })
    attention.pressPushToTalk(0)
    expect(attention.releasePushToTalk(100, "hello panda")).toMatchObject({ event: "command", command: "hello panda", mode: "ptt" })
    expect(attention.finishCommand({ now: 200 }).state).toBe("idle")
    attention.pressPushToTalk(300)
    expect(attention.releasePushToTalk(400)).toMatchObject({ state: "idle", event: "capture.end", reason: "empty" })
    attention.pressPushToTalk(500)
    expect(attention.handleSpeech("stop", 600)).toMatchObject({ state: "idle", event: "stop", stopPhrase: "stop" })
    attention.handleSpeech("Panda open YouTube", 700)
    expect(attention.pressPushToTalk(800)).toMatchObject({ state: "processing", event: "ignored", reason: "busy" })
    expect(attention.releasePushToTalk(900)).toMatchObject({ event: "ignored", reason: "not_capturing" })
  })

  test("push-to-talk can be disabled by config", () => {
    const { attention } = machine({ enabled: true, config: { pushToTalkEnabled: false } })
    expect(attention.pressPushToTalk()).toMatchObject({ event: "ignored", reason: "push_to_talk_disabled" })
    expect(attention.pushToTalk("hello")).toMatchObject({ event: "ignored", reason: "push_to_talk_disabled" })
  })

  test("manual/hotkey toggle opens listening even from off and toggles it closed", () => {
    const { attention } = machine()
    expect(attention.manualToggle(0)).toMatchObject({ state: "listening", event: "listening", mode: "manual", reason: "enabled" })
    expect(attention.snapshot(0).enabled).toBe(true)
    expect(attention.handleSpeech("open YouTube", 100)).toMatchObject({ event: "command", command: "open YouTube", mode: "manual" })
    expect(attention.finishCommand({ now: 200 }).state).toBe("idle")
    expect(attention.hotkey(300)).toMatchObject({ state: "listening", event: "listening", mode: "manual" })
    expect(attention.manualToggle(400)).toMatchObject({ state: "idle", event: "attention.closed", reason: "manual_toggle" })
    attention.handleSpeech("Panda open YouTube", 500)
    expect(attention.manualToggle(600)).toMatchObject({ state: "idle", event: "stop", reason: "manual_toggle" })
    expect(attention.manualToggle(700).event).toBe("listening")
    expect(attention.tick(700 + 12_000)).toMatchObject({ state: "idle", event: "timeout" })
    // A fresh hotkey press after expiry opens listening again instead of being swallowed by the timeout.
    expect(attention.manualToggle(700 + 12_500)).toMatchObject({ state: "listening", event: "listening", mode: "manual" })
  })

  test("manual toggle respects config and disable turns everything off", () => {
    const disabled = machine({ enabled: true, config: { manualToggleEnabled: false } })
    expect(disabled.attention.manualToggle()).toMatchObject({ event: "ignored", reason: "manual_toggle_disabled" })
    const { attention } = machine({ enabled: true })
    attention.handleSpeech("Panda", 0)
    expect(attention.disable(100)).toMatchObject({ state: "off", event: "off" })
    expect(attention.snapshot(100).state).toBe("off")
    expect(attention.handleSpeech("Panda open YouTube", 200)).toMatchObject({ event: "ignored", reason: "off" })
    expect(attention.toggleEnabled(300)).toMatchObject({ state: "idle", event: "idle" })
    expect(attention.toggleEnabled(400)).toMatchObject({ state: "off", event: "off" })
  })

  test("follow-up window accepts an answer without a wake word, then expires", () => {
    const { attention } = machine({ enabled: true })
    attention.handleSpeech("Panda open YouTube", 0)
    const snapshot = attention.finishCommand({ now: 1000, followUpMs: 30_000 })
    expect(snapshot.state).toBe("idle")
    expect(snapshot.followUpRemainingMs).toBe(30_000)
    expect(attention.handleSpeech("the second one", 5000)).toMatchObject({
      state: "processing",
      event: "followup",
      command: "the second one",
      mode: "followup",
    })
    expect(attention.finishCommand({ now: 6000 }).state).toBe("idle")
    expect(attention.expectFollowUp(10_000, 7000).followUpRemainingMs).toBe(10_000)
    expect(attention.handleSpeech("stop", 8000)).toMatchObject({ event: "stop", reason: "stop_phrase" })
    attention.expectFollowUp(10_000, 9000)
    expect(attention.tick(18_999)).toBeNull()
    expect(attention.tick(19_100)).toMatchObject({ event: "followup.timeout", reason: "followup_timeout" })
    expect(attention.handleSpeech("the second one", 19_200)).toMatchObject({ event: "ignored", reason: "no_wake_word" })
  })

  test("wake word still works inside a follow-up window and strips itself", () => {
    const { attention } = machine({ enabled: true })
    attention.expectFollowUp(10_000, 0)
    expect(attention.handleSpeech("Panda cancel the timer", 1000)).toMatchObject({
      event: "command",
      command: "cancel the timer",
      wakeWord: "Panda",
    })
  })

  test("wake word can be disabled while manual/PTT remain available", () => {
    const { attention } = machine({ enabled: true, config: { wakeWordEnabled: false } })
    expect(attention.handleSpeech("Panda open YouTube")).toMatchObject({ event: "ignored", reason: "wake_disabled" })
    expect(attention.manualToggle(100)).toMatchObject({ event: "listening", mode: "manual" })
    expect(attention.handleSpeech("open YouTube", 200)).toMatchObject({ event: "command", command: "open YouTube" })
    expect(attention.finishCommand({ now: 300 }).state).toBe("idle")
    expect(attention.pushToTalk("play music", 400)).toMatchObject({ event: "command", command: "play music", mode: "ptt" })
  })
})
