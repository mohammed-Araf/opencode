#!/usr/bin/env bash
# Stages the Panda overlay helper into a macOS app bundle as Contents/Resources/panda-helper
# (mode 0755). Used by build-app.sh for packaged builds and bundle.sh for local dev bundles.
#
#   apps/desktop/scripts/stage-panda-helper.sh <App.app> [arm64|x86_64]
#
# Source, in order:
#   1. OPENCODE_RUNE_PANDA_HELPER, an explicit prebuilt binary (must be an executable Mach-O of
#      the target architecture; never rebuilt)
#   2. packages/panda-helper/.build/panda-helper when it is an executable Mach-O of the target
#      architecture and not older than packages/panda-helper/src or scripts/run.sh
#   3. otherwise a fresh swiftc build of packages/panda-helper/src/*.swift for the target
#      architecture (set OPENCODE_RUNE_PANDA_HELPER_BUILD=0 to forbid building and fail instead)
#
# The helper is only staged, never launched; Panda stays off until the user turns it on.
set -euo pipefail

APP=${1:-}
[ -n "$APP" ] || { echo "usage: stage-panda-helper.sh <App.app> [arm64|x86_64]" >&2; exit 1; }
ARCH=${2:-$(uname -m)}
case "$ARCH" in
  arm64|x86_64) ;;
  arm64e) ARCH=arm64 ;;
  *) echo "stage-panda-helper: unsupported helper architecture '$ARCH'" >&2; exit 1 ;;
esac
[ -d "$APP/Contents" ] || { echo "stage-panda-helper: not an app bundle: $APP" >&2; exit 1; }

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
DESKTOP_ROOT=$(cd "$SCRIPT_DIR/../../.." && pwd)        # packages/desktop
HELPER_DIR=$(cd "$DESKTOP_ROOT/.." && pwd)/panda-helper # packages/panda-helper
ALLOW_BUILD=${OPENCODE_RUNE_PANDA_HELPER_BUILD:-1}
DEST="$APP/Contents/Resources/panda-helper"
TMP_BIN=""
cleanup() { [ -z "$TMP_BIN" ] || rm -f "$TMP_BIN"; }
trap cleanup EXIT

macho_archs() { lipo -archs "$1" 2>/dev/null || true; }
is_macho() { [ -f "$1" ] && [ -x "$1" ] && file -b "$1" 2>/dev/null | grep -q 'Mach-O'; }
# Thin Mach-O of the target arch only: release signing/validation expects `lipo -archs` = <arch>,
# so a fat helper would not pass check_macho/validate-app.sh.
matches_arch() { [ "$(macho_archs "$1")" = "$ARCH" ]; }

SRC=""
BUILD_REASON=""
if [ -n "${OPENCODE_RUNE_PANDA_HELPER:-}" ]; then
  SRC=$OPENCODE_RUNE_PANDA_HELPER
  if [ ! -f "$SRC" ] || [ ! -x "$SRC" ]; then
    echo "stage-panda-helper: OPENCODE_RUNE_PANDA_HELPER=$SRC is not an executable file" >&2
    exit 1
  fi
  if ! is_macho "$SRC"; then
    echo "stage-panda-helper: OPENCODE_RUNE_PANDA_HELPER=$SRC is not a Mach-O executable" >&2
    exit 1
  fi
  if ! matches_arch "$SRC"; then
    echo "stage-panda-helper: $SRC has architectures '$(macho_archs "$SRC")', expected $ARCH" >&2
    exit 1
  fi
else
  CANDIDATE="$HELPER_DIR/.build/panda-helper"
  if [ ! -f "$CANDIDATE" ] || [ ! -x "$CANDIDATE" ]; then
    BUILD_REASON="no built helper at $CANDIDATE"
  elif ! is_macho "$CANDIDATE"; then
    BUILD_REASON="$CANDIDATE is not an executable Mach-O"
  elif ! matches_arch "$CANDIDATE"; then
    BUILD_REASON="$CANDIDATE has architectures '$(macho_archs "$CANDIDATE")', expected $ARCH"
  else
    stale_src=$(find "$HELPER_DIR/src" "$HELPER_DIR/scripts/run.sh" -type f -newer "$CANDIDATE" 2>/dev/null | head -n 1 || true)
    if [ -n "$stale_src" ]; then
      if [ "$ALLOW_BUILD" = 1 ]; then
        BUILD_REASON="$CANDIDATE is older than $stale_src"
      else
        echo "stage-panda-helper: warning: $CANDIDATE is older than $stale_src; using it because OPENCODE_RUNE_PANDA_HELPER_BUILD=$ALLOW_BUILD" >&2
        SRC=$CANDIDATE
      fi
    else
      SRC=$CANDIDATE
    fi
  fi
  if [ -z "$SRC" ]; then
    if [ "$ALLOW_BUILD" != 1 ]; then
      echo "stage-panda-helper: cannot stage panda-helper: $BUILD_REASON (building disabled by OPENCODE_RUNE_PANDA_HELPER_BUILD=$ALLOW_BUILD)" >&2
      exit 1
    fi
    # Use the xcrun / PATH shims, not the resolved CommandLineTools binary (that direct path can
    # fail to load the standard library under -target). run.sh likewise invokes plain `swiftc`.
    if command -v xcrun >/dev/null 2>&1 && xcrun --find swiftc >/dev/null 2>&1; then
      SWIFTC=(xcrun swiftc)
    elif command -v swiftc >/dev/null 2>&1; then
      SWIFTC=(swiftc)
    else
      echo "stage-panda-helper: cannot build panda-helper ($BUILD_REASON): swiftc not found" >&2
      exit 1
    fi
    shopt -s nullglob
    swift_sources=("$HELPER_DIR"/src/*.swift)
    shopt -u nullglob
    [ "${#swift_sources[@]}" -gt 0 ] || { echo "stage-panda-helper: no Swift sources in $HELPER_DIR/src" >&2; exit 1; }
    echo "stage-panda-helper: building panda-helper for $ARCH ($BUILD_REASON)" >&2
    TMP_BIN=$(mktemp "${TMPDIR:-/tmp}/panda-helper.XXXXXX")
    # Mirrors packages/panda-helper/scripts/run.sh's swiftc invocation (without launching the
    # helper), pinned to the app's macOS 13 minimum so cross-arch builds match the bundle.
    swift_args=(-swift-version 5 -O -target "$ARCH-apple-macos13.0" "${swift_sources[@]}" -o "$TMP_BIN"
      -framework AppKit -framework Network -framework AVFoundation -framework ApplicationServices -framework CoreGraphics)
    if [ -f "$HELPER_DIR/src/Info.plist" ]; then
      swift_args+=(-Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$HELPER_DIR/src/Info.plist")
    fi
    "${SWIFTC[@]}" "${swift_args[@]}"
    chmod 0755 "$TMP_BIN"
    if ! is_macho "$TMP_BIN" || ! matches_arch "$TMP_BIN"; then
      echo "stage-panda-helper: swiftc produced no $ARCH Mach-O at $TMP_BIN" >&2
      exit 1
    fi
    SRC=$TMP_BIN
  fi
fi

mkdir -p "$APP/Contents/Resources"
install -m 0755 "$SRC" "$DEST"
[ -x "$DEST" ] || { echo "stage-panda-helper: $DEST is not executable after install" >&2; exit 1; }
cmp -s "$SRC" "$DEST" || { echo "stage-panda-helper: $DEST does not match $SRC after install" >&2; exit 1; }
echo "panda-helper: $DEST ($ARCH)" >&2
