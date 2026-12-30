import { describe, expect, test } from "bun:test"
import {
  CATALOG_URL,
  CATALOG_USER_AGENT,
  CatalogFetchError,
  DEFAULT_CHUNK_BYTES,
  fetchCatalogText,
  fetchCommunityCatalog,
  parseCatalogJson,
} from "../src"
import fixture from "./fixtures/upstream-sample.json"
import { MULTIBYTE_TEXT, expectHeaders, jsonResponse, mockFetch, rangeHandler } from "./helpers"

async function catchFetchError(promise: Promise<unknown>): Promise<CatalogFetchError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(CatalogFetchError)
    return error as CatalogFetchError
  }
  throw new Error("expected the fetch to reject")
}

const unicodePayload = JSON.stringify({
  generated: "2026-12-28T09:47:24.983Z",
  claudeVersion: "2.1.358",
  repos: 1,
  mods: [
    {
      id: "uni/repo:mod",
      name: "unicode-mod",
      repo: "uni/repo",
      kind: "mod",
      description: MULTIBYTE_TEXT.repeat(4),
      reach: { level: 0, name: "draws and remembers", labels: ["draws"] },
    },
  ],
})

describe("fetchCatalogText", () => {
  test("single 200 response carries timeout-friendly headers and no Range when chunking is off", async () => {
    const body = JSON.stringify({ mods: [] })
    const mock = mockFetch(() =>
      jsonResponse({ mods: [] }, 200, { etag: '"v1"', "last-modified": "Mon, 28 Dec 2026 09:47:24 GMT" }),
    )
    const result = await fetchCatalogText({ fetch: mock.fetch, chunkBytes: 0 })
    expect(result.notModified).toBe(false)
    if (result.notModified) return
    expect(result.text).toBe(body)
    expect(result.bytes).toBe(new TextEncoder().encode(body).length)
    expect(result.chunks).toBe(1)
    expect(result.etag).toBe('"v1"')
    expect(result.lastModified).toBe("Mon, 28 Dec 2026 09:47:24 GMT")
    expect(mock.calls).toHaveLength(1)
    const call = mock.calls[0]!
    expect(call.url).toBe(CATALOG_URL)
    expect(call.method).toBe("GET")
    expectHeaders(call)
    expect(call.headers["user-agent"]).toBe(CATALOG_USER_AGENT)
    expect(call.headers["range"]).toBeUndefined()
  })

  test("default request asks for the first byte range and honors user agent, headers and URL overrides", async () => {
    const mock = mockFetch(() => jsonResponse({ mods: [] }))
    const result = await fetchCatalogText({
      url: "https://catalog.example.test/mods.json",
      fetch: mock.fetch,
      userAgent: "panda-store-test/9.9",
      headers: { "X-Test": "yes" },
    })
    expect(result.notModified).toBe(false)
    expect(mock.calls).toHaveLength(1)
    const call = mock.calls[0]!
    expect(call.url).toBe("https://catalog.example.test/mods.json")
    expect(call.headers["user-agent"]).toBe("panda-store-test/9.9")
    expect(call.headers["x-test"]).toBe("yes")
    expect(call.headers["range"]).toBe(`bytes=0-${DEFAULT_CHUNK_BYTES - 1}`)
  })

  test("assembles 206 byte ranges even when a range splits a multi-byte character", async () => {
    const bytes = new TextEncoder().encode(unicodePayload)
    const mock = mockFetch(rangeHandler(bytes))
    const result = await fetchCatalogText({ fetch: mock.fetch, chunkBytes: 7, retries: 0 })
    expect(result.notModified).toBe(false)
    if (result.notModified) return
    expect(result.text).toBe(unicodePayload)
    expect(result.bytes).toBe(bytes.length)
    expect(result.chunks).toBeGreaterThan(1)
    expect(result.chunks).toBe(mock.calls.length)
    expect(result.etag).toBe('"fixture-etag"')
    expect(result.lastModified).toBeNull()
    for (const [index, call] of mock.calls.entries()) {
      expectHeaders(call)
      expect(call.headers["range"]).toMatch(/^bytes=\d+-\d+$/)
      // Conditional headers are only sent on the first request, never on follow-up ranges.
      expect(call.headers["if-none-match"]).toBeUndefined()
      if (index > 0) expect(call.headers["range"]).not.toBe(mock.calls[0]!.headers["range"])
    }
    // Every request starts on a character boundary: bodies decode cleanly.
    expect(mock.calls.length).toBeGreaterThanOrEqual(Math.ceil(bytes.length / 7))
  })

  test("sends conditional validators on the first request and handles 304 Not Modified", async () => {
    const bytes = new TextEncoder().encode(unicodePayload)
    const mock = mockFetch(rangeHandler(bytes, { etag: '"etag-current"' }))
    const result = await fetchCatalogText({
      fetch: mock.fetch,
      chunkBytes: 64,
      retries: 0,
      etag: '"etag-current"',
      lastModified: "Mon, 28 Dec 2026 09:47:24 GMT",
    })
    expect(result).toEqual({
      notModified: true,
      etag: '"etag-current"',
      lastModified: "Mon, 28 Dec 2026 09:47:24 GMT",
    })
    expect(mock.calls).toHaveLength(1)
    expect(mock.calls[0]!.headers["if-none-match"]).toBe('"etag-current"')
    expect(mock.calls[0]!.headers["if-modified-since"]).toBe("Mon, 28 Dec 2026 09:47:24 GMT")
    expect(mock.calls[0]!.headers["range"]).toBe("bytes=0-63")
  })

  test("a stale validator still downloads every range, sending If-None-Match only once", async () => {
    const bytes = new TextEncoder().encode(unicodePayload)
    const mock = mockFetch(rangeHandler(bytes, { etag: '"etag-new"' }))
    const result = await fetchCatalogText({ fetch: mock.fetch, chunkBytes: 64, retries: 0, etag: '"etag-old"' })
    expect(result.notModified).toBe(false)
    if (result.notModified) return
    expect(result.text).toBe(unicodePayload)
    expect(result.etag).toBe('"etag-new"')
    expect(mock.calls[0]!.headers["if-none-match"]).toBe('"etag-old"')
    expect(mock.calls.slice(1).every((call) => call.headers["if-none-match"] === undefined)).toBe(true)
  })

  test("retries network errors, timeouts and retryable statuses, but not 404", async () => {
    let attempts = 0
    const flaky = mockFetch(() => {
      attempts += 1
      if (attempts === 1) return Promise.reject(new TypeError("socket hang up"))
      return jsonResponse({ mods: [] })
    })
    const ok = await fetchCatalogText({ fetch: flaky.fetch, chunkBytes: 0, retries: 1, retryDelayMs: 0 })
    expect(ok.notModified).toBe(false)
    expect(flaky.calls).toHaveLength(2)

    let statusAttempts = 0
    const overloaded = mockFetch(() => {
      statusAttempts += 1
      return statusAttempts === 1 ? new Response("busy", { status: 503 }) : jsonResponse({ mods: [] })
    })
    const recovered = await fetchCatalogText({ fetch: overloaded.fetch, chunkBytes: 0, retries: 1, retryDelayMs: 0 })
    expect(recovered.notModified).toBe(false)
    expect(overloaded.calls).toHaveLength(2)

    const exhausted = mockFetch(() => new Response("busy", { status: 503 }))
    const exhaustedError = await catchFetchError(
      fetchCatalogText({ fetch: exhausted.fetch, chunkBytes: 0, retries: 1, retryDelayMs: 0 }),
    )
    expect(exhaustedError.kind).toBe("http")
    expect(exhaustedError.status).toBe(503)
    expect(exhausted.calls).toHaveLength(2)

    const notFound = mockFetch(() => new Response("nope", { status: 404 }))
    const notFoundError = await catchFetchError(fetchCatalogText({ fetch: notFound.fetch, chunkBytes: 0, retries: 2, retryDelayMs: 0 }))
    expect(notFoundError.kind).toBe("http")
    expect(notFoundError.status).toBe(404)
    expect(notFoundError.message).toContain("HTTP 404")
    expect(notFound.calls).toHaveLength(1)
  })

  test("times out a hanging request", async () => {
    const hanging = (_input: string, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal
        const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"))
        if (signal?.aborted) abort()
        else signal?.addEventListener("abort", abort, { once: true })
      })
    const started = Date.now()
    const error = await catchFetchError(fetchCatalogText({ fetch: hanging, timeoutMs: 15, retries: 0, chunkBytes: 0 }))
    expect(error.kind).toBe("timeout")
    expect(error.message).toContain("timed out after 15 ms")
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test("times out a stalled response body as well as a hanging request", async () => {
    let cancelled = false
    const stalledBody = (): Promise<Response> =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start() {
              // Never enqueue or close: the body hangs forever.
            },
            cancel() {
              cancelled = true
            },
          }),
          { status: 200 },
        ),
      )
    const error = await catchFetchError(fetchCatalogText({ fetch: stalledBody, timeoutMs: 15, retries: 0, chunkBytes: 0 }))
    expect(error.kind).toBe("timeout")
    expect(cancelled).toBe(true)
  })

  test("reports network errors, aborts, huge payloads and malformed bodies", async () => {
    const offline = mockFetch(() => Promise.reject(new TypeError("offline")))
    const offlineError = await catchFetchError(fetchCatalogText({ fetch: offline.fetch, chunkBytes: 0, retries: 0 }))
    expect(offlineError.kind).toBe("network")
    expect(offlineError.message).toContain("offline")

    const controller = new AbortController()
    controller.abort()
    const aborted = (_input: string, init?: RequestInit): Promise<Response> => {
      if (init?.signal?.aborted) return Promise.reject(new DOMException("aborted", "AbortError"))
      return Promise.resolve(jsonResponse({ mods: [] }))
    }
    const abortedError = await catchFetchError(
      fetchCatalogText({ fetch: aborted, chunkBytes: 0, retries: 0, signal: controller.signal }),
    )
    expect(abortedError.kind).toBe("aborted")

    const huge = await catchFetchError(
      fetchCatalogText({ fetch: mockFetch(() => jsonResponse({ mods: [] })).fetch, chunkBytes: 0, maxBytes: 5, retries: 0 }),
    )
    expect(huge.kind).toBe("too_large")

    const emptyBody = await catchFetchError(
      fetchCatalogText({ fetch: mockFetch(() => new Response("   ", { status: 200 })).fetch, chunkBytes: 0, retries: 0 }),
    )
    expect(emptyBody.kind).toBe("empty")

    const emptyChunk = await catchFetchError(
      fetchCatalogText({
        fetch: mockFetch(() => new Response("", { status: 206, headers: { "content-range": "bytes 0-9/20" } })).fetch,
        chunkBytes: 10,
        retries: 0,
      }),
    )
    expect(emptyChunk.kind).toBe("empty")
  })

  test("rejects missing/invalid Content-Range and catalogs that change mid-download", async () => {
    const noRange = mockFetch(() => new Response("data", { status: 206 }))
    const noRangeError = await catchFetchError(fetchCatalogText({ fetch: noRange.fetch, chunkBytes: 10, retries: 0 }))
    expect(noRangeError.kind).toBe("http")
    expect(noRangeError.message).toContain("Content-Range")

    const bytes = new TextEncoder().encode(unicodePayload)
    let calls = 0
    const changingEtag = mockFetch((call) => {
      calls += 1
      const match = /^bytes=(\d+)-(\d+)$/.exec(call.headers["range"] ?? "")
      const start = Number(match?.[1] ?? 0)
      const end = Math.min(Number(match?.[2] ?? bytes.length - 1), bytes.length - 1)
      return new Response(bytes.slice(start, end + 1), {
        status: 206,
        headers: {
          "content-range": `bytes ${start}-${end}/${bytes.length}`,
          etag: calls === 1 ? '"v1"' : '"v2"',
        },
      })
    })
    const etagError = await catchFetchError(fetchCatalogText({ fetch: changingEtag.fetch, chunkBytes: 16, retries: 0 }))
    expect(etagError.kind).toBe("changed")
    expect(changingEtag.calls).toHaveLength(2)

    let sizeCalls = 0
    const changingSize = mockFetch((call) => {
      sizeCalls += 1
      const match = /^bytes=(\d+)-(\d+)$/.exec(call.headers["range"] ?? "")
      const start = Number(match?.[1] ?? 0)
      const end = Math.min(Number(match?.[2] ?? 15), bytes.length - 1)
      const total = sizeCalls === 1 ? bytes.length : bytes.length + 1
      return new Response(bytes.slice(start, end + 1), {
        status: 206,
        headers: { "content-range": `bytes ${start}-${end}/${total}` },
      })
    })
    const sizeError = await catchFetchError(fetchCatalogText({ fetch: changingSize.fetch, chunkBytes: 16, retries: 0 }))
    expect(sizeError.kind).toBe("changed")
    expect(sizeError.message).toContain("changed size")

    const hugeRange = mockFetch(() => new Response("x", { status: 206, headers: { "content-range": "bytes 0-0/999999" } }))
    const hugeRangeError = await catchFetchError(
      fetchCatalogText({ fetch: hugeRange.fetch, chunkBytes: 10, maxBytes: 100, retries: 0 }),
    )
    expect(hugeRangeError.kind).toBe("too_large")
  })
})

