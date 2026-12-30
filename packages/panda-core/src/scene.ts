export type Point = readonly [number, number]

export type DrawKind =
  | "circle"
  | "ellipse"
  | "rect"
  | "line"
  | "polyline"
  | "path"
  | "arrow"
  | "polygon"
  | "star"
  | "check"
  | "cross"
  | "underline"
  | "bracket"
  | "highlight"
  | "text"
  | "cloud"
  | "note"
  | "focus"
  | "pointer"
  | "sticker"

export type AnimationKind = "none" | "draw_in" | "fade_in" | "pulse" | "wiggle" | "bounce" | "move"

export interface DrawStyle {
  readonly stroke?: string
  readonly fill?: string
  readonly width?: number
  readonly opacity?: number
  readonly dash?: readonly number[]
  readonly radius?: number
  readonly fontSize?: number
  readonly fontWeight?: "regular" | "medium" | "bold"
  readonly textColor?: string
}

export interface DrawAnimation {
  readonly kind: AnimationKind
  readonly durationMs?: number
  readonly delayMs?: number
  readonly iterations?: number | "infinite"
}

export interface DrawObject {
  readonly id: string
  readonly kind: DrawKind
  readonly layer: number
  readonly points?: readonly Point[]
  readonly x?: number
  readonly y?: number
  readonly w?: number
  readonly h?: number
  readonly r?: number
  readonly text?: string
  readonly asset?: string
  readonly style?: DrawStyle
  readonly animation?: DrawAnimation
  readonly ttlMs?: number
  readonly createdAt: number
  readonly locked?: boolean
}

export interface CreateObjectInput extends Omit<DrawObject, "id" | "createdAt" | "layer"> {
  readonly id?: string
  readonly layer?: number
}

export interface UpdateObjectInput {
  readonly x?: number
  readonly y?: number
  readonly w?: number
  readonly h?: number
  readonly r?: number
  readonly points?: readonly Point[]
  readonly text?: string
  readonly asset?: string
  readonly style?: DrawStyle
  readonly animation?: DrawAnimation
  readonly ttlMs?: number | null
  readonly layer?: number
  readonly locked?: boolean
}

export class SceneError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "SceneError"
  }
}

const KINDS = new Set<string>([
  "circle", "ellipse", "rect", "line", "polyline", "path", "arrow", "polygon", "star", "check", "cross",
  "underline", "bracket", "highlight", "text", "cloud", "note", "focus", "pointer", "sticker",
])

export function sceneKey(kind: string, id: string) {
  return `${kind}:${id}`
}

export class Scene {
  private objects = new Map<string, DrawObject>()
  private nextId = 1
  private clock: () => number
  private maxObjects: number

  constructor(options?: { clock?: () => number; maxObjects?: number }) {
    this.clock = options?.clock ?? (() => Date.now())
    this.maxObjects = options?.maxObjects ?? 256
  }

  now() {
    return this.clock()
  }

  create(input: CreateObjectInput): DrawObject {
    if (!KINDS.has(input.kind)) throw new SceneError("invalid_kind", `Unknown drawing kind: ${input.kind}`)
    const id = input.id ?? `draw_${this.nextId++}`
    if (!id || id.trim() === "") throw new SceneError("invalid_id", "Drawing id must be a non-empty string")
    if (this.objects.has(id)) throw new SceneError("duplicate_id", `Drawing already exists: ${id}`)
    if (input.kind === "text" && (typeof input.text !== "string" || input.text.trim() === "")) {
      throw new SceneError("missing_text", "Text drawing requires non-empty text")
    }
    if (input.kind === "sticker" && (typeof input.asset !== "string" || input.asset.trim() === "")) {
      throw new SceneError("missing_asset", "Sticker requires an asset")
    }
    if ((input.kind === "line" || input.kind === "polyline" || input.kind === "path" || input.kind === "arrow" || input.kind === "polygon") && (!input.points || input.points.length < 2)) {
      throw new SceneError("missing_points", `${input.kind} requires at least two points`)
    }
    if (this.objects.size >= this.maxObjects) throw new SceneError("scene_full", "Drawing scene is full")
    const object: DrawObject = {
      ...input,
      id,
      layer: input.layer ?? 0,
      createdAt: this.clock(),
    }
    this.objects.set(id, object)
    return object
  }

  update(id: string, patch: UpdateObjectInput): DrawObject {
    const current = this.objects.get(id)
    if (!current) throw new SceneError("not_found", `Drawing not found: ${id}`)
    if (current.locked) throw new SceneError("locked", `Drawing is locked: ${id}`)
    const next: DrawObject = {
      ...current,
      ...patch,
      ttlMs: patch.ttlMs === null ? undefined : (patch.ttlMs ?? current.ttlMs),
    }
    if (next.kind === "text" && (typeof next.text !== "string" || next.text.trim() === "")) {
      throw new SceneError("missing_text", "Text drawing requires non-empty text")
    }
    if (next.kind === "sticker" && (typeof next.asset !== "string" || next.asset.trim() === "")) {
      throw new SceneError("missing_asset", "Sticker requires an asset")
    }
    this.objects.set(id, next)
    return next
  }

  remove(id: string): boolean {
    const current = this.objects.get(id)
    if (!current || current.locked) return false
    return this.objects.delete(id)
  }

  clear(options?: { layer?: number; kind?: DrawKind }) {
    let removed = 0
    for (const [id, object] of this.objects) {
      if (object.locked) continue
      if (options?.layer !== undefined && object.layer !== options.layer) continue
      if (options?.kind !== undefined && object.kind !== options.kind) continue
      this.objects.delete(id)
      removed++
    }
    return removed
  }

  get(id: string) {
    return this.objects.get(id)
  }

  list() {
    return Array.from(this.objects.values()).sort((a, b) => a.layer - b.layer || a.createdAt - b.createdAt)
  }

  expire(now = this.clock()) {
    let removed = 0
    for (const [id, object] of this.objects) {
      if (object.ttlMs === undefined) continue
      if (now - object.createdAt >= object.ttlMs) {
        if (object.locked) continue
        this.objects.delete(id)
        removed++
      }
    }
    return removed
  }

  serialize() {
    return { version: 1, nextId: this.nextId, objects: this.list() }
  }

  static restore(data: unknown, options?: { clock?: () => number; maxObjects?: number }) {
    const scene = new Scene(options)
    if (data == null || typeof data !== "object") return scene
    const raw = data as { nextId?: unknown; objects?: unknown }
    if (Array.isArray(raw.objects)) {
      for (const item of raw.objects) {
        if (item == null || typeof item !== "object") continue
        const object = item as DrawObject
        if (typeof object.id !== "string" || !KINDS.has(object.kind)) continue
        scene.objects.set(object.id, { ...object, createdAt: typeof object.createdAt === "number" ? object.createdAt : scene.now() })
      }
    }
    if (typeof raw.nextId === "number" && raw.nextId > 0) scene.nextId = Math.floor(raw.nextId)
    return scene
  }
}
