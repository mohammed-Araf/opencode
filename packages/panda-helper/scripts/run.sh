#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .build
swiftc -swift-version 5 -O src/main.swift src/Voice.swift -o .build/panda-helper -framework AppKit -framework Network -framework AVFoundation -framework ApplicationServices -framework CoreGraphics -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker src/Info.plist
exec env PANDA_PORT="${PANDA_PORT:-43123}" .build/panda-helper
