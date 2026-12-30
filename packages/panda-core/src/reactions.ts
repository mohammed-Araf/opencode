export type PandaEvent =
  | "wake.detected"
  | "command.received"
  | "stage.thinking"
  | "stage.searching"
  | "stage.code"
  | "stage.waiting"
  | "target.found.already_visible"
  | "target.found.pointing"
  | "target.ambiguous"
  | "question.asked"
  | "question.answered"
  | "ready.for_dictation"
  | "typing.active"
  | "action.succeeded"
  | "action.retry"
  | "action.failed.once"
  | "action.failed.repeated"
  | "action.blocked"
  | "permission.denied"
  | "task.completed"
  | "user.thanks"
  | "user.stop"
  | "user.bored"
  | "idle.short"
  | "idle.long"

export type PandaAnimation =
  | "idle.sit"
  | "idle.blink"
  | "idle.sleep"
  | "wake.perk"
  | "listen.lean"
  | "think.chin_tap"
  | "think.cloud"
  | "search.magnify"
  | "search.peek"
  | "code.type"
  | "wait.watch"
  | "wait.pace"
  | "wait.tea"
  | "wait.yawn"
  | "found.circle_walk_point"
  | "found.pointing"
  | "found.celebrate"
  | "question.cloud"
  | "confused.tilt"
  | "dictation.keyboard_ready"
  | "typing.indicator"
  | "success.hop"
  | "success.thumbs_up"
  | "retry.determined"
  | "fail.sad"
  | "fail.worried"
  | "blocked.angry"
  | "blocked.stomp"
  | "denied.stern"
  | "thanks.shy"
  | "stop.bow"
  | "bored.yawn"
  | "bored.explain"
  | "celebrate.confetti"
  | "celebrate.dance"

export type ActivityStage = "idle" | "thinking" | "searching" | "coding" | "waiting" | "dictation" | "acting"

export interface AnimationDef {
  readonly id: PandaAnimation
  readonly priority: number
  readonly durationMs: number
  readonly loop: boolean
  readonly interruptible: boolean
  readonly cooldownMs: number
  readonly mood?: "happy" | "sad" | "angry" | "shy" | "surprised" | "sleepy" | "neutral"
  readonly bubble?: string
}

