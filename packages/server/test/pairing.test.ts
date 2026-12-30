import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Flag } from "@opencode/core/flag"
import { Context, Effect, Layer, Option } from "effect"
import { HttpEffect, HttpRouter, HttpServer, HttpServerRequest } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerPairing } from "../src/pairing"
import { createRoutes } from "../src/routes"

const password = `Basic ${btoa("opencode:secret")}`
const session = (token: string) => `Basic ${btoa(`opencode:${token}`)}`

interface RequestInit {
  readonly method?: string
  readonly authorization?: string
  readonly headers?: Record<string, string>
  readonly body?: unknown
}

interface Body<T> {
  readonly body: T
}

const parsed = <T>(response: Body<unknown>) => response.body as T

const routes = Effect.fnUntraced(function* (options: { urls?: ReadonlyArray<string>; flags?: string } = {}) {
  const tmp = yield* tmpdirScoped("opencode-pairing-")
  const project = path.join(tmp.path, "project")
  yield* Effect.promise(() => fs.mkdir(project, { recursive: true }))
  const layer = createRoutes(
    {
      app: { channel: "dev", version: "test-version" },
      password: "secret",
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    },
    () => options.urls ?? [],
  ).pipe(Layer.provide(HttpServer.layerServices))
  const building = Layer.build(layer)
  const context = yield* options.flags === undefined
    ? building
    : building.pipe(Effect.provideService(Flag.Overrides, options.flags))

  const request = (pathname: string, init: RequestInit = {}) =>
    Effect.promise(async () => {
      const handler = Context.get(context, HttpRouter.HttpRouter)
        .asHttpEffect()
        .pipe(
          Effect.updateService(HttpServerRequest.HttpServerRequest, (request) =>
            request.modify({ remoteAddress: Option.some("127.0.0.1") }),
          ),
          HttpEffect.toWebHandlerWith(context),
        )
      const response = await handler(
        new Request(new URL(pathname, "http://127.0.0.1:4096"), {
          method: init.method ?? "GET",
          headers: {
            host: "127.0.0.1:4096",
            ...(init.body === undefined ? {} : { "content-type": "application/json" }),
            ...(init.authorization ? { authorization: init.authorization } : {}),
            ...(init.headers ?? {}),
          },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
          redirect: "manual",
        }),
      )
      const text = await response.text()
      let body: unknown = undefined
      if (text) {
        try {
          body = JSON.parse(text)
        } catch {
          body = text
        }
      }
      return { status: response.status, headers: response.headers, body, text }
    })

  return {
    request,
    context,
    directory: project,
    pairing: Context.get(context, ServerPairing.Service),
  }
})

it.live("pairing codes are unique, expire after five minutes, and can be consumed once", () =>
  Effect.gen(function* () {
    const { pairing } = yield* routes()
    const codes = new Set<string>()
    for (let i = 0; i < 16; i++) {
      const issued = yield* pairing.issue()
      expect(issued.expires_in).toBe(300)
      expect(issued.code).toMatch(/^[A-Za-z0-9_-]{22}$/)
      codes.add(issued.code)
    }
    expect(codes.size).toBe(16)

    const first = yield* pairing.issue()
    expect(yield* pairing.consume(first.code)).toBe(true)
    expect(yield* pairing.consume(first.code)).toBe(false)
    expect(yield* pairing.consume("not-a-code")).toBe(false)

    const second = yield* pairing.issue()
    expect(second.code).not.toBe(first.code)
    expect(yield* pairing.consume(second.code)).toBe(true)
  }),
)

