// Normalized statusLine usage model built on `@opencode/panda-usage`: Go rolling / weekly / monthly
// allowance, Console budgets, session tokens + cost, context gauge and the OpenCode Go dashboard URL.

import {
  contextUsageFromTokens,
  goDashboardUrl,
  normalizeContextUsage,
  normalizeSessionUsage,
  normalizeUsageLimits,
  usageDashboardUrl,
  type ContextLevel,
  type ContextUsageInput,
  type NormalizedBudget,
  type NormalizedGo,
  type NormalizedSessionUsage,
  type NormalizedWorkspace,
  type SessionUsageInput,
} from "@opencode/panda-usage"

export interface StatusLineUsageInput {
  /** `GET /api/experimental/usage/limits` payload (`{ location, data }` or bare `UsageLimits.Info`), or null. */
  readonly limits?: unknown
  /** Session token/cost input passed to `normalizeSessionUsage`. */
  readonly session?: SessionUsageInput | null
  /** `SessionContextUsage.Info` payload used when present; otherwise a token fallback needs `contextLimit`. */
  readonly context?: ContextUsageInput | null
  /** Context window size used for `contextUsageFromTokens` when `context` is absent. */
  readonly contextLimit?: number
  /** OpenCode Console base URL (default `https://opencode.ai/console`). */
  readonly consoleBaseUrl?: string
  /** Workspace id used to build dashboard links when the limits payload is signed out / absent. */
  readonly workspaceId?: string
}

export interface StatusLineContextSummary {
  readonly measured: number
  readonly limit: number
  readonly percent: number
  readonly remaining: number
  readonly remainingPercent: number
  readonly level: ContextLevel
  readonly source: "session-context" | "session-tokens"
  readonly cacheHitPercent?: number
}

export interface NormalizedStatusLineUsage {
  readonly signedIn: boolean
  readonly workspace?: NormalizedWorkspace
  /** Workspace usage activity page in OpenCode Console. */
  readonly dashboardUrl: string
  /** OpenCode Go dashboard page for the workspace. */
  readonly goUrl: string
  readonly go?: NormalizedGo
  readonly budgets: readonly NormalizedBudget[]
  readonly session: NormalizedSessionUsage
  readonly context?: StatusLineContextSummary
}

/** Normalizes all usage inputs a status line can show, using `@opencode/panda-usage`. */
export function normalizeStatusLineUsage(input: StatusLineUsageInput = {}): NormalizedStatusLineUsage {
  const dashboardOptions = input.consoleBaseUrl !== undefined ? { baseUrl: input.consoleBaseUrl } : {}
  const limits = normalizeUsageLimits(input.limits, dashboardOptions)
  const signedIn = limits.signedIn
  const workspaceId = signedIn ? limits.workspace.id : input.workspaceId
  const goUrl = goDashboardUrl(workspaceId, dashboardOptions)
  const dashboardUrl = signedIn ? limits.dashboardUrl : usageDashboardUrl(workspaceId, dashboardOptions)
  const session = normalizeSessionUsage(input.session)
  const normalizedContext = normalizeContextUsage(input.context ?? undefined)
  const limit = input.contextLimit
  const context: StatusLineContextSummary | undefined = normalizedContext
    ? {
        measured: normalizedContext.measured,
        limit: normalizedContext.limit,
        percent: normalizedContext.percent,
        remaining: normalizedContext.remaining,
        remainingPercent: normalizedContext.remainingPercent,
        level: normalizedContext.level,
        source: "session-context",
        ...(normalizedContext.cache.session.hitPercent !== undefined
          ? { cacheHitPercent: normalizedContext.cache.session.hitPercent }
          : normalizedContext.cache.last.hitPercent !== undefined
            ? { cacheHitPercent: normalizedContext.cache.last.hitPercent }
            : {}),
      }
    : typeof limit === "number" && Number.isFinite(limit) && limit > 0
      ? (() => {
          const gauge = contextUsageFromTokens(session.tokens, limit)
          return {
            measured: gauge.measured,
            limit: gauge.limit,
            percent: gauge.percent,
            remaining: gauge.remaining,
            remainingPercent: gauge.remainingPercent,
            level: gauge.level,
            source: "session-tokens" as const,
            ...(session.cacheHitPercent !== undefined ? { cacheHitPercent: session.cacheHitPercent } : {}),
          }
        })()
      : undefined
  return {
    signedIn,
    ...(signedIn ? { workspace: limits.workspace } : {}),
    dashboardUrl,
    goUrl,
    ...(signedIn && limits.go ? { go: limits.go } : {}),
    budgets: signedIn ? limits.budgets : [],
    session,
    ...(context ? { context } : {}),
  }
}

