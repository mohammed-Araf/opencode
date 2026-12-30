import { Scene, type CreateObjectInput, type DrawAnimation, type DrawKind, type DrawStyle, type Point, type UpdateObjectInput } from "./scene"
import type { TimerAction } from "./timers"
import type { AttentionConfigInput, AttentionState } from "./attention"

export const DEFAULT_HELPER_URL = "http://127.0.0.1:43123/rpc"

/** Every method the panda-helper localhost JSON API understands (existing ones + the attention layer). */
export type HelperMethod =
  | "ping"
  | "state"
  | "bored"
  | "panda.state"
  | "panda.ask"
  | "panda.stop"
  | "scene.list"
  | "scene.reset"
  | "draw.create"
  | "draw.update"
  | "draw.remove"
  | "draw.clear"
  | "sticker.show"
  | "timer.start"
  | "timer.create"
  | "timer.list"
  | "timer.pause"
  | "timer.resume"
  | "timer.snooze"
  | "timer.cancel"
  | "alarm.set"
  | "alarm.list"
  | "alarm.cancel"
  | "sound.play"
  | "sound.stop"
  | "events.list"
  | "events.ack"
  | "voice.status"
  | "voice.command"
  | "attention.status"
  | "attention.config"
  | "attention.enable"
  | "attention.disable"
  | "attention.toggle"
  | "attention.ptt"
  | "attention.stop"

export interface HelperRequest {
  readonly method: HelperMethod
  readonly params: Record<string, unknown>
}

export type HelperResponse = Record<string, unknown>
export type HelperTransport = (request: HelperRequest) => Promise<HelperResponse>

export class HelperError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly response?: HelperResponse,
  ) {
    super(message)
    this.name = "HelperError"
  }
}

/** Default transport: POST /rpc to the local helper (same shape plugin-panda uses). */
export function httpHelperTransport(url = DEFAULT_HELPER_URL): HelperTransport {
  return async (request) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    })
    if (!response.ok) throw new HelperError("http_error", `Panda helper HTTP ${response.status}`)
    return (await response.json()) as HelperResponse
  }
}

export type DrawRequestInput = CreateObjectInput & { readonly id: string; readonly createdAt?: number }

/**
 * Builds a `draw.create` helper request and validates it with the real Scene rules
 * (known kind, non-empty text/sticker asset, >= 2 points for paths/arrows, ...).
 */
export function buildDrawRequest(input: DrawRequestInput): HelperRequest {
  const clock = input.createdAt ?? 0
  const scene = new Scene({ clock: () => clock })
  const object = scene.create(input)
  const { createdAt: _createdAt, ...params } = object
  return { method: "draw.create", params: { ...params } }
}

export interface PointerInput {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly ttlMs?: number
  readonly style?: DrawStyle
  readonly animation?: DrawAnimation
}

export function pointerRequest(input: PointerInput): HelperRequest {
  return buildDrawRequest({
    id: input.id,
    kind: "pointer",
    x: input.x,
    y: input.y,
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    ...(input.style ? { style: input.style } : {}),
    ...(input.animation ? { animation: input.animation } : {}),
  })
}

export interface ArrowInput {
  readonly id: string
  readonly from: Point
  readonly to: Point
  readonly ttlMs?: number
  readonly style?: DrawStyle
  readonly animation?: DrawAnimation
}

export function arrowRequest(input: ArrowInput): HelperRequest {
  return buildDrawRequest({
    id: input.id,
    kind: "arrow",
    points: [input.from, input.to],
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    ...(input.style ? { style: input.style } : {}),
    ...(input.animation ? { animation: input.animation } : {}),
  })
}

export interface HighlightInput {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly ttlMs?: number
  readonly style?: DrawStyle
}

export function highlightRequest(input: HighlightInput): HelperRequest {
  return buildDrawRequest({
    id: input.id,
    kind: "highlight",
    x: input.x,
    y: input.y,
    w: input.w,
    h: input.h,
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    ...(input.style ? { style: input.style } : {}),
  })
}

export interface CircleInput {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly r: number
  readonly ttlMs?: number
  readonly style?: DrawStyle
  readonly animation?: DrawAnimation
}

