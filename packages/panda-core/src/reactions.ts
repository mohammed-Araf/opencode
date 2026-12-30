export type PandaEvent =
  | "wake.detected"
  | "listening.started"
  | "command.received"
  | "thinking.started"
  | "stage.thinking"
  | "stage.searching"
  | "stage.code"
  | "stage.working"
  | "working.started"
  | "typing.started"
  | "typing.active"
  | "dictation.started"
  | "ready.for_dictation"
  | "stage.waiting"
  | "found.target"
  | "target.found.already_visible"
  | "target.found.pointing"
  | "arrow.drawn"
  | "pointing.started"
  | "target.ambiguous"
  | "confusion.observed"
  | "question.asked"
  | "question.answered"
  | "action.succeeded"
  | "action.retry"
  | "action.failed.once"
  | "action.failed.repeated"
  | "error.occurred"
  | "sad.observed"
  | "angry.observed"
  | "shy.observed"
  | "apology.made"
  | "action.blocked"
  | "blocked.observed"
  | "permission.denied"
  | "sleepy.observed"
  | "celebrate.started"
  | "task.completed"
  | "user.thanks"
  | "user.stop"
  | "user.bored"
  | "user.sad"
  | "user.angry"
  | "user.shy"
  | "idle.short"
  | "idle.long"

/** High-level reaction categories the interaction layer (and helper) can ask for directly. */
export type ReactionIntent =
  | "listening"
  | "thinking"
  | "working"
  | "typing"
  | "dictation"
  | "found"
  | "arrow"
  | "pointing"
  | "confused"
  | "sad"
  | "angry"
  | "shy"
  | "apologetic"
  | "blocked"
  | "error"
  | "sleepy"
  | "celebrate"

export const REACTION_INTENTS: readonly ReactionIntent[] = [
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
]

/** Every catalog entry has an intent category; a few internal bookkeeping categories round out the catalog. */
export type AnimationCategory = ReactionIntent | "idle" | "wake" | "searching" | "waiting" | "question" | "bored" | "control"

export type PandaAnimation =
  | "idle.sit"
  | "idle.blink"
  | "idle.sleep"
  | "wake.perk"
  | "listen.lean"
  | "listen.curious"
  | "listen.ear_cup"
  | "listen.nod"
  | "think.chin_tap"
  | "think.cloud"
  | "think.pencil"
  | "think.glance_up"
  | "think.pace"
  | "work.focus"
  | "work.flow"
  | "work.toolbelt"
  | "work.hammer"
  | "search.magnify"
  | "search.peek"
  | "code.type"
  | "wait.watch"
  | "wait.pace"
  | "wait.tea"
  | "wait.yawn"
  | "typing.indicator"
  | "typing.fast"
  | "typing.cursor_blink"
  | "dictation.keyboard_ready"
  | "dictation.mic_listening"
  | "dictation.wave"
  | "dictation.ear"
  | "found.circle_walk_point"
  | "found.pointing"
  | "found.celebrate"
  | "found.sparkle"
  | "found.jump_point"
  | "arrow.draw"
  | "arrow.pulse"
  | "arrow.double_tap"
  | "point.reach"
  | "point.bounce"
  | "question.cloud"
  | "confused.tilt"
  | "confused.look_around"
  | "confused.question_mark"
  | "confused.scratch_head"
  | "fail.sad"
  | "fail.worried"
  | "sad.tear"
  | "sad.slump"
  | "sad.lower_ears"
  | "angry.huff"
  | "angry.fume"
  | "angry.pout"
  | "angry.tap_foot"
  | "thanks.shy"
  | "shy.peek"
  | "shy.hide_face"
  | "shy.blush"
  | "apology.bow"
  | "apology.sweat"
  | "apology.paw_heart"
  | "apology.fix"
  | "blocked.angry"
  | "blocked.stomp"
  | "blocked.push"
  | "blocked.locked"
  | "denied.stern"
  | "error.trip"
  | "error.bug"
  | "error.recover"
  | "retry.determined"
  | "sleepy.nod_off"
  | "sleepy.stretch"
  | "bored.yawn"
  | "bored.explain"
  | "stop.bow"
  | "success.hop"
  | "success.thumbs_up"
  | "celebrate.confetti"
  | "celebrate.dance"
  | "celebrate.cheer"
  | "celebrate.balloon"
  | "celebrate.hug"