// ---------------------------------------------------------------------------
// Formatting + rendering

export function formatStatusLineTokens(tokens: number): string {
  const value = Math.max(0, tokens)
  if (value >= 1_000_000) {
    const millions = value / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`
  }
  if (value >= 1000) {
    const thousands = value / 1000
    return `${thousands >= 100 ? Math.round(thousands) : Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}k`
  }
  return String(Math.round(value))
}

function formatPercent(percent: number): string {
  return Number.isInteger(percent) ? String(percent) : String(Number(percent.toFixed(1)))
}

/** Compact USD for a session cost: `$0`, `$0.687`, `$12.50`, `$120`. */
export function formatStatusLineUsd(value: number): string {
  const amount = Math.max(0, value)
  if (amount === 0) return "$0"
  if (amount < 0.01) return `$${Number(amount.toFixed(4))}`
  if (amount >= 100) return `$${Math.round(amount)}`
  if (Number.isInteger(amount)) return `$${amount}`
  if (amount < 1) return `$${Number(amount.toFixed(3))}`
  return `$${amount.toFixed(2)}`
}

function formatBudgetUsd(value: number): string {
  const amount = Math.max(0, value)
  if (Number.isInteger(amount)) return `$${amount}`
  return `$${amount.toFixed(2)}`
}

export type StatusLineSegmentKind = "go" | "budget" | "session" | "context" | "url"
export type StatusLineSegmentLevel = "ok" | "high" | "limited" | "reached" | "critical" | "full"

export interface StatusLineUsageSegment {
  readonly id: string
  readonly kind: StatusLineSegmentKind
  readonly text: string
  readonly percent?: number
  readonly level?: StatusLineSegmentLevel
  readonly url?: string
}

export interface StatusLineRenderOptions {
  /** Wrap risky segments in ANSI colors. Plain by default. */
  readonly ansi?: boolean
  /** Append the OpenCode Go dashboard URL (default true). */
  readonly includeUrl?: boolean
}

/** Structured status line pieces, in display order: Go meters, budgets, session cost/tokens, context, URL. */
export function statusLineUsageSegments(
  usage: NormalizedStatusLineUsage,
  options: Pick<StatusLineRenderOptions, "includeUrl"> = {},
): readonly StatusLineUsageSegment[] {
  const segments: StatusLineUsageSegment[] = []
  if (usage.go) {
    const meterLabels: Readonly<Record<"rolling" | "weekly" | "monthly", string>> = {
      rolling: "Go 5h",
      weekly: "Go wk",
      monthly: "Go mo",
    }
    for (const meter of usage.go.meters) {
      const limited = meter.limited ? " limited" : ""
      segments.push({
        id: `go.${meter.id}`,
        kind: "go",
        text: `${meterLabels[meter.id]} ${formatPercent(meter.percent)}%${limited}`,
        percent: meter.percent,
        level: meter.level,
      })
    }
  }
  for (const budget of usage.budgets) {
    const reached = budget.reached ? " reached" : ""
    segments.push({
      id: `budget.${budget.id}`,
      kind: "budget",
      text: `Budget ${formatBudgetUsd(budget.spent)}/${formatBudgetUsd(budget.limit)} ${formatPercent(budget.percent)}%${reached}`,
      percent: budget.percent,
      level: budget.level,
    })
  }
  segments.push({
    id: "session.cost",
    kind: "session",
    text: formatStatusLineUsd(usage.session.estimatedCost),
  })
  segments.push({
    id: "session.tokens",
    kind: "session",
    text: `${formatStatusLineTokens(usage.session.totalTokens)} tok`,
  })
  if (usage.context) {
    const suffix = usage.context.level === "critical" || usage.context.level === "full" ? ` ${usage.context.level}` : ""
    segments.push({
      id: "context",
      kind: "context",
      text: `ctx ${formatPercent(usage.context.percent)}%${suffix}`,
      percent: usage.context.percent,
      level: usage.context.level,
    })
  }
  if (options.includeUrl !== false) {
    segments.push({
      id: "url",
      kind: "url",
      text: usage.goUrl,
      url: usage.goUrl,
    })
  }
  return segments
}

const ANSI_FOR_LEVEL: Readonly<Record<StatusLineSegmentLevel, string>> = {
  ok: "32",
  high: "33",
  limited: "31",
  reached: "31",
  critical: "33",
  full: "31",
}

/** Renders the normalized usage as a single status line (plain text, or ANSI-colored with `ansi: true`). */
export function renderStatusLineUsage(usage: NormalizedStatusLineUsage, options: StatusLineRenderOptions = {}): string {
  return statusLineUsageSegments(usage, options)
    .map((segment) => {
      if (!options.ansi) return segment.text
      if (segment.kind === "url") return `\x1b[34;4m${segment.text}\x1b[0m`
      const color = segment.level ? ANSI_FOR_LEVEL[segment.level] : undefined
      return color ? `\x1b[${color}m${segment.text}\x1b[0m` : segment.text
    })
    .join(" · ")
}

// ---------------------------------------------------------------------------
// Claude Code status line stdin payload

export interface ClaudeStatusLineInputOptions {
  readonly sessionID?: string
  readonly transcriptPath?: string
  readonly cwd?: string
  readonly projectDir?: string
  readonly model?: { readonly id?: string; readonly displayName?: string }
  readonly version?: string
  readonly outputStyle?: string
  readonly durationMs?: number
  readonly apiDurationMs?: number
  readonly linesAdded?: number
  readonly linesRemoved?: number
}

export interface ClaudeStatusLinePayload {
  readonly hook_event_name: "Status"
  readonly session_id: string
  readonly transcript_path: string
  readonly cwd: string
  readonly model: { readonly id: string; readonly display_name: string }
  readonly workspace: { readonly current_dir: string; readonly project_dir: string }
  readonly version: string
  readonly output_style: { readonly name: string }
  readonly cost: {
    readonly total_cost_usd: number
    readonly total_duration_ms: number
    readonly total_api_duration_ms: number
    readonly total_lines_added: number
    readonly total_lines_removed: number
  }
  readonly context?: {
    readonly total_input_tokens: number
    readonly total_output_tokens: number
    readonly context_window_size: number
    readonly used_percentage: number
    readonly remaining_percentage: number
  }
  readonly exceeds_200k_tokens: boolean
  /** OpenCode extension: links and sign-in state the status line command can render. */
  readonly opencode: {
    readonly signedIn: boolean
    readonly dashboardUrl: string
    readonly goUrl: string
  }
}

/** Builds the JSON payload Claude Code writes to a statusLine command's stdin. */
export function createClaudeStatusLineInput(
  usage: NormalizedStatusLineUsage,
  options: ClaudeStatusLineInputOptions = {},
): ClaudeStatusLinePayload {
  const cwd = options.cwd ?? ""
  const id = options.model?.id ?? ""
  const context = usage.context
  const measured = context?.measured ?? usage.session.tokens.prompt
  return {
    hook_event_name: "Status",
    session_id: options.sessionID ?? "",
    transcript_path: options.transcriptPath ?? "",
    cwd,
    model: { id, display_name: options.model?.displayName ?? id },
    workspace: { current_dir: cwd, project_dir: options.projectDir ?? cwd },
    version: options.version ?? "",
    output_style: { name: options.outputStyle ?? "default" },
    cost: {
      total_cost_usd: usage.session.estimatedCost,
      total_duration_ms: options.durationMs ?? 0,
      total_api_duration_ms: options.apiDurationMs ?? 0,
      total_lines_added: options.linesAdded ?? 0,
      total_lines_removed: options.linesRemoved ?? 0,
    },
    ...(context
      ? {
          context: {
            total_input_tokens: context.measured,
            total_output_tokens: usage.session.tokens.generated,
            context_window_size: context.limit,
            used_percentage: context.percent,
            remaining_percentage: context.remainingPercent,
          },
        }
      : {}),
    exceeds_200k_tokens: measured > 200_000,
    opencode: {
      signedIn: usage.signedIn,
      dashboardUrl: usage.dashboardUrl,
      goUrl: usage.goUrl,
    },
  }
}

/** JSON-serialized Claude status line stdin payload. */
export function renderClaudeStatusLineInput(
  usage: NormalizedStatusLineUsage,
  options: ClaudeStatusLineInputOptions = {},
): string {
  return JSON.stringify(createClaudeStatusLineInput(usage, options))
}
