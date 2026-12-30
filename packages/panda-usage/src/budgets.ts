import { clamp, finite, isRecord, round, toMillis } from "./util"

export type BudgetScope = "each" | "combined"
export type BudgetPer = "set" | "model"
export type BudgetCoverage = "all" | "models"
/** What a budget counts: all models, vendor models, models above a price, picked models, or each model separately. */
export type BudgetBasis = "all" | "vendors" | "price" | "models" | "each"
export type BudgetLevel = "ok" | "high" | "reached"

export interface BudgetModelInput {
  readonly providerID?: string
  readonly modelID?: string
  readonly name?: string
  readonly spent?: number
  /** Raw `/api/policies/current-budgets` field for a per-model spend. */
  readonly spentDollars?: number
}

/**
 * A Console budget as `UsageLimits.Budget` reports it or as `GET /api/policies/current-budgets` sends it
 * (`ruleID`, `limitDollars`, `spentDollars`, vendor objects).
 */
export interface ConsoleBudgetInput {
  readonly id?: string
  readonly ruleID?: string
  readonly limit?: number
  readonly limitDollars?: number
  readonly spent?: number
  readonly spentDollars?: number
  readonly scope?: string
  readonly per?: string
  readonly coverage?: string
  readonly models?: readonly BudgetModelInput[]
  readonly vendors?: readonly (string | { readonly id?: string; readonly name?: string })[]
  readonly inputPriceAtLeast?: number
  readonly picked?: boolean
  readonly shared?: boolean
  readonly resetsAt?: number | string
}

export interface NormalizedBudgetModel {
  readonly providerID: string
  readonly modelID: string
  readonly name: string
  readonly spent?: number
  readonly remaining?: number
}

export interface NormalizedBudget {
  readonly id: string
  readonly limit: number
  readonly spent: number
  readonly remaining: number
  /** Share of the limit spent, 0..100. */
  readonly percent: number
  readonly reached: boolean
  readonly level: BudgetLevel
  readonly scope: BudgetScope
  readonly per: BudgetPer
  readonly coverage: BudgetCoverage
  readonly shared: boolean
  readonly picked: boolean
  readonly basis: BudgetBasis
  readonly models: readonly NormalizedBudgetModel[]
  readonly vendors: readonly string[]
  readonly inputPriceAtLeast?: number
  /** Milliseconds since the Unix epoch. */
  readonly resetsAt: number
}

const HIGH_PERCENT = 80

function levelFor(spent: number, limit: number, percent: number): BudgetLevel {
  if (spent >= limit) return "reached"
  if (percent >= HIGH_PERCENT) return "high"
  return "ok"
}

function normalizeModel(raw: unknown, limit: number): NormalizedBudgetModel | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.providerID !== "string" || typeof raw.modelID !== "string") return undefined
  const name = typeof raw.name === "string" && raw.name !== "" ? raw.name : raw.modelID
  const spentValue = finite(raw.spent) ?? finite(raw.spentDollars)
  if (spentValue === undefined) return { providerID: raw.providerID, modelID: raw.modelID, name }
  const spent = Math.max(0, spentValue)
  return {
    providerID: raw.providerID,
    modelID: raw.modelID,
    name,
    spent,
    remaining: Math.max(0, limit - spent),
  }
}

function normalizeVendor(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw.trim() === "" ? undefined : raw
  if (isRecord(raw) && typeof raw.name === "string" && raw.name.trim() !== "") return raw.name
  return undefined
}

/** Normalizes one Console budget; returns undefined for a malformed entry (missing id, amounts or reset time). */
export function normalizeBudget(raw: unknown): NormalizedBudget | undefined {
  if (!isRecord(raw)) return undefined
  const id = typeof raw.id === "string" ? raw.id : typeof raw.ruleID === "string" ? raw.ruleID : undefined
  const limitValue = finite(raw.limit) ?? finite(raw.limitDollars)
  const spentValue = finite(raw.spent) ?? finite(raw.spentDollars)
  const resetsAt = toMillis(raw.resetsAt)
  if (id === undefined || id === "" || limitValue === undefined || spentValue === undefined || resetsAt === undefined) {
    return undefined
  }
  const limit = Math.max(0, limitValue)
  const spent = Math.max(0, spentValue)
  const remaining = Math.max(0, limit - spent)
  const percent = limit > 0 ? clamp(round((spent / limit) * 100, 2), 0, 100) : 100
  const reached = spent >= limit
  const scope: BudgetScope = raw.scope === "combined" ? "combined" : "each"
  const per: BudgetPer = raw.per === "model" ? "model" : "set"
  const coverage: BudgetCoverage = raw.coverage === "models" ? "models" : "all"
  const vendors = Array.isArray(raw.vendors)
    ? raw.vendors.flatMap((vendor) => {
        const name = normalizeVendor(vendor)
        return name === undefined ? [] : [name]
      })
    : []
  const priceValue = finite(raw.inputPriceAtLeast)
  const inputPriceAtLeast = priceValue !== undefined && priceValue >= 0 ? priceValue : undefined
  const picked = raw.picked === true
  const shared = raw.shared === true
  const models = Array.isArray(raw.models)
    ? raw.models.flatMap((model) => {
        const normalized = normalizeModel(model, limit)
        return normalized ? [normalized] : []
      })
    : []
  const basis: BudgetBasis =
    coverage === "all"
      ? "all"
      : vendors.length > 0
        ? "vendors"
        : inputPriceAtLeast !== undefined
          ? "price"
          : picked
            ? "models"
            : "each"
  return {
    id,
    limit,
    spent,
    remaining,
    percent,
    reached,
    level: levelFor(spent, limit, percent),
    scope,
    per,
    coverage,
    shared,
    picked,
    basis,
    models,
    vendors,
    ...(inputPriceAtLeast !== undefined ? { inputPriceAtLeast } : {}),
    resetsAt,
  }
}

/** Normalizes a list of Console budgets, dropping malformed entries. */
export function normalizeBudgets(raw: unknown): NormalizedBudget[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item) => {
    const budget = normalizeBudget(item)
    return budget ? [budget] : []
  })
}

export interface BudgetModelSpend {
  readonly model?: NormalizedBudgetModel
  readonly spent: number
  readonly limit: number
  readonly remaining: number
  readonly percent: number
  readonly reached: boolean
  readonly level: BudgetLevel
}

/**
 * Spend against a budget for one model: a `per: "model"` budget counts that model's entry when it has one,
 * otherwise the budget's own spend.
 */
export function budgetSpendForModel(
  budget: NormalizedBudget,
  model?: { readonly providerID: string; readonly modelID: string } | null,
): BudgetModelSpend {
  const matched =
    budget.per === "model" && model
      ? budget.models.find((item) => item.providerID === model.providerID && item.modelID === model.modelID)
      : undefined
  const spent = matched?.spent ?? budget.spent
  const remaining = Math.max(0, budget.limit - spent)
  const percent = budget.limit > 0 ? clamp(round((spent / budget.limit) * 100, 2), 0, 100) : 100
  const reached = spent >= budget.limit
  return {
    ...(matched ? { model: matched } : {}),
    spent,
    limit: budget.limit,
    remaining,
    percent,
    reached,
    level: levelFor(spent, budget.limit, percent),
  }
}