export type ActivityStage = "idle" | "thinking" | "searching" | "coding" | "waiting" | "dictation" | "acting"

export interface AnimationDef {
  readonly id: PandaAnimation
  readonly category: AnimationCategory
  readonly priority: number
  readonly durationMs: number
  readonly loop: boolean
  readonly interruptible: boolean
  readonly cooldownMs: number
  readonly mood?: "happy" | "sad" | "angry" | "shy" | "surprised" | "sleepy" | "neutral"
  readonly bubble?: string
}

/**
 * Animation catalog. `priority` decides whether an incoming reaction may replace the one on stage
 * (higher wins while the current animation is still playing), `cooldownMs` throttles re-use of the
 * same animation, and `interruptible: false` pins a reaction (questions, wake, stern denials, stop).
 */
export const ANIMATIONS: Readonly<Record<PandaAnimation, AnimationDef>> = {
  // idle & wake
  "idle.sit": { id: "idle.sit", category: "idle", priority: 0, durationMs: 4000, loop: true, interruptible: true, cooldownMs: 0 },
  "idle.blink": { id: "idle.blink", category: "idle", priority: 1, durationMs: 350, loop: false, interruptible: true, cooldownMs: 2500, mood: "neutral" },
  "idle.sleep": { id: "idle.sleep", category: "sleepy", priority: 2, durationMs: 8000, loop: true, interruptible: true, cooldownMs: 12000, mood: "sleepy" },
  "wake.perk": { id: "wake.perk", category: "wake", priority: 75, durationMs: 650, loop: false, interruptible: false, cooldownMs: 500, mood: "surprised" },

  // listening
  "listen.lean": { id: "listen.lean", category: "listening", priority: 55, durationMs: 1600, loop: true, interruptible: true, cooldownMs: 0 },
  "listen.curious": { id: "listen.curious", category: "listening", priority: 56, durationMs: 1600, loop: true, interruptible: true, cooldownMs: 0, mood: "surprised" },
  "listen.ear_cup": { id: "listen.ear_cup", category: "listening", priority: 55, durationMs: 1800, loop: true, interruptible: true, cooldownMs: 0, mood: "neutral" },
  "listen.nod": { id: "listen.nod", category: "listening", priority: 54, durationMs: 1200, loop: false, interruptible: true, cooldownMs: 2000, mood: "happy" },

  // thinking
  "think.chin_tap": { id: "think.chin_tap", category: "thinking", priority: 20, durationMs: 2200, loop: true, interruptible: true, cooldownMs: 1500 },
  "think.cloud": { id: "think.cloud", category: "thinking", priority: 20, durationMs: 1800, loop: true, interruptible: true, cooldownMs: 1800 },
  "think.pencil": { id: "think.pencil", category: "thinking", priority: 21, durationMs: 2200, loop: true, interruptible: true, cooldownMs: 1600 },
  "think.glance_up": { id: "think.glance_up", category: "thinking", priority: 19, durationMs: 1400, loop: false, interruptible: true, cooldownMs: 3000, mood: "neutral" },
  "think.pace": { id: "think.pace", category: "thinking", priority: 18, durationMs: 2400, loop: true, interruptible: true, cooldownMs: 2200 },

  // working
  "work.focus": { id: "work.focus", category: "working", priority: 24, durationMs: 2000, loop: true, interruptible: true, cooldownMs: 1200, mood: "neutral" },
  "work.flow": { id: "work.flow", category: "working", priority: 23, durationMs: 2400, loop: true, interruptible: true, cooldownMs: 1500, mood: "happy" },
  "work.toolbelt": { id: "work.toolbelt", category: "working", priority: 25, durationMs: 2200, loop: true, interruptible: true, cooldownMs: 1800, mood: "neutral" },
  "work.hammer": { id: "work.hammer", category: "working", priority: 26, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 2000, mood: "neutral" },

  // searching & waiting
  "search.magnify": { id: "search.magnify", category: "searching", priority: 22, durationMs: 2000, loop: true, interruptible: true, cooldownMs: 1200 },
  "search.peek": { id: "search.peek", category: "searching", priority: 21, durationMs: 1800, loop: true, interruptible: true, cooldownMs: 1500 },
  "code.type": { id: "code.type", category: "working", priority: 22, durationMs: 1500, loop: true, interruptible: true, cooldownMs: 1500 },
  "wait.watch": { id: "wait.watch", category: "waiting", priority: 18, durationMs: 2200, loop: true, interruptible: true, cooldownMs: 1500 },
  "wait.pace": { id: "wait.pace", category: "waiting", priority: 18, durationMs: 2400, loop: true, interruptible: true, cooldownMs: 1800 },
  "wait.tea": { id: "wait.tea", category: "waiting", priority: 17, durationMs: 2600, loop: false, interruptible: true, cooldownMs: 5000 },
  "wait.yawn": { id: "wait.yawn", category: "sleepy", priority: 16, durationMs: 2200, loop: false, interruptible: true, cooldownMs: 20000, mood: "sleepy" },

  // typing
  "typing.indicator": { id: "typing.indicator", category: "typing", priority: 56, durationMs: 900, loop: true, interruptible: true, cooldownMs: 0 },
  "typing.fast": { id: "typing.fast", category: "typing", priority: 56, durationMs: 1000, loop: true, interruptible: true, cooldownMs: 0 },
  "typing.cursor_blink": { id: "typing.cursor_blink", category: "typing", priority: 55, durationMs: 900, loop: true, interruptible: true, cooldownMs: 0 },

  // dictation
  "dictation.keyboard_ready": { id: "dictation.keyboard_ready", category: "dictation", priority: 58, durationMs: 2500, loop: true, interruptible: true, cooldownMs: 0, mood: "happy", bubble: "Yes, yes — go on!" },
  "dictation.mic_listening": { id: "dictation.mic_listening", category: "dictation", priority: 58, durationMs: 1600, loop: true, interruptible: true, cooldownMs: 0, mood: "neutral" },
  "dictation.wave": { id: "dictation.wave", category: "dictation", priority: 57, durationMs: 1200, loop: true, interruptible: true, cooldownMs: 0, mood: "happy" },
  "dictation.ear": { id: "dictation.ear", category: "dictation", priority: 57, durationMs: 1500, loop: true, interruptible: true, cooldownMs: 0, mood: "neutral" },

  // found
  "found.circle_walk_point": { id: "found.circle_walk_point", category: "found", priority: 45, durationMs: 2600, loop: false, interruptible: true, cooldownMs: 1200, mood: "happy", bubble: "See, it's here!" },
  "found.celebrate": { id: "found.celebrate", category: "found", priority: 46, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 1500, mood: "happy" },
  "found.sparkle": { id: "found.sparkle", category: "found", priority: 45, durationMs: 1500, loop: false, interruptible: true, cooldownMs: 1500, mood: "happy", bubble: "There!" },
  "found.jump_point": { id: "found.jump_point", category: "found", priority: 44, durationMs: 1400, loop: false, interruptible: true, cooldownMs: 1400, mood: "happy" },

  // arrow
  "arrow.draw": { id: "arrow.draw", category: "arrow", priority: 42, durationMs: 900, loop: false, interruptible: true, cooldownMs: 300, mood: "neutral" },
  "arrow.pulse": { id: "arrow.pulse", category: "arrow", priority: 40, durationMs: 1200, loop: true, interruptible: true, cooldownMs: 0 },
  "arrow.double_tap": { id: "arrow.double_tap", category: "arrow", priority: 41, durationMs: 900, loop: false, interruptible: true, cooldownMs: 800, mood: "neutral" },

  // pointing
  "found.pointing": { id: "found.pointing", category: "pointing", priority: 44, durationMs: 1800, loop: false, interruptible: true, cooldownMs: 1000, mood: "happy" },
  "point.reach": { id: "point.reach", category: "pointing", priority: 44, durationMs: 1400, loop: true, interruptible: true, cooldownMs: 600, mood: "happy" },
  "point.bounce": { id: "point.bounce", category: "pointing", priority: 43, durationMs: 1200, loop: false, interruptible: true, cooldownMs: 700, mood: "happy" },

  // confused
  "confused.tilt": { id: "confused.tilt", category: "confused", priority: 30, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 1800, mood: "surprised" },
  "confused.look_around": { id: "confused.look_around", category: "confused", priority: 29, durationMs: 1800, loop: false, interruptible: true, cooldownMs: 2500, mood: "surprised" },
  "confused.question_mark": { id: "confused.question_mark", category: "confused", priority: 31, durationMs: 1500, loop: false, interruptible: true, cooldownMs: 2000, mood: "surprised", bubble: "Hmm?" },
  "confused.scratch_head": { id: "confused.scratch_head", category: "confused", priority: 30, durationMs: 2000, loop: true, interruptible: true, cooldownMs: 1800, mood: "neutral" },

  // question (pinned bubble)
  "question.cloud": { id: "question.cloud", category: "question", priority: 65, durationMs: 0, loop: true, interruptible: false, cooldownMs: 0 },

  // sad
  "fail.sad": { id: "fail.sad", category: "sad", priority: 35, durationMs: 2400, loop: false, interruptible: true, cooldownMs: 2500, mood: "sad" },
  "fail.worried": { id: "fail.worried", category: "sad", priority: 34, durationMs: 2000, loop: false, interruptible: true, cooldownMs: 2500, mood: "sad" },
  "sad.tear": { id: "sad.tear", category: "sad", priority: 34, durationMs: 2200, loop: false, interruptible: true, cooldownMs: 3000, mood: "sad" },
  "sad.slump": { id: "sad.slump", category: "sad", priority: 33, durationMs: 2400, loop: true, interruptible: true, cooldownMs: 4000, mood: "sad" },
  "sad.lower_ears": { id: "sad.lower_ears", category: "sad", priority: 35, durationMs: 2000, loop: false, interruptible: true, cooldownMs: 3000, mood: "sad" },

  // angry
  "angry.huff": { id: "angry.huff", category: "angry", priority: 46, durationMs: 1400, loop: false, interruptible: true, cooldownMs: 1600, mood: "angry", bubble: "Hmph!" },
  "angry.fume": { id: "angry.fume", category: "angry", priority: 47, durationMs: 1800, loop: false, interruptible: true, cooldownMs: 2000, mood: "angry" },
  "angry.pout": { id: "angry.pout", category: "angry", priority: 45, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 1500, mood: "angry" },
  "angry.tap_foot": { id: "angry.tap_foot", category: "angry", priority: 46, durationMs: 1600, loop: true, interruptible: true, cooldownMs: 1800, mood: "angry" },

  // shy
  "thanks.shy": { id: "thanks.shy", category: "shy", priority: 48, durationMs: 1800, loop: false, interruptible: true, cooldownMs: 2000, mood: "shy" },
  "shy.peek": { id: "shy.peek", category: "shy", priority: 47, durationMs: 1400, loop: false, interruptible: true, cooldownMs: 2000, mood: "shy" },
  "shy.hide_face": { id: "shy.hide_face", category: "shy", priority: 46, durationMs: 1800, loop: false, interruptible: true, cooldownMs: 2500, mood: "shy" },
  "shy.blush": { id: "shy.blush", category: "shy", priority: 46, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 2000, mood: "shy", bubble: "Aw…" },

  // apologetic
  "apology.bow": { id: "apology.bow", category: "apologetic", priority: 52, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 1200, mood: "shy", bubble: "Sorry!" },
  "apology.sweat": { id: "apology.sweat", category: "apologetic", priority: 50, durationMs: 1800, loop: false, interruptible: true, cooldownMs: 1500, mood: "shy" },
  "apology.paw_heart": { id: "apology.paw_heart", category: "apologetic", priority: 51, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 1800, mood: "shy" },
  "apology.fix": { id: "apology.fix", category: "apologetic", priority: 53, durationMs: 1400, loop: false, interruptible: true, cooldownMs: 1200, mood: "neutral", bubble: "Let me fix that." },

  // blocked
  "blocked.angry": { id: "blocked.angry", category: "blocked", priority: 52, durationMs: 1800, loop: false, interruptible: true, cooldownMs: 1800, mood: "angry" },
  "blocked.stomp": { id: "blocked.stomp", category: "blocked", priority: 51, durationMs: 1500, loop: false, interruptible: true, cooldownMs: 1800, mood: "angry" },
  "blocked.push": { id: "blocked.push", category: "blocked", priority: 50, durationMs: 1500, loop: false, interruptible: true, cooldownMs: 1200, mood: "angry" },
  "blocked.locked": { id: "blocked.locked", category: "blocked", priority: 51, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 1600, mood: "angry", bubble: "It's locked!" },
  "denied.stern": { id: "denied.stern", category: "blocked", priority: 66, durationMs: 1800, loop: false, interruptible: false, cooldownMs: 1000, mood: "angry" },

  // error
  "error.trip": { id: "error.trip", category: "error", priority: 56, durationMs: 1400, loop: false, interruptible: true, cooldownMs: 1200, mood: "surprised" },
  "error.bug": { id: "error.bug", category: "error", priority: 55, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 1500, mood: "surprised", bubble: "Oops!" },
  "error.recover": { id: "error.recover", category: "error", priority: 54, durationMs: 1500, loop: false, interruptible: true, cooldownMs: 1200, mood: "neutral" },
  "retry.determined": { id: "retry.determined", category: "error", priority: 48, durationMs: 1200, loop: false, interruptible: true, cooldownMs: 800, mood: "neutral" },

  // sleepy
  "sleepy.nod_off": { id: "sleepy.nod_off", category: "sleepy", priority: 12, durationMs: 2600, loop: false, interruptible: true, cooldownMs: 15000, mood: "sleepy" },
  "sleepy.stretch": { id: "sleepy.stretch", category: "sleepy", priority: 13, durationMs: 2200, loop: false, interruptible: true, cooldownMs: 12000, mood: "sleepy" },
  "bored.yawn": { id: "bored.yawn", category: "sleepy", priority: 14, durationMs: 2200, loop: false, interruptible: true, cooldownMs: 12000, mood: "sleepy" },

  // celebrate
  "celebrate.confetti": { id: "celebrate.confetti", category: "celebrate", priority: 54, durationMs: 2400, loop: false, interruptible: true, cooldownMs: 2500, mood: "happy" },
  "celebrate.dance": { id: "celebrate.dance", category: "celebrate", priority: 53, durationMs: 2200, loop: false, interruptible: true, cooldownMs: 2500, mood: "happy" },
  "success.hop": { id: "success.hop", category: "celebrate", priority: 50, durationMs: 1200, loop: false, interruptible: true, cooldownMs: 1200, mood: "happy" },
  "success.thumbs_up": { id: "success.thumbs_up", category: "celebrate", priority: 49, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 1200, mood: "happy" },
  "celebrate.cheer": { id: "celebrate.cheer", category: "celebrate", priority: 52, durationMs: 1800, loop: false, interruptible: true, cooldownMs: 2000, mood: "happy" },
  "celebrate.balloon": { id: "celebrate.balloon", category: "celebrate", priority: 51, durationMs: 2200, loop: false, interruptible: true, cooldownMs: 2500, mood: "happy" },
  "celebrate.hug": { id: "celebrate.hug", category: "celebrate", priority: 50, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 2000, mood: "happy" },

  // bored & control
  "bored.explain": { id: "bored.explain", category: "bored", priority: 64, durationMs: 2200, loop: false, interruptible: true, cooldownMs: 1000, mood: "sleepy" },
  "stop.bow": { id: "stop.bow", category: "control", priority: 100, durationMs: 700, loop: false, interruptible: false, cooldownMs: 0 },
}

