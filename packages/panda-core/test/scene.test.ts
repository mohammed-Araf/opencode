import { describe, expect, test } from "bun:test"
import { Scene, SceneError } from "../src/scene"

describe("Panda scene", () => {
  test("creates and lists primitives in layer order", () => {
    let now = 100
    const scene = new Scene({ clock: () => now })
    const circle = scene.create({ kind: "circle", x: 10, y: 20, r: 30, style: { stroke: "#ff5a5f", width: 4 } })
    now = 200
    const arrow = scene.create({ kind: "arrow", points: [[0, 0], [100, 50]], layer: 2, animation: { kind: "draw_in", durationMs: 300 } })
    now = 300
    const text = scene.create({ kind: "text", x: 10, y: 60, text: "See, it's here!", layer: 1 })
    expect(scene.list().map((item) => item.id)).toEqual([circle.id, text.id, arrow.id])
  })

  test("updates, removes, clears and expires drawings", () => {
    let now = 0
    const scene = new Scene({ clock: () => now })
    const a = scene.create({ kind: "highlight", x: 0, y: 0, w: 20, h: 10, ttlMs: 500 })
    const b = scene.create({ kind: "sticker", asset: "panda-happy", x: 5, y: 5 })
    scene.update(a.id, { x: 25, style: { fill: "#fff3a3" } })
    expect(scene.get(a.id)?.x).toBe(25)
    now = 499
    expect(scene.expire()).toBe(0)
    now = 500
    expect(scene.expire()).toBe(1)
    expect(scene.get(b.id)?.kind).toBe("sticker")
    expect(scene.clear()).toBe(1)
    expect(scene.list()).toEqual([])
  })

  test("validates bad drawings", () => {
    const scene = new Scene()
    expect(() => scene.create({ kind: "line", points: [[0, 0]] })).toThrow(SceneError)
    expect(() => scene.create({ kind: "text", text: "" })).toThrow(SceneError)
    expect(() => scene.create({ kind: "sticker", asset: "" })).toThrow(SceneError)
    scene.create({ kind: "rect", id: "fixed", x: 0, y: 0, w: 5, h: 5 })
    expect(() => scene.create({ kind: "rect", id: "fixed", x: 0, y: 0, w: 5, h: 5 })).toThrow(SceneError)
  })

  test("serializes and restores", () => {
    const scene = new Scene({ clock: () => 1000 })
    scene.create({ kind: "circle", id: "c1", x: 1, y: 2, r: 3 })
    scene.create({ kind: "sticker", id: "s1", asset: "panda-happy", x: 0, y: 0, ttlMs: 1000 })
    const restored = Scene.restore(JSON.parse(JSON.stringify(scene.serialize())), { clock: () => 1000 })
    expect(restored.list()).toEqual(scene.list())
  })
})
