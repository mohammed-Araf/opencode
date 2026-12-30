import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { location } from "./fixture/location"
import { it } from "./lib/effect"

const ref = location({ directory: AbsolutePath.make("test") })
const layer = AppNodeBuilder.build(LayerNode.group([Provider.node, Model.node]), [
  Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(ref))),
])

it.effect("Panda fork exposes a built-in off variant for OpenCode Go DeepSeek Flash", () =>
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const models = yield* Model.Service
    const providerID = Provider.ID.make("opencode-go")
    const modelID = Model.ID.make("deepseek-v4.1-flash")
    yield* providers.transform((editor) => {
      editor.update(providerID, () => {})
      editor.models.update(providerID, modelID, (model) => {
        model.variants = [
          { id: Model.VariantID.make("low"), settings: { reasoningEffort: "low" } },
          { id: Model.VariantID.make("high"), settings: { reasoningEffort: "high" } },
        ]
      })
    })
    const model = yield* models.get(providerID, modelID)
    expect(model).toBeDefined()
    const off = model?.variants.find((variant) => variant.id === "off")
    expect(off).toBeDefined()
    expect(off?.settings).toEqual({ reasoningEffort: "none" })
    expect(model?.variants.some((variant) => variant.id === "low")).toBe(true)
    expect(model?.variants.some((variant) => variant.id === "high")).toBe(true)
  }).pipe(Effect.provide(layer)),
)
