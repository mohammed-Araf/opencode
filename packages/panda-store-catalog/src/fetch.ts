// Fetches the community Claude mods catalog from mods.aidojo.si (the catalog behind
// hellosverre/mod-store). The live catalog is tens of MB and some hosts cap one response body, so
// it is downloaded in byte ranges; a server that ignores Range and answers 200 is handled too.
// Every request carries a timeout (covering the body read) and User-Agent, transient failures are
// retried and conditional headers (ETag / Last-Modified) let a stale cache be revalidated with a 304.

import { normalizeCatalogPayload } from "./normalize"
import type { CatalogSnapshot } from "./types"
import { errorMessage, utf8ByteLength } from "./util"

export const CATALOG_URL = "https://mods.aidojo.si/mods.json"
export const CATALOG_USER_AGENT = "opencode-panda-store-catalog/0.1.0"
export const DEFAULT_TIMEOUT_MS = 20_000
export const DEFAULT_CHUNK_BYTES = 2_000_000
export const DEFAULT_RETRIES = 1
export const DEFAULT_RETRY_DELAY_MS = 250
export const DEFAULT_MAX_BYTES = 256 * 1024 * 1024

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type CatalogFetchErrorKind =
  | "timeout"
  | "network"
  | "http"
  | "parse"
  | "empty"
  | "invalid"
  | "too_large"
  | "changed"
  | "aborted"

export class CatalogFetchError extends Error {
  readonly kind: CatalogFetchErrorKind
  readonly status: number | undefined

  constructor(
    kind: CatalogFetchErrorKind,
    message: string,
    options: { readonly status?: number; readonly cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = "CatalogFetchError"
    this.kind = kind
    this.status = options.status
  }
}

export interface CatalogFetchOptions {
  readonly url?: string
  /** Injectable fetch implementation (tests pass a mock; the Store UI can adapt its host Http service). */
  readonly fetch?: FetchLike
  /** Per-request timeout in milliseconds, covering headers and body (default 20 s). */
  readonly timeoutMs?: number
  /** User-Agent header sent on every request. */
  readonly userAgent?: string
  /** Byte-range size; 0 or less downloads the catalog in one plain GET. */
  readonly chunkBytes?: number
  /** Retries per request for network errors, timeouts, 429 and 5xx responses (default 1). */
  readonly retries?: number
  readonly retryDelayMs?: number
  readonly maxBytes?: number
  readonly headers?: Readonly<Record<string, string>>
  /** Optional caller abort signal. */
  readonly signal?: AbortSignal
  /** Validators from a previous cache entry, sent on the first request only. */
  readonly etag?: string | null
  readonly lastModified?: string | null
}

export interface CatalogFetchMeta {
  readonly etag: string | null
  readonly lastModified: string | null
}

export type CatalogTextResult =
  | ({ readonly notModified: false; readonly text: string; readonly bytes: number; readonly chunks: number } & CatalogFetchMeta)
  | ({ readonly notModified: true } & CatalogFetchMeta)

export type FetchedCommunityCatalog =
  | ({
      readonly notModified: false
      readonly bytes: number
      readonly chunks: number
    } & CatalogSnapshot &
      CatalogFetchMeta)
  | ({ readonly notModified: true } & CatalogFetchMeta)

interface RawResponse {
  readonly status: number
  readonly headers: Headers
  readonly text: string
}

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init)

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504
}

function isRetryableError(error: unknown): boolean {
  return error instanceof CatalogFetchError && (error.kind === "timeout" || error.kind === "network")
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Reads a response body but rejects as soon as `signal` aborts, even if the body stream ignores it. */
function readResponseText(response: Response, signal: AbortSignal): Promise<string> {
  const aborted = () => signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
  if (signal.aborted) {
    void response.body?.cancel().catch(() => undefined)
    return Promise.reject(aborted())
  }
  return new Promise<string>((resolve, reject) => {
    const decoder = new TextDecoder()
    let text = ""
    let settled = false
    const reader = response.body?.getReader()
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", onAbort)
      if (error !== undefined) reject(error)
      else resolve(text)
    }
    const onAbort = () => {
      void reader?.cancel(aborted()).catch(() => undefined)
      finish(aborted())
    }
    signal.addEventListener("abort", onAbort, { once: true })
    if (!reader) {
      response.text().then(
        (value) => {
          if (!settled) {
            text = value
            finish()
          }
        },
        (error) => finish(error),
      )
      return
    }
    const pump = (): void => {
      reader.read().then(
        ({ done, value }) => {
          if (settled) return
          if (done) {
            text += decoder.decode()
            finish()
            return
          }
          text += decoder.decode(value, { stream: true })
          pump()
        },
        (error) => finish(error),
      )
    }
    pump()
  })
}

