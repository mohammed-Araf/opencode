#!/usr/bin/env bash
# publish-ai-npm.sh <build-ai-npm dir>: validates and publishes the single @opencode/ai tarball at AI_VERSION.
# Runs with only .github/release/ checked out; reads the tarball's package.json strictly as data.
. "$(dirname "$0")/lib.sh"

npm_dir=$1
version=${AI_VERSION:?AI_VERSION is required}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] && [[ "$version" != 0.0.0-* ]] ||
  die "Invalid AI_VERSION: $version"

shopt -s nullglob
tarballs=("$npm_dir"/*.tgz)
[ "${#tarballs[@]}" -eq 1 ] || die "Expected exactly one tarball in $npm_dir, found ${#tarballs[@]}"
file="$npm_dir/opencode-ai-$version.tgz"
[ -f "$file" ] || die "Expected tarball $file, found ${tarballs[0]}"
file=$(cd "$(dirname "$file")" && pwd)/$(basename "$file")

if ! dry_run; then
  for attempt in 1 2 3; do
    if gh attestation verify "$file" --repo anomalyco/opencode --signer-workflow anomalyco/opencode/.github/workflows/release-ai.yml > /dev/null; then
      break
    fi
    [ "$attempt" -lt 3 ] || die "Attestation verification failed for $file"
    sleep "$attempt"
  done
fi

IFS=$'\t' read -r name pkg_version bad_config has_install unresolved schema_version < <(
  tar -xzOf "$file" package/package.json | jq -r '[
    .name,
    .version,
    ((.publishConfig // {}) | keys - ["access"] | length > 0),
    ((.scripts // {}) | (has("preinstall") or has("install") or has("postinstall"))),
    ([(.dependencies // {})[] | select(startswith("workspace:") or startswith("catalog:"))] | length > 0),
    (.dependencies["@opencode/schema"] // "")
  ] | @tsv'
)

[ "$name" = "@opencode/ai" ] || die "Unexpected package name: $name"
[ "$pkg_version" = "$version" ] || die "Tarball has version $pkg_version, expected $version"
[ "$bad_config" = false ] || die "@opencode/ai sets publishConfig beyond access"
[ "$has_install" = false ] || die "@opencode/ai has an install script"
[ "$unresolved" = false ] || die "@opencode/ai has unresolved workspace: or catalog: dependencies"

# A clean directory and config, so nothing from an artifact can redirect the registry.
printf 'registry=https://registry.npmjs.org/\n' > "$RUNNER_TEMP/npmrc"
export NPM_CONFIG_USERCONFIG="$RUNNER_TEMP/npmrc"
work=$(mktemp -d) || die "Failed to create temporary directory"
trap 'rm -rf "$work"' EXIT
cd "$work" || exit 1

if [ -n "$schema_version" ]; then
  [[ "$schema_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] ||
    die "Unexpected @opencode/schema dependency version: $schema_version"
  [ "$(npm view --prefer-online "@opencode/schema@$schema_version" version 2>/dev/null | tr -d ' \t\r\n')" = "$schema_version" ] ||
    die "@opencode/schema@$schema_version is not published on npm; release OpenCode (or @opencode/schema) first"
fi

case "$version" in
  *-*) npm_tag=next ;;
  *) npm_tag=latest ;;
esac

flags=(--tag "$npm_tag" --access public --ignore-scripts)
if dry_run; then flags+=(--dry-run); else flags+=(--provenance); fi

local_integrity="sha512-$(openssl dgst -sha512 -binary "$file" | base64 | tr -d '\r\n')"
for attempt in 1 2 3; do
  if ! dry_run && npm view --prefer-online "@opencode/ai@$version" version > /dev/null 2>&1; then
    remote_integrity=$(npm view --prefer-online "@opencode/ai@$version" dist.integrity 2>/dev/null | tr -d ' \t\r\n')
    [ "$remote_integrity" = "$local_integrity" ] ||
      die "@opencode/ai@$version already published with mismatched integrity (remote=${remote_integrity:-missing}, local=$local_integrity)"
    echo "already published @opencode/ai@$version (integrity verified)"
    exit 0
  fi
  if npm publish "$file" --cache "$work/cache" "${flags[@]}"; then
    exit 0
  fi
  [ "$attempt" -lt 3 ] || die "npm publish failed for @opencode/ai@$version"
  echo "::warning::npm publish attempt $attempt failed for @opencode/ai@$version; retrying" >&2
  sleep $((attempt * 5))
done