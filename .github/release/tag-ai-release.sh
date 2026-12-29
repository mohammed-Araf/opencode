#!/usr/bin/env bash
# tag-ai-release.sh: in a checkout of the dispatched dev commit, applies the requested @opencode/ai
# (TS_VERSION) and/or opencode-ai (RS_VERSION) version bumps and verified CHANGELOG.md files from
# CHANGELOG_DIR, commits them, and pushes ai-v<TS_VERSION> / ai-rs-v<RS_VERSION> tags.
# Writes sha=<commit> and label=<slug> to $GITHUB_OUTPUT when set. Runs git/sed/awk only; no repo code.
. "$(dirname "$0")/lib.sh"

ts_version=${TS_VERSION:-}
rs_version=${RS_VERSION:-}
changelog_dir=${CHANGELOG_DIR:?CHANGELOG_DIR is required}
semver='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'

[ -n "$ts_version" ] || [ -n "$rs_version" ] || die "At least one of TS_VERSION or RS_VERSION is required"

tags=()
allowed=()

if [ -n "$ts_version" ]; then
  [[ "$ts_version" =~ $semver ]] && [[ "$ts_version" != 0.0.0-* ]] || die "Invalid TS_VERSION: $ts_version"
  [ -f "$changelog_dir/ts-CHANGELOG.md" ] || die "Missing $changelog_dir/ts-CHANGELOG.md"
  awk -v v="$ts_version" '
    !done && /"version": "/ { sub(/"version": "[^"]+"/, "\"version\": \"" v "\""); done = 1 }
    { print }
  ' packages/ai/package.json > packages/ai/package.json.tmp && mv packages/ai/package.json.tmp packages/ai/package.json
  awk -v v="$ts_version" '
    /"packages\/ai": \{/ { in_ai = 1 }
    in_ai && /"version": "/ { sub(/"version": "[^"]+"/, "\"version\": \"" v "\""); in_ai = 0 }
    { print }
  ' bun.lock > bun.lock.tmp && mv bun.lock.tmp bun.lock
  cp "$changelog_dir/ts-CHANGELOG.md" packages/ai/CHANGELOG.md
  tags+=("ai-v$ts_version")
  allowed+=("packages/ai/package.json" "bun.lock" "packages/ai/CHANGELOG.md")
fi

if [ -n "$rs_version" ]; then
  [[ "$rs_version" =~ $semver ]] && [[ "$rs_version" != 0.0.0-* ]] || die "Invalid RS_VERSION: $rs_version"
  [ -f "$changelog_dir/rs-CHANGELOG.md" ] || die "Missing $changelog_dir/rs-CHANGELOG.md"
  awk -v v="$rs_version" '
    /^\[workspace\.package\]$/ { in_pkg = 1 }
    /^\[/ && !/^\[workspace\.package\]$/ { in_pkg = 0 }
    in_pkg && /^version = "/ { sub(/^version = "[^"]+"/, "version = \"" v "\""); in_pkg = 0 }
    { print }
  ' packages/ai-rs/Cargo.toml > packages/ai-rs/Cargo.toml.tmp && mv packages/ai-rs/Cargo.toml.tmp packages/ai-rs/Cargo.toml
  awk -v v="$rs_version" '
    /^name = "opencode-ai(-bench|-replay)?"$/ { in_ws = 1 }
    in_ws && /^version = "/ { sub(/^version = "[^"]+"/, "version = \"" v "\""); in_ws = 0 }
    { print }
  ' packages/ai-rs/Cargo.lock > packages/ai-rs/Cargo.lock.tmp && mv packages/ai-rs/Cargo.lock.tmp packages/ai-rs/Cargo.lock
  cp "$changelog_dir/rs-CHANGELOG.md" packages/ai-rs/crates/opencode-ai/CHANGELOG.md
  tags+=("ai-rs-v$rs_version")
  allowed+=("packages/ai-rs/Cargo.toml" "packages/ai-rs/Cargo.lock" "packages/ai-rs/crates/opencode-ai/CHANGELOG.md")
fi

changed=$(git diff --name-only)
[ -n "$changed" ] || die "The release commit would be empty"
while IFS= read -r file; do
  [ -n "$file" ] || continue
  printf '%s\n' "${allowed[@]}" | grep -qxF -- "$file" || die "Unexpected modified file in release commit: $file"
done <<< "$changed"

label=$(IFS=-; echo "${tags[*]}")
title=${tags[0]}
for tag in "${tags[@]:1}"; do title="$title, $tag"; done

git -c core.hooksPath=/dev/null \
  -c user.name="github-actions[bot]" \
  -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
  commit --no-verify -q -am "release: $title"

sha=$(git rev-parse HEAD)
if ! dry_run; then
  for tag in "${tags[@]}"; do
    existing=$(git ls-remote origin "refs/tags/$tag" | cut -f1)
    if [ -n "$existing" ]; then
      git fetch -q --depth=1 origin "refs/tags/$tag"
      [ "$(git rev-parse "$existing^{tree}")" = "$(git rev-parse "HEAD^{tree}")" ] ||
        die "Tag $tag already exists with different contents"
      sha=$existing
      continue
    fi
    git push -q origin "$sha:refs/tags/$tag"
  done
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "sha=$sha"
    echo "label=$label"
    echo "title=$title"
  } >> "$GITHUB_OUTPUT"
fi