// Owner-local locations for Panda Store data. Nothing here writes to the repo or a system-wide
// path: by default files live under the user's XDG data folder, following OpenCode's global data
// root (~/.local/share/opencode on macOS/Linux).

import os from "node:os"
import path from "node:path"

export const STORE_DIR_NAME = "panda-store"
export const CACHE_FILE_NAME = "catalog.json"
export const REPOS_DIR_NAME = "repos"

export interface StorePathOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly home?: string
}

/** User-local Panda Store data folder. Override with `PANDA_STORE_DATA_DIR`. */
export function defaultStoreDataDir(options: StorePathOptions = {}): string {
  const env = options.env ?? process.env
  const override = env.PANDA_STORE_DATA_DIR?.trim()
  if (override) return path.resolve(override)
  const home = options.home ?? os.homedir()
  const xdgData = env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share")
  return path.join(xdgData, "opencode", STORE_DIR_NAME)
}

/**
 * Owner-local JSON cache file: `$PANDA_STORE_CATALOG_CACHE`, else
 * `<data dir>/catalog.json` (`~/.local/share/opencode/panda-store/catalog.json`).
 */
export function defaultCachePath(options: StorePathOptions = {}): string {
  const env = options.env ?? process.env
  const override = env.PANDA_STORE_CATALOG_CACHE?.trim()
  if (override) return path.resolve(override)
  return path.join(defaultStoreDataDir(options), CACHE_FILE_NAME)
}

/** Folder shallow-cloned marketplace/plugin checkouts are cloned into by install plans. */
export function defaultReposDir(options: StorePathOptions = {}): string {
  return path.join(defaultStoreDataDir(options), REPOS_DIR_NAME)
}