it.live("pairing links redeem once: HTML navigation redirects without consuming, JSON returns a session token", () =>
  Effect.gen(function* () {
    const { request } = yield* routes()

    const rejected = yield* request("/api/pair", { method: "POST" })
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get("www-authenticate")).toBe('Basic realm="Secure Area"')

    const pair1 = yield* request("/api/pair", { method: "POST", authorization: password })
    expect(pair1.status).toBe(200)
    const code = parsed<{ code: string; expires_in: number }>(pair1)
    expect(code.expires_in).toBe(300)
    expect(code.code).toMatch(/^[A-Za-z0-9_-]{22}$/)
    const pair2 = yield* request("/api/pair", { method: "POST", authorization: password })
    expect(parsed<{ code: string }>(pair2).code).not.toBe(code.code)

    // A browser opening the link (even from another site) is sent to the web app fragment;
    // the code is not consumed and no cookie is set.
    const browser = yield* request(`/auth/connect/${code.code}`, {
      headers: {
        accept: "text/html,application/xhtml+xml",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
      },
    })
    expect(browser.status).toBe(302)
    expect(browser.headers.get("location")).toBe(`/#pair=${encodeURIComponent(code.code)}`)
    expect(browser.headers.get("cache-control")).toBe("no-store")
    expect(browser.headers.get("set-cookie")).toBeNull()

    // The web app redeems the same code as JSON; the link itself is the credential.
    const redeemed = yield* request(`/auth/connect/${code.code}`, { headers: { accept: "application/json" } })
    expect(redeemed.status).toBe(200)
    const token = parsed<{ token: string }>(redeemed).token
    expect(typeof token).toBe("string")
    expect(token.length).toBeGreaterThan(0)

    // Single use: the code is spent, and unknown codes fail the same way.
    const spent = yield* request(`/auth/connect/${code.code}`, { headers: { accept: "application/json" } })
    expect(spent.status).toBe(401)
    expect(parsed<{ _tag: string; message: string }>(spent)).toMatchObject({
      _tag: "UnauthorizedError",
      message: "Pairing link expired or already used",
    })
    expect((yield* request("/auth/connect/unknown", { headers: { accept: "application/json" } })).status).toBe(401)

    // The paired session token works anywhere the password does, including minting another pairing code.
    const paired = session(token)
    expect((yield* request("/api/info", { authorization: paired })).status).toBe(200)
    const third = yield* request("/api/pair", { method: "POST", authorization: paired })
    expect(third.status).toBe(200)
    expect(parsed<{ code: string }>(third).code).toMatch(/^[A-Za-z0-9_-]{22}$/)

    // It must use the opencode username and the exact signature.
    expect((yield* request("/api/info", { authorization: `Basic ${btoa(`other:${token}`)}` })).status).toBe(401)
    expect((yield* request("/api/info", { authorization: session(`${token}x`) })).status).toBe(401)
  }),
)

it.live("session list and access work for password and paired sessions independently of the Panda no_project flag", () =>
  Effect.gen(function* () {
    for (const flags of ["no_project", "-no_project"]) {
      const { request, directory } = yield* routes({ flags })
      const enabled = flags === "no_project"

      const flagUrl = `/api/experimental/flag?location[directory]=${encodeURIComponent(directory)}`
      const flag = yield* request(flagUrl, { authorization: password })
      expect(flag.status, flags).toBe(200)
      expect(parsed<{ data: { no_project: boolean } }>(flag).data.no_project, flags).toBe(enabled)

      const title = `listed-${flags}`
      const created = yield* request("/api/session", {
        method: "POST",
        authorization: password,
        body: { title, location: { directory } },
      })
      expect(created.status, flags).toBe(200)
      const id = parsed<{ data: { id: string } }>(created).data.id
      expect(typeof id).toBe("string")

      const byPassword = yield* request("/api/session", { authorization: password })
      expect(byPassword.status, flags).toBe(200)
      const passwordList = parsed<{ data: Array<{ id: string }> }>(byPassword).data
      expect(passwordList.map((item) => item.id), flags).toContain(id)

      const opened = yield* request(`/api/session/${id}`, { authorization: password })
      expect(opened.status, flags).toBe(200)
      expect(parsed<{ data: { id: string; title: string } }>(opened).data, flags).toMatchObject({ id, title })

      // Pair a device while the Panda flag is in this state, then use the paired token for the same sessions.
      const pair = yield* request("/api/pair", { method: "POST", authorization: password })
      expect(pair.status, flags).toBe(200)
      const code = parsed<{ code: string }>(pair).code
      const redeemed = yield* request(`/auth/connect/${code}`, { headers: { accept: "application/json" } })
      expect(redeemed.status, flags).toBe(200)
      const paired = session(parsed<{ token: string }>(redeemed).token)

      const byPair = yield* request("/api/session", { authorization: paired })
      expect(byPair.status, flags).toBe(200)
      expect(parsed<{ data: Array<{ id: string }> }>(byPair).data.map((item) => item.id), flags).toContain(id)
      const openedByPair = yield* request(`/api/session/${id}`, { authorization: paired })
      expect(openedByPair.status, flags).toBe(200)
      expect(parsed<{ data: { id: string; title: string } }>(openedByPair).data, flags).toMatchObject({ id, title })

      // Session access still requires credentials.
      expect((yield* request("/api/session", {})).status, flags).toBe(401)
      expect((yield* request(`/api/session/${id}`, {})).status, flags).toBe(401)
    }
  }),
)

