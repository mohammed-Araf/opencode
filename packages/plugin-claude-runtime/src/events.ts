// Claude Code hook event catalog and its mapping onto OpenCode plugin hooks / event-stream names.
// Pure data + pure functions: no filesystem, process or plugin-runtime access.

export const CLAUDE_HOOK_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "UserPromptSubmit",
  "Notification",
  "Stop",
  "SubagentStop",
  "SubagentStart",
  "PreCompact",
  "SessionStart",
  "SessionEnd",
  "Status",
] as const

export type ClaudeHookEvent = (typeof CLAUDE_HOOK_EVENTS)[number]

const EVENT_ALIASES: Readonly<Record<string, ClaudeHookEvent>> = {
  pretooluse: "PreToolUse",
  pre_tool_use: "PreToolUse",
  posttooluse: "PostToolUse",
  post_tool_use: "PostToolUse",
  posttoolusefailure: "PostToolUseFailure",
  post_tool_use_failure: "PostToolUseFailure",
  permissionrequest: "PermissionRequest",
  permission_request: "PermissionRequest",
  userpromptsubmit: "UserPromptSubmit",
  user_prompt_submit: "UserPromptSubmit",
  notification: "Notification",
  stop: "Stop",
  subagentstop: "SubagentStop",
  subagent_stop: "SubagentStop",
  subagentstart: "SubagentStart",
  subagent_start: "SubagentStart",
  precompact: "PreCompact",
  pre_compact: "PreCompact",
  sessionstart: "SessionStart",
  session_start: "SessionStart",
  sessionend: "SessionEnd",
  session_end: "SessionEnd",
  status: "Status",
  statusline: "Status",
  status_line: "Status",
}

/** Normalizes a hook event name from hooks.json / settings (case and separator tolerant). */
export function normalizeClaudeHookEvent(name: string): ClaudeHookEvent | undefined {
  return EVENT_ALIASES[name.trim().toLowerCase().replace(/[\s-]+/g, "_")]
}

export function isClaudeHookEvent(name: unknown): name is ClaudeHookEvent {
  return typeof name === "string" && normalizeClaudeHookEvent(name) !== undefined
}

export interface OpenCodeHookTarget {
  /** OpenCode plugin hook names: `ctx.tool.hook("execute.before")`, `ctx.session.hook("prompt")`, ... */
  readonly opencodeHooks: readonly string[]
  /** OpenCode event-stream names for `ctx.event.subscribe({ types })`. */
  readonly opencodeEvents: readonly string[]
  /** Function-hook mod engine event names (`on("session.start", ...)`) that carry this Claude event. */
  readonly functionHookEvents: readonly string[]
  /** Short explanation of how the event is carried in OpenCode. */
  readonly summary: string
}

/**
 * Claude Code hook events mapped onto OpenCode. Plugin hook names are shown as `<domain>.<hook>`; event
 * names are the OpenCode event-stream types.
 */
