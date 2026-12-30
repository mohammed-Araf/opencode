import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import PandaPlugin, { DEFAULT_HELPER_URL, helperUrl } from "../src/index"

const register = async () => {
  const namespaces: Tool.Namespace[] = []
  const tools: Tool.Info[] = []
  const context = {
    tool: {
      transform: (callback: (editor: unknown) => void) =>
        Effect.sync(() => {
          callback({
            namespace: (namespace: Tool.Namespace) => namespaces.push(namespace),
            add: (tool: Tool.Info) => tools.push(tool),
          })
        }),
    },
  } as unknown as Context
  // The plugin itself never touches the Scope service; the cast keeps the test context minimal.
  await Effect.runPromise(PandaPlugin.effect(context) as Effect.Effect<void>)
  return { namespaces, tools }
}

const execute = async (tool: Tool.Info, input: unknown) =>
  Effect.runPromise(
    (tool.execute as (input: unknown, context: unknown) => Effect.Effect<Tool.Result, Tool.Error>)(input, {}).pipe(
      Effect.match({
        onSuccess: (result) => ({ ok: true as const, result }),
        onFailure: (error) => ({ ok: false as const, message: error.message }),
      }),
    ),
  )

const withEnv = async (value: string | undefined, run: () => Promise<void>) => {
  const previous = process.env.PANDA_HELPER_URL
  if (value === undefined) delete process.env.PANDA_HELPER_URL
  else process.env.PANDA_HELPER_URL = value
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.PANDA_HELPER_URL
    else process.env.PANDA_HELPER_URL = previous
  }
}

describe("opencode.panda", () => {
  test("registers the panda namespace and panda.rpc tool without contacting the helper", async () => {
    let calls = 0
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        calls++
        return Response.json({ ok: true })
      },
    })
    try {
      await withEnv(`http://127.0.0.1:${server.port}/rpc`, async () => {
        const { namespaces, tools } = await register()
        expect(PandaPlugin.id).toBe("opencode.panda")
        expect(calls).toBe(0)
        expect(namespaces).toHaveLength(1)
        expect(namespaces[0]?.name).toBe("panda")
        expect(namespaces[0]?.description).toContain("never started automatically")
        expect(tools).toHaveLength(1)
        const tool = tools[0]!
        expect(tool.name).toBe("rpc")
        expect(tool.options?.namespace).toBe("panda")
        expect(tool.options?.codemode).toBe(true)
        const decode = Schema.decodeUnknownSync(tool.input as Schema.Codec<unknown, unknown>)
        expect(decode({ method: "panda.state", params: { state: "happy" } })).toEqual({
          method: "panda.state",
          params: { state: "happy" },
        })
        expect(() => decode({ params: {} })).toThrow()
        // Registering the tool must not start or contact the helper.
        expect(calls).toBe(0)
      })
    } finally {
      server.stop(true)
    }
  })

  test("panda.rpc forwards the method and params to the helper and returns its result", async () => {
    const requests: unknown[] = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const body = await request.json()
        requests.push(body)
        return Response.json({ ok: true, method: (body as { method: string }).method, result: "shown" })
      },
    })
    try {
      await withEnv(`http://127.0.0.1:${server.port}/rpc`, async () => {
        const { tools } = await register()
        const tool = tools[0]!
        const response = await execute(tool, { method: "panda.state", params: { state: "happy", bubble: "hi" } })
        expect(requests).toEqual([{ method: "panda.state", params: { state: "happy", bubble: "hi" } }])
        expect(response).toEqual({
          ok: true,
          result: {
            output: { ok: true, method: "panda.state", result: "shown" },
            content: [{ type: "text", text: JSON.stringify({ ok: true, method: "panda.state", result: "shown" }) }],
          },
        })
        await execute(tool, { method: "panda.stop" })
        expect(requests[1]).toEqual({ method: "panda.stop", params: {} })
      })
    } finally {
      server.stop(true)
    }
  })

  test("panda.rpc reports helper errors and an unreachable helper", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ ok: false, error: "no overlay" }),
    })
    let url = ""
    try {
      url = `http://127.0.0.1:${server.port}/rpc`
      await withEnv(url, async () => {
        const { tools } = await register()
        const response = await execute(tools[0]!, { method: "panda.state" })
        expect(response).toEqual({ ok: false, message: "Panda helper error: no overlay" })
      })
    } finally {
      server.stop(true)
    }
    await withEnv(url, async () => {
      const { tools } = await register()
      const response = await execute(tools[0]!, { method: "panda.state" })
      expect(response.ok).toBe(false)
      if (!response.ok) {
        expect(response.message).toContain(`Panda helper is not reachable at ${url}`)
        expect(response.message).toContain("Start packages/panda-helper/.build/panda-helper first")
      }
    })
  })

  test("PANDA_HELPER_URL is read per call and defaults to the local helper", async () => {
    await withEnv(undefined, async () => {
      expect(helperUrl()).toBe(DEFAULT_HELPER_URL)
    })
    await withEnv("http://127.0.0.1:9/custom", async () => {
      expect(helperUrl()).toBe("http://127.0.0.1:9/custom")
    })
  })
})
