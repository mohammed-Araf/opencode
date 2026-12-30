// OpenCode-facing hook bridge: translates OpenCode plugin hook calls and event-stream events into
// Claude hook events handled by a ClaudeRuntimeHost, returning an OpenCodeHookOutcome per call.

import {
  mapOpenCodeEventToClaude,
  type ClaudeHookEvent,
  type ClaudeHookContext,
  type OpenCodeEventLike,
  type OpenCodeHookOutcome,
} from "./events"
import type { ClaudeHookExecutionResult, ClaudeRuntimeHost } from "./host"

export interface OpenCodeToolBeforeEvent {
  readonly sessionID: string
  readonly tool: string
  readonly id: string
  readonly input: unknown
  readonly cwd?: string
  readonly transcriptPath?: string
}

export interface OpenCodeToolAfterEvent {
  readonly sessionID: string
  readonly tool: string
  readonly id: string
  readonly input: unknown
  readonly status: "completed" | "error"
  readonly result?: unknown
  readonly error?: unknown
  readonly cwd?: string
  readonly transcriptPath?: string
}

export interface OpenCodePromptEvent {
  readonly sessionID: string
  readonly prompt: string
  readonly cwd?: string
  readonly transcriptPath?: string
}

export interface OpenCodeSessionStartEvent {
  readonly sessionID: string
  readonly source?: "startup" | "resume" | "clear" | "compact" | "fork"
  readonly cwd?: string
  readonly transcriptPath?: string
  readonly model?: string
  readonly surface?: "terminal" | "desktop"
}

export interface OpenCodeSessionEndEvent {
  readonly sessionID: string
  readonly reason?: string
  readonly cwd?: string
}

export interface OpenCodeStopEvent {
  readonly sessionID: string
  readonly lastAssistantMessage?: string
  readonly stopHookActive?: boolean
  readonly cwd?: string
}

export interface OpenCodePreCompactEvent {
  readonly sessionID: string
  readonly trigger?: "manual" | "auto"
  readonly customInstructions?: string
  readonly cwd?: string
}

export interface OpenCodePermissionRequestEvent {
  readonly sessionID: string
  readonly tool: string
  readonly input: unknown
  readonly cwd?: string
}

export interface OpenCodeHookBridge {
  readonly host: ClaudeRuntimeHost
  preToolUse(event: OpenCodeToolBeforeEvent): Promise<OpenCodeHookOutcome>
  postToolUse(event: OpenCodeToolAfterEvent): Promise<OpenCodeHookOutcome>
  permissionRequest(event: OpenCodePermissionRequestEvent): Promise<OpenCodeHookOutcome>
  userPromptSubmit(event: OpenCodePromptEvent): Promise<OpenCodeHookOutcome>
  sessionStart(event: OpenCodeSessionStartEvent): Promise<OpenCodeHookOutcome>
  sessionEnd(event: OpenCodeSessionEndEvent): Promise<OpenCodeHookOutcome>
  stop(event: OpenCodeStopEvent): Promise<OpenCodeHookOutcome>
  preCompact(event: OpenCodePreCompactEvent): Promise<OpenCodeHookOutcome>
  /** Handles an OpenCode event-stream event; returns undefined for events without a Claude hook event. */
  handleEvent(
    event: OpenCodeEventLike,
    context?: ClaudeHookContext,
  ): Promise<ClaudeHookExecutionResult | undefined>
  handleClaude(
    event: ClaudeHookEvent,
    fields?: Readonly<Record<string, unknown>>,
    context?: ClaudeHookContext,
  ): Promise<ClaudeHookExecutionResult>
}

function contextFrom(event: {
  readonly sessionID: string
  readonly cwd?: string
  readonly transcriptPath?: string
}): ClaudeHookContext {
  return {
    sessionID: event.sessionID,
    ...(event.cwd !== undefined ? { cwd: event.cwd } : {}),
    ...(event.transcriptPath !== undefined ? { transcriptPath: event.transcriptPath } : {}),
  }
}

/**
 * Builds the OpenCode plugin hook handlers (tool.execute.before / tool.execute.after /
 * session.prompt / session hooks / permission.evaluate) backed by a Claude runtime host.
 */
export function createOpenCodeHookBridge(host: ClaudeRuntimeHost): OpenCodeHookBridge {
  const handle = (
    event: ClaudeHookEvent,
    fields: Readonly<Record<string, unknown>>,
    context: ClaudeHookContext,
  ) => host.handleClaudeEvent(event, fields, context)
  return {
    host,
    async preToolUse(event) {
      const result = await handle(
        "PreToolUse",
        { tool_name: event.tool, tool_input: event.input, tool_use_id: event.id },
        contextFrom(event),
      )
      return result.outcome
    },
    async postToolUse(event) {
      const context = contextFrom(event)
      if (event.status === "error") {
        const result = await handle(
          "PostToolUseFailure",
          {
            tool_name: event.tool,
            tool_input: event.input,
            tool_use_id: event.id,
            error: typeof event.error === "string" ? event.error : event.error instanceof Error ? event.error.message : "tool failed",
            is_interrupt: false,
          },
          context,
        )
        return result.outcome
      }
      const result = await handle(
        "PostToolUse",
        {
          tool_name: event.tool,
          tool_input: event.input,
          tool_use_id: event.id,
          tool_response: event.result ?? null,
        },
        context,
      )
      return result.outcome
    },
    async permissionRequest(event) {
      const result = await handle(
        "PermissionRequest",
        { tool_name: event.tool, tool_input: event.input, permission_suggestions: [] },
        contextFrom(event),
      )
      return result.outcome
    },
    async userPromptSubmit(event) {
      const result = await handle("UserPromptSubmit", { prompt: event.prompt }, contextFrom(event))
      return result.outcome
    },
    async sessionStart(event) {
      const result = await handle(
        "SessionStart",
        { source: event.source ?? "startup", ...(event.model !== undefined ? { model: event.model } : {}) },
        contextFrom(event),
      )
      return result.outcome
    },
    async sessionEnd(event) {
      const result = await handle("SessionEnd", { reason: event.reason ?? "other" }, contextFrom(event))
      return result.outcome
    },
    async stop(event) {
      const result = await handle(
        "Stop",
        {
          stop_hook_active: event.stopHookActive === true,
          ...(event.lastAssistantMessage !== undefined ? { last_assistant_message: event.lastAssistantMessage } : {}),
        },
        contextFrom(event),
      )
      return result.outcome
    },
    async preCompact(event) {
      const result = await handle(
        "PreCompact",
        {
          trigger: event.trigger ?? "manual",
          ...(event.customInstructions !== undefined ? { custom_instructions: event.customInstructions } : {}),
        },
        contextFrom(event),
      )
      return result.outcome
    },
    async handleEvent(event, context = {}) {
      const mapped = mapOpenCodeEventToClaude(event, context)
      if (!mapped) return undefined
      const { hook_event_name, ...fields } = mapped.input
      return host.handleClaudeEvent(hook_event_name, fields, context)
    },
    handleClaude(event, fields = {}, context = {}) {
      return host.handleClaudeEvent(event, fields, context)
    },
  }
}

/** Convenience: a function that maps and handles OpenCode event-stream events for a host. */
export function createOpenCodeEventHook(
  host: ClaudeRuntimeHost,
): (event: OpenCodeEventLike, context?: ClaudeHookContext) => Promise<ClaudeHookExecutionResult | undefined> {
  const bridge = createOpenCodeHookBridge(host)
  return (event, context) => bridge.handleEvent(event, context)
}