describe("fetchCommunityCatalog", () => {
  test("downloads, parses and normalizes the ranged catalog", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(fixture))
    const mock = mockFetch(rangeHandler(bytes))
    const result = await fetchCommunityCatalog({ fetch: mock.fetch, chunkBytes: 512, retries: 0 })
    expect(result.notModified).toBe(false)
    if (result.notModified) return
    expect(result.generatedAt).toBe("2026-12-28T09:47:24.983Z")
    expect(result.claudeVersion).toBe("2.1.358")
    expect(result.repoCount).toBe(321)
    expect(result.mods).toHaveLength(9)
    expect(result.mods[0]!.name).toBe("status-bar")
    expect(result.bytes).toBe(bytes.length)
    expect(result.chunks).toBe(mock.calls.length)
    expect(result.chunks).toBeGreaterThan(1)
    expect(result.etag).toBe('"fixture-etag"')
  })

  test("accepts a plain 200 JSON response and forwards validators", async () => {
    const mock = mockFetch(() =>
      jsonResponse(fixture, 200, { etag: '"plain"', "last-modified": "Tue, 29 Dec 2026 23:51:28 GMT" }),
    )
    const result = await fetchCommunityCatalog({ fetch: mock.fetch, chunkBytes: 0 })
    expect(result.notModified).toBe(false)
    if (result.notModified) return
    expect(result.mods).toHaveLength(9)
    expect(result.etag).toBe('"plain"')
    expect(result.lastModified).toBe("Tue, 29 Dec 2026 23:51:28 GMT")
    expect(result.chunks).toBe(1)
  })

  test("propagates notModified and rejects unparseable or empty catalogs", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(fixture))
    const mock = mockFetch(rangeHandler(bytes, { etag: '"same"' }))
    const notModified = await fetchCommunityCatalog({ fetch: mock.fetch, etag: '"same"' })
    expect(notModified).toEqual({ notModified: true, etag: '"same"', lastModified: null })

    const badJson = await catchFetchError(
      fetchCommunityCatalog({ fetch: mockFetch(() => new Response("not json", { status: 200 })).fetch, chunkBytes: 0 }),
    )
    expect(badJson.kind).toBe("parse")

    const noMods = await catchFetchError(
      fetchCommunityCatalog({
        fetch: mockFetch(() => jsonResponse({ generated: "x", mods: [{ kind: "builtin", id: "a/b:c", name: "x", repo: "a/b" }] })).fetch,
        chunkBytes: 0,
      }),
    )
    expect(noMods.kind).toBe("empty")
    expect(noMods.message).toContain("no mods")

    const notObject = await catchFetchError(
      fetchCommunityCatalog({ fetch: mockFetch(() => jsonResponse([1, 2, 3])).fetch, chunkBytes: 0 }),
    )
    expect(notObject.kind).toBe("empty")
  })

  test("parseCatalogJson marks invalid JSON as a parse error", () => {
    expect(parseCatalogJson('{"mods":[]}')).toEqual({ mods: [] })
    let caught: unknown
    try {
      parseCatalogJson("{")
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CatalogFetchError)
    expect((caught as CatalogFetchError).kind).toBe("parse")
  })
})
