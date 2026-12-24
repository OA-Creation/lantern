#!/usr/bin/env bash
# Usage: check-release-name.sh <app binary or library>
# Fails if a release binary was built as a test build (scripts/tauri.mjs). The
# build's name is compiled in, and it is also what turns the updater off
# (src-tauri/src/platform/update/mod.rs), so this one text covers both.
set -euo pipefail
binary=$1
[ -s "$binary" ] || { echo "::error::no binary at $binary"; exit 1; }
if ! LC_ALL=C grep -aqF 'lantern-build-name:release' "$binary"; then
  echo "::error::$binary does not say it is a release: a test build (named 测试版, updater off), or its name mark is gone"; exit 1
fi
echo "release name ok: $binary"