export interface BoredomSignals {
  readonly waitingMs: number
  readonly samePageMs: number
  readonly repeatSteps: number
  readonly idleMs: number
  readonly taskKind?: "email" | "form" | "code" | "reading" | "waiting" | "media" | "other"
  readonly userActiveRecently: boolean
}

export interface BoredomState {
  readonly score: number
  readonly bored: boolean
  readonly reason: string
  readonly stage: ActivityStage
}

/** Deterministic, explainable boredom score (0..100). Never random. */
export function assessBoredom(signals: BoredomSignals): BoredomState {
  let score = 0
  const reasons: string[] = []
  if (signals.waitingMs > 30_000) {
    const wait = Math.min(45, Math.floor(signals.waitingMs / 15_000) * 12)
    score += wait
    reasons.push(`waiting for ${Math.round(signals.waitingMs / 60000)}m on a slow step`)
  }
  if (signals.samePageMs > 45_000 && !signals.userActiveRecently) {
    score += 20
    reasons.push("same page with no new activity")
  }
  if (signals.repeatSteps >= 3) {
    score += Math.min(25, (signals.repeatSteps - 2) * 8)
    reasons.push(`${signals.repeatSteps} repeated steps`)
  }
  if (signals.idleMs > 60_000) {
    score += 10
    reasons.push("idle for over a minute")
  }
  const taskBias: Record<string, number> = { form: 10, waiting: 15, reading: 5, email: 4, code: 0, media: 0, other: 0 }
  score += taskBias[signals.taskKind ?? "other"] ?? 0
  score = Math.max(0, Math.min(100, score))
  const bored = score >= 35
  const reason = bored
    ? reasons.length > 0
      ? `Yes… ${reasons[0]}.`
      : "Yes… this task is repetitive."
    : reasons.length > 0
      ? `Not really — ${reasons[0]}, but I'm still paying attention.`
      : "Not at all — I'm watching closely."
  return { score, bored, reason, stage: signals.taskKind === "waiting" ? "waiting" : "acting" }
}