export const CLAUDE_EVENT_MAP: Readonly<Record<ClaudeHookEvent, OpenCodeHookTarget>> = {
  PreToolUse: {
    opencodeHooks: ["tool.execute.before"],
    opencodeEvents: [],
    functionHookEvents: ["tool.call"],
    summary: "Before a tool executes; may allow, ask, deny or rewrite the tool input.",
  },
  PostToolUse: {
    opencodeHooks: ["tool.execute.after"],
    opencodeEvents: ["session.tool.success"],
    functionHookEvents: [],
    summary: "After a tool completed successfully; may add context or replace output.",
  },
  PostToolUseFailure: {
    opencodeHooks: ["tool.execute.after"],
    opencodeEvents: ["session.tool.failed"],
    functionHookEvents: [],
    summary: "After a tool failed; may add context or surface a hook message.",
  },
  PermissionRequest: {
    opencodeHooks: ["permission.evaluate"],
    opencodeEvents: ["permission.asked"],
    functionHookEvents: [],
    summary: "When a permission decision is needed; may allow, deny or ask.",
  },
  UserPromptSubmit: {
    opencodeHooks: ["session.prompt"],
    opencodeEvents: ["session.inbox.delivered"],
    functionHookEvents: ["prompt.submit", "prompt.compose"],
    summary: "When the user submits a prompt; may add context or block the prompt once.",
  },
  Notification: {
    opencodeHooks: [],
    opencodeEvents: ["permission.asked", "session.idle"],
    functionHookEvents: [],
    summary: "Observation-only notification; carried by matching OpenCode events.",
  },
  Stop: {
    opencodeHooks: ["session.experimental.idle"],
    opencodeEvents: ["session.execution.succeeded", "session.idle"],
    functionHookEvents: ["turn.complete"],
    summary: "When the main agent finishes a turn; hook may block the stop with a reason.",
  },
  SubagentStop: {
    opencodeHooks: ["session.experimental.idle"],
    opencodeEvents: ["session.execution.succeeded", "session.execution.failed"],
    functionHookEvents: ["turn.complete"],
    summary: "When a subagent finishes; matched by child session.",
  },
  SubagentStart: {
    opencodeHooks: [],
    opencodeEvents: ["session.created", "session.execution.started"],
    functionHookEvents: ["agent.spawn"],
    summary: "When a subagent starts (session.created with parentID).",
  },
  PreCompact: {
    opencodeHooks: [],
    opencodeEvents: ["session.compaction.started"],
    functionHookEvents: ["session.compact"],
    summary: "Before context compaction starts.",
  },
  SessionStart: {
    opencodeHooks: ["session.context"],
    opencodeEvents: ["session.created", "session.execution.started"],
    functionHookEvents: ["session.start", "classic.SessionStart"],
    summary: "When a session starts or resumes; model context can be injected.",
  },
  SessionEnd: {
    opencodeHooks: [],
    opencodeEvents: ["session.deleted", "session.execution.interrupted"],
    functionHookEvents: ["session.end"],
    summary: "When a session ends, is cleared or interrupted.",
  },
  Status: {
    opencodeHooks: [],
    opencodeEvents: [],
    functionHookEvents: ["ui.render"],
    summary: "Status line payload; rendered from normalized Panda usage instead of an OpenCode hook.",
  },
}

/** OpenCode plugin hook name -> Claude hook event. `tool.execute.after` is handled with result status. */
export const OPENCODE_HOOK_TO_CLAUDE: Readonly<Record<string, ClaudeHookEvent>> = {
  "tool.execute.before": "PreToolUse",
  "tool.execute.after": "PostToolUse",
  "permission.evaluate": "PermissionRequest",
  "session.prompt": "UserPromptSubmit",
  "session.context": "SessionStart",
  "session.experimental.idle": "Stop",
  "experimental.idle": "Stop",
}

/** OpenCode event-stream type -> Claude hook event. */
export const OPENCODE_EVENT_TO_CLAUDE: Readonly<Record<string, ClaudeHookEvent>> = {
  "session.created": "SessionStart",
  "session.execution.started": "SessionStart",
  "session.inbox.delivered": "UserPromptSubmit",
  "session.tool.called": "PreToolUse",
  "session.tool.success": "PostToolUse",
  "session.tool.failed": "PostToolUseFailure",
  "permission.asked": "PermissionRequest",
  "session.compaction.started": "PreCompact",
  "session.execution.succeeded": "Stop",
  "session.execution.failed": "Stop",
  "session.idle": "Stop",
  "session.execution.interrupted": "SessionEnd",
  "session.deleted": "SessionEnd",
}

/** Function-hook engine event name -> Claude hook event. `tool.call` is the before/after wrapper around a tool. */
export const FUNCTION_HOOK_EVENT_TO_CLAUDE: Readonly<Record<string, ClaudeHookEvent>> = {
  "session.start": "SessionStart",
  "classic.SessionStart": "SessionStart",
  "session.end": "SessionEnd",
  "session.compact": "PreCompact",
  "prompt.submit": "UserPromptSubmit",
  "prompt.compose": "UserPromptSubmit",
  "tool.call": "PreToolUse",
  "turn.complete": "Stop",
  "agent.spawn": "SubagentStart",
  "ui.render": "Status",
}

