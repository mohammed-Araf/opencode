import { describe, expect, test } from "bun:test"
import {
  CLAUDE_EVENT_MAP,
  CLAUDE_HOOK_EVENTS,
  FUNCTION_HOOK_EVENT_TO_CLAUDE,
  OPENCODE_EVENT_TO_CLAUDE,
  OPENCODE_HOOK_TO_CLAUDE,
  buildClaudeHookInput,
  claudeEventForOpenCodeEvent,
  claudeEventTarget,
  claudeEventsForFunctionHookEvent,
  hookOutputToOpenCodeOutcome,
  mapOpenCodeEventToClaude,
  mergeOpenCodeHookOutcomes,
  normalizeClaudeHookEvent,
  openCodeEventsForClaudeEvent,
  openCodeHooksForClaudeEvent,
  parseClaudeHookOutput,
} from "../src/events"

describe("Claude hook event mapping", () => {
  test("every Claude event maps onto OpenCode hooks, events or function-hook events", () => {
    for (const event of CLAUDE_HOOK_EVENTS) {
      const target = CLAUDE_EVENT_MAP[event]
      expect(target).toBeDefined()
      expect(target.summary.length).toBeGreaterThan(0)
      expect(target.opencodeHooks.length + target.opencodeEvents.length + target.functionHookEvents.length).toBeGreaterThan(0)
    }
    expect(claudeEventTarget("PreToolUse").opencodeHooks).toEqual(["tool.execute.before"])
    expect(claudeTargetNames("PostToolUse")).toContain("tool.execute.after")
    expect(claudeTargetNames("PostToolUseFailure")).toContain("tool.execute.after")
    expect(claudeTargetNames("UserPromptSubmit")).toEqual(["session.prompt", "session.inbox.delivered", "prompt.submit", "prompt.compose"])
    expect(claudeTargetNames("Stop")).toContain("session.experimental.idle")
    expect(openCodeHooksForClaudeEvent("PermissionRequest")).toEqual(["permission.evaluate"])
    expect(openCodeEventsForClaudeEvent("PreCompact")).toEqual(["session.compaction.started"])
    expect(openCodeEventsForClaudeEvent("SessionEnd")).toContain("session.deleted")
    expect(claudeEventTarget("Status").functionHookEvents).toEqual(["ui.render"])
  })

  test("normalizes event names and reverse lookups", () => {
    expect(normalizeClaudeHookEvent("PreToolUse")).toBe("PreToolUse")
    expect(normalizeClaudeHookEvent("pre_tool_use")).toBe("PreToolUse")
    expect(normalizeClaudeHookEvent("Session-Start")).toBe("SessionStart")
    expect(normalizeClaudeHookEvent("statusline")).toBe("Status")
    expect(normalizeClaudeHookEvent("NotARealEvent")).toBeUndefined()

    expect(OPENCODE_HOOK_TO_CLAUDE["tool.execute.before"]).toBe("PreToolUse")
    expect(OPENCODE_EVENT_TO_CLAUDE["session.tool.success"]).toBe("PostToolUse")
    expect(claudeEventForOpenCodeEvent("tool.execute.after")).toBe("PostToolUse")
    expect(claudeEventForOpenCodeEvent("tool.execute.after", { failed: true })).toBe("PostToolUseFailure")
    expect(claudeEventForOpenCodeEvent("session.inbox.delivered")).toBe("UserPromptSubmit")
    expect(claudeEventForOpenCodeEvent("session.tool.called")).toBe("PreToolUse")
    expect(claudeEventForOpenCodeEvent("session.idle")).toBe("Stop")
    expect(claudeEventForOpenCodeEvent("unknown.event")).toBeUndefined()

    expect(FUNCTION_HOOK_EVENT_TO_CLAUDE["session.start"]).toBe("SessionStart")
    expect(FUNCTION_HOOK_EVENT_TO_CLAUDE["tool.call"]).toBe("PreToolUse")
    expect(claudeEventsForFunctionHookEvent("classic.SessionStart")).toEqual(["SessionStart"])
    expect(claudeEventsForFunctionHookEvent("turn.complete")).toEqual(["Stop"])
    expect(claudeEventsForFunctionHookEvent("ui.render")).toEqual(["Status"])
    expect(claudeEventsForFunctionHookEvent("not-a-mod-event")).toEqual([])
  })

  test("builds Claude hook command stdin payloads", () => {
    const payload = buildClaudeHookInput(
      "PreToolUse",
      { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1" },
      { sessionID: "ses_1", cwd: "/work", transcriptPath: "/tmp/t.jsonl", permissionMode: "acceptEdits" },
    )
    expect(payload).toEqual({
      hook_event_name: "PreToolUse",
      session_id: "ses_1",
      transcript_path: "/tmp/t.jsonl",
      cwd: "/work",
      permission_mode: "acceptEdits",
      tool_name: "Bash",
      tool_input: { command: "ls" },
      tool_use_id: "toolu_1",
    })
    // Context wins over equally named fields; missing common fields get Claude's defaults.
    const fallback = buildClaudeHookInput("Stop", { cwd: "/field", stop_hook_active: true })
    expect(fallback).toEqual({
      hook_event_name: "Stop",
      session_id: "",
      transcript_path: "",
      cwd: "/field",
      permission_mode: "default",
      stop_hook_active: true,
    })
  })

  test("maps OpenCode events into Claude hook payloads", () => {
    const sessionStart = mapOpenCodeEventToClaude({
      type: "session.created",
      data: { sessionID: "ses_1", model: { providerID: "opencode", id: "claude-sonnet-5" } },
    })
    expect(sessionStart?.hookEventName).toBe("SessionStart")
    expect(sessionStart?.input).toMatchObject({
      hook_event_name: "SessionStart",
      session_id: "ses_1",
      source: "startup",
      model: "claude-sonnet-5",
    })

    const subagent = mapOpenCodeEventToClaude({
      type: "session.created",
      data: { sessionID: "ses_child", parentID: "ses_parent", agent: "explore" },
    })
    expect(subagent?.hookEventName).toBe("SubagentStart")
    expect(subagent?.input).toMatchObject({ session_id: "ses_parent", agent_id: "ses_child", agent_type: "explore" })

    const pre = mapOpenCodeEventToClaude(
      { type: "session.tool.called", data: { sessionID: "ses_1", id: "call_1", name: "Read", input: { filePath: "/a" } } },
      { cwd: "/work" },
    )
    expect(pre?.hookEventName).toBe("PreToolUse")
    expect(pre?.input).toMatchObject({
      session_id: "ses_1",
      cwd: "/work",
      tool_name: "Read",
      tool_input: { filePath: "/a" },
      tool_use_id: "call_1",
    })

    const post = mapOpenCodeEventToClaude({
      type: "session.tool.success",
      data: { sessionID: "ses_1", id: "call_1", content: [{ type: "text", text: "ok" }], metadata: { bytes: 2 } },
    })
    expect(post?.hookEventName).toBe("PostToolUse")
    expect(post?.input.tool_response).toEqual({ content: [{ type: "text", text: "ok" }], metadata: { bytes: 2 } })

    const failed = mapOpenCodeEventToClaude({
      type: "session.tool.failed",
      data: { sessionID: "ses_1", id: "call_2", error: "boom" },
    })
    expect(failed?.hookEventName).toBe("PostToolUseFailure")
    expect(failed?.input).toMatchObject({ tool_use_id: "call_2", error: "boom", is_interrupt: false })

    const permission = mapOpenCodeEventToClaude({
      type: "permission.asked",
      data: { sessionID: "ses_1", action: "bash", resources: ["rm -rf /tmp/x"], save: ["bash"] },
    })
    expect(permission?.hookEventName).toBe("PermissionRequest")
    expect(permission?.input).toMatchObject({
      tool_name: "bash",
      tool_input: { resources: ["rm -rf /tmp/x"] },
      permission_suggestions: ["bash"],
    })

    const prompt = mapOpenCodeEventToClaude({ type: "session.inbox.delivered", data: { sessionID: "ses_1", prompt: "hi" } })
    expect(prompt?.hookEventName).toBe("UserPromptSubmit")
    expect(prompt?.input.prompt).toBe("hi")

    const compactAuto = mapOpenCodeEventToClaude({ type: "session.compaction.started", data: { sessionID: "ses_1", reason: "auto" } })
    const compactManual = mapOpenCodeEventToClaude({ type: "session.compaction.started", data: { sessionID: "ses_1", reason: "manual" } })
    expect(compactAuto?.input.trigger).toBe("auto")
    expect(compactManual?.input.trigger).toBe("manual")

    const stop = mapOpenCodeEventToClaude({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_1", lastAssistantMessage: "done" },
    })
    expect(stop?.hookEventName).toBe("Stop")
    expect(stop?.input).toMatchObject({ stop_hook_active: false, last_assistant_message: "done" })

    const interrupted = mapOpenCodeEventToClaude({
      type: "session.execution.interrupted",
      data: { sessionID: "ses_1", reason: "shutdown" },
    })
    expect(interrupted?.hookEventName).toBe("SessionEnd")
    expect(interrupted?.input.reason).toBe("shutdown")

    expect(mapOpenCodeEventToClaude({ type: "session.message.delta", data: {} })).toBeUndefined()
  })
})

function claudeTargetNames(event: keyof typeof CLAUDE_EVENT_MAP) {
  const target = CLAUDE_EVENT_MAP[event]
  return [...target.opencodeHooks, ...target.opencodeEvents, ...target.functionHookEvents]
}

describe("Claude hook command output parsing", () => {
  test("parses exit 0 JSON, hookSpecificOutput and plain text", () => {
    const allow = parseClaudeHookOutput(
      "PreToolUse",
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { command: "ls -la" },
          additionalContext: "remember the rule",
        },
        suppressOutput: true,
      }),
    )
    expect(allow).toMatchObject({
      hookEventName: "PreToolUse",
      exitCode: 0,
      continue: true,
      blocked: false,
      suppressOutput: true,
      permissionDecision: "allow",
      updatedInput: { command: "ls -la" },
      additionalContext: "remember the rule",
    })

    const deny = parseClaudeHookOutput(
      "PreToolUse",
      JSON.stringify({
        hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "rm is blocked" },
      }),
    )
    expect(deny).toMatchObject({
      blocked: true,
      permissionDecision: "deny",
      permissionDecisionReason: "rm is blocked",
      reason: "rm is blocked",
    })

    const ask = parseClaudeHookOutput("PermissionRequest", JSON.stringify({ hookSpecificOutput: { permissionDecision: "ask" } }))
    expect(ask.permissionDecision).toBe("ask")
    expect(ask.blocked).toBe(false)

    const blocked = parseClaudeHookOutput(
      "Stop",
      JSON.stringify({ decision: "block", reason: "run the tests first", continue: false, stopReason: "tests missing" }),
    )
    expect(blocked).toMatchObject({
      blocked: true,
      decision: "block",
      reason: "run the tests first",
      continue: false,
      stopReason: "tests missing",
    })

    const context = parseClaudeHookOutput(
      "UserPromptSubmit",
      JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "repo conventions" } }),
    )
    expect(context.additionalContext).toBe("repo conventions")
    expect(context.blocked).toBe(false)

    const updatedOutput = parseClaudeHookOutput(
      "PostToolUse",
      JSON.stringify({ hookSpecificOutput: { updatedMCPToolOutput: { text: "replaced" } }, systemMessage: "note" }),
    )
    expect(updatedOutput.updatedOutput).toEqual({ text: "replaced" })
    expect(updatedOutput.systemMessage).toBe("note")

    const plain = parseClaudeHookOutput("SessionStart", "ADHD MODE ACTIVE\n")
    expect(plain).toMatchObject({ continue: true, blocked: false, stdoutText: "ADHD MODE ACTIVE" })
    expect(parseClaudeHookOutput("Stop", "   \n")).toMatchObject({ continue: true, blocked: false })
  })

  test("exit 2 blocks with stderr; other non-zero codes are non-blocking errors", () => {
    const blocked = parseClaudeHookOutput("PreToolUse", '{"continue":true}', { exitCode: 2, stderr: "protected file\n" })
    expect(blocked).toMatchObject({
      exitCode: 2,
      continue: false,
      blocked: true,
      reason: "protected file",
      stderrText: "protected file",
    })
    const failed = parseClaudeHookOutput("PreToolUse", "partial", { exitCode: 7, stderr: "oops" })
    expect(failed).toMatchObject({
      exitCode: 7,
      continue: true,
      blocked: false,
      error: "hook command exited with code 7",
      stdoutText: "partial",
      stderrText: "oops",
    })
    const invalid = parseClaudeHookOutput("PostToolUse", "{not json")
    expect(invalid).toMatchObject({ continue: true, stdoutText: "{not json", error: "hook output is not valid JSON" })
  })

  test("converts hook outputs into OpenCode hook outcomes", () => {
    const deny = hookOutputToOpenCodeOutcome(
      "PreToolUse",
      parseClaudeHookOutput("PreToolUse", JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "no" } })),
    )
    expect(deny).toEqual({ effect: "deny", continue: false, reason: "no" })

    const allow = hookOutputToOpenCodeOutcome(
      "PreToolUse",
      parseClaudeHookOutput(
        "PreToolUse",
        JSON.stringify({ hookSpecificOutput: { permissionDecision: "allow", updatedInput: { x: 1 }, additionalContext: "ctx" } }),
      ),
    )
    expect(allow).toMatchObject({ effect: "allow", continue: true, updatedInput: { x: 1 }, additionalContext: "ctx" })

    const ask = hookOutputToOpenCodeOutcome(
      "PreToolUse",
      parseClaudeHookOutput("PreToolUse", JSON.stringify({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: "confirm" } })),
    )
    expect(ask).toMatchObject({ effect: "ask", reason: "confirm" })

    const block = hookOutputToOpenCodeOutcome(
      "UserPromptSubmit",
      parseClaudeHookOutput("UserPromptSubmit", JSON.stringify({ decision: "block", reason: "blocked once" })),
    )
    expect(block).toMatchObject({ effect: "block", continue: false, reason: "blocked once" })

    const failed = hookOutputToOpenCodeOutcome("PreToolUse", parseClaudeHookOutput("PreToolUse", "", { exitCode: 2, stderr: "no entry" }))
    expect(failed).toMatchObject({ effect: "deny", continue: false, reason: "no entry" })

    const plain = hookOutputToOpenCodeOutcome("SessionStart", parseClaudeHookOutput("SessionStart", "hello"))
    expect(plain.effect).toBe("continue")
    expect(plain.continue).toBe(true)
  })

  test("merges outcomes with deny > block > ask > allow > continue priority", () => {
    const merged = mergeOpenCodeHookOutcomes([
      undefined,
      { effect: "continue", continue: true, additionalContext: "one" },
      { effect: "ask", continue: true, reason: "confirm?" },
      { effect: "allow", continue: true, updatedInput: { a: 1 }, additionalContext: "two" },
    ])
    expect(merged).toEqual({
      effect: "ask",
      continue: true,
      reason: "confirm?",
      additionalContext: "one\n\ntwo",
      updatedInput: { a: 1 },
    })
    const denied = mergeOpenCodeHookOutcomes([
      { effect: "block", continue: false, reason: "blocked" },
      { effect: "deny", continue: false, reason: "denied" },
      { effect: "continue", continue: true, systemMessage: "sys", error: "warn" },
    ])
    expect(denied).toMatchObject({
      effect: "deny",
      continue: false,
      reason: "denied",
      systemMessage: "sys",
      error: "warn",
    })
    expect(mergeOpenCodeHookOutcomes([])).toEqual({ effect: "continue", continue: true })
    expect(mergeOpenCodeHookOutcomes([undefined])).toEqual({ effect: "continue", continue: true })
  })
})