/** Event → animation rotation. Each rotation is tried in order, skipping cooling-down and recently used entries. */
export const EVENT_ANIMATION: Partial<Record<PandaEvent, readonly PandaAnimation[]>> = {
  "wake.detected": ["wake.perk", "listen.lean"],
  "command.received": ["think.chin_tap", "think.cloud"],
  "stage.thinking": ["think.chin_tap", "think.cloud", "think.pencil"],
  "stage.searching": ["search.magnify", "search.peek"],
  "stage.code": ["code.type", "wait.watch"],
  "stage.working": ["work.focus", "work.flow", "work.toolbelt", "work.hammer", "code.type"],
  "stage.waiting": ["wait.watch", "wait.pace", "wait.tea", "wait.yawn"],
  "target.found.already_visible": ["found.circle_walk_point", "found.pointing"],
  "target.found.pointing": ["found.pointing", "found.celebrate"],
  "target.ambiguous": ["question.cloud"],
  "question.asked": ["question.cloud"],
  "question.answered": ["success.hop"],
  "ready.for_dictation": ["dictation.keyboard_ready", "typing.indicator"],
  "typing.active": ["typing.indicator", "typing.fast", "typing.cursor_blink"],
  "action.succeeded": ["success.hop", "success.thumbs_up"],
  "action.retry": ["retry.determined"],
  "action.failed.once": ["fail.sad"],
  "action.failed.repeated": ["fail.worried", "fail.sad"],
  "action.blocked": ["blocked.angry", "blocked.stomp"],
  "permission.denied": ["denied.stern"],
  "task.completed": ["celebrate.confetti", "celebrate.dance", "success.hop"],
  "user.thanks": ["thanks.shy"],
  "user.stop": ["stop.bow"],
  "user.bored": ["bored.explain"],
  "user.sad": ["fail.sad", "sad.tear", "sad.slump", "sad.lower_ears"],
  "user.angry": ["angry.huff", "angry.fume", "angry.pout", "angry.tap_foot"],
  "user.shy": ["thanks.shy", "shy.peek", "shy.hide_face", "shy.blush"],
  "idle.short": ["idle.blink"],
  "idle.long": ["idle.sleep", "idle.blink", "bored.yawn"],
}

