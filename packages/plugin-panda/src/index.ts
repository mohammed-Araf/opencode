import { define } from "@opencode/plugin/effect/plugin"
import { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"

const PANDA_URL = process.env.PANDA_HELPER_URL ?? "http://127.0.0.1:43123/rpc"

const Input = Schema.Struct({
  method: Schema.String.annotate({
    description:
      "Panda helper method, e.g. state, panda.state, panda.ask, draw.create, draw.update, draw.remove, draw.clear, sticker.show, timer.start, timer.list, timer.cancel, timer.pause, timer.resume, timer.snooze, alarm.set, sound.play, events.list, events.ack, panda.stop.",
  }),
  params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)).annotate({
    description:
      "Method parameters. Examples: panda.state {state:'listening',bubble:'...'}, draw.create {kind:'circle',x,y,r,style:{stroke:'#ff3b30',width:5}}, timer.start {duration:'10m',label:'tea',actions:[{type:'sound',sound:'chime'}]}, sound.play {sound:'chime'}.",
  }),
})

async function callHelper(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(PANDA_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    })
  } catch (error) {
    throw new Error(
      `Panda helper is not reachable at ${PANDA_URL}. Start packages/panda-helper/.build/panda-helper first. ${String(error)}`,
    )
  }
  if (!response.ok) throw new Error(`Panda helper HTTP ${response.status}`)
  const result = (await response.json()) as Record<string, unknown>
  if (result.ok === false) throw new Error(`Panda helper error: ${String(result.error ?? "unknown")}`)
  return result
}

export default define({
  id: "opencode.panda",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.tool.transform((editor) => {
      editor.namespace({
        name: "panda",
        description:
          "Panda is the user's cute on-screen desktop companion: draws annotations and live stickers on the overlay, points at found targets, asks cloud questions, runs visible timers/alarms, plays sounds, and reports/controls its animation state. Use Panda for visual feedback and timed actions.",
      })
      editor.add({
        name: "rpc",
        description:
          "Call the Panda overlay helper. Use panda.state to show listening/thinking/working/found/question/success/sad/angry/sleepy feedback; draw.create for shapes (circle, arrow, rect, highlight, text, cloud, note, focus, underline, check, cross, star, polygon, path, sticker); sticker.show for live stickers; timer.start/alarm.set for timers with sound/YouTube actions; sound.play for sounds; events.list to collect due open_url/play_media actions.",
        input: Input,
        output: Schema.Record(Schema.String, Schema.Unknown),
        options: { namespace: "panda", codemode: true },
        execute: (input) =>
          Effect.tryPromise({
            try: () => callHelper(input.method, (input.params ?? {}) as Record<string, unknown>),
            catch: (error) => new Tool.Error({ message: error instanceof Error ? error.message : String(error), error }),
          }).pipe(
            Effect.map((result) => ({
              output: result,
              content: [{ type: "text" as const, text: JSON.stringify(result) }],
            })),
          ),
      })
    })
  }),
})
