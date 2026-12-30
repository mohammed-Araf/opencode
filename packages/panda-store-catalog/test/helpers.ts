// Test helpers: a strict fixture fetch mock (fails the test if an unexpected URL is requested)
// and a small normalized-mod factory for query/install tests.

import { expect } from "bun:test"
import type { CatalogInstallSpec, CatalogMod, ModPermissions } from "../src"

export interface FetchCall {
  readonly url: string
  readonly headers: Record<string, string>
  readonly method: string | undefined
}

type Handler = (call: FetchCall) => Response | Promise<Response>

/** A fetch mock that records every request and serves responses from `handler`. */
export function mockFetch(handler: Handler): { fetch: (input: string, init?: RequestInit) => Promise<Response>; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const rawHeaders = init?.headers ?? {}
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(rawHeaders as Record<string, string>)) headers[key.toLowerCase()] = String(value)
    const call: FetchCall = { url: String(input), headers, method: init?.method }
    calls.push(call)
    return handler(call)
  }
  return { fetch, calls }
}

/** A fetch that must never be called (tests that only read cache/fallback). */
export function forbiddenFetch(): (input: string, init?: RequestInit) => Promise<Response> {
  return (input) => {
    throw new Error(`unexpected network request to ${String(input)}`)
  }
}

/** JSON response helper. */
export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

/** Fetch handler that serves `bytes` as 206 byte ranges of `chunkSize`, ignoring If-None-Match unless set. */
export function rangeHandler(bytes: Uint8Array, options: { readonly chunkSize?: number; readonly etag?: string } = {}): Handler {
  const etag = options.etag ?? '"fixture-etag"'
  return (call) => {
    if (call.headers["if-none-match"] === etag) {
      return new Response(null, { status: 304, headers: { etag } })
    }
    const range = call.headers["range"]
    let start = 0
    let end = bytes.length - 1
    if (range) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(range)
      if (!match) return new Response("bad range", { status: 416 })
      start = Number(match[1])
      end = Math.min(Number(match[2]), bytes.length - 1)
    }
    const slice = bytes.slice(start, end + 1)
    if (slice.length === 0) return new Response(null, { status: 416, headers: { "content-range": `bytes */${bytes.length}` } })
    return new Response(slice, {
      status: 206,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-range": `bytes ${start}-${end}/${bytes.length}`,
        etag,
      },
    })
  }
}

export const EMPTY_INSTALL: CatalogInstallSpec = {
  installable: false,
  method: "none",
  repo: "acme/mod",
  cloneUrl: "https://github.com/acme/mod.git",
  directory: "",
  pluginName: null,
  marketplaceName: null,
  marketplaceFailed: false,
}

export const READ_ONLY_PERMISSIONS: ModPermissions = {
  level: 1,
  levelName: "reads",
  badge: "Reads",
  labels: ["reads files"],
  sees: [],
  draws: [],
  known: true,
}

export function makeMod(overrides: Partial<CatalogMod> & { readonly id: string; readonly name?: string }): CatalogMod {
  const colon = overrides.id.indexOf(":")
  const path = colon >= 0 ? overrides.id.slice(colon + 1) : ""
  const repo = overrides.repo ?? (colon > 0 ? overrides.id.slice(0, colon) : "acme/mod")
  const name = overrides.name ?? (path.split("/").pop() || "mod")
  const permissions = overrides.permissions ?? READ_ONLY_PERMISSIONS
  const base: CatalogMod = {
    id: overrides.id,
    name,
    description: "Test mod",
    author: "Acme",
    category: "general",
    permissions,
    repo,
    source: {
      kind: "github",
      url: `https://github.com/${repo}`,
      homepage: null,
      path: ".",
      commit: null,
      branch: "main",
      license: null,
    },
    install: { ...EMPTY_INSTALL, repo },
    stars: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    validate: "passed",
    tags: [],
    marketplace: null,
  }
  return { ...base, ...overrides, permissions: overrides.permissions ?? base.permissions }
}

export function expectHeaders(call: FetchCall | undefined): void {
  expect(call).toBeDefined()
  expect(call!.headers["user-agent"]).toContain("opencode-panda-store-catalog/")
  expect(call!.headers["accept"]).toBe("application/json")
  expect(call!.headers["accept-encoding"]).toBe("identity")
}

/** 2-byte and 4-byte UTF-8 text used to exercise range splits in the middle of a character. */
export const MULTIBYTE_TEXT = "aé€😀z"