it.live("the advertised HTTPS tunnel URL pairs over the relay host and reaches sessions with the paired token", () =>
  Effect.gen(function* () {
    const { request, directory } = yield* routes({
      urls: ["http://127.0.0.1:4096", "https://demo.opentunnel.xyz"],
    })

    const info = yield* request("/api/info", { authorization: password })
    expect(info.status).toBe(200)
    const urls = parsed<{ urls: Array<string> }>(info).urls
    expect(urls).toEqual(["http://127.0.0.1:4096", "https://demo.opentunnel.xyz"])
    const tunnel = new URL(urls.find((url) => url.startsWith("https://"))!)
    expect(tunnel.origin).toBe("https://demo.opentunnel.xyz")

    // Pair over the tunnel origin: the link carries the HTTPS host, not the loopback address.
    const pair = yield* request("/api/pair", { method: "POST", authorization: password })
    const code = parsed<{ code: string }>(pair).code
    const link = new URL(`/auth/connect/${code}`, tunnel)
    expect(link.href).toBe(`https://demo.opentunnel.xyz/auth/connect/${code}`)

    // Tunnel traffic arrives at the local server with the tunnel Host header.
    const viaTunnel = { host: tunnel.host, accept: "application/json" }
    const redeemed = yield* request(link.pathname, { headers: viaTunnel })
    expect(redeemed.status).toBe(200)
    const paired = session(parsed<{ token: string }>(redeemed).token)
    const tunnelHeaders = { host: tunnel.host }

    const tunnelInfo = yield* request("/api/info", { authorization: paired, headers: tunnelHeaders })
    expect(tunnelInfo.status).toBe(200)
    expect(parsed<{ urls: Array<string> }>(tunnelInfo).urls).toEqual(urls)

    const created = yield* request("/api/session", {
      method: "POST",
      authorization: password,
      body: { title: "over-tunnel", location: { directory } },
    })
    const id = parsed<{ data: { id: string } }>(created).data.id
    const listed = yield* request("/api/session", { authorization: paired, headers: tunnelHeaders })
    expect(listed.status).toBe(200)
    expect(parsed<{ data: Array<{ id: string }> }>(listed).data.map((item) => item.id)).toContain(id)
    expect(
      (yield* request(`/api/session/${id}`, { authorization: paired, headers: tunnelHeaders })).status,
    ).toBe(200)

    // Browser navigation through the tunnel redirects to a root-relative fragment, so the phone stays on HTTPS.
    const pairAgain = yield* request("/api/pair", { method: "POST", authorization: password })
    const browserCode = parsed<{ code: string }>(pairAgain).code
    const browser = yield* request(`/auth/connect/${browserCode}`, {
      headers: { host: tunnel.host, accept: "text/html" },
    })
    expect(browser.status).toBe(302)
    expect(browser.headers.get("location")).toBe(`/#pair=${encodeURIComponent(browserCode)}`)
    expect(browser.headers.get("set-cookie")).toBeNull()
  }),
)
