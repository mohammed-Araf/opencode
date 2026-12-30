import { describe, expect } from "bun:test"
import { Duration, Effect, Layer, Stream } from "effect"
import { App } from "@opencode/core/app"
import { Bus } from "@opencode/core/bus"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Instance } from "@opencode/core/instance"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { tempGlobalLayer } from "../fixture/global"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { codeModeListings, executeTool, toolDefinitions, toolIdentity } from "../lib/tool"

const unexpected = (pkg: string) =>
  Effect.fail(new Npm.InstallFailedError({ add: [pkg], dir: "", cause: new Error(`Unexpected Npm call: ${pkg}`) }))

const instances = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    const map = yield* makeLocationServiceMap(
      (ref: Location.Ref) => Instance.layer(ref, { discovery: false, replacements: bindings }),
      { idleTimeToLive: Duration.infinity },
    )
    const bindings: LayerNode.Replacements = [
      App.node.replace(App.configured({ channel: "dev" })),
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      ConfigPluginSource.node.replace(
        Layer.succeed(
          ConfigPluginSource.Service,
          ConfigPluginSource.Service.of({ operations: () => Effect.succeed([]), changes: () => Stream.never }),
        ),
      ),
      Npm.node.replace(
        Layer.succeed(
          Npm.Service,
          Npm.Service.of({
            add: unexpected,
            resolve: (name) => Effect.succeed({ directory: "", name }),
            check: () => Effect.succeed(false),
            update: unexpected,
            follows: () => Effect.succeed(false),
            reject: () => Effect.succeed(false),
            which: () => Effect.undefined,
          }),
        ),
      ),
      LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
      Instance.node.replace(
        Layer.succeed(Instance.Service, { provide: (session) => Effect.provide(map.get(session.location)) }),
      ),
    ]
    return map
  }),
)

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SdkPlugins.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    LocationServiceMap.node.replace(instances),
  ]),
)
const sessionID = Session.ID.make("ses_panda_test")

const inLocation = <A, E, R>(run: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const locations = yield* LocationServiceMap.Service
    return yield* run.pipe(
      Effect.scoped,
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
    )
  })

describe("Panda plugin wiring", () => {
  it.live("loads opencode.panda as a server builtin and exposes panda.rpc in Code Mode with no config", () =>
    inLocation(
      Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const inventory = yield* plugins.list()
        const panda = inventory.find((plugin) => plugin.id === "opencode.panda")
        expect(String(panda?.id)).toBe("opencode.panda")
        expect(panda?.source).toEqual({ type: "builtin" })
        expect(panda?.features).toEqual({ server: true })
        expect(panda?.state).toEqual({ status: "active" })

        const tools = yield* Tool.Service
        const registered = yield* tools.list()
        const rpc = registered.find((tool) => tool.id === "panda_rpc")
        expect(rpc?.name).toBe("rpc")
        expect(rpc?.options?.namespace).toBe("panda")
        expect(rpc?.options?.codemode).toBe(true)
        // Namespaced Code Mode tools are not duplicated as top-level definitions.
        expect((yield* toolDefinitions(tools)).map((tool) => tool.name)).not.toContain("panda_rpc")

        const snapshot = yield* tools.snapshot()
        const paths = snapshot.codeModeCatalog ? codeModeListings(snapshot.codeModeCatalog).map((entry) => entry.path) : []
        expect(paths).toContain("panda.rpc")
        expect(snapshot.codeModeCatalog?.tools).toContainEqual(
          expect.objectContaining({ type: "namespace", name: "panda" }),
        )
      }),
    ).pipe(Effect.provideService(Flag.Overrides, undefined)),
  )

  it.live("registers the plugin without contacting or starting the Panda helper", () =>
    inLocation(
      Effect.gen(function* () {
        const previous = process.env.PANDA_HELPER_URL
        let requests = 0
        const server = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch: () => {
            requests++
            return Response.json({ ok: true })
          },
        })
        process.env.PANDA_HELPER_URL = `http://127.0.0.1:${server.port}/rpc`
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            server.stop(true)
            if (previous === undefined) delete process.env.PANDA_HELPER_URL
            else process.env.PANDA_HELPER_URL = previous
          }),
        )
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const tools = yield* Tool.Service
        const rpc = (yield* tools.list()).find((tool) => tool.id === "panda_rpc")
        expect(rpc).toBeDefined()
        yield* Effect.sleep("20 millis")
        expect(requests).toBe(0)
      }),
    ).pipe(Effect.provideService(Flag.Overrides, undefined)),
  )

  it.live("runs panda.rpc from Code Mode against a helper on PANDA_HELPER_URL", () =>
    inLocation(
      Effect.gen(function* () {
        const requests: unknown[] = []
        const server = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch: async (request) => {
            requests.push(await request.json())
            return Response.json({ ok: true, shown: true })
          },
        })
        const previous = process.env.PANDA_HELPER_URL
        process.env.PANDA_HELPER_URL = `http://127.0.0.1:${server.port}/rpc`
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            server.stop(true)
            if (previous === undefined) delete process.env.PANDA_HELPER_URL
            else process.env.PANDA_HELPER_URL = previous
          }),
        )

        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const tools = yield* Tool.Service
        const result = yield* executeTool(tools, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-panda-rpc",
            name: "execute",
            input: {
              code: 'return await tools.panda.rpc({ method: "panda.state", params: { state: "happy", bubble: "hi" } })',
            },
          },
        })
        expect(result.status).toBe("completed")
        expect(requests).toEqual([{ method: "panda.state", params: { state: "happy", bubble: "hi" } }])
        expect(result.content?.[0]).toMatchObject({ type: "text" })
        if (result.content?.[0]?.type === "text") expect(result.content[0].text).toContain('"shown":true')
      }),
    ).pipe(Effect.provideService(Flag.Overrides, undefined)),
  )
})
