import { EOL } from "node:os"
import { Effect, Option } from "effect"
import { Global } from "@opencode/util/global"
import { installClaudePluginFromPath } from "@opencode/claude-compat/operations"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands["claude-plugin"].commands.install,
  Effect.fn("cli.claude-plugin.install")(function* (input) {
    const global = yield* Global.Service
    const installed = yield* Effect.try({
      try: () => installClaudePluginFromPath(input.path, global.config, Option.getOrUndefined(input.plugin)),
      catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
    })
    const details = [`${installed.files.length} files`, ...(installed.mcpServers.length ? [`${installed.mcpServers.length} MCP servers`] : [])]
    const version = installed.version ? ` v${installed.version}` : ""
    const marketplace = installed.marketplace ? ` from marketplace "${installed.marketplace}"` : ""
    process.stdout.write(
      `Installed Claude plugin "${installed.name}"${version}${marketplace} into ${global.config} (${details.join(", ")})` +
        EOL,
    )
  }),
)
