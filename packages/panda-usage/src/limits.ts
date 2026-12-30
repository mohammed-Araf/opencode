import { normalizeBudgets, type NormalizedBudget } from "./budgets"
import {
  dashboardUrlFromWorkspace,
  normalizeConsoleBase,
  type DashboardOptions,
} from "./dashboard"
import { normalizeGo, type NormalizedGo } from "./go"
import { isRecord, unwrapLimitsData } from "./util"

export interface NormalizedWorkspace {
  readonly id?: string
  readonly name?: string
  /** The workspace's usage page in OpenCode Console. */
  readonly usageURL: string
}

export type NormalizedUsageLimits =
  | {
      readonly signedIn: false
      readonly workspace?: undefined
      readonly dashboardUrl: string
      readonly go?: undefined
      readonly budgets: readonly []
    }
  | {
      readonly signedIn: true
      readonly workspace: NormalizedWorkspace
      readonly dashboardUrl: string
      readonly go?: NormalizedGo
      readonly budgets: readonly NormalizedBudget[]
    }

/**
 * Normalizes the usage limits of a location's OpenCode Console workspace: the Go allowance (rolling/weekly/monthly
 * meters), Console budgets and dashboard URL. Accepts a bare `UsageLimits.Info`, a `{ location, data }` server
 * response, or null when the location isn't signed in to Console.
 */
export function normalizeUsageLimits(raw: unknown, options: DashboardOptions = {}): NormalizedUsageLimits {
  const data = unwrapLimitsData(raw)
  if (!isRecord(data) || !isRecord(data.workspace)) {
    return { signedIn: false, dashboardUrl: normalizeConsoleBase(options.baseUrl), budgets: [] }
  }
  const workspaceRaw = data.workspace
  const id = typeof workspaceRaw.id === "string" && workspaceRaw.id !== "" ? workspaceRaw.id : undefined
  const name = typeof workspaceRaw.name === "string" && workspaceRaw.name !== "" ? workspaceRaw.name : undefined
  const usageURL = dashboardUrlFromWorkspace({ id, usageURL: workspaceRaw.usageURL }, options)
  const go = normalizeGo(data.go)
  const budgets = normalizeBudgets(data.budgets)
  return {
    signedIn: true,
    workspace: {
      ...(id !== undefined ? { id } : {}),
      ...(name !== undefined ? { name } : {}),
      usageURL,
    },
    dashboardUrl: usageURL,
    ...(go ? { go } : {}),
    budgets,
  }
}
