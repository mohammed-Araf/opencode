/**
 * Panda wake-word / attention state machine.
 *
 * Pure, deterministic and side-effect free: callers feed speech transcripts, push-to-talk presses,
 * manual/hotkey toggles and time; the machine decides whether the utterance is a wake, a command,
 * a follow-up, a stop or ambient speech that must be ignored.
 *
 * Off by default (`enabled: false` -> state `off`): nothing listens and every utterance is ignored
 * until the user enables attention explicitly (`enable`, `toggleEnabled`, or the manual hotkey).
 */

export type AttentionState = "off" | "idle" | "listening" | "capturing" | "processing"

/** How the current attention/command was activated. */
export type ActivationMode = "wake" | "manual" | "ptt" | "followup"

export type AttentionEventType =
  | "off"
  | "idle"
  | "wake"
  | "listening"
  | "command"
  | "followup"
  | "captured"
  | "capture.start"
  | "capture.end"
  | "ignored"
  | "stop"
  | "timeout"
  | "followup.timeout"
  | "attention.closed"

export interface AttentionUpdate {
  readonly state: AttentionState
  readonly event: AttentionEventType
  readonly reason?: string
  readonly command?: string
  readonly wakeWord?: string
  readonly mode?: ActivationMode
  readonly stopPhrase?: string
  readonly text?: string
}

export interface AttentionConfig {
  /** Primary wake name. Default "Panda". */
  readonly name: string
  /** Extra wake words/aliases (besides `name`). */
  readonly wakeWords: readonly string[]
  /** Phrases that immediately stop/cancel attention and commands. */
  readonly stopPhrases: readonly string[]
  /** How long a wake/manual listening window stays open without speech. */
  readonly attentionTimeoutMs: number
  /** Default follow-up window after a command when the driver expects an answer. */
  readonly followUpTimeoutMs: number
  /** Wake-word activation allowed. */
  readonly wakeWordEnabled: boolean
  /** Push-to-talk activation allowed. */
  readonly pushToTalkEnabled: boolean
  /** Manual/hotkey toggle allowed. */
  readonly manualToggleEnabled: boolean
  /** Tolerate small STT slips on Latin wake words (same first letter, edit distance <= 1). */
  readonly fuzzyWake: boolean
}

export type AttentionConfigInput = Partial<AttentionConfig>

export interface AttentionOptions {
  readonly config?: AttentionConfigInput
  readonly enabled?: boolean
  readonly now?: () => number
}

export interface AttentionSnapshot {
  readonly state: AttentionState
  readonly enabled: boolean
  readonly name: string
  readonly wakeWords: readonly string[]
  readonly stopPhrases: readonly string[]
  readonly attentionMode?: ActivationMode
  readonly attentionRemainingMs: number
  readonly followUpRemainingMs: number
  readonly listening: boolean
  readonly capturing: boolean
  readonly processing: boolean
  readonly config: AttentionConfig
}

export const DEFAULT_ATTENTION_NAME = "Panda"
export const DEFAULT_ATTENTION_TIMEOUT_MS = 12_000
export const DEFAULT_FOLLOW_UP_TIMEOUT_MS = 30_000

/** Multilingual pronunciations of "Panda" (same list the Swift helper uses). */
export const PANDA_WAKE_ALIASES: readonly string[] = [
  "पांडा",
  "पान्डा",
  "पाण्डा",
  "پانڈا",
  "پاندا",
  "熊猫",
  "パンダ",
  "판다",
  "панда",
  "פנדה",
  "باندا",
  "แพนด้า",
  "ಪಾಂಡಾ",
  "பாண்டா",
  "పాండా",
  "পান্ডা",
  "പാണ്ട",
  "પાંડા",
  "ਪਾਂਡਾ",
]

const GREETINGS = new Set([
  "hey", "hi", "hello", "ok", "okay", "yo", "oi", "oh", "uh", "um", "er", "ah", "so", "well", "and", "but",
  "arre", "arey", "are", "acha", "accha",
])

const STOP_FILLERS = new Set(["please", "now", "thanks", "pls", "kindly"])

const WORD_RE = /[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu

export function isLatinText(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0)
    if (cp === undefined || cp >= 0x250) return false
  }
  return true
}

