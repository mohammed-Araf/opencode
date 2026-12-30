#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .build
swiftc -swift-version 5 -O src/main.swift -o .build/panda-helper -framework AppKit -framework Network
exec env PANDA_PORT="${PANDA_PORT:-43123}" .build/panda-helper
