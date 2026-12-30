import { EOL } from "node:os"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import type { InstalledClaudePlugin } from "@opencode/claude-compat/install"
import { listInstalledClaudePlugins } from "@opencode/claude-compat/operations"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export function formatInstalledClaudePlugins(plugins: readonly InstalledClaudePlugin[]) {
  if (!plugins.length) return ""
  const rows = plugins.map((plugin) => [
    plugin.name,
    plugin.version ?? "-",
    plugin.marketplace ? `marketplace:${plugin.marketplace}` : plugin.directory,
  ])
  const table = [["NAME", "VERSION", "SOURCE"], ...rows]
  const widths = [0, 1].map((index) => Math.max(...table.map((row) => row[index].length)))
  return table.map((row) => `${row[0].padEnd(widths[0])}  ${row[1].padEnd(widths[1])}  ${row[2]}`).join(EOL)
}

export default Runtime.handler(
  Commands.commands["claude-plugin"].commands.list,
  Effect.fn("cli.claude-plugin.list")(function* () {
    const global = yield* Global.Service
    const plugins = yield* Effect.try({
      try: () => listInstalledClaudePlugins(global.config),
      catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
    })
    const output = formatInstalledClaudePlugins(plugins)
    if (!output) {
      process.stdout.write("No Claude plugins installed" + EOL)
      return
    }
    process.stdout.write(output + EOL)
  }),
)