/** Lowercase, NFKC, straight apostrophes and no apostrophes/punctuation; keeps letters in every script. */
export function normalizeSpeech(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .replace(/'/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

function normalizeToken(raw: string): string {
  let token = raw.normalize("NFKC").toLowerCase().replace(/[’‘`´]/g, "'")
  token = token.replace(/'s$/u, "").replace(/'/g, "")
  if (isLatinText(token)) token = token.normalize("NFD").replace(/\p{M}/gu, "")
  return token
}

interface WordToken {
  readonly raw: string
  readonly start: number
  readonly end: number
  readonly norm: string
  readonly latin: boolean
}

function tokenize(text: string): WordToken[] {
  const tokens: WordToken[] = []
  const re = new RegExp(WORD_RE.source, WORD_RE.flags)
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const raw = match[0]
    const norm = normalizeToken(raw)
    if (!norm) continue
    tokens.push({ raw, start: match.index, end: match.index + raw.length, norm, latin: isLatinText(norm) })
  }
  return tokens
}

function editDistance(a: string, b: string): number {
  const ac = Array.from(a)
  const bc = Array.from(b)
  if (ac.length === 0) return bc.length
  if (bc.length === 0) return ac.length
  let prev = Array.from({ length: bc.length + 1 }, (_, i) => i)
  let cur = new Array<number>(bc.length + 1).fill(0)
  for (let i = 1; i <= ac.length; i++) {
    cur[0] = i
    for (let j = 1; j <= bc.length; j++) {
      const cost = ac[i - 1] === bc[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    const swap = prev
    prev = cur
    cur = swap
  }
  return prev[bc.length]
}

interface PhraseToken {
  readonly norm: string
  readonly latin: boolean
}

interface WakePhrase {
  readonly text: string
  readonly tokens: readonly PhraseToken[]
}

function toPhrase(phrase: string): WakePhrase | undefined {
  const tokens = tokenize(phrase).map((token) => ({ norm: token.norm, latin: token.latin }))
  if (tokens.length === 0) return undefined
  return { text: phrase.trim(), tokens }
}

function resolveName(config?: { name?: string }): string {
  const name = (config?.name ?? DEFAULT_ATTENTION_NAME).trim()
  return name === "" ? DEFAULT_ATTENTION_NAME : name
}

function wakePhrasesFor(name: string, extraWakeWords: readonly string[] = []): WakePhrase[] {
  const phrases: WakePhrase[] = []
  const seen = new Set<string>()
  const push = (text: string) => {
    const phrase = toPhrase(text)
    if (!phrase) return
    const key = phrase.tokens.map((token) => token.norm).join(" ")
    if (seen.has(key)) return
    seen.add(key)
    phrases.push(phrase)
  }
  push(name)
  for (const word of extraWakeWords) push(word)
  if (name.toLowerCase() === DEFAULT_ATTENTION_NAME.toLowerCase()) {
    for (const alias of PANDA_WAKE_ALIASES) push(alias)
  }
  return phrases
}

function tokenMatches(spoken: WordToken | PhraseToken, expected: PhraseToken, fuzzy: boolean): boolean {
  if (spoken.norm === expected.norm) return true
  if (!fuzzy) return false
  if (!spoken.latin || !expected.latin) return false
  if (spoken.norm.length < 4 || expected.norm.length < 4) return false
  // Same first letter keeps ambient lookalikes ("banda") from waking Panda while letting "pando"/"pandaa" through.
  if (spoken.norm[0] !== expected.norm[0]) return false
  if (Math.abs(spoken.norm.length - expected.norm.length) > 1) return false
  return editDistance(spoken.norm, expected.norm) <= 1
}

export interface WakeConfig {
  readonly name?: string
  readonly wakeWords?: readonly string[]
  readonly fuzzyWake?: boolean
}

export interface WakeMatch {
  readonly wakeWord: string
  readonly command: string
}

/**
 * Matches a wake word only at the beginning of an utterance (optionally after a short greeting
 * such as "hey"/"ok"/"okay"), so ambient sentences that merely mention the name are ignored.
 */
export function parseWakePhrase(text: string, config?: WakeConfig): WakeMatch | null {
  const name = resolveName(config)
  const phrases = wakePhrasesFor(name, config?.wakeWords ?? [])
  const tokens = tokenize(text)
  if (tokens.length === 0) return null
  const fuzzy = config?.fuzzyWake ?? true
  let index = 0
  let greetings = 0
  while (index < tokens.length && greetings < 2 && GREETINGS.has(tokens[index].norm)) {
    index++
    greetings++
  }
  if (index >= tokens.length) return null
  for (const phrase of phrases) {
    const expected = phrase.tokens
    if (index + expected.length > tokens.length) continue
    let ok = true
    for (let j = 0; j < expected.length; j++) {
      if (!tokenMatches(tokens[index + j], expected[j], fuzzy)) {
        ok = false
        break
      }
    }
    if (!ok) continue
    const last = tokens[index + expected.length - 1]
    const command = text
      .slice(last.end)
      .replace(/^[\s,.:;!?\-–—]+/u, "")
      .trim()
    return { wakeWord: phrase.text, command }
  }
  return null
}

export function defaultStopPhrases(name = DEFAULT_ATTENTION_NAME): string[] {
  const lower = name.trim().toLowerCase() || DEFAULT_ATTENTION_NAME.toLowerCase()
  return [
    "stop",
    "stop it",
    "stop that",
    "cancel",
    "never mind",
    "nevermind",
    "abort",
    "quiet",
    "be quiet",
    "shut up",
    "that's enough",
    "enough",
    "ruko",
    "bas",
    "chup",
    "band karo",
    `stop ${lower}`,
    `cancel ${lower}`,
    `shut up ${lower}`,
  ]
}

export interface StopConfig {
  readonly name?: string
  readonly wakeWords?: readonly string[]
  readonly stopPhrases?: readonly string[]
  readonly fuzzyWake?: boolean
}

/**
 * Returns the matching stop phrase when the whole utterance is a stop/cancel phrase
 * (optionally preceded by a greeting/wake name and followed by "please"/"now").
 * Commands such as "stop the timer" are NOT stop phrases.
 */
export function findStopPhrase(text: string, config?: StopConfig): string | undefined {
  const name = resolveName(config)
  const phrases = config?.stopPhrases ?? defaultStopPhrases(name)
  const stopSet = new Map<string, string>()
  for (const phrase of phrases) {
    const normalized = normalizeSpeech(phrase)
    if (normalized && !stopSet.has(normalized)) stopSet.set(normalized, phrase)
  }
  if (stopSet.size === 0) return undefined
  let words = normalizeSpeech(text).split(" ").filter(Boolean)
  if (words.length === 0) return undefined

  let index = 0
  while (index < words.length && index < 2 && GREETINGS.has(words[index])) index++
  words = words.slice(index)
  if (words.length === 0) return undefined

  // Strip a leading wake phrase so "Panda, stop" and "pando stop" still stop.
  const fuzzy = config?.fuzzyWake ?? true
  for (const phrase of wakePhrasesFor(name, config?.wakeWords ?? [])) {
    const expected = phrase.tokens
    if (expected.length === 0 || expected.length >= words.length) continue
    let ok = true
    for (let j = 0; j < expected.length; j++) {
      const word = words[j]
      const spoken: PhraseToken = { norm: word, latin: isLatinText(word) }
      if (!tokenMatches(spoken, expected[j], fuzzy)) {
        ok = false
        break
      }
    }
    if (ok) {
      words = words.slice(expected.length)
      break
    }
  }
  while (words.length > 1 && STOP_FILLERS.has(words[words.length - 1])) words = words.slice(0, -1)
  return stopSet.get(words.join(" "))
}

function buildConfig(input?: AttentionConfigInput): AttentionConfig {
  const name = resolveName(input)
  return {
    name,
    wakeWords: (input?.wakeWords ?? []).map((word) => word.trim()).filter(Boolean),
    stopPhrases:
      input?.stopPhrases !== undefined
        ? input.stopPhrases.map((phrase) => phrase.trim()).filter(Boolean)
        : defaultStopPhrases(name),
    attentionTimeoutMs: input?.attentionTimeoutMs ?? DEFAULT_ATTENTION_TIMEOUT_MS,
    followUpTimeoutMs: input?.followUpTimeoutMs ?? DEFAULT_FOLLOW_UP_TIMEOUT_MS,
    wakeWordEnabled: input?.wakeWordEnabled ?? true,
    pushToTalkEnabled: input?.pushToTalkEnabled ?? true,
    manualToggleEnabled: input?.manualToggleEnabled ?? true,
    fuzzyWake: input?.fuzzyWake ?? true,
  }
}

export class AttentionStateMachine {
  private input: AttentionConfigInput
  private config: AttentionConfig
  private enabled: boolean
  private state: AttentionState
  private nowFn: () => number
  private attentionUntil: number | undefined
  private attentionMode: ActivationMode | undefined
  private followUpUntil: number | undefined
  private captureBuffer: string[] = []

  constructor(options?: AttentionOptions) {
    this.input = { ...(options?.config ?? {}) }
    this.config = buildConfig(this.input)
    this.enabled = options?.enabled ?? false
    this.state = this.enabled ? "idle" : "off"
    this.nowFn = options?.now ?? (() => Date.now())
  }

  /** Current resolved configuration (read-only copy). */
  getConfig(): AttentionConfig {
    return this.config
  }

  /** All wake phrases including the configured name, aliases and default Panda localisations. */
  wakeWords(): string[] {
    return wakePhrasesFor(this.config.name, this.config.wakeWords).map((phrase) => phrase.text)
  }

  /**
   * Update configuration in place; disabling is done through enable/disable, not config.
   * Stop phrases follow the name unless custom `stopPhrases` were supplied.
   */
  configure(patch: AttentionConfigInput): AttentionConfig {
    this.input = { ...this.input, ...patch }
    this.config = buildConfig(this.input)
    return this.config
  }

  private resolveNow(now?: number): number {
    return now ?? this.nowFn()
  }

  /** Lazily applies attention/follow-up deadlines. */
  private sync(now: number): AttentionUpdate | null {
    if (this.state === "listening" && this.attentionUntil !== undefined && now >= this.attentionUntil) {
      this.state = "idle"
      this.attentionUntil = undefined
      this.attentionMode = undefined
      return { state: "idle", event: "timeout", reason: "attention_timeout" }
    }
    if (this.state === "idle" && this.followUpUntil !== undefined && now >= this.followUpUntil) {
      this.followUpUntil = undefined
      return { state: "idle", event: "followup.timeout", reason: "followup_timeout" }
    }
    return null
  }

  /** Advances deadlines; returns the timeout transition if one occurred. */
  tick(now?: number): AttentionUpdate | null {
    return this.sync(this.resolveNow(now))
  }

  snapshot(now?: number): AttentionSnapshot {
    const t = this.resolveNow(now)
    this.sync(t)
    const config = this.config
    return {
      state: this.state,
      enabled: this.enabled,
      name: config.name,
      wakeWords: this.wakeWords(),
      stopPhrases: [...config.stopPhrases],
      ...(this.attentionMode ? { attentionMode: this.attentionMode } : {}),
      attentionRemainingMs:
        this.state === "listening" && this.attentionUntil !== undefined ? Math.max(0, this.attentionUntil - t) : 0,
      followUpRemainingMs: this.followUpUntil !== undefined ? Math.max(0, this.followUpUntil - t) : 0,
      listening: this.state === "listening",
      capturing: this.state === "capturing",
      processing: this.state === "processing",
      config,
    }
  }

  enable(now?: number): AttentionUpdate {
    const t = this.resolveNow(now)
    if (this.enabled) {
      this.sync(t)
      return { state: this.state, event: "idle", reason: "already_enabled" }
    }
    this.enabled = true
    this.state = "idle"
    this.clearDeadlines()
    return { state: "idle", event: "idle", reason: "enabled" }
  }

  disable(now?: number): AttentionUpdate {
    this.resolveNow(now)
    this.enabled = false
    this.state = "off"
    this.clearDeadlines()
    return { state: "off", event: "off", reason: "disabled" }
  }

  toggleEnabled(now?: number): AttentionUpdate {
    return this.enabled ? this.disable(now) : this.enable(now)
  }

  /** Manual/hotkey activation: first press (even from off) opens listening, next press closes it. */
  manualToggle(now?: number): AttentionUpdate {
    const t = this.resolveNow(now)
    this.sync(t)
    if (!this.config.manualToggleEnabled) {
      return { state: this.state, event: "ignored", reason: "manual_toggle_disabled" }
    }
    if (this.state === "off") {
      this.enabled = true
      this.openListening(t, "manual")
      return { state: "listening", event: "listening", mode: "manual", reason: "enabled" }
    }
    if (this.state === "listening") {
      this.state = "idle"
      this.attentionUntil = undefined
      this.attentionMode = undefined
      return { state: "idle", event: "attention.closed", reason: "manual_toggle" }
    }
    if (this.state === "capturing") {
      this.captureBuffer = []
      this.state = "idle"
      return { state: "idle", event: "capture.end", reason: "manual_toggle" }
    }
    if (this.state === "processing") {
      this.state = "idle"
      this.followUpUntil = undefined
      return { state: "idle", event: "stop", reason: "manual_toggle" }
    }
    this.openListening(t, "manual")
    return { state: "listening", event: "listening", mode: "manual" }
  }

  /** Alias for manualToggle, for global hotkey bindings. */
  hotkey(now?: number): AttentionUpdate {
    return this.manualToggle(now)
  }

  private openListening(now: number, mode: ActivationMode) {
    this.state = "listening"
    this.attentionMode = mode
    this.attentionUntil = now + this.config.attentionTimeoutMs
    this.followUpUntil = undefined
  }

  private clearDeadlines() {
    this.attentionUntil = undefined
    this.attentionMode = undefined
    this.followUpUntil = undefined
    this.captureBuffer = []
  }

  private stopUpdate(reason: string, text?: string, stopPhrase?: string): AttentionUpdate {
    this.state = this.enabled ? "idle" : "off"
    this.clearDeadlines()
    return {
      state: this.state,
      event: "stop",
      reason,
      ...(text !== undefined ? { text } : {}),
      ...(stopPhrase !== undefined ? { stopPhrase } : {}),
    }
  }

  /** Explicit stop (user pressed stop / stop phrase observed). */
  stop(now?: number, reason = "manual"): AttentionUpdate {
    this.resolveNow(now)
    return this.stopUpdate(reason)
  }

  /**
   * Feed a (final) transcript. Interprets it according to the current attention state and returns
   * exactly one transition. Ambient speech while off/idle is ignored without side effects.
   */
  handleSpeech(text: string, now?: number): AttentionUpdate {
    const t = this.resolveNow(now)
    this.sync(t)
    const trimmed = text.trim()
    if (this.state === "off") {
      return { state: "off", event: "ignored", reason: "off", text: trimmed }
    }
    if (trimmed === "") {
      return { state: this.state, event: "ignored", reason: "empty", text: trimmed }
    }
    const wake = this.config.wakeWordEnabled
      ? parseWakePhrase(trimmed, {
          name: this.config.name,
          wakeWords: this.config.wakeWords,
          fuzzyWake: this.config.fuzzyWake,
        })
      : null
    const stopConfig: StopConfig = {
      name: this.config.name,
      wakeWords: this.config.wakeWords,
      stopPhrases: this.config.stopPhrases,
      fuzzyWake: this.config.fuzzyWake,
    }

    if (this.state === "processing") {
      const stop = findStopPhrase(trimmed, stopConfig)
      if (stop) return this.stopUpdate("stop_phrase", trimmed, stop)
      return { state: "processing", event: "ignored", reason: "busy", text: trimmed }
    }

    if (this.state === "capturing") {
      const stop = findStopPhrase(trimmed, stopConfig)
      if (stop) return this.stopUpdate("stop_phrase", trimmed, stop)
      this.captureBuffer.push(trimmed)
      return { state: "capturing", event: "captured", mode: "ptt", text: trimmed }
    }

    if (this.state === "listening") {
      const stop = findStopPhrase(trimmed, stopConfig)
      if (stop) return this.stopUpdate("stop_phrase", trimmed, stop)
      if (wake && wake.command === "") {
        // Repeat of the wake word: refresh the window, stay listening.
        this.attentionUntil = t + this.config.attentionTimeoutMs
        return { state: "listening", event: "wake", mode: "wake", wakeWord: wake.wakeWord }
      }
      if (wake) {
        const stop = findStopPhrase(wake.command, stopConfig)
        if (stop) return this.stopUpdate("stop_phrase", trimmed, stop)
      }
      const command = wake ? wake.command : trimmed
      const mode = wake ? "wake" : (this.attentionMode ?? "wake")
      if (command === "") {
        return { state: "listening", event: "ignored", reason: "empty", text: trimmed }
      }
      this.state = "processing"
      this.attentionUntil = undefined
      this.attentionMode = undefined
      this.followUpUntil = undefined
      return {
        state: "processing",
        event: "command",
        command,
        mode,
        ...(wake ? { wakeWord: wake.wakeWord } : {}),
      }
    }

    // state === "idle"
    if (wake) {
      if (wake.command === "") {
        this.openListening(t, "wake")
        return { state: "listening", event: "wake", mode: "wake", wakeWord: wake.wakeWord }
      }
      const stop = findStopPhrase(wake.command, stopConfig)
      if (stop) return this.stopUpdate("stop_phrase", trimmed, stop)
      this.state = "processing"
      this.attentionUntil = undefined
      this.attentionMode = undefined
      this.followUpUntil = undefined
      return { state: "processing", event: "command", command: wake.command, mode: "wake", wakeWord: wake.wakeWord }
    }
    if (this.followUpUntil !== undefined && t < this.followUpUntil) {
      const stop = findStopPhrase(trimmed, stopConfig)
      if (stop) return this.stopUpdate("stop_phrase", trimmed, stop)
      this.state = "processing"
      this.followUpUntil = undefined
      return { state: "processing", event: "followup", command: trimmed, mode: "followup" }
    }
    return {
      state: "idle",
      event: "ignored",
      reason: this.config.wakeWordEnabled ? "no_wake_word" : "wake_disabled",
      text: trimmed,
    }
  }

  /** Push-to-talk pressed: capture speech until release even while idle. */
  pressPushToTalk(now?: number): AttentionUpdate {
    const t = this.resolveNow(now)
    this.sync(t)
    if (this.state === "off") return { state: "off", event: "ignored", reason: "off" }
    if (!this.config.pushToTalkEnabled) {
      return { state: this.state, event: "ignored", reason: "push_to_talk_disabled" }
    }
    if (this.state === "processing") return { state: "processing", event: "ignored", reason: "busy" }
    if (this.state === "capturing") return { state: "capturing", event: "capture.start", mode: "ptt", reason: "already_capturing" }
    this.state = "capturing"
    this.captureBuffer = []
    this.attentionUntil = undefined
    this.attentionMode = undefined
    this.followUpUntil = undefined
    return { state: "capturing", event: "capture.start", mode: "ptt" }
  }

  /** Push-to-talk released: anything captured becomes the command (or a stop). */
  releasePushToTalk(now?: number, text?: string): AttentionUpdate {
    const t = this.resolveNow(now)
    this.sync(t)
    if (this.state === "off") return { state: "off", event: "ignored", reason: "off" }
    if (this.state !== "capturing") return { state: this.state, event: "ignored", reason: "not_capturing" }
    const trimmed = (text ?? "").trim()
    if (trimmed !== "") this.captureBuffer.push(trimmed)
    const command = this.captureBuffer.join(" ").trim()
    this.captureBuffer = []
    if (command === "") {
      this.state = "idle"
      return { state: "idle", event: "capture.end", mode: "ptt", reason: "empty" }
    }
    const stop = findStopPhrase(command, {
      name: this.config.name,
      wakeWords: this.config.wakeWords,
      stopPhrases: this.config.stopPhrases,
      fuzzyWake: this.config.fuzzyWake,
    })
    if (stop) return this.stopUpdate("stop_phrase", command, stop)
    this.state = "processing"
    return { state: "processing", event: "command", command, mode: "ptt" }
  }

  /** Convenience for one-shot push-to-talk (press, speak, release). */
  pushToTalk(text: string, now?: number): AttentionUpdate {
    const pressed = this.pressPushToTalk(now)
    if (pressed.state !== "capturing") return pressed
    return this.releasePushToTalk(now, text)
  }

  /**
   * Marks command processing finished. Optionally opens a follow-up window (e.g. Panda asked a
   * question) in which the next utterance is accepted without a wake word.
   */
  finishCommand(options?: { readonly now?: number; readonly followUpMs?: number } | number): AttentionSnapshot {
    const t = typeof options === "number" ? options : (options?.now ?? this.nowFn())
    const followUpMs = typeof options === "number" ? 0 : (options?.followUpMs ?? 0)
    this.sync(t)
    if (this.state !== "processing") return this.snapshot(t)
    this.state = "idle"
    this.followUpUntil = followUpMs > 0 && Number.isFinite(followUpMs) ? t + followUpMs : undefined
    return this.snapshot(t)
  }

  /** Opens a follow-up window while idle (for example after Panda asks a clarifying question). */
  expectFollowUp(ms?: number, now?: number): AttentionSnapshot {
    const t = now ?? this.nowFn()
    this.sync(t)
    if (this.state === "off" || this.state === "processing" || this.state === "capturing") return this.snapshot(t)
    if (this.state === "listening") {
      this.state = "idle"
      this.attentionUntil = undefined
      this.attentionMode = undefined
    }
    const window = ms ?? this.config.followUpTimeoutMs
    this.followUpUntil = window > 0 ? t + window : undefined
    return this.snapshot(t)
  }
}
