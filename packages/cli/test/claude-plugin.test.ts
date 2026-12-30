import { NodeServices } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Console, Effect, Option, Stdio } from "effect"
import { Commands } from "../src/commands/commands"
import { formatInstalledClaudePlugins } from "../src/commands/handlers/claude-plugin/list"
import { Runtime } from "../src/framework/runtime"

test("formats installed Claude plugins with their source", () => {
  expect(formatInstalledClaudePlugins([])).toBe("")
  expect(
    formatInstalledClaudePlugins([
      {
        name: "alpha",
        version: "1.2.3",
        directory: "/plugins/alpha",
        files: [],
        mcpServers: [],
        marketplace: "local-market",
      },
      { name: "beta-long", directory: "/plugins/beta-long", files: [], mcpServers: [] },
    ]),
  ).toBe(
    [
      "NAME       VERSION  SOURCE",
      "alpha      1.2.3    marketplace:local-market",
      "beta-long  -        /plugins/beta-long",
    ].join("\n"),
  )
})

test("claude-plugin subcommands parse their arguments", async () => {
  const [install, installWithoutName, uninstall, list] = await Promise.all([
    run(["claude-plugin", "install", "/tmp/market", "alpha"]),
    run(["claude-plugin", "install", "/tmp/market"]),
    run(["claude-plugin", "uninstall", "alpha"]),
    run(["claude-plugin", "list"]),
  ])
  expect(install.calls).toEqual([
    { command: "claude-plugin install", input: { path: "/tmp/market", plugin: Option.some("alpha") } },
  ])
  expect(installWithoutName.calls).toEqual([
    { command: "claude-plugin install", input: { path: "/tmp/market", plugin: Option.none() } },
  ])
  expect(uninstall.calls).toEqual([{ command: "claude-plugin uninstall", input: { name: "alpha" } }])
  expect(list.calls).toEqual([{ command: "claude-plugin list", input: {} }])
})

async function run(args: ReadonlyArray<string>) {
  const pages: string[] = []
  const calls: Array<{ command: string; input: unknown }> = []
  const capture = (command: string) => async () => ({
    default: (input: unknown) =>
      Effect.gen(function* () {
        calls.push({ command, input })
      }),
  })
  await Effect.runPromise(
    Runtime.run(
      Commands,
      [
        { spec: Commands.commands["claude-plugin"].commands.install.spec, load: capture("claude-plugin install") },
        { spec: Commands.commands["claude-plugin"].commands.uninstall.spec, load: capture("claude-plugin uninstall") },
        { spec: Commands.commands["claude-plugin"].commands.list.spec, load: capture("claude-plugin list") },
      ],
      { version: "test" },
    ).pipe(
      Effect.provideService(
        Console.Console,
        Object.assign(Object.create(console), { log: (page: string) => pages.push(page) }),
      ),
      Effect.provide(Stdio.layerTest({ args: Effect.succeed(args) })),
      Effect.provide(NodeServices.layer),
    ),
  )
  return { pages, calls }
}