/** Canonical event used when a caller asks directly for an intent (`selectIntent`). */
export const INTENT_EVENT: Readonly<Record<ReactionIntent, PandaEvent>> = {
  listening: "listening.started",
  thinking: "thinking.started",
  working: "working.started",
  typing: "typing.started",
  dictation: "dictation.started",
  found: "found.target",
  arrow: "arrow.drawn",
  pointing: "pointing.started",
  confused: "confusion.observed",
  sad: "sad.observed",
  angry: "angry.observed",
  shy: "shy.observed",
  apologetic: "apology.made",
  blocked: "blocked.observed",
  error: "error.occurred",
  sleepy: "sleepy.observed",
  celebrate: "celebrate.started",
}

const INTENT_BY_EVENT = new Map<PandaEvent, ReactionIntent>(
  REACTION_INTENTS.map((intent) => [INTENT_EVENT[intent], intent] as const),
)

/** All animations in a category, in catalog (rotation) order. */
export function animationsForIntent(intent: ReactionIntent): AnimationDef[] {
  return Object.values(ANIMATIONS).filter((animation) => animation.category === intent)
}

export function listAnimations(category?: AnimationCategory): AnimationDef[] {
  const all = Object.values(ANIMATIONS)
  return category ? all.filter((animation) => animation.category === category) : all
}

