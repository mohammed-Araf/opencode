// Community Claude mods catalog backend for the Panda Store.
//
//   import { createPandaStoreCatalog, queryCatalog, installPlanFor } from "@opencode/panda-store-catalog"
//
//   const catalog = createPandaStoreCatalog()
//   const result = await catalog.load()              // network -> cache -> stale cache -> fallback
//   const page = queryCatalog(result.mods, { query: "pane", filter: "installable", page: 0 })
//   const plan = installPlanFor(page.items[0]!)      // git clone + opencode claude-plugin install

export * from "./types"
export * from "./util"
export * from "./normalize"
export * from "./fetch"
export * from "./paths"
export * from "./cache"
export * from "./fallback"
export * from "./query"
export * from "./install"
export * from "./client"
