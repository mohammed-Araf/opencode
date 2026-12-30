import { describe, expect } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { Duration, Effect, Layer, Stream } from "effect"
import { App } from "@opencode/core/app"
import { Bus } from "@opencode/core/bus"
import { Command } from "@opencode/core/command"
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
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { tempGlobalLayer } from "../fixture/global"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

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

const inLocation = <A, E, R>(run: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const locations = yield* LocationServiceMap.Service
    return yield* run.pipe(
      Effect.scoped,
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
    )
  })

const withClaudeConfigDir = <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = directory
      return previous
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = previous
      }),
  )

const writeFixturePlugin = (configDir: string) =>
  Effect.promise(async () => {
    const pluginDir = path.join(configDir, "plugins", "fixture-plugin")
    await mkdir(path.join(pluginDir, ".claude-plugin"), { recursive: true })
    await mkdir(path.join(pluginDir, "commands"), { recursive: true })
    await writeFile(
      path.join(pluginDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "fixture-plugin", version: "1.0.0" }),
    )
    await writeFile(
      path.join(pluginDir, "commands", "hello.md"),
      ["---", "description: Hello from Claude", "---", "", "Say hello to $ARGUMENTS"].join("\n"),
    )
    await mkdir(path.join(configDir, "plugins"), { recursive: true })
    await writeFile(
      path.join(configDir, "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: { "fixture-plugin@test": [{ scope: "user", installPath: pluginDir, version: "1.0.0" }] },
      }),
    )
    await writeFile(
      path.join(configDir, "settings.json"),
      JSON.stringify({ enabledPlugins: { "fixture-plugin@test": true } }),
    )
  })

describe("Claude runtime plugin wiring", () => {
  it.live("loads opencode.claude-runtime as a server builtin and registers projected Claude commands", () =>
    Effect.gen(function* () {
      const configDir = yield* tmpdirScoped("opencode-claude-runtime-")
      yield* writeFixturePlugin(configDir.path)
      yield* withClaudeConfigDir(
        configDir.path,
        inLocation(
          Effect.gen(function* () {
            const plugins = yield* Plugin.Service
            yield* plugins.awaitActivation
            const inventory = yield* plugins.list()
            const runtime = inventory.find((plugin) => plugin.id === "opencode.claude-runtime")
            expect(String(runtime?.id)).toBe("opencode.claude-runtime")
            expect(runtime?.source).toEqual({ type: "builtin" })
            expect(runtime?.features).toEqual({ server: true })
            expect(runtime?.state).toEqual({ status: "active" })

            const commands = yield* Command.Service
            const hello = (yield* commands.list()).find((command) => command.name === "fixture-plugin:hello")
            expect(hello).toMatchObject({ name: "fixture-plugin:hello", description: "Hello from Claude" })
          }),
        ).pipe(Effect.provideService(Flag.Overrides, undefined)),
      )
    }),
  )

  it.live("activates cleanly when the Claude config directory is missing", () =>
    Effect.gen(function* () {
      const temp = yield* tmpdirScoped("opencode-claude-runtime-missing-")
      yield* withClaudeConfigDir(
        path.join(temp.path, "no-claude-here"),
        inLocation(
          Effect.gen(function* () {
            const plugins = yield* Plugin.Service
            yield* plugins.awaitActivation
            const runtime = (yield* plugins.list()).find((plugin) => plugin.id === "opencode.claude-runtime")
            expect(runtime?.state).toEqual({ status: "active" })
            const commands = yield* Command.Service
            expect((yield* commands.list()).some((command) => command.name.startsWith("fixture-plugin:"))).toBe(false)
          }),
        ).pipe(Effect.provideService(Flag.Overrides, undefined)),
      )
    }),
  )
})
