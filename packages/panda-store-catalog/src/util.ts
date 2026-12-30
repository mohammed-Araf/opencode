// Small dependency-free helpers shared by the catalog modules.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

export function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

export function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

/** Trimmed, non-empty strings in original order, without duplicates. */
export function uniqueStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== "string") continue
    const text = value.trim()
    if (text === "" || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

export function finiteNumber(value: unknown, fallback: number): number {
  const number = typeof value === "number" ? value : Number(value)
  return Number.isFinite(number) ? number : fallback
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/** UTF-8 byte length of `text`. */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** POSIX shell quoting used for human-readable command previews. */
export function shellQuote(value: string): string {
  if (value === "") return "''"
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Quote an argv array into one shell line. */
export function formatArgv(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ")
}