/** One GET whose timeout covers both receiving the response and reading its body. */
async function requestOnce(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
): Promise<RawResponse> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onAbort = () => controller.abort()
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort()
    else externalSignal.addEventListener("abort", onAbort, { once: true })
  }
  try {
    const response = await fetchImpl(url, { method: "GET", headers, signal: controller.signal, redirect: "follow" })
    const text = await readResponseText(response, controller.signal)
    return { status: response.status, headers: response.headers, text }
  } catch (error) {
    if (timedOut) throw new CatalogFetchError("timeout", `The catalog request timed out after ${timeoutMs} ms`, { cause: error })
    if (externalSignal?.aborted) throw new CatalogFetchError("aborted", "The catalog request was aborted", { cause: error })
    throw new CatalogFetchError("network", `Could not reach the catalog server: ${errorMessage(error)}`, { cause: error })
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener("abort", onAbort)
  }
}

async function requestWithRetry(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
  options: { readonly timeoutMs: number; readonly retries: number; readonly retryDelayMs: number; readonly signal?: AbortSignal },
): Promise<RawResponse> {
  let lastError: unknown
  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    try {
      const response = await requestOnce(fetchImpl, url, headers, options.timeoutMs, options.signal)
      if (attempt >= options.retries || !isRetryableStatus(response.status)) return response
    } catch (error) {
      lastError = error
      if (attempt >= options.retries || !isRetryableError(error)) throw error
    }
    if (options.retryDelayMs > 0) await sleep(options.retryDelayMs)
  }
  throw lastError instanceof Error ? lastError : new CatalogFetchError("network", String(lastError))
}

/**
 * Downloads the raw catalog JSON. Returns `{ notModified: true }` when the conditional request is
 * answered with 304 (the cached copy is still current). Throws CatalogFetchError on failure.
 */