export function getAnimation(id: PandaAnimation): AnimationDef {
  return ANIMATIONS[id]
}

export interface Selection {
  readonly event: PandaEvent
  readonly intent?: ReactionIntent
  readonly animation: AnimationDef
  readonly bubble?: string
}

export interface SelectOptions {
  /** Bypass non-interruptible holds and priority checks. */
  readonly force?: boolean
}

export interface SelectorOptions {
  readonly now?: () => number
  /** How many recently played animations are skipped when an alternative is available (default 3). */
  readonly recentWindow?: number
}

/**
 * Picks animations for events/intents while respecting, in order:
 * 1. non-interruptible holds (question bubbles, wake perk, stern denial, stop),
 * 2. priority (an incoming reaction must be at least as important as the playing one to replace it),
 * 3. cooldowns per animation,
 * 4. anti-repetition: never the previous pick for the event, and avoid the recent global window.
 * Deterministic via rotation cursors; never random.
 */
export class ReactionSelector {
  private lastAt = new Map<PandaAnimation, number>()
  private lastPicked = new Map<PandaEvent, PandaAnimation>()
  private cursors = new Map<PandaEvent, number>()
  private recent: PandaAnimation[] = []
  private nowFn: () => number
  private held: Selection | undefined
  private heldAt = 0
  private recentWindow: number

