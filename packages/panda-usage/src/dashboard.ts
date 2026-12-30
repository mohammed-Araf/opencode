import { isRecord, unwrapLimitsData } from "./util"

/** The production OpenCode Console base URL (`ConsoleAccess.defaultServer` in core). */
export const DEFAULT_CONSOLE_BASE = "https://opencode.ai/console"

export interface DashboardOptions {
  /** OpenCode Console base URL. Defaults to `https://opencode.ai/console`. */
  readonly baseUrl?: string
}

const LEGACY_CONSOLE = /^https:\/\/console\.opencode\.ai(?=\/|$)/i

/**
 * Normalizes an OpenCode Console base URL: trims, drops trailing slashes and query/hash, maps the retired
 * `console.opencode.ai` host onto the default Console base, and falls back to the default when invalid.
 */
export function normalizeConsoleBase(baseUrl?: string): string {
  const raw = typeof baseUrl === "string" ? baseUrl.trim() : ""
  const candidate = raw === "" ? DEFAULT_CONSOLE_BASE : raw
  if (!/^https?:\/\//i.test(candidate)) return DEFAULT_CONSOLE_BASE
  let url: URL
  try {
    url = new URL(candidate.replace(LEGACY_CONSOLE, DEFAULT_CONSOLE_BASE))
  } catch {
    return DEFAULT_CONSOLE_BASE
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return DEFAULT_CONSOLE_BASE
  const path = url.pathname.replace(/\/+$/, "")
  return `${url.origin}${path}`
}

function workspaceUrl(workspaceId: string | undefined, suffix: string, options: DashboardOptions): string {
  const base = normalizeConsoleBase(options.baseUrl)
  const id = typeof workspaceId === "string" ? workspaceId.trim() : ""
  if (id === "") return base
  return `${base}/${encodeURIComponent(id)}/${suffix}`
}

/** The workspace's usage activity overview in OpenCode Console. */
export function usageDashboardUrl(workspaceId?: string, options: DashboardOptions = {}): string {
  return workspaceUrl(workspaceId, "activity/overview", options)
}

/** The workspace's OpenCode Go page in OpenCode Console. */
export function goDashboardUrl(workspaceId?: string, options: DashboardOptions = {}): string {
  return workspaceUrl(workspaceId, "go", options)
}

function webUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (trimmed === "") return undefined
  try {
    const url = new URL(trimmed)
    return url.protocol === "http:" || url.protocol === "https:" ? trimmed : undefined
  } catch {
    return undefined
  }
}

export interface WorkspaceLike {
  readonly id?: unknown
  readonly usageURL?: unknown
}

/** Resolves a workspace's dashboard link, preferring its explicit http(s) `usageURL`. */
export function dashboardUrlFromWorkspace(
  workspace: WorkspaceLike | null | undefined,
  options: DashboardOptions = {},
): string {
  if (isRecord(workspace)) {
    const explicit = webUrl(workspace.usageURL)
    if (explicit) return explicit
    if (typeof workspace.id === "string" && workspace.id.trim() !== "") {
      return usageDashboardUrl(workspace.id, options)
    }
  }
  return normalizeConsoleBase(options.baseUrl)
}

/** Resolves the dashboard link from a usage limits payload or `{ location, data }` server envelope. */
export function dashboardUrlFromLimits(raw: unknown, options: DashboardOptions = {}): string {
  const data = unwrapLimitsData(raw)
  if (isRecord(data) && isRecord(data.workspace)) return dashboardUrlFromWorkspace(data.workspace, options)
  return normalizeConsoleBase(options.baseUrl)
}