export async function fetchCatalogText(options: CatalogFetchOptions = {}): Promise<CatalogTextResult> {
  const url = options.url ?? CATALOG_URL
  const fetchImpl = options.fetch ?? defaultFetch
  const timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  const retries = options.retries === undefined ? DEFAULT_RETRIES : Math.max(0, Math.trunc(options.retries))
  const retryDelayMs = options.retryDelayMs === undefined ? DEFAULT_RETRY_DELAY_MS : Math.max(0, Math.trunc(options.retryDelayMs))
  const userAgent = options.userAgent?.trim() || CATALOG_USER_AGENT
  const maxBytes = positiveInteger(options.maxBytes, DEFAULT_MAX_BYTES)
  const chunkBytes = options.chunkBytes === undefined ? DEFAULT_CHUNK_BYTES : Math.trunc(options.chunkBytes)
  const chunked = chunkBytes > 0
  const maxChunks = chunked ? Math.ceil(maxBytes / chunkBytes) + 4 : 1

  let start = 0
  let total: number | null = null
  let text = ""
  let chunks = 0
  let etag: string | null = options.etag ?? null
  let lastModified: string | null = options.lastModified ?? null
  let firstResponse = true

  while (true) {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Accept-Encoding": "identity",
      "User-Agent": userAgent,
      ...(options.headers ?? {}),
    }
    if (chunked) headers.Range = `bytes=${start}-${start + chunkBytes - 1}`
    if (firstResponse) {
      if (options.etag) headers["If-None-Match"] = options.etag
      if (options.lastModified) headers["If-Modified-Since"] = options.lastModified
    }

    const response = await requestWithRetry(fetchImpl, url, headers, {
      timeoutMs,
      retries,
      retryDelayMs,
      signal: options.signal,
    })

    if (response.status === 304) {
      if (!firstResponse) throw new CatalogFetchError("http", "Unexpected 304 Not Modified during a ranged download", { status: 304 })
      return {
        notModified: true,
        etag: response.headers.get("etag") ?? etag,
        lastModified: response.headers.get("last-modified") ?? lastModified,
      }
    }

    chunks += 1
    if (response.status === 200) {
      const body = response.text
      if (body.trim() === "") throw new CatalogFetchError("empty", "The catalog response was empty")
      const bytes = utf8ByteLength(body)
      if (bytes > maxBytes) throw new CatalogFetchError("too_large", `The catalog is larger than the ${maxBytes} byte limit`)
      return {
        notModified: false,
        text: body,
        bytes,
        chunks,
        etag: response.headers.get("etag") ?? null,
        lastModified: response.headers.get("last-modified") ?? null,
      }
    }
    if (response.status !== 206) {
      throw new CatalogFetchError("http", `The catalog server answered HTTP ${response.status}`, { status: response.status })
    }

    const contentRange = (response.headers.get("content-range") ?? "").trim()
    const match = /^bytes\s+(\d+)-\d+\/(\d+)$/i.exec(contentRange)
    if (!match) {
      throw new CatalogFetchError("http", "The catalog server sent no readable Content-Range header", { status: 206 })
    }
    const rangeStart = Number(match[1])
    const rangeTotal = Number(match[2])
    if (!Number.isFinite(rangeTotal) || rangeTotal <= 0) {
      throw new CatalogFetchError("http", "The catalog server sent an invalid Content-Range total", { status: 206 })
    }
    if (rangeStart !== start) {
      throw new CatalogFetchError("changed", `The catalog range started at byte ${rangeStart} instead of byte ${start}`)
    }
    if (rangeTotal > maxBytes) {
      throw new CatalogFetchError("too_large", `The catalog is ${rangeTotal} bytes, above the ${maxBytes} byte limit`)
    }
    if (total === null) total = rangeTotal
    else if (total !== rangeTotal) throw new CatalogFetchError("changed", "The catalog changed size while it was downloading")

    const responseEtag = response.headers.get("etag")
    if (firstResponse) {
      etag = responseEtag ?? null
      lastModified = response.headers.get("last-modified") ?? lastModified
    } else if (responseEtag && etag && responseEtag !== etag) {
      throw new CatalogFetchError("changed", "The catalog changed while it was downloading")
    }
    firstResponse = false

    const isLast = start + chunkBytes >= total
    // A range that ends mid-character decodes its tail as U+FFFD; drop it and re-request from the
    // first byte that was not read whole.
    const whole = isLast ? response.text : response.text.replace(/\uFFFD+$/u, "")
    if (whole === "") {
      throw new CatalogFetchError("empty", `The catalog chunk at byte ${start} had no complete character; use a larger chunkBytes`)
    }
    text += whole
    if (utf8ByteLength(text) > maxBytes) {
      throw new CatalogFetchError("too_large", `The catalog is larger than the ${maxBytes} byte limit`)
    }
    if (isLast) break
    start += utf8ByteLength(whole)
    if (chunks >= maxChunks) throw new CatalogFetchError("too_large", "The catalog download exceeded the chunk limit")
  }

  return { notModified: false, text, bytes: utf8ByteLength(text), chunks, etag, lastModified }
}

export function parseCatalogJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new CatalogFetchError("parse", "The catalog is not valid JSON", { cause: error })
  }
}

/** Fetches, parses and normalizes the community catalog. Throws CatalogFetchError on failure. */
export async function fetchCommunityCatalog(options: CatalogFetchOptions = {}): Promise<FetchedCommunityCatalog> {
  const fetched = await fetchCatalogText(options)
  if (fetched.notModified) return fetched
  const normalized = normalizeCatalogPayload(parseCatalogJson(fetched.text))
  if (normalized.mods.length === 0) throw new CatalogFetchError("empty", "The catalog contained no mods")
  return {
    notModified: false,
    generatedAt: normalized.generatedAt,
    claudeVersion: normalized.claudeVersion,
    repoCount: normalized.repoCount,
    mods: normalized.mods,
    etag: fetched.etag,
    lastModified: fetched.lastModified,
    bytes: fetched.bytes,
    chunks: fetched.chunks,
  }
}