  constructor(options?: SelectorOptions) {
    this.nowFn = options?.now ?? (() => Date.now())
    this.recentWindow = Math.max(0, options?.recentWindow ?? 3)
  }

  current() {
    this.expireHeld(this.nowFn())
    return this.held
  }

  private expireHeld(now: number) {
    if (!this.held) return
    const animation = this.held.animation
    if (!animation.loop && animation.durationMs > 0 && now - this.heldAt >= animation.durationMs) {
      this.held = undefined
    }
  }

  /** Returns null while the stage is busy with a higher-priority / non-interruptible reaction. */
  select(event: PandaEvent, options?: SelectOptions): Selection | null {
    const now = this.nowFn()
    this.expireHeld(now)
    const force = options?.force === true
    if (this.held && !force && !this.held.animation.interruptible && event !== "user.stop" && event !== "question.answered") {
      return null
    }
    const intent = INTENT_BY_EVENT.get(event)
    const candidates = intent
      ? animationsForIntent(intent)
      : (EVENT_ANIMATION[event] ?? []).map((id) => ANIMATIONS[id]).filter(Boolean)
    if (candidates.length === 0) return null

    const eligible = candidates.filter((animation) => {
      const last = this.lastAt.get(animation.id)
      return last === undefined || now - last >= animation.cooldownMs
    })
    const pool = eligible.length > 0 ? eligible : [candidates[0]]
    const prev = this.lastPicked.get(event)
    const recent = new Set(this.recent)
    const cursor = this.cursors.get(event) ?? 0
    const walk = (accept: (candidate: AnimationDef) => boolean) => {
      for (let step = 0; step < candidates.length; step++) {
        const candidate = candidates[(cursor + step) % candidates.length]
        if (!pool.includes(candidate)) continue
        if (!accept(candidate)) continue
        return candidate
      }
      return undefined
    }
    const animation =
      walk((candidate) => candidate.id !== prev && !recent.has(candidate.id)) ??
      walk((candidate) => candidate.id !== prev) ??
      walk((candidate) => !recent.has(candidate.id)) ??
      pool[0]

    // Priority gate: a lower-priority reaction cannot interrupt the one currently playing.
    if (this.held && !force && this.held.animation.interruptible && animation.priority < this.held.animation.priority) {
      return null
    }

    this.cursors.set(event, (candidates.indexOf(animation) + 1) % candidates.length)
    this.lastPicked.set(event, animation.id)
    this.lastAt.set(animation.id, now)
    this.rememberRecent(animation.id)
    const selection: Selection = {
      event,
      ...(intent ? { intent } : {}),
      animation,
      ...(animation.bubble ? { bubble: animation.bubble } : {}),
    }
    this.held = selection
    this.heldAt = now
    return selection
  }

