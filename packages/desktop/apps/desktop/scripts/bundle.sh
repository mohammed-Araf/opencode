#!/usr/bin/env bash
# Installs a build as "OpenCode Dev.app" in ~/Applications and relaunches it without the window
# blinking (the repo's scripts/mac-app). Pass app arguments after the binary path:
#   apps/desktop/scripts/bundle.sh target/release/opencode-desktop --live
#   MAC_APP_FLAGS="--wait-idle 20" apps/desktop/scripts/bundle.sh ...   (unattended rebuilds)
# The bundle carries the Panda overlay helper in Contents/Resources/panda-helper (staged by
# scripts/stage-panda-helper.sh, skipped with OPENCODE_RUNE_BUNDLE_PANDA_HELPER=0), so Panda works
# from the installed dev app outside the repo tree. Panda itself stays off until toggled on.
# OPENCODE_RUNE_BUNDLE_STAGE_ONLY=1 prints the signed temporary bundle path and exits without
# installing it (used by scripts/verify-panda-helper.sh).
set -euo pipefail
cd "$(dirname "$0")/.."
BIN=${1:-../../target/release/opencode-desktop}
shift || true
test -x "$BIN" || { echo "no binary at $BIN (build with: cargo build --release -p opencode-desktop)" >&2; exit 1; }
APP_NAME=${OPENCODE_RUNE_APP_NAME:-OpenCode Dev}
BUNDLE_ID=${OPENCODE_RUNE_BUNDLE_ID:-ai.opencode.desktop.local}
ICON=assets/icon-dev/icon.icns
SIGN=${MAC_APP_SIGN:--}
BIN_ARCH=$(lipo -archs "$BIN" 2>/dev/null || true)
case "$BIN_ARCH" in
  arm64|x86_64) ;;
  *) BIN_ARCH=$(uname -m) ;;
esac

# mac-app installs a binary (--bin) or an already signed bundle (--bundle) but has no hook for
# extra resources. Stage the dev bundle here so the Panda helper is inside Contents/Resources and
# sealed by the same signature before mac-app installs and relaunches it.
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/opencode-dev-bundle.XXXXXX")
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/$APP_NAME.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/opencode-desktop"
cp "$ICON" "$APP/Contents/Resources/icon.icns"
python3 - "$APP/Contents/Info.plist" "$APP_NAME" "$BUNDLE_ID" <<'PY'
import plistlib, sys

path, name, bundle_id = sys.argv[1:4]
with open(path, "wb") as file:
    plistlib.dump(
        {
            "CFBundleName": name,
            "CFBundleDisplayName": name,
            "CFBundleIdentifier": bundle_id,
            "CFBundleExecutable": "opencode-desktop",
            "CFBundleIconFile": "icon",
            "CFBundlePackageType": "APPL",
            "CFBundleShortVersionString": "0.0.1",
            "LSMinimumSystemVersion": "13.0",
            "NSHighResolutionCapable": True,
        },
        file,
    )
PY
sign() {
  if ! codesign --force --sign "$SIGN" "$1"; then
    [ "$SIGN" = - ] || echo "bundle.sh: signing $1 with '$SIGN' failed; signing ad hoc" >&2
    codesign --force --sign - "$1"
  fi
}
if [ "${OPENCODE_RUNE_BUNDLE_PANDA_HELPER:-1}" = 1 ]; then
  bash scripts/stage-panda-helper.sh "$APP" "$BIN_ARCH"
  sign "$APP/Contents/Resources/panda-helper"
fi
sign "$APP"
if [ "${OPENCODE_RUNE_BUNDLE_STAGE_ONLY:-0}" = 1 ]; then
  # Keep the staged bundle for inspection/tests instead of installing and relaunching it.
  trap - EXIT
  printf '%s\n' "$APP"
  exit 0
fi
# shellcheck disable=SC2086
../../scripts/mac-app --name "$APP_NAME" --id "$BUNDLE_ID" --exe opencode-desktop \
  --bundle "$APP" ${MAC_APP_FLAGS:-} -- "$@"
