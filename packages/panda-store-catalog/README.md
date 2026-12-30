# Panda Store catalog

Community Claude mods catalog backend for the Panda Store. It is a dependency-free TypeScript
client that downloads the catalog behind [hellosverre/mod-store](https://github.com/hellosverre/mod-store),
normalizes entries and their permission metadata, caches them in an owner-local JSON file with a
TTL, searches/filters/paginates them and maps entries to install actions for our `claude-plugin`
CLI. When the upstream catalog is unreachable it falls back to a small built-in starter catalog.

## Upstream catalog (verified 2026-12-30)

| | |
| --- | --- |
| Endpoint | `https://mods.aidojo.si/mods.json` (`CATALOG_URL`) |
| Format | JSON object: `{ generated, claudeVersion, repos, mods: [...] }` |
| Size | ~36 MB, 12,265 records (10,410 active `kind: "mod"` entries, 5,541 repos); `Accept-Ranges: bytes`, ETag + Last-Modified, CORS `*` |
| mod-store usage | `hooks/register.tsx` downloads the catalog in 2 MB `Range` chunks (the host truncates long bodies), keeps a slimmed copy for 6 h and installs with `claude plugin install <name> --marketplace <repo>` |

Each record carries `id` (`owner/repo:path`), `repo`, `path`, `name`, `description`, `author`, `url`,
`homepage`, `kind` (`mod` for community mods; `builtin`, `catalog`, `duplicate`, `fixture` are
ignored), `archived`, `hasManifest`, `stars`, `createdAt`, `pushedAt`, `defaultBranch`, `license`,
`sourceCommit`, `validate.status` (`passed`/`warnings`/`failed`/`unknown`), `marketplaces`
(`[{ path, name, status }]`), `reach` (`{ level, name, labels, foreign? }`), `sees` and `draws`.

Permission metadata comes from `reach`:

| `reach.level` | `reach.name` | Store badge |
| --- | --- | --- |
| 0 | `draws and remembers` | Display only |
| 1 | `reads` | Reads |
| 2 | `writes or runs` | Writes & runs |
| 3 | `network` | Network |

`reach.labels` are access labels (`reads files`, `runs processes`, `network`, ...). Unrecognized APIs
are listed as `other: $.api` and are reworded to `also uses $.api` so they still show up. `sees` is
what the mod observes and `draws` is where it shows up (`Pane`, `AbovePrompt`, ...). Records without
a reach level default to level 2 / `unknown`, like mod-store does.

## Modules

| Export path | What it does |
| --- | --- |
| `@opencode/panda-store-catalog` | Everything below |
| `./types` | Plain-data types (`CatalogMod`, `ModPermissions`, `CatalogInstallSpec`, `InstallAction`, ...) |
| `./fetch` | `fetchCatalogText`, `fetchCommunityCatalog`, `parseCatalogJson`, `CatalogFetchError`: Range-chunked download, per-request timeout (headers + body), User-Agent, retries, conditional ETag/Last-Modified requests (304), 200 fallback when a server ignores Range |
| `./normalize` | `normalizeMod`, `normalizeCatalogPayload`, `deriveInstallSpec`, `accessLabel`, `ACCESS_LEVELS`, `MOD_CATEGORIES`, `isCatalogMod`: filters active `kind: "mod"` records, dedupes by id, derives category and install spec |
| `./cache` | `readCatalogCache`, `writeCatalogCache`, `parseCatalogCache`, `validateCatalogCache`, `buildCacheEntry`, `DEFAULT_CACHE_TTL_MS` (6 h): atomic owner-local JSON cache with TTL |
| `./paths` | `defaultStoreDataDir`, `defaultCachePath`, `defaultReposDir`: owner-local locations and env overrides |
| `./query` | `queryCatalog`, `filterCatalog`, `searchCatalog`, `paginateCatalog`, `findCatalogMod`, `catalogFacets`: search, filters, sorting (repo-fair stars, newest, A–Z), pagination and facet counts |
| `./install` | `installPlanFor`, `uninstallPlanFor`, `listInstalledArgv`, `checkoutDirName`: maps a mod to `git clone` + `claude-plugin install` steps |
| `./fallback` | `FALLBACK_CATALOG`, `FALLBACK_MODS`: 8 real catalog entries embedded for offline use |
| `./client` | `PandaStoreCatalog`, `createPandaStoreCatalog`: cache → network → stale cache → fallback chain plus convenience methods |

## Usage

```ts
import {
  catalogFacets,
  createPandaStoreCatalog,
  installPlanFor,
  queryCatalog,
  uninstallPlanFor,
} from "@opencode/panda-store-catalog"

const catalog = createPandaStoreCatalog()

// 1. Load once (never throws). source is "network" | "cache" | "stale-cache" | "fallback".
const result = await catalog.load()
// result.mods, result.generatedAt, result.stale, result.warning, result.source, result.fetchedAt, result.cachePath

// 2. Search / filter / sort / paginate synchronously on result.mods (or call catalog.query()).
const page = queryCatalog(result.mods, {
  query: "spotify",         // words are ANDed, case-insensitive
  filter: "installable",    // "all" | "installable" | "safe" | "pane" | "band"
  category: "interface",    // optional derived category
  sort: "stars",            // "stars" (repo round-robin fair) | "new" | "name"
  page: 0,
  pageSize: 20,
})
// page = { items, total, page, pageSize, pages, from, to }
const chips = catalogFacets(result.mods) // { total, categories, levels, filters }

// 3. Turn a mod (by CatalogMod, id or name) into executable claude-plugin steps.
const plan = installPlanFor(page.items[0]!, {
  cli: ["opencode"],                 // default; Store can pass its resolved CLI prefix
  reposDir: "/home/me/.local/share/opencode/panda-store/repos",
})
// plan.steps[0] = git clone --depth 1 -- <cloneUrl> <checkoutDir>   (CLONE_TIMEOUT_MS = 180 s)
// plan.steps[1] = <cli> claude-plugin install <targetPath> [pluginName] (INSTALL_TIMEOUT_MS = 90 s)
// plan.preview   = copy-pasteable single-line shell preview
// plan.uninstall = { name, argv: [<cli>, "claude-plugin", "uninstall", name] }
```

`catalog` also offers `refresh()` (force network), `query()`, `filter()`, `search()`, `facets()`,
`getMod(idOrName)`, `installPlan(idOrName)` and `clearCache()`.

### Load chain and fallback

1. **Fresh disk cache** (unless `force`) → `source: "cache"`, no network request.
2. **Network** → `source: "network"`; the cache is rewritten atomically. When a cache exists, the
   first request sends `If-None-Match` / `If-Modified-Since`; a `304` reuses the cached mods and
   only bumps `fetchedAt`.
3. **Expired cache + network failure** → `source: "stale-cache"`, `stale: true`, `warning` explains
   the failure.
4. **No cache + network failure** → `source: "fallback"`, `stale: true`, `warning`; mods are the 8
   real entries in `src/fallback.json` (normalized through the same code path, generated
   2026-12-28).

Failed refreshes are remembered in memory for `failureCooldownMs` (default 60 s; `load({ force: true })`
ignores the cooldown). `load()` never throws.

### Owner-local cache and paths

- Default data folder: `$PANDA_STORE_DATA_DIR`, else `<XDG_DATA_HOME or ~/.local/share>/opencode/panda-store`
  (OpenCode's global data root on macOS/Linux).
- Cache file: `$PANDA_STORE_CATALOG_CACHE`, else `<data folder>/catalog.json`.
- Clone checkouts: `<data folder>/repos/<method>-<owner>-<repo>`.
- Cache format: `{ version: 1, fetchedAt, generatedAt, claudeVersion, repoCount, upstreamUrl, etag, lastModified, mods }`.
  `DEFAULT_CACHE_TTL_MS` is 6 hours (`cacheTtlMs` overrides it). Corrupt, wrong-version, empty or
  partially invalid cache files are ignored (valid entries are kept). Writes go to a temp file in the
  same folder and are renamed into place.

### Normalization decisions

- Only active `kind: "mod"` records (`archived !== true`) with a valid `owner/name` repo, name and id
  are kept; duplicates by `id` keep the first record.
- `description` is whitespace-collapsed and capped at 280 characters (`…`).
- `category` is derived because every upstream record currently ships `category: null`:
  `mcp` (MCP servers) → `display` (level 0) → `interface` (`Pane`/`AbovePrompt`) → `network` →
  `automation` (runs processes / writes files / drives Claude) → `insight` (reads ...) → `interface`
  (draws) → `general`. An explicit non-empty `category` wins; `tags`/`keywords` are merged into
  `tags`.
- `source = { kind: "github", url, homepage, path, commit, branch, license }`.
- `install` (`CatalogInstallSpec`):
  - `marketplace`: a non-failed `.claude-plugin/marketplace.json` exists (root preferred, else the
    shallowest nested one). `directory` is the folder holding the manifest (e.g. `""`, `tools`,
    `plugins/jev-auto-compact`), `pluginName` is the mod name, `marketplaceName` is the catalog's
    marketplace name.
  - `plugin`: no usable marketplace but `hasManifest` and a safe `path`; `directory` is the plugin
    folder ("" for the repo root). `marketplaceFailed: true` when the catalog only listed failed
    marketplaces and we fell back to the plugin directory.
  - `none`: not installable through `claude-plugin` (no repo, no manifest or an unsafe path).

### Install mapping (`claude-plugin`)

Our `claude-plugin` CLI installs from a local directory: `claude-plugin install <path> [pluginName]`
(see `packages/cli/src/commands/commands.ts` and `packages/claude-compat`). Each plan is:

1. `git clone --depth 1 -- https://github.com/<repo>.git <checkoutDir>`
2. Marketplace: `<cli> claude-plugin install <checkoutDir>/<directory> <pluginName>`
   Plugin directory: `<cli> claude-plugin install <checkoutDir>/<directory>` (no plugin name)

`<cli>` defaults to `["opencode"]`; the Store UI passes its resolved CLI prefix (for dev runs this
may be `["bun", "run", "packages/cli/src/index.ts"]`). The plan only produces argv arrays and a
quoted preview; the caller executes the steps and then uses `claude-plugin list` (or
`listInstalledArgv()`) to mark what is installed. Uninstall is `<cli> claude-plugin uninstall <name>`.

Note: `claude-compat`'s marketplace installer only resolves relative local `source` strings
(`planLocalMarketplaceInstall`). If a cloned marketplace lists the plugin with a remote source
object, the CLI fails with `unsupported_source`; the catalog does not expose that per-plugin source,
so the Store UI can then clone the entry's `source` repo/path itself, or install the plugin directory
from the same checkout.

## How the Store UI can call it

`packages/desktop/plugins/store` is a CommonJS desktop plugin and currently carries its own JS
copy of the catalog logic. To switch it (or a future Panda Store UI) to this backend:

- **From TypeScript/Bun code** (a server handler, CLI command or Panda backend): import
  `@opencode/panda-store-catalog` directly, call `createPandaStoreCatalog().load()` once and keep
  the `CatalogLoadResult` in memory; call `queryCatalog(result.mods, …)`/`catalogFacets` on state
  changes, and `installPlanFor(mod, { cli, reposDir })` when the user confirms Install. Expose the
  result (plain JSON) to the UI.
- **From the desktop plugin host directly**: the Store plugin is CommonJS JS, so bundle this
  package first with `bun run --cwd packages/panda-store-catalog build:cjs` and
  `require(".../panda-store-catalog/dist/panda-store-catalog.cjs")`, or run it behind a small bridge.
  The CJS bundle is ~62 KB and runs under Node/Bun. When calling from inside the plugin, adapt the
  host `Http.FetchAsync` service to `FetchLike` and pass the plugin's own data folder as `cachePath`
  if the host wants the cache inside its data directory:

  ```ts
  const catalog = createPandaStoreCatalog({
    cachePath: path.join(pluginDataDir, "community-catalog.json"),
    fetch: async (url, init) => {
      const res = await Http.FetchAsync({ url, method: "GET", headers: init?.headers, timeout: 30 })
      return new Response(res.text ?? "", { status: res.status ?? 500, headers: res.headers ?? {} })
    },
  })
  ```

- **UI state to render**: `result.source` / `result.stale` / `result.warning` drive the "refreshing",
  "showing cached/starter catalog" banners; `mod.permissions.badge`, `mod.permissions.labels`,
  `mod.permissions.sees`, `mod.permissions.draws` drive the access badge and details; `mod.install.method`
  / `mod.marketplace` drive one-click vs manual install; `plan.steps` + `plan.preview` drive the
  confirmation dialog and execution; `plan.uninstall.argv` drives removal.

## Tests

```sh
cd packages/panda-store-catalog
bun test           # 70 tests, mocked fetch + local fixtures, no network
bun run typecheck  # tsc --noEmit
```

| File | Covers |
| --- | --- |
| `test/normalize.test.ts` | filtering/dedupe, permissions, categories, install specs, cache guard |
| `test/fetch.test.ts` | 200/206/304, 2-byte/4-byte UTF-8 range splits, retries, timeouts (request + stalled body), abort, changed ETag/size, max bytes, parse/empty errors |
| `test/cache.test.ts` | owner-local path resolution and env overrides, TTL, corruption, atomic overwrite, sanitization |
| `test/query.test.ts` | search, filters, categories/levels/stars, sorts, repo-fair star ordering, pagination clamping, facets, lookup |
| `test/install.test.ts` | marketplace (root + nested), direct plugin (subdir + root), failed-marketplace fallback, not-installable, shell quoting, all fallback entries |
| `test/client.test.ts` | network → cache → memo, conditional refresh, 304, stale-cache + cooldown, forced refresh, fallback + recovery, corrupt cache, write failure, `clearCache`, convenience API |

`test/fixtures/upstream-sample.json` is an upstream-shaped fixture with real-schema records plus
edge cases (archived, non-mod kinds, duplicates, missing fields, unsafe paths). The fallback catalog
in `src/fallback.json` holds real records extracted from the live catalog on 2026-12-30.