  /** Convenience: pick by intent category (listening/thinking/working/.../celebrate). */
  selectIntent(intent: ReactionIntent, options?: SelectOptions): Selection | null {
    return this.select(INTENT_EVENT[intent], options)
  }

  release() {
    this.held = undefined
  }

  /** Boredom reaction: uses the explainable boredom reason as the bubble, and rotates animations. */
  markBored(signals: BoredomSignals): Selection {
    const now = this.nowFn()
    const state = assessBoredom(signals)
    const ids: readonly PandaAnimation[] = state.bored
      ? ["bored.yawn", "wait.yawn", "bored.explain", "sleepy.nod_off", "idle.sleep"]
      : ["idle.blink", "idle.sit"]
    const candidates = ids.map((id) => ANIMATIONS[id])
    const prev = this.lastPicked.get("user.bored")
    const cursor = this.cursors.get("user.bored") ?? 0
    const recent = new Set(this.recent)
    const eligible = candidates.filter((animation) => {
      const last = this.lastAt.get(animation.id)
      return last === undefined || now - last >= animation.cooldownMs
    })
    const pool = eligible.length > 0 ? eligible : [candidates[0]]
    const walk = (accept: (candidate: AnimationDef) => boolean) => {
      for (let step = 0; step < candidates.length; step++) {
        const candidate = candidates[(cursor + step) % candidates.length]
        if (!pool.includes(candidate)) continue
        if (!accept(candidate)) continue
        return candidate
      }
      return undefined
    }
    const animation =
      walk((candidate) => candidate.id !== prev && !recent.has(candidate.id)) ??
      walk((candidate) => candidate.id !== prev) ??
      pool[0]
    this.cursors.set("user.bored", (candidates.indexOf(animation) + 1) % candidates.length)
    this.lastPicked.set("user.bored", animation.id)
    this.lastAt.set(animation.id, now)
    this.rememberRecent(animation.id)
    const selection: Selection = { event: "user.bored", animation, bubble: state.reason }
    this.held = selection
    this.heldAt = now
    return selection
  }

  private rememberRecent(id: PandaAnimation) {
    if (this.recentWindow === 0) return
    this.recent.push(id)
    if (this.recent.length > this.recentWindow) this.recent.splice(0, this.recent.length - this.recentWindow)
  }
}
