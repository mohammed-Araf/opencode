#!/usr/bin/env bun

import { $ } from "bun"
import path from "node:path"
import { parseArgs } from "node:util"

type TargetKey = "ts" | "rs"

type Target = {
  name: string
  changelog: string
  paths: readonly string[]
  tagPrefix: string
}

type Section = "Breaking" | "Added" | "Fixed" | "Changed"

const REPO_URL = "https://github.com/anomalyco/opencode"
const SECTION_ORDER: readonly string[] = ["Breaking", "Added", "Fixed", "Changed", "Removed", "Security"]
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const SUBJECT = /^(?<type>[a-z]+)\s*(?:\((?<scope>[a-zA-Z0-9-]+)\))?(?<bang>!)?\s*:\s*(?<summary>.+)$/
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE:\s*(.+)$/m
const SKIP_TYPES = new Set(["test", "docs", "ci", "build", "style", "release"])

const TARGETS: Record<TargetKey, Target> = {
  ts: {
    name: "@opencode/ai",
    changelog: "packages/ai/CHANGELOG.md",
    paths: ["packages/ai"],
    tagPrefix: "ai-v",
  },
  rs: {
    name: "opencode-ai",
    changelog: "packages/ai-rs/crates/opencode-ai/CHANGELOG.md",
    paths: ["packages/ai-rs"],
    tagPrefix: "ai-rs-v",
  },
}

const root = path.resolve(import.meta.dir, "..")

if (import.meta.main) {
  await main()
}

async function main() {
  const parsed = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      from: { type: "string", short: "f" },
      to: { type: "string", short: "t", default: "HEAD" },
      date: { type: "string", default: new Date().toISOString().slice(0, 10) },
      out: { type: "string", short: "o" },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  })

  if (parsed.values.help) {
    console.log(`Usage: bun script/ai-changelog.ts <ts|rs> <version> [options]

Generates a Keep-a-Changelog release section from conventional commits touching
packages/ai (ts) or packages/ai-rs (rs), preserving any existing ## [Unreleased]
bullets, and stamps ## [<version>] - <date>.

Options:
  -f, --from <ref>    Starting git ref (default: latest ai-v*/ai-rs-v* tag, or
                      last changelog edit when ## [Unreleased] has bullets)
  -t, --to <ref>      Ending git ref (default: HEAD)
      --date <date>   Release date as YYYY-MM-DD (default: today UTC)
  -o, --out <path>    Write updated CHANGELOG.md to <path> instead of in place
      --dry-run       Print the stamped section without writing any file`)
    return
  }

  const key = parsed.positionals[0]
  const version = parsed.positionals[1]
  if ((key !== "ts" && key !== "rs") || !version || !SEMVER.test(version) || parsed.positionals.length !== 2) {
    console.error(
      "Usage: bun script/ai-changelog.ts <ts|rs> <version> [--from <ref>] [--to <ref>] [--date YYYY-MM-DD] [--out <path>] [--dry-run]",
    )
    process.exit(1)
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(parsed.values.date)) {
    throw new Error(`Invalid date: ${parsed.values.date} (expected YYYY-MM-DD)`)
  }

  process.chdir(root)
  const target = TARGETS[key]
  const existing = await Bun.file(target.changelog).text()
  const parts = splitChangelog(existing)
  const preserved = parseUnreleasedBullets(parts.unreleased)
  const hasPreserved = Array.from(preserved.values()).some((items) => items.length > 0)

  if (!parsed.values["dry-run"] && new RegExp(`^## \\[${escapeRegex(version)}\\]`, "m").test(parts.rest)) {
    throw new Error(`${target.changelog} already contains version ${version}`)
  }

  const from = parsed.values.from ?? (await resolveFromRef(key, target, hasPreserved))
  const to = parsed.values.to
  const raw =
    await $`git log --no-merges --format=${"%H%x1f%s%x1f%b%x1e"} ${`${from}..${to}`} -- ${target.paths}`.text()
  const generated = collectCommits(raw)
  const merged = mergeSections(generated, preserved)
  const section = renderReleaseSection(version, parsed.values.date, merged)

  console.error(`${target.name} ${version}: ${from}..${to}`)

  if (parsed.values["dry-run"]) {
    process.stdout.write(section + "\n")
    return
  }

  const updated = [
    parts.header.trimEnd(),
    "",
    "## [Unreleased]",
    "",
    section,
    ...(parts.rest ? ["", parts.rest.trimStart()] : [""]),
  ].join("\n")
  const destination = parsed.values.out ?? target.changelog
  await Bun.write(destination, updated.endsWith("\n") ? updated : updated + "\n")
  process.stdout.write(section + "\n")
}

