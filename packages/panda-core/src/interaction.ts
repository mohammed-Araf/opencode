import { AttentionStateMachine, type AttentionUpdate } from "./attention"
import {
  INTENT_EVENT,
  ReactionSelector,
  assessBoredom,
  type AnimationCategory,
  type AnimationDef,
  type BoredomSignals,
  type BoredomState,
  type PandaEvent,
  type ReactionIntent,
  type Selection,
} from "./reactions"
import {
  PandaHelperClient,
  arrowRequest,
  pandaStateRequest,
  pointerRequest,
  type HelperRequest,
  type HelperResponse,
  type PandaStateExtra,
} from "./helper"
import type { Point } from "./scene"

/** Reaction category -> state string understood by the helper overlay (`panda.state`). */
export const HELPER_STATE_BY_CATEGORY: Readonly<Record<AnimationCategory, string>> = {
  idle: "idle",
  wake: "listening",
  listening: "listening",
  thinking: "thinking",
  working: "working",
  typing: "typing",
  dictation: "dictation",
  found: "found",
  arrow: "arrow",
  pointing: "pointing",
  confused: "confused",
  question: "question",
  sad: "sad",
  angry: "angry",
  shy: "shy",
  apologetic: "apologetic",
  blocked: "blocked",
  error: "error",
  sleepy: "sleepy",
  celebrate: "celebrate",
  searching: "searching",
  waiting: "waiting",
  bored: "sleepy",
  control: "idle",
}

export function helperStateForAnimation(animation: AnimationDef): string {
  return HELPER_STATE_BY_CATEGORY[animation.category]
}

export interface PandaInteractionOptions {
  readonly attention?: AttentionStateMachine
  readonly selector?: ReactionSelector
  readonly helper?: PandaHelperClient
  readonly now?: () => number
}

export interface InteractionOutcome {
  readonly update: AttentionUpdate
  readonly selection?: Selection
  readonly requests: readonly HelperRequest[]
}

export interface EventOptions {
  readonly force?: boolean
  readonly bubble?: string
  /** Draw a pointer at this screen point for found/pointing reactions and pass it to panda.state. */
  readonly pointAt?: { readonly x: number; readonly y: number }
  /** Draw an arrow for the arrow intent and keep it on screen for pointMs (default 4000). */
  readonly arrow?: { readonly from: Point; readonly to: Point }
  readonly pointMs?: number
}

export interface EventOutcome {
  readonly selection: Selection | null
  readonly requests: readonly HelperRequest[]
}

export interface BoredomOutcome extends EventOutcome {
  readonly selection: Selection
  readonly boredom: BoredomState
}

/**
 * Ties the pure interaction layer together: transcripts go through the attention state machine,
 * every transition/reaction is turned into existing helper RPC requests (`panda.state`, `draw.create`
 * for pointer/arrows, ...). Sending them is left to the caller (or `flush`).
 */
export class PandaInteraction {
  readonly attention: AttentionStateMachine
  readonly selector: ReactionSelector
  readonly helper: PandaHelperClient | undefined
  private nowFn: () => number
  private drawSeq = 0

  constructor(options?: PandaInteractionOptions) {
    this.attention = options?.attention ?? new AttentionStateMachine({ now: options?.now })
    this.nowFn = options?.now ?? (() => Date.now())
    this.selector = options?.selector ?? new ReactionSelector({ now: this.nowFn })
    this.helper = options?.helper
  }

  private nextDrawId(prefix: string): string {
    this.drawSeq += 1
    return `${prefix}_${this.drawSeq}`
  }

  private stateRequest(state: string, extra?: PandaStateExtra): HelperRequest {
    return pandaStateRequest(state, extra)
  }

  private requestsForSelection(selection: Selection, options?: EventOptions): HelperRequest[] {
    const state = helperStateForAnimation(selection.animation)
    const bubble = options?.bubble ?? selection.bubble
    const pointAt = options?.pointAt
    const pointMs = options?.pointMs ?? 4000
    const requests: HelperRequest[] = [
      this.stateRequest(state, {
        ...(bubble ? { bubble } : {}),
        ...(pointAt ? { pointAt, pointMs } : {}),
      }),
    ]
    const category = selection.animation.category
    if (pointAt && (category === "found" || category === "pointing")) {
      requests.push(pointerRequest({ id: this.nextDrawId("pointer"), x: pointAt.x, y: pointAt.y, ttlMs: pointMs }))
    }
    if (options?.arrow && category === "arrow") {
      requests.push(
        arrowRequest({ id: this.nextDrawId("arrow"), from: options.arrow.from, to: options.arrow.to, ttlMs: pointMs }),
      )
    }
    return requests
  }