export const ANIMATIONS: Readonly<Record<PandaAnimation, AnimationDef>> = {
  "idle.sit": { id: "idle.sit", priority: 0, durationMs: 4000, loop: true, interruptible: true, cooldownMs: 0 },
  "idle.blink": { id: "idle.blink", priority: 1, durationMs: 350, loop: false, interruptible: true, cooldownMs: 2500, mood: "neutral" },
  "idle.sleep": { id: "idle.sleep", priority: 2, durationMs: 8000, loop: true, interruptible: true, cooldownMs: 12000, mood: "sleepy" },
  "wake.perk": { id: "wake.perk", priority: 75, durationMs: 650, loop: false, interruptible: false, cooldownMs: 500, mood: "surprised" },
  "listen.lean": { id: "listen.lean", priority: 55, durationMs: 1600, loop: true, interruptible: true, cooldownMs: 0 },
  "think.chin_tap": { id: "think.chin_tap", priority: 20, durationMs: 2200, loop: true, interruptible: true, cooldownMs: 1500 },
  "think.cloud": { id: "think.cloud", priority: 20, durationMs: 1800, loop: true, interruptible: true, cooldownMs: 1800 },
  "search.magnify": { id: "search.magnify", priority: 22, durationMs: 2000, loop: true, interruptible: true, cooldownMs: 1200 },
  "search.peek": { id: "search.peek", priority: 21, durationMs: 1800, loop: true, interruptible: true, cooldownMs: 1500 },
  "code.type": { id: "code.type", priority: 22, durationMs: 1500, loop: true, interruptible: true, cooldownMs: 1500 },
  "wait.watch": { id: "wait.watch", priority: 18, durationMs: 2200, loop: true, interruptible: true, cooldownMs: 1500 },
  "wait.pace": { id: "wait.pace", priority: 18, durationMs: 2400, loop: true, interruptible: true, cooldownMs: 1800 },
  "wait.tea": { id: "wait.tea", priority: 17, durationMs: 2600, loop: false, interruptible: true, cooldownMs: 5000 },
  "wait.yawn": { id: "wait.yawn", priority: 16, durationMs: 2200, loop: false, interruptible: true, cooldownMs: 20000, mood: "sleepy" },
  "found.circle_walk_point": { id: "found.circle_walk_point", priority: 45, durationMs: 2600, loop: false, interruptible: true, cooldownMs: 1200, mood: "happy", bubble: "See, it's here!" },
  "found.pointing": { id: "found.pointing", priority: 44, durationMs: 1800, loop: false, interruptible: true, cooldownMs: 1000, mood: "happy" },
  "found.celebrate": { id: "found.celebrate", priority: 46, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 1500, mood: "happy" },
  "question.cloud": { id: "question.cloud", priority: 65, durationMs: 0, loop: true, interruptible: false, cooldownMs: 0 },
  "confused.tilt": { id: "confused.tilt", priority: 30, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 1800 },
  "dictation.keyboard_ready": { id: "dictation.keyboard_ready", priority: 58, durationMs: 2500, loop: true, interruptible: true, cooldownMs: 0, mood: "happy", bubble: "Yes, yes — go on!" },
  "typing.indicator": { id: "typing.indicator", priority: 56, durationMs: 900, loop: true, interruptible: true, cooldownMs: 0 },
  "success.hop": { id: "success.hop", priority: 50, durationMs: 1200, loop: false, interruptible: true, cooldownMs: 1200, mood: "happy" },
  "success.thumbs_up": { id: "success.thumbs_up", priority: 49, durationMs: 1600, loop: false, interruptible: true, cooldownMs: 1200, mood: "happy" },
  "retry.determined": { id: "retry.determined", priority: 48, durationMs: 1200, loop: false, interruptible: true, cooldownMs: 800 },
  "fail.sad": { id: "fail.sad", priority: 35, durationMs: 2400, loop: false, interruptible: true, cooldownMs: 2500, mood: "sad" },
  "fail.worried": { id: "fail.worried", priority: 34, durationMs: 2000, loop: false, interruptible: true, cooldownMs: 2500, mood: "sad" },
  "blocked.angry": { id: "blocked.angry", priority: 52, durationMs: 1800, loop: false, interruptible: true, cooldownMs: 1800, mood: "angry" },
  "blocked.stomp": { id: "blocked.stomp", priority: 51, durationMs: 1500, loop: false, interruptible: true, cooldownMs: 1800, mood: "angry" },
  "denied.stern": { id: "denied.stern", priority: 66, durationMs: 1800, loop: false, interruptible: false, cooldownMs: 1000, mood: "angry" },
  "thanks.shy": { id: "thanks.shy", priority: 48, durationMs: 1800, loop: false, interruptible: true, cooldownMs: 2000, mood: "shy" },
  "stop.bow": { id: "stop.bow", priority: 100, durationMs: 700, loop: false, interruptible: false, cooldownMs: 0 },
  "bored.yawn": { id: "bored.yawn", priority: 14, durationMs: 2200, loop: false, interruptible: true, cooldownMs: 12000, mood: "sleepy" },
  "bored.explain": { id: "bored.explain", priority: 64, durationMs: 2200, loop: false, interruptible: true, cooldownMs: 1000, mood: "sleepy" },
  "celebrate.confetti": { id: "celebrate.confetti", priority: 54, durationMs: 2400, loop: false, interruptible: true, cooldownMs: 2500, mood: "happy" },
  "celebrate.dance": { id: "celebrate.dance", priority: 53, durationMs: 2200, loop: false, interruptible: true, cooldownMs: 2500, mood: "happy" },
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

const EVENT_ANIMATION: Partial<Record<PandaEvent, readonly PandaAnimation[]>> = {
  "wake.detected": ["wake.perk", "listen.lean"],
  "command.received": ["think.chin_tap", "think.cloud"],
  "stage.thinking": ["think.chin_tap", "think.cloud"],
  "stage.searching": ["search.magnify", "search.peek"],
  "stage.code": ["code.type", "wait.watch"],
  "stage.waiting": ["wait.watch", "wait.pace", "wait.tea", "wait.yawn"],
  "target.found.already_visible": ["found.circle_walk_point", "found.pointing"],
  "target.found.pointing": ["found.pointing", "found.celebrate"],
  "target.ambiguous": ["question.cloud"],
  "question.asked": ["question.cloud"],
  "question.answered": ["success.hop"],
  "ready.for_dictation": ["dictation.keyboard_ready", "typing.indicator"],
  "typing.active": ["typing.indicator"],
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
  "idle.short": ["idle.blink"],
  "idle.long": ["idle.sleep", "idle.blink", "bored.yawn"],
}

export interface Selection {
  readonly event: PandaEvent
  readonly animation: AnimationDef
  readonly bubble?: string
}

/** Picks animations for an event while avoiding immediate/cooldown repeats. Deterministic via rotation. */
export class ReactionSelector {
  private lastAt = new Map<PandaAnimation, number>()
  private lastPicked = new Map<PandaEvent, PandaAnimation>()
  private cursors = new Map<PandaEvent, number>()
  private nowFn: () => number
  private held: Selection | undefined

  constructor(options?: { now?: () => number }) {
    this.nowFn = options?.now ?? (() => Date.now())
  }

  current() {
    return this.held
  }

  /** Returns null while a non-interruptible bubble/question holds the stage. */
  select(event: PandaEvent, options?: { force?: boolean }): Selection | null {
    const now = this.nowFn()
    if (this.held && !this.held.animation.interruptible && !options?.force && event !== "user.stop" && event !== "question.answered") {
      return null
    }
    const candidates = (EVENT_ANIMATION[event] ?? []).map((id) => ANIMATIONS[id]).filter(Boolean)
    if (candidates.length === 0) return null
    const eligible = candidates.filter((animation) => {
      const last = this.lastAt.get(animation.id)
      return last === undefined || now - last >= animation.cooldownMs
    })
    const pool = eligible.length > 0 ? eligible : [candidates[0]]
    const prev = this.lastPicked.get(event)
    const cursor = this.cursors.get(event) ?? 0
    let picked: AnimationDef | undefined
    // Walk the candidate list from the remembered cursor: first choose something that is not on cooldown
    // and is not the immediately previous animation, so the same reaction never runs back to back.
    for (let step = 0; step < candidates.length; step++) {
      const candidate = candidates[(cursor + step) % candidates.length]
      if (!pool.includes(candidate)) continue
      if (candidate.id === prev && pool.length > 1) continue
      picked = candidate
      break
    }
    const animation = picked ?? pool[0]
    this.cursors.set(event, (candidates.indexOf(animation) + 1) % candidates.length)
    this.lastPicked.set(event, animation.id)
    this.lastAt.set(animation.id, now)
    const selection: Selection = { event, animation, ...(animation.bubble ? { bubble: animation.bubble } : {}) }
    this.held = selection
    return selection
  }

  release() {
    this.held = undefined
  }

  markBored(signals: BoredomSignals): Selection {
    const state = assessBoredom(signals)
    const animation = state.bored ? ANIMATIONS["bored.yawn"] : ANIMATIONS["idle.blink"]
    const selection: Selection = { event: "user.bored", animation, bubble: state.reason }
    this.held = selection
    this.lastAt.set(animation.id, this.nowFn())
    return selection
  }
}