async function resolveFromRef(key: TargetKey, target: Target, hasPreserved: boolean) {
  const tagPattern = new RegExp(`^${escapeRegex(target.tagPrefix)}\\d+\\.\\d+\\.\\d+$`)
  const tags = (await $`git tag --list ${`${target.tagPrefix}*`} --sort=-version:refname`.text())
    .split("\n")
    .map((line) => line.trim())
  const latestTag = tags.find((tag) => tagPattern.test(tag))
  if (latestTag) return latestTag

  // Before the first ai-v*/ai-rs-v* tag exists, anchor at the last commit that edited CHANGELOG.md
  // when ## [Unreleased] already holds hand-written bullets so those entries are not duplicated.
  if (hasPreserved) {
    const lastEdit = (await $`git log -n 1 --format=%H -- ${target.changelog}`.text()).trim()
    if (lastEdit) return lastEdit
  }

  if (key === "ts") {
    const v2 = (await $`git tag --list "v2.*" --sort=-version:refname`.text())
      .split("\n")
      .map((line) => line.trim())
      .find((tag) => /^v2\.\d+\.\d+$/.test(tag))
    if (v2) return v2
  }

  if (key === "rs") {
    const cargo = await Bun.file("packages/ai-rs/Cargo.toml").text()
    const current = cargo.match(/^version = "([^"]+)"/m)?.[1]
    if (current) {
      const commit = (
        await $`git log -n 1 -S ${`version = "${current}"`} --format=%H -- packages/ai-rs/Cargo.toml`.text()
      ).trim()
      if (commit) return commit
    }
  }

  throw new Error(`Could not determine starting ref for ${target.name}; pass --from <ref>`)
}

export function splitChangelog(text: string) {
  const marker = /^## \[Unreleased\]\s*$/m.exec(text)
  if (!marker) {
    throw new Error("CHANGELOG.md is missing a '## [Unreleased]' heading")
  }
  const header = text.slice(0, marker.index)
  const after = text.slice(marker.index + marker[0].length)
  const next = /^## /m.exec(after)
  if (!next) {
    return { header, unreleased: after, rest: "" }
  }
  return { header, unreleased: after.slice(0, next.index), rest: after.slice(next.index) }
}

export function parseUnreleasedBullets(unreleased: string) {
  const sections = new Map<string, string[]>()
  let current = "Changed"
  let active: string | undefined

  const flush = () => {
    if (!active) return
    const list = sections.get(current) ?? []
    list.push(active)
    sections.set(current, list)
    active = undefined
  }

  for (const line of unreleased.split(/\r?\n/)) {
    const heading = /^###\s+(.+?)\s*$/.exec(line)
    if (heading) {
      flush()
      current = heading[1]!
      continue
    }
    if (/^[-*]\s+/.test(line)) {
      flush()
      active = line.trimEnd()
      continue
    }
    if (active && (/^\s+\S/.test(line) || line.trim() === "")) {
      if (line.trim() !== "") active += "\n" + line.trimEnd()
      continue
    }
    flush()
  }
  flush()
  return sections
}

export function collectCommits(raw: string) {
  const sections = new Map<Section, string[]>()
  const records = raw.split("\x1e").filter((record) => record.trim() !== "")

  for (const record of records) {
    const [, subjectRaw = "", bodyRaw = ""] = record.split("\x1f")
    const subject = subjectRaw.trim()
    const body = bodyRaw.trim()
    const match = SUBJECT.exec(subject)
    if (!match?.groups) continue

    const type = match.groups["type"]!
    const scope = match.groups["scope"]
    const summary = match.groups["summary"]!.trim()
    const footer = BREAKING_FOOTER.exec(body)?.[1]?.trim()
    const breaking = Boolean(match.groups["bang"]) || Boolean(footer)

    if (!breaking && shouldSkip(type, scope, summary)) continue

    const section = classify(type, breaking)
    const linked = summary.replace(/\(#(\d+)\)$/, `([#$1](${REPO_URL}/pull/$1))`)
    const bullet = footer ? `- ${linked} — ${footer}` : `- ${linked}`
    const list = sections.get(section) ?? []
    list.push(bullet)
    sections.set(section, list)
  }

  return sections
}

function shouldSkip(type: string, scope: string | undefined, summary: string) {
  if (SKIP_TYPES.has(type)) return true
  if (type !== "chore") return false
  if (scope === "release") return true
  if (/^release\b/i.test(summary)) return true
  if (/^refresh\b.*\bmodels\.dev\b/i.test(summary)) return true
  return false
}

function classify(type: string, breaking: boolean): Section {
  if (breaking) return "Breaking"
  if (type === "feat") return "Added"
  if (type === "fix") return "Fixed"
  return "Changed"
}

export function mergeSections(generated: ReadonlyMap<string, string[]>, preserved: ReadonlyMap<string, string[]>) {
  const merged = new Map<string, string[]>()
  const names = [...SECTION_ORDER, ...Array.from(preserved.keys()).filter((name) => !SECTION_ORDER.includes(name))]

  for (const name of names) {
    const seen = new Set<string>()
    const items = [...(generated.get(name) ?? []), ...(preserved.get(name) ?? [])].filter((item) => {
      if (seen.has(item)) return false
      seen.add(item)
      return true
    })
    if (items.length > 0) merged.set(name, items)
  }

  return merged
}

export function renderReleaseSection(version: string, date: string, sections: Map<string, string[]>) {
  const lines = [`## [${version}] - ${date}`]
  for (const [name, items] of sections) {
    lines.push("", `### ${name}`, "", ...items)
  }
  if (sections.size === 0) {
    lines.push("", "No notable changes.")
  }
  return lines.join("\n")
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