export function circleRequest(input: CircleInput): HelperRequest {
  return buildDrawRequest({
    id: input.id,
    kind: "circle",
    x: input.x,
    y: input.y,
    r: input.r,
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    ...(input.style ? { style: input.style } : {}),
    ...(input.animation ? { animation: input.animation } : {}),
  })
}

export interface CloudInput {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly text: string
  readonly ttlMs?: number
  readonly style?: DrawStyle
}

export function cloudRequest(input: CloudInput): HelperRequest {
  return buildDrawRequest({
    id: input.id,
    kind: "cloud",
    x: input.x,
    y: input.y,
    text: input.text,
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    ...(input.style ? { style: input.style } : {}),
  })
}

export interface PandaStateExtra {
  readonly bubble?: string
  readonly options?: readonly string[]
  readonly pointAt?: { readonly x: number; readonly y: number }
  readonly pointMs?: number
}

export function pandaStateRequest(state: string, extra?: PandaStateExtra): HelperRequest {
  const params: Record<string, unknown> = { state }
  if (extra?.bubble !== undefined) params.bubble = extra.bubble
  if (extra?.options !== undefined) params.options = [...extra.options]
  if (extra?.pointAt !== undefined) {
    params.pointAt = { x: extra.pointAt.x, y: extra.pointAt.y }
    params.pointMs = extra.pointMs ?? 4000
  }
  return { method: "panda.state", params }
}

export interface TimerStartInput {
  readonly id?: string
  readonly label?: string
  readonly duration?: string
  readonly durationMs?: number
  readonly actions?: readonly TimerAction[]
  readonly repeatDaily?: boolean
  readonly widget?: boolean
}

export interface AlarmSetInput {
  readonly id?: string
  readonly label?: string
  readonly time: string
  readonly actions?: readonly TimerAction[]
  readonly repeatDaily?: boolean
  readonly widget?: boolean
}

/** Thin typed client over the helper's localhost JSON API. */
export class PandaHelperClient {
  readonly transport: HelperTransport

  constructor(options?: { readonly transport?: HelperTransport; readonly url?: string }) {
    this.transport = options?.transport ?? httpHelperTransport(options?.url)
  }

  async call(method: HelperMethod, params: Record<string, unknown> = {}): Promise<HelperResponse> {
    const result = await this.transport({ method, params })
    if (result && result.ok === false) {
      const code = String(result.error ?? "helper_error")
      throw new HelperError(code, `Panda helper error: ${code} (${method})`, result)
    }
    return result
  }

  /** Sends several prepared requests in order (used with PandaInteraction outcomes). */
  async dispatch(requests: readonly HelperRequest[]): Promise<HelperResponse[]> {
    const results: HelperResponse[] = []
    for (const request of requests) results.push(await this.call(request.method, request.params))
    return results
  }

  ping() {
    return this.call("ping")
  }

  state() {
    return this.call("state")
  }

  bored() {
    return this.call("bored")
  }

  // --- panda overlay state / speech bubbles ---
  pandaState(state: string, extra?: PandaStateExtra) {
    const request = pandaStateRequest(state, extra)
    return this.call("panda.state", request.params)
  }

  pandaAsk(text: string, extra?: Omit<PandaStateExtra, "bubble">) {
    const params: Record<string, unknown> = { text }
    if (extra?.options !== undefined) params.options = [...extra.options]
    if (extra?.pointAt !== undefined) params.pointAt = { x: extra.pointAt.x, y: extra.pointAt.y }
    return this.call("panda.ask", params)
  }

  pandaStop() {
    return this.call("panda.stop")
  }

  // --- draw primitives (same validation as Scene) ---
  sceneList() {
    return this.call("scene.list")
  }

  drawCreate(input: DrawRequestInput) {
    const request = buildDrawRequest(input)
    return this.call("draw.create", request.params)
  }

  drawUpdate(id: string, patch: UpdateObjectInput) {
    return this.call("draw.update", { id, ...patch })
  }

  drawRemove(id: string) {
    return this.call("draw.remove", { id })
  }