export function claudeEventTarget(event: ClaudeHookEvent): OpenCodeHookTarget {
  return CLAUDE_EVENT_MAP[event]
}

/** Returns the Claude event for an OpenCode event type, plus PostToolUseFailure when the hook result failed. */
export function claudeEventForOpenCodeEvent(
  type: string,
  options: { readonly failed?: boolean } = {},
): ClaudeHookEvent | undefined {
  if (type === "tool.execute.after") return options.failed ? "PostToolUseFailure" : "PostToolUse"
  return OPENCODE_HOOK_TO_CLAUDE[type] ?? OPENCODE_EVENT_TO_CLAUDE[type]
}

export function openCodeHooksForClaudeEvent(event: ClaudeHookEvent): readonly string[] {
  return CLAUDE_EVENT_MAP[event].opencodeHooks
}

export function openCodeEventsForClaudeEvent(event: ClaudeHookEvent): readonly string[] {
  return CLAUDE_EVENT_MAP[event].opencodeEvents
}

export function claudeEventsForFunctionHookEvent(event: string): readonly ClaudeHookEvent[] {
  const direct = FUNCTION_HOOK_EVENT_TO_CLAUDE[event]
  if (direct) return [direct]
  const events = Object.entries(CLAUDE_EVENT_MAP).flatMap(([claude, target]) =>
    target.functionHookEvents.includes(event) ? [claude as ClaudeHookEvent] : [],
  )
  return events
}

// ---------------------------------------------------------------------------
// Hook input payloads

export interface ClaudeHookContext {
  readonly sessionID?: string
  readonly transcriptPath?: string
  readonly cwd?: string
  readonly permissionMode?: string
}

export interface ClaudeHookInput extends Record<string, unknown> {
  readonly hook_event_name: ClaudeHookEvent
  readonly session_id: string
  readonly transcript_path: string
  readonly cwd: string
  readonly permission_mode: string
}

/** Builds the JSON payload Claude Code writes to a hook command's stdin. */
export function buildClaudeHookInput(
  event: ClaudeHookEvent,
  fields: Record<string, unknown> = {},
  context: ClaudeHookContext = {},
): ClaudeHookInput {
  const fieldString = (key: string): string | undefined => {
    const value = fields[key]
    return typeof value === "string" ? value : undefined
  }
  return {
    ...fields,
    hook_event_name: event,
    session_id: context.sessionID ?? fieldString("session_id") ?? "",
    transcript_path: context.transcriptPath ?? fieldString("transcript_path") ?? "",
    cwd: context.cwd ?? fieldString("cwd") ?? "",
    permission_mode: context.permissionMode ?? fieldString("permission_mode") ?? "default",
  }
}

export interface OpenCodeEventLike {
  readonly type: string
  readonly data?: Readonly<Record<string, unknown>>
  readonly created?: number
}

