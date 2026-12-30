#!/usr/bin/env bash
# Verifies Panda helper discovery (the FIND_HELPER shell script in plugins/panda/app.js) and
# staging (stage-panda-helper.sh) without launching the overlay, the desktop app, or Panda.
# Fake app bundles use a tiny launcher so the finder sees a real app-bundle executable as its
# parent process (PPID), exactly as a packaged or dev bundle spawned by Process.RunAsync does.
#   apps/desktop/scripts/verify-panda-helper.sh
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
DESKTOP_ROOT=$(cd "$HERE/../../.." && pwd)      # packages/desktop
PACKAGES_DIR=$(cd "$DESKTOP_ROOT/.." && pwd)     # packages
REPO_ROOT=$(cd "$PACKAGES_DIR/.." && pwd)        # repo root
APP_JS="$DESKTOP_ROOT/plugins/panda/app.js"
STAGE="$HERE/stage-panda-helper.sh"
BUILD_APP="$HERE/build-app.sh"
BUNDLE="$HERE/bundle.sh"
TMP=$(mktemp -d "${TMPDIR:-/tmp}/panda-helper-verify.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
PASS=0
pass() { PASS=$((PASS + 1)); echo "ok $PASS - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
canon() { python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1"; }
mkhelper() { mkdir -p "$(dirname "$1")"; printf '#!/bin/sh\nexit 0\n' > "$1"; chmod +x "$1"; }

for f in "$BUILD_APP" "$BUNDLE" "$STAGE" "$0"; do
  bash -n "$f" || fail "bash -n $f"
done
pass "bash -n on build-app.sh, bundle.sh, stage-panda-helper.sh, verify-panda-helper.sh"

grep -q 'stage-panda-helper.sh' "$BUILD_APP" || fail "build-app.sh does not call stage-panda-helper.sh"
grep -q 'stage-panda-helper.sh' "$BUNDLE" || fail "bundle.sh does not call stage-panda-helper.sh"
grep -q 'Contents/Resources/panda-helper' "$REPO_ROOT/.github/release/sign-macos-bundle.sh" ||
  fail "sign-macos-bundle.sh Mach-O allowlist does not include Contents/Resources/panda-helper"
pass "build-app.sh / bundle.sh stage the helper and the release allowlist includes it"

grep -q 'Store.Value("enabled", false)' "$APP_JS" || fail "Panda remembered state no longer defaults to false"
[ "$(grep -c 'startHelper(' "$APP_JS")" -eq 2 ] || fail "startHelper() is called outside pump() (auto-start?)"
pass "Panda stays off by default and startHelper is only reached from pump()"

python3 - "$APP_JS" "$TMP/find-helper.sh" <<'PY'
import re
import sys

src = open(sys.argv[1], encoding="utf-8").read()
m = re.search(r"const FIND_HELPER = `\n(.*?)\n`;\n", src, re.S)
if not m:
    sys.exit("FIND_HELPER template literal not found in app.js")
raw = m.group(1)
if "`" in raw or "${" in raw:
    sys.exit("FIND_HELPER uses template literal syntax the verifier does not unwrap")
script = raw.replace("\\\\", "\\")
with open(sys.argv[2], "w", encoding="utf-8") as f:
    f.write("#!/bin/sh\n" + script + "\n")
PY
chmod +x "$TMP/find-helper.sh"
/bin/sh -n "$TMP/find-helper.sh" || fail "/bin/sh -n FIND_HELPER"
pass "extracted FIND_HELPER from app.js and checked its shell syntax"

cat > "$TMP/launcher.c" <<'EOF'
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
int main(int argc, char **argv) {
    if (argc < 2) return 2;
    char cmd[4096];
    int n = snprintf(cmd, sizeof cmd, "exec /bin/sh '%s'", argv[1]);
    if (n <= 0 || (size_t)n >= sizeof cmd) return 2;
    int st = system(cmd);
    if (st == -1) return 1;
    return WIFEXITED(st) ? WEXITSTATUS(st) : 1;
}
EOF
cc -x c "$TMP/launcher.c" -o "$TMP/launcher" || fail "cc could not build the test launcher"
printf 'int main(void) { return 0; }\n' | cc -x c - -o "$TMP/fake-panda-helper" ||
  fail "cc could not build the fake helper binary"
HOST_ARCH=$(uname -m)
make_app() {
  mkdir -p "$1/Contents/MacOS" "$1/Contents/Resources"
  cp "$TMP/launcher" "$1/Contents/MacOS/OpenCode"
}
NEUTRAL="$TMP/neutral"
mkdir -p "$NEUTRAL"

# 1. PANDA_HELPER_PATH wins over a bundled helper and repo ancestors.
APP1="$TMP/Env.app"
make_app "$APP1"
mkhelper "$APP1/Contents/Resources/panda-helper"
mkdir -p "$TMP/wd/packages/panda-helper/.build"
mkhelper "$TMP/wd/packages/panda-helper/.build/panda-helper"
ENV_HELPER="$TMP/env-helper"
mkhelper "$ENV_HELPER"
if ! out=$(cd "$TMP/wd" && PANDA_HELPER_PATH="$ENV_HELPER" "$APP1/Contents/MacOS/OpenCode" "$TMP/find-helper.sh"); then
  fail "finder failed with PANDA_HELPER_PATH set"
fi
[ "$out" = "$ENV_HELPER" ] || fail "PANDA_HELPER_PATH not preferred: got '$out'"
pass "PANDA_HELPER_PATH is searched first"

# 2. Bundled Contents/Resources/panda-helper from the parent app executable wins over repo ancestors.
if ! out=$(cd "$TMP/wd" && env -u PANDA_HELPER_PATH "$APP1/Contents/MacOS/OpenCode" "$TMP/find-helper.sh"); then
  fail "finder failed for bundled Contents/Resources/panda-helper"
fi
[ "$out" = "$(canon "$APP1/Contents/Resources/panda-helper")" ] || fail "bundled helper not preferred: got '$out'"
pass "bundled Contents/Resources/panda-helper is found from the app executable and preferred over repo ancestors"

# 3. Contents/Resources/Helpers/panda-helper and Contents/Helpers/panda-helper alternates.
APP2="$TMP/Alt.app"
make_app "$APP2"
mkhelper "$APP2/Contents/Resources/Helpers/panda-helper"
if ! out=$(cd "$NEUTRAL" && env -u PANDA_HELPER_PATH "$APP2/Contents/MacOS/OpenCode" "$TMP/find-helper.sh"); then
  fail "finder failed for Contents/Resources/Helpers/panda-helper"
fi
[ "$(canon "$out")" = "$(canon "$APP2/Contents/Resources/Helpers/panda-helper")" ] || fail "Resources/Helpers alternate: got '$out'"
rm -f "$APP2/Contents/Resources/Helpers/panda-helper"
mkhelper "$APP2/Contents/Helpers/panda-helper"
if ! out=$(cd "$NEUTRAL" && env -u PANDA_HELPER_PATH "$APP2/Contents/MacOS/OpenCode" "$TMP/find-helper.sh"); then
  fail "finder failed for Contents/Helpers/panda-helper"
fi
[ "$(canon "$out")" = "$(canon "$APP2/Contents/Helpers/panda-helper")" ] || fail "Contents/Helpers alternate: got '$out'"
pass "Resources/Helpers and Contents/Helpers alternates are searched after Resources/panda-helper"

# 4. Repo ancestors of the working folder (dev tree).
REPO_TREE="$TMP/repo"
mkdir -p "$REPO_TREE/packages/panda-helper/.build" "$REPO_TREE/packages/desktop/apps/desktop"
mkhelper "$REPO_TREE/packages/panda-helper/.build/panda-helper"
if ! out=$(cd "$REPO_TREE/packages/desktop/apps/desktop" && env -u PANDA_HELPER_PATH /bin/sh "$TMP/find-helper.sh"); then
  fail "finder failed for repo ancestors of the working folder"
fi
[ "$(canon "$out")" = "$(canon "$REPO_TREE/packages/panda-helper/.build/panda-helper")" ] ||
  fail "repo ancestor from cwd: got '$out'"
pass "repo ancestors of the working folder are searched (packages/panda-helper/.build/panda-helper)"

# 5. Repo ancestors of a bare dev executable, with an unrelated working folder.
BARE="$TMP/bare-repo"
mkdir -p "$BARE/packages/desktop/target/dev-fast" "$BARE/packages/panda-helper/.build"
cp "$TMP/launcher" "$BARE/packages/desktop/target/dev-fast/opencode-desktop"
mkhelper "$BARE/packages/panda-helper/.build/panda-helper"
if ! out=$(cd "$NEUTRAL" && env -u PANDA_HELPER_PATH "$BARE/packages/desktop/target/dev-fast/opencode-desktop" "$TMP/find-helper.sh"); then
  fail "finder failed for repo ancestors of the executable"
fi
[ "$(canon "$out")" = "$(canon "$BARE/packages/panda-helper/.build/panda-helper")" ] ||
  fail "repo ancestor from executable: got '$out'"
pass "repo ancestors of the app executable are searched for bare dev binaries"

# 6. A non-executable helper is ignored, and a missing helper exits 1 with no output.
APP3="$TMP/Noexec.app"
make_app "$APP3"
printf 'not executable\n' > "$APP3/Contents/Resources/panda-helper"
chmod 0644 "$APP3/Contents/Resources/panda-helper"
set +e
out=$(cd "$NEUTRAL" && env -u PANDA_HELPER_PATH "$APP3/Contents/MacOS/OpenCode" "$TMP/find-helper.sh")
rc=$?
set -e
[ "$rc" -ne 0 ] && [ -z "$out" ] || fail "non-executable bundled helper was accepted (rc=$rc out='$out')"
APP4="$TMP/Missing.app"
make_app "$APP4"
set +e
out=$(cd "$NEUTRAL" && env -u PANDA_HELPER_PATH "$APP4/Contents/MacOS/OpenCode" "$TMP/find-helper.sh")
rc=$?
set -e
[ "$rc" -ne 0 ] && [ -z "$out" ] || fail "missing helper did not fail cleanly (rc=$rc out='$out')"
pass "non-executable and missing helpers are rejected with exit status 1 and no output"

# 7. stage-panda-helper.sh: explicit override, mode 0755, missing override, default .build source.
STAGE1="$TMP/Stage1.app"
mkdir -p "$STAGE1/Contents"
OPENCODE_RUNE_PANDA_HELPER="$TMP/fake-panda-helper" bash "$STAGE" "$STAGE1" "$HOST_ARCH" >/dev/null 2>&1 ||
  fail "stage-panda-helper.sh failed with an explicit prebuilt helper"
D1="$STAGE1/Contents/Resources/panda-helper"
[ -x "$D1" ] && cmp -s "$TMP/fake-panda-helper" "$D1" && [ "$(stat -f '%Lp' "$D1")" = 755 ] ||
  fail "staged helper is not an executable 0755 copy"
STAGE2="$TMP/Stage2.app"
mkdir -p "$STAGE2/Contents"
if OPENCODE_RUNE_PANDA_HELPER="$TMP/does-not-exist" OPENCODE_RUNE_PANDA_HELPER_BUILD=0 \
  bash "$STAGE" "$STAGE2" "$HOST_ARCH" >/dev/null 2>&1; then
  fail "stage-panda-helper.sh accepted a missing OPENCODE_RUNE_PANDA_HELPER"
fi
pass "stage-panda-helper.sh copies an explicit helper with mode 0755 and rejects a missing override"

FAKE_REPO="$TMP/fake-repo"
mkdir -p "$FAKE_REPO/packages/desktop/apps/desktop/scripts" "$FAKE_REPO/packages/panda-helper/.build" "$FAKE_REPO/packages/panda-helper/src"
cp "$STAGE" "$FAKE_REPO/packages/desktop/apps/desktop/scripts/stage-panda-helper.sh"
FAKE_STAGE="$FAKE_REPO/packages/desktop/apps/desktop/scripts/stage-panda-helper.sh"
STAGE3="$TMP/Stage3.app"
mkdir -p "$STAGE3/Contents"
if OPENCODE_RUNE_PANDA_HELPER_BUILD=0 bash "$FAKE_STAGE" "$STAGE3" "$HOST_ARCH" >/dev/null 2>&1; then
  fail "stage-panda-helper.sh succeeded without a built helper while building is disabled"
fi
cp "$TMP/fake-panda-helper" "$FAKE_REPO/packages/panda-helper/.build/panda-helper"
chmod 0755 "$FAKE_REPO/packages/panda-helper/.build/panda-helper"
STAGE4="$TMP/Stage4.app"
mkdir -p "$STAGE4/Contents"
OPENCODE_RUNE_PANDA_HELPER_BUILD=0 bash "$FAKE_STAGE" "$STAGE4" "$HOST_ARCH" >/dev/null 2>&1 ||
  fail "stage-panda-helper.sh did not use packages/panda-helper/.build/panda-helper"
D4="$STAGE4/Contents/Resources/panda-helper"
[ -x "$D4" ] && cmp -s "$TMP/fake-panda-helper" "$D4" && [ "$(stat -f '%Lp' "$D4")" = 755 ] ||
  fail "default .build helper was not staged as an executable 0755 copy"
pass "stage-panda-helper.sh resolves packages/panda-helper/.build/panda-helper and its source layout"

# 8. Build-from-source branch with a tiny synthetic Swift helper (does not depend on the real Swift
#    sources, which another workstream owns, and never launches the binary).
BUILD_REPO="$TMP/build-repo"
mkdir -p "$BUILD_REPO/packages/desktop/apps/desktop/scripts" "$BUILD_REPO/packages/panda-helper/src"
cp "$STAGE" "$BUILD_REPO/packages/desktop/apps/desktop/scripts/stage-panda-helper.sh"
printf 'import Foundation\nprint("panda-helper-stage-test")\n' > "$BUILD_REPO/packages/panda-helper/src/main.swift"
STAGE5="$TMP/Stage5.app"
mkdir -p "$STAGE5/Contents"
env -u OPENCODE_RUNE_PANDA_HELPER bash "$BUILD_REPO/packages/desktop/apps/desktop/scripts/stage-panda-helper.sh" \
  "$STAGE5" "$HOST_ARCH" >/dev/null 2>"$TMP/stage5.log" ||
  { cat "$TMP/stage5.log" >&2; fail "stage-panda-helper.sh could not build a helper from source"; }
D5="$STAGE5/Contents/Resources/panda-helper"
[ -x "$D5" ] && file -b "$D5" | grep -q 'Mach-O' && lipo -archs "$D5" | tr ' ' '\n' | grep -Fxq "$HOST_ARCH" &&
  [ "$(stat -f '%Lp' "$D5")" = 755 ] || fail "built helper is not an executable 0755 $HOST_ARCH Mach-O"
pass "stage-panda-helper.sh builds a missing helper with swiftc for the requested arch"

# 9. Real repo helper: stage the existing packages/panda-helper/.build/panda-helper without
#    rebuilding it (OPENCODE_RUNE_PANDA_HELPER_BUILD=0) when it is present for the host arch.
REAL_BUILT="$PACKAGES_DIR/panda-helper/.build/panda-helper"
if [ -x "$REAL_BUILT" ] && lipo -archs "$REAL_BUILT" 2>/dev/null | tr ' ' '\n' | grep -Fxq "$HOST_ARCH"; then
  STAGE_REAL="$TMP/Real.app"
  mkdir -p "$STAGE_REAL/Contents"
  OPENCODE_RUNE_PANDA_HELPER_BUILD=0 bash "$STAGE" "$STAGE_REAL" "$HOST_ARCH" >/dev/null 2>"$TMP/real.log" ||
    { cat "$TMP/real.log" >&2; fail "stage-panda-helper.sh could not stage the existing real helper"; }
  REAL_HELPER="$STAGE_REAL/Contents/Resources/panda-helper"
  [ -x "$REAL_HELPER" ] && cmp -s "$REAL_BUILT" "$REAL_HELPER" && [ "$(stat -f '%Lp' "$REAL_HELPER")" = 755 ] ||
    fail "existing real panda-helper was not staged as an executable 0755 copy"
  pass "existing packages/panda-helper/.build/panda-helper stages as Contents/Resources/panda-helper (0755)"
else
  echo "skip - no host-arch packages/panda-helper/.build/panda-helper to stage"
fi

# 10. bundle.sh stages a signed dev bundle (Contents/Resources/panda-helper + Info.plist) without
#     installing or launching it.
if ! DEV_APP=$(MAC_APP_SIGN=- OPENCODE_RUNE_BUNDLE_STAGE_ONLY=1 OPENCODE_RUNE_BUNDLE_PANDA_HELPER=1 \
  OPENCODE_RUNE_PANDA_HELPER="$TMP/fake-panda-helper" bash "$BUNDLE" "$TMP/fake-panda-helper" 2>"$TMP/bundle.log"); then
  cat "$TMP/bundle.log" >&2
  fail "bundle.sh staging failed"
fi
[ -d "$DEV_APP" ] && plutil -lint "$DEV_APP/Contents/Info.plist" >/dev/null &&
  [ -x "$DEV_APP/Contents/MacOS/opencode-desktop" ] || fail "dev bundle staging did not produce a valid app bundle"
DEV_HELPER="$DEV_APP/Contents/Resources/panda-helper"
[ -x "$DEV_HELPER" ] && [ "$(stat -f '%Lp' "$DEV_HELPER")" = 755 ] && file -b "$DEV_HELPER" | grep -q 'Mach-O' ||
  fail "dev bundle does not carry an executable 0755 Mach-O panda-helper"
codesign --verify --deep --strict "$DEV_APP" >/dev/null 2>&1 || fail "staged dev bundle failed codesign verification"
rm -rf "$(dirname "$DEV_APP")"
pass "bundle.sh stages a signed dev bundle with Contents/Resources/panda-helper (no install/launch)"

echo "all $PASS checks passed"
