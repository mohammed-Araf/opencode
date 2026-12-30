# Panda usage

Pure TypeScript helpers that bridge OpenCode Go / OpenCode Console usage data into normalized,
Panda-ready models. No runtime dependencies: every input is validated and sanitized, and every output
is a plain object that is safe to render or translate.

## Modules

| Module | What it normalizes |
| --- | --- |
| `@opencode/panda-usage/go` | Go allowance meters: `rolling` (5-hour), `weekly`, `monthly` — percent, remaining percent, limited flag, reset time, level, and a Go-wide summary (`used` max percent or `limited` until the latest limited reset). Accepts both the `UsageLimits.Go` schema shape and the raw `/zen/go/v1/usage` shape (`{ usage: ... }`, `status: "rate-limited"`, ISO `resetsAt`). |
| `@opencode/panda-usage/budgets` | Console budgets: limit, spent, remaining, percent, reached/level, scope (`each`/`combined`), per (`set`/`model`), coverage (`all`/`models`), basis (`all`/`vendors`/`price`/`models`/`each`), models with per-model spend, vendors, price floor and reset time. Accepts the `UsageLimits.Budget` schema shape and the raw `/api/policies/current-budgets` shape (`ruleID`, `limitDollars`, `spentDollars`, vendor objects). Also `budgetSpendForModel` for per-model budget checks. |
| `@opencode/panda-usage/limits` | The full view from `GET /api/experimental/usage/limits`: unwraps `{ location, data }` or a bare `UsageLimits.Info`, returns `signedIn: false` for null/signed-out payloads, or a signed-in view with workspace, dashboard URL, normalized Go allowance and budgets. |
| `@opencode/panda-usage/session` | Per-session token usage (`input`, `output`, `reasoning`, `cache.read`, `cache.write`) with totals (`total`, `prompt`, `generated`), prompt cache hit percent, catalog cost estimation (context price tiers, output + reasoning at output price, cache read/write pricing) and a resolved `estimatedCost` where provider-reported cost wins (including a reported zero). |
| `@opencode/panda-usage/context` | Context usage (`SessionContextUsage.Info`): measured/limit gauge with percent, remaining, level (`ok` < 75%, `high` < 90%, `critical` < 100%, `full`), compaction headroom, prompt-cache hit rates, media, bucket shares and step count. Also `contextUsageFromTokens` as a lightweight fallback from message tokens and the model context limit. |
| `@opencode/panda-usage/dashboard` | Console dashboard URLs: normalize Console base URLs (default `https://opencode.ai/console`, legacy `console.opencode.ai` mapping), workspace overview and Go pages, and URL resolution from workspace objects or usage limits payloads. |

```ts
import {
  normalizeContextUsage,
  normalizeSessionUsage,
  normalizeUsageLimits,
} from "@opencode/panda-usage"

const limits = normalizeUsageLimits(await response.json(), { baseUrl: "https://opencode.ai/console" })
// limits.signedIn, limits.workspace, limits.dashboardUrl, limits.go?.meters, limits.budgets

const usage = normalizeSessionUsage({ tokens, costs: model.cost, reportedCost })
// usage.tokens.{input,output,reasoning,cache:{read,write}}, usage.totalTokens, usage.estimatedCost, usage.costSource

const context = normalizeContextUsage(contextUsageResponse)
// context.percent, context.remaining, context.level, context.untilCompaction, context.cache, context.buckets
```

## Tests

```sh
cd packages/panda-usage
bun test
```

Fixtures in `test/fixtures/` mirror the shapes returned by OpenCode Console, the Go usage endpoint,
session token/cost records and `SessionContextUsage.Info`.