export interface MappedClaudeEvent {
  readonly hookEventName: ClaudeHookEvent
  readonly input: ClaudeHookInput
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

/**
 * Translates an OpenCode event-stream event into the Claude hook payload an adapter should hand to
 * `ClaudeRuntimeHost.handleClaudeEvent`. Returns undefined for events with no Claude hook equivalent.
 */
export function mapOpenCodeEventToClaude(
  event: OpenCodeEventLike,
  context: ClaudeHookContext = {},
): MappedClaudeEvent | undefined {
  const data = event.data ?? {}
  const sessionID = text(data.sessionID, context.sessionID)
  const base: ClaudeHookContext = {
    ...(sessionID !== "" ? { sessionID } : {}),
    ...(context.cwd !== undefined ? { cwd: context.cwd } : {}),
    ...(context.transcriptPath !== undefined ? { transcriptPath: context.transcriptPath } : {}),
    ...(context.permissionMode !== undefined ? { permissionMode: context.permissionMode } : {}),
  }
  const mapped = (hookEventName: ClaudeHookEvent, fields: Record<string, unknown>, ctx = base): MappedClaudeEvent => ({
    hookEventName,
    input: buildClaudeHookInput(hookEventName, fields, ctx),
  })

  switch (event.type) {
    case "session.created": {
      const parentID = text(data.parentID)
      if (parentID !== "") {
        return mapped(
          "SubagentStart",
          {
            agent_id: sessionID,
            agent_type: text(data.agent),
            model: text(record(data.model)?.id),
          },
          { ...base, sessionID: parentID },
        )
      }
      return mapped("SessionStart", {
        source: "startup",
        model: text(record(data.model)?.id),
      })
    }
    case "session.execution.started":
      return mapped("SessionStart", { source: "startup", model: text(record(data.model)?.id) })
    case "session.inbox.delivered":
      return mapped("UserPromptSubmit", { prompt: text(data.prompt ?? data.text) })
    case "session.tool.called":
      return mapped("PreToolUse", {
        tool_name: text(data.name ?? data.tool),
        tool_input: record(data.input) ?? {},
        tool_use_id: text(data.id),
      })
    case "session.tool.success":
      return mapped("PostToolUse", {
        tool_name: text(data.name ?? data.tool),
        tool_input: record(data.input) ?? {},
        tool_use_id: text(data.id),
        tool_response: { content: data.content ?? [], metadata: data.metadata ?? {} },
      })
    case "session.tool.failed":
      return mapped("PostToolUseFailure", {
        tool_name: text(data.name ?? data.tool),
        tool_input: record(data.input) ?? {},
        tool_use_id: text(data.id),
        error: text(data.error, "tool failed"),
        is_interrupt: data.isInterrupt === true,
      })
    case "permission.asked":
      return mapped("PermissionRequest", {
        tool_name: text(data.action),
        tool_input: { resources: data.resources ?? [], metadata: data.metadata ?? {} },
        permission_suggestions: data.save ?? [],
      })
    case "session.compaction.started":
      return mapped("PreCompact", {
        trigger: data.reason === "auto" ? "auto" : "manual",
        custom_instructions: text(data.customInstructions),
      })
    case "session.execution.succeeded":
      return mapped("Stop", {
        stop_hook_active: data.stopHookActive === true,
        last_assistant_message: text(data.lastAssistantMessage),
      })
    case "session.execution.failed":
      return mapped("Stop", {
        stop_hook_active: data.stopHookActive === true,
        error: data.error,
      })
    case "session.idle":
      return mapped("Stop", { stop_hook_active: data.stopHookActive === true })
    case "session.execution.interrupted":
      return mapped("SessionEnd", { reason: text(data.reason, "other") })
    case "session.deleted":
      return mapped("SessionEnd", { reason: "other" })
    default:
      return undefined
  }
}

// ---------------------------------------------------------------------------
// Hook command outputs

export interface NormalizedClaudeHookOutput {
  readonly hookEventName: string
  readonly exitCode: number
  /** Whether Claude should keep going after the hooks finish (top-level `continue`, not blocking). */
  readonly continue: boolean
  /** Exit code 2, top-level `decision: "block"`, or PreToolUse `permissionDecision: "deny"`. */
  readonly blocked: boolean
  readonly suppressOutput: boolean
  readonly stopReason?: string
  readonly systemMessage?: string
  readonly decision?: string
  readonly reason?: string
  readonly permissionDecision?: "allow" | "deny" | "ask"
  readonly permissionDecisionReason?: string
  readonly updatedInput?: unknown
  readonly additionalContext?: string
  readonly updatedOutput?: unknown
  /** Non-JSON stdout, which Claude Code shows in the transcript. */
  readonly stdoutText?: string
  readonly stderrText?: string
  readonly error?: string
  readonly raw?: unknown
}

export interface ParseHookOutputOptions {
  readonly exitCode?: number
  readonly stderr?: string
}

/**
 * Normalizes what a classic command hook wrote. Exit 0 parses JSON on stdout (or keeps plain text);
 * exit 2 is a blocking error whose stderr is the reason; any other exit is a non-blocking error.
 */
export function parseClaudeHookOutput(
  event: ClaudeHookEvent | string,
  stdout: string,
  options: ParseHookOutputOptions = {},
): NormalizedClaudeHookOutput {
  const exitCode = options.exitCode ?? 0
  const stderrText = options.stderr?.trim() ? options.stderr.trimEnd() : undefined
  const trimmed = stdout.trim()
  const base = {
    hookEventName: event,
    exitCode,
    continue: true,
    blocked: false,
    suppressOutput: false,
  }

  if (exitCode === 2) {
    return {
      ...base,
      continue: false,
      blocked: true,
      reason: stderrText ?? "blocked by hook",
      ...(trimmed !== "" ? { stdoutText: trimmed } : {}),
      ...(stderrText !== undefined ? { stderrText } : {}),
    }
  }
  if (exitCode !== 0) {
    return {
      ...base,
      error: `hook command exited with code ${exitCode}`,
      ...(trimmed !== "" ? { stdoutText: trimmed } : {}),
      ...(stderrText !== undefined ? { stderrText } : {}),
    }
  }
  if (trimmed === "") {
    return { ...base, ...(stderrText !== undefined ? { stderrText } : {}) }
  }
  if (!trimmed.startsWith("{")) {
    // Status line commands and plain-text hooks write non-JSON output on purpose.
    return { ...base, stdoutText: trimmed, ...(stderrText !== undefined ? { stderrText } : {}) }
  }

  let raw: unknown
  try {
    raw = JSON.parse(trimmed)
  } catch {
    return {
      ...base,
      stdoutText: trimmed,
      error: "hook output is not valid JSON",
      ...(stderrText !== undefined ? { stderrText } : {}),
    }
  }
  const parsed = record(raw)
  if (!parsed) return { ...base, stdoutText: trimmed, raw }
  const specific = record(parsed.hookSpecificOutput) ?? {}
  const permission =
    specific.permissionDecision === "allow" ||
    specific.permissionDecision === "deny" ||
    specific.permissionDecision === "ask"
      ? specific.permissionDecision
      : undefined
  const decision = typeof parsed.decision === "string" ? parsed.decision : undefined
  const reason =
    typeof specific.permissionDecisionReason === "string"
      ? specific.permissionDecisionReason
      : typeof parsed.reason === "string"
        ? parsed.reason
        : undefined
  const updatedOutput =
    specific.updatedMCPToolOutput !== undefined
      ? specific.updatedMCPToolOutput
      : specific.updatedOutput !== undefined
        ? specific.updatedOutput
        : undefined
  return {
    ...base,
    continue: parsed.continue === false ? false : true,
    blocked: decision === "block" || permission === "deny",
    suppressOutput: parsed.suppressOutput === true,
    ...(typeof parsed.stopReason === "string" ? { stopReason: parsed.stopReason } : {}),
    ...(typeof parsed.systemMessage === "string" ? { systemMessage: parsed.systemMessage } : {}),
    ...(decision !== undefined ? { decision } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(permission !== undefined ? { permissionDecision: permission } : {}),
    ...(typeof specific.permissionDecisionReason === "string"
      ? { permissionDecisionReason: specific.permissionDecisionReason }
      : {}),
    ...(specific.updatedInput !== undefined ? { updatedInput: specific.updatedInput } : {}),
    ...(typeof specific.additionalContext === "string" ? { additionalContext: specific.additionalContext } : {}),
    ...(updatedOutput !== undefined ? { updatedOutput } : {}),
    ...(stderrText !== undefined ? { stderrText } : {}),
    raw,
  }
}

export interface OpenCodeHookOutcome {
  readonly effect: "allow" | "deny" | "ask" | "block" | "continue"
  readonly continue: boolean
  readonly reason?: string
  readonly updatedInput?: unknown
  readonly updatedOutput?: unknown
  readonly additionalContext?: string
  readonly systemMessage?: string
  readonly stopReason?: string
  readonly error?: string
}

/** Converts a normalized Claude hook command output into the action an OpenCode hook bridge applies. */
export function hookOutputToOpenCodeOutcome(
  event: ClaudeHookEvent | string,
  output: NormalizedClaudeHookOutput,
): OpenCodeHookOutcome {
  const common = {
    continue: output.continue,
    ...(output.reason !== undefined ? { reason: output.reason } : {}),
    ...(output.additionalContext !== undefined ? { additionalContext: output.additionalContext } : {}),
    ...(output.systemMessage !== undefined ? { systemMessage: output.systemMessage } : {}),
    ...(output.stopReason !== undefined ? { stopReason: output.stopReason } : {}),
    ...(output.updatedOutput !== undefined ? { updatedOutput: output.updatedOutput } : {}),
    ...(output.error !== undefined ? { error: output.error } : {}),
  }
  const normalized = normalizeClaudeHookEvent(event)
  if (normalized === "PreToolUse" || normalized === "PermissionRequest") {
    const reason = output.permissionDecisionReason ?? output.reason
    if (output.permissionDecision === "deny" || output.blocked) {
      return { ...common, effect: "deny", continue: false, ...(reason !== undefined ? { reason } : {}) }
    }
    if (output.permissionDecision === "ask") {
      return { ...common, effect: "ask", ...(reason !== undefined ? { reason } : {}) }
    }
    return {
      ...common,
      effect: output.permissionDecision === "allow" ? "allow" : "continue",
      ...(output.updatedInput !== undefined ? { updatedInput: output.updatedInput } : {}),
    }
  }
  if (output.blocked || output.decision === "block") {
    return { ...common, effect: "block", continue: false }
  }
  return { ...common, effect: "continue" }
}

const EFFECT_PRIORITY: Readonly<Record<OpenCodeHookOutcome["effect"], number>> = {
  deny: 5,
  block: 4,
  ask: 3,
  allow: 2,
  continue: 1,
}

/** Combines several hook outcomes: deny wins over block, ask, allow and continue. */
export function mergeOpenCodeHookOutcomes(
  outcomes: readonly (OpenCodeHookOutcome | undefined)[],
): OpenCodeHookOutcome {
  const present = outcomes.filter((item): item is OpenCodeHookOutcome => item !== undefined)
  if (present.length === 0) return { effect: "continue", continue: true }
  const effect = present.reduce<OpenCodeHookOutcome["effect"]>(
    (best, item) => (EFFECT_PRIORITY[item.effect] > EFFECT_PRIORITY[best] ? item.effect : best),
    "continue",
  )
  const blocking = present
    .filter((item) => EFFECT_PRIORITY[item.effect] >= EFFECT_PRIORITY.ask && item.reason)
    .reduce<OpenCodeHookOutcome | undefined>(
      (best, item) => (best === undefined || EFFECT_PRIORITY[item.effect] > EFFECT_PRIORITY[best.effect] ? item : best),
      undefined,
    )
  const reason = blocking?.reason ?? present.find((item) => item.reason)?.reason
  const systemMessage = present.find((item) => item.systemMessage)?.systemMessage
  const stopReason = present.find((item) => item.stopReason)?.stopReason
  const errors = [...new Set(present.flatMap((item) => (item.error ? [item.error] : [])))]
  const contexts = present.flatMap((item) => (item.additionalContext ? [item.additionalContext] : []))
  const updatedInput = [...present].reverse().find((item) => item.updatedInput !== undefined)?.updatedInput
  const updatedOutput = [...present].reverse().find((item) => item.updatedOutput !== undefined)?.updatedOutput
  const blocked = effect === "deny" || effect === "block"
  return {
    effect,
    continue: blocked ? false : present.every((item) => item.continue),
    ...(reason !== undefined ? { reason } : {}),
    ...(systemMessage !== undefined ? { systemMessage } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(contexts.length > 0 ? { additionalContext: contexts.join("\n\n") } : {}),
    ...(updatedInput !== undefined ? { updatedInput } : {}),
    ...(updatedOutput !== undefined ? { updatedOutput } : {}),
    ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
  }
}
