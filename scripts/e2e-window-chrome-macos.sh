#!/usr/bin/env bash
# Photographs the library window of the real app on macOS, light and then
# dark (the rail card has to hold in both). Used by e2e-window-chrome.yml and
# by the one-build batch (e2e-mac-windows.yml), where it runs last because it
# leaves the system in dark mode.
#
#   scripts/e2e-window-chrome-macos.sh <lantern-binary> <out-dir>
set -euo pipefail

APP_BIN=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
OUT="$2"
ROOT=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck source=lib/test-data-guard.sh
. "$ROOT/scripts/lib/test-data-guard.sh"
mkdir -p "$OUT"
HOME_DIR=$(mktemp -d)
lantern_assert_safe_test_path "$HOME_DIR" "$HOME_DIR/Library/Application Support/com.klaragraff.lantern-dev"
sw_vers > "$OUT/os.txt"
HOME="$HOME_DIR" LANTERN_TEST=1 "$APP_BIN" >"$OUT/app.log" 2>&1 &
APP_PID=$!
sleep 30
osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $APP_PID) to true" || true
sleep 3
screencapture -x "$OUT/macos-window.png"
osascript -e 'tell application "System Events" to tell appearance preferences to set dark mode to true' || true
sleep 4
screencapture -x "$OUT/macos-window-dark.png"
kill "$APP_PID" || true
