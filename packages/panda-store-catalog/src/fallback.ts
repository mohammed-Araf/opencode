// Small built-in catalog used when the upstream catalog cannot be reached and no cache exists.
// The records are real entries from mods.aidojo.si/mods.json (generated 2026-12-28), kept in the
// upstream payload shape and normalized through the same code path as live data.

import fallbackPayload from "./fallback.json"
import { normalizeCatalogPayload } from "./normalize"
import type { CatalogMod, CatalogSnapshot } from "./types"

export const FALLBACK_UPSTREAM_URL = "https://mods.aidojo.si/mods.json"

export const FALLBACK_CATALOG: CatalogSnapshot = normalizeCatalogPayload(fallbackPayload)
export const FALLBACK_MODS: readonly CatalogMod[] = FALLBACK_CATALOG.mods
