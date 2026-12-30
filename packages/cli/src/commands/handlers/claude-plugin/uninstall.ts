import { EOL } from "node:os"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { uninstallClaudePlugin } from "@opencode/claude-compat/install"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands["claude-plugin"].commands.uninstall,
  Effect.fn("cli.claude-plugin.uninstall")(function* (input) {
    const global = yield* Global.Service
    const removed = yield* Effect.try({
      try: () => uninstallClaudePlugin(input.name, global.config),
      catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
    })
    if (!removed) return yield* Effect.fail(new Error(`Claude plugin is not installed: ${input.name}`))
    process.stdout.write(`Removed Claude plugin "${input.name}" from ${global.config}${EOL}`)
  }),
)