  drawClear(options?: { readonly layer?: number; readonly kind?: DrawKind }) {
    return this.call("draw.clear", { ...(options ?? {}) })
  }

  stickerShow(input: Omit<DrawRequestInput, "kind">) {
    const request = buildDrawRequest({ ...input, kind: "sticker" })
    return this.call("sticker.show", request.params)
  }

  // --- timers / alarms ---
  timerStart(input: TimerStartInput) {
    const params: Record<string, unknown> = {}
    if (input.id !== undefined) params.id = input.id
    if (input.label !== undefined) params.label = input.label
    if (input.duration !== undefined) params.duration = input.duration
    if (input.durationMs !== undefined) params.durationMs = input.durationMs
    if (input.actions !== undefined) params.actions = [...input.actions]
    if (input.repeatDaily !== undefined) params.repeatDaily = input.repeatDaily
    if (input.widget !== undefined) params.widget = input.widget
    return this.call("timer.start", params)
  }

  timerList() {
    return this.call("timer.list")
  }

  timerPause(id: string) {
    return this.call("timer.pause", { id })
  }

  timerResume(id: string) {
    return this.call("timer.resume", { id })
  }

  timerSnooze(id: string, minutes?: number) {
    return this.call("timer.snooze", { id, ...(minutes !== undefined ? { minutes } : {}) })
  }

  timerCancel(id: string) {
    return this.call("timer.cancel", { id })
  }

  alarmSet(input: AlarmSetInput) {
    const params: Record<string, unknown> = { time: input.time }
    if (input.id !== undefined) params.id = input.id
    if (input.label !== undefined) params.label = input.label
    if (input.actions !== undefined) params.actions = [...input.actions]
    if (input.repeatDaily !== undefined) params.repeatDaily = input.repeatDaily
    if (input.widget !== undefined) params.widget = input.widget
    return this.call("alarm.set", params)
  }

  alarmList() {
    return this.call("alarm.list")
  }

  alarmCancel(id: string) {
    return this.call("alarm.cancel", { id })
  }

  // --- sounds ---
  soundPlay(sound = "chime", volume?: number) {
    return this.call("sound.play", { sound, ...(volume !== undefined ? { volume } : {}) })
  }

  soundStop() {
    return this.call("sound.stop")
  }

  // --- event queue (open_url / play_media produced by timers) ---
  async eventsList(): Promise<Record<string, unknown>[]> {
    const result = await this.call("events.list")
    return Array.isArray(result.events) ? (result.events as Record<string, unknown>[]) : []
  }

  eventsAck(id: string) {
    return this.call("events.ack", { id })
  }

  /** Reads the pending helper events and acks each one; returns what was drained. */
  async drainEvents(): Promise<Record<string, unknown>[]> {
    const events = await this.eventsList()
    for (const event of events) {
      if (typeof event.id === "string") await this.eventsAck(event.id)
    }
    return events
  }

  // --- voice / attention ---
  voiceStatus() {
    return this.call("voice.status")
  }

  voiceCommand(text: string) {
    return this.call("voice.command", { text })
  }

  attentionStatus() {
    return this.call("attention.status")
  }

  attentionConfig(config: AttentionConfigInput) {
    return this.call("attention.config", { ...config })
  }

  attentionEnable(options?: { readonly listen?: boolean }) {
    return this.call("attention.enable", options?.listen ? { listen: true } : {})
  }

  attentionDisable() {
    return this.call("attention.disable")
  }

  attentionToggle() {
    return this.call("attention.toggle")
  }

  attentionPushToTalk(text?: string) {
    return this.call("attention.ptt", text !== undefined ? { text } : {})
  }

  attentionStop() {
    return this.call("attention.stop")
  }
}

/** Attention states reported by the helper map 1:1 onto the pure state machine's states. */
export function attentionStateFromHelper(result: Record<string, unknown>): AttentionState {
  const raw = typeof result.state === "string" ? result.state : undefined
  if (raw === "off" || raw === "idle" || raw === "listening" || raw === "capturing" || raw === "processing") return raw
  if (result.enabled === false) return "off"
  if (result.busy === true) return "processing"
  if (result.listening === true) return "listening"
  return result.enabled === true ? "idle" : "off"
}