  /** Feed one transcript through attention → reactions → helper requests. */
  handleSpeech(text: string, now?: number): InteractionOutcome {
    const update = this.attention.handleSpeech(text, now)
    const requests: HelperRequest[] = []
    let selection: Selection | undefined
    switch (update.event) {
      case "wake": {
        selection = this.selector.select("wake.detected") ?? undefined
        requests.push(this.stateRequest("listening"))
        break
      }
      case "listening": {
        selection = this.selector.selectIntent("listening") ?? undefined
        requests.push(this.stateRequest("listening"))
        break
      }
      case "command":
      case "followup": {
        selection = this.selector.select("command.received") ?? undefined
        requests.push(this.stateRequest("thinking"))
        break
      }
      case "capture.start":
      case "captured": {
        selection = this.selector.selectIntent("listening") ?? undefined
        requests.push(this.stateRequest("listening"))
        break
      }
      case "capture.end":
      case "attention.closed": {
        const held = this.selector.current()
        this.selector.release()
        if (update.event === "capture.end" || (held && (held.animation.category === "listening" || held.animation.category === "wake"))) {
          requests.push(this.stateRequest("idle"))
        }
        break
      }
      case "stop": {
        selection = this.selector.select("user.stop", { force: true }) ?? undefined
        requests.push(this.stateRequest("idle", { bubble: "Okay." }))
        break
      }
      case "timeout": {
        const held = this.selector.current()
        this.selector.release()
        if (held && (held.animation.category === "listening" || held.animation.category === "wake")) {
          requests.push(this.stateRequest("idle"))
        }
        break
      }
      case "followup.timeout": {
        this.selector.release()
        break
      }
      default:
        // ignored / off / idle: ambient speech never produces helper traffic
        break
    }
    return { update, ...(selection ? { selection } : {}), requests }
  }

  /** Poll attention deadlines; returns helper requests when a listening/follow-up window expires. */
  tick(now?: number): InteractionOutcome | null {
    const update = this.attention.tick(now)
    if (!update) return null
    const requests: HelperRequest[] = []
    if (update.event === "timeout") {
      const held = this.selector.current()
      this.selector.release()
      if (held && (held.animation.category === "listening" || held.animation.category === "wake")) {
        requests.push(this.stateRequest("idle"))
      }
    } else if (update.event === "followup.timeout") {
      this.selector.release()
    }
    return { update, requests }
  }

  /** Manual/hotkey toggle through the attention machine, mirrored to the overlay. */
  manualToggle(now?: number): InteractionOutcome {
    const update = this.attention.manualToggle(now)
    const requests: HelperRequest[] = []
    let selection: Selection | undefined
    if (update.event === "listening") {
      selection = this.selector.selectIntent("listening") ?? undefined
      requests.push(this.stateRequest("listening"))
    } else if (update.event === "attention.closed" || update.event === "capture.end") {
      this.selector.release()
      requests.push(this.stateRequest("idle"))
    } else if (update.event === "stop") {
      selection = this.selector.select("user.stop", { force: true }) ?? undefined
      requests.push(this.stateRequest("idle", { bubble: "Okay." }))
    }
    return { update, ...(selection ? { selection } : {}), requests }
  }

  /** Push-to-talk press/speak/release shortcut. */
  pushToTalk(text: string, now?: number): InteractionOutcome {
    const update = this.attention.pushToTalk(text, now)
    const requests: HelperRequest[] = []
    let selection: Selection | undefined
    if (update.event === "command") {
      selection = this.selector.select("command.received") ?? undefined
      requests.push(this.stateRequest("thinking"))
    } else if (update.event === "stop") {
      selection = this.selector.select("user.stop", { force: true }) ?? undefined
      requests.push(this.stateRequest("idle", { bubble: "Okay." }))
    }
    return { update, ...(selection ? { selection } : {}), requests }
  }

  /** React to a Panda event (found/typing/working/error/...) and build the helper requests. */
  onEvent(event: PandaEvent, options?: EventOptions): EventOutcome {
    const selection = this.selector.select(event, options?.force ? { force: true } : undefined)
    if (!selection) return { selection: null, requests: [] }
    return { selection, requests: this.requestsForSelection(selection, options) }
  }

  /** React directly to an intent category (listening ... celebrate). */
  selectIntent(intent: ReactionIntent, options?: EventOptions): EventOutcome {
    const event = INTENT_EVENT[intent]
    const selection = this.selector.select(event, options?.force ? { force: true } : undefined)
    if (!selection) return { selection: null, requests: [] }
    return { selection, requests: this.requestsForSelection(selection, options) }
  }

  /** Boredom check: returns the explainable reason as the overlay bubble and the liked animation. */
  onBoredom(signals: BoredomSignals): BoredomOutcome {
    const boredom = assessBoredom(signals)
    const selection = this.selector.markBored(signals)
    const requests: HelperRequest[] = [
      this.stateRequest(helperStateForAnimation(selection.animation), {
        ...(selection.bubble ? { bubble: selection.bubble } : {}),
      }),
    ]
    return { selection, boredom, requests }
  }

  /** Clear the current reaction (for example after a listening window closes). */
  release() {
    this.selector.release()
  }

  /** Send prepared requests through the helper client when one is configured. */
  async flush(requests: readonly HelperRequest[]): Promise<HelperResponse[]> {
    if (!this.helper) return []
    return this.helper.dispatch(requests)
  }
}
