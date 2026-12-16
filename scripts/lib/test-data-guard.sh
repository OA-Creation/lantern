# Shared shell guard preventing macOS/Unix e2e scripts from touching Lantern's
# real user data directories. Compatible with macOS's stock bash 3.2.
#
# Usage:
#   . "$ROOT/scripts/lib/test-data-guard.sh"
#   lantern_assert_safe_test_path "$HOME_DIR" "$DATA" "$LOG"
#   # Or for scripts that must use the runner's own -dev folder (e.g. `open -a`):
#   lantern_require_ephemeral_macos_runner "$DATA" "$LOGS"

_lantern_guard_script() {
  local dir
  dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  printf '%s/test-data-guard.mjs' "$dir"
}

lantern_assert_safe_test_path() {
  node "$(_lantern_guard_script)" check "$@"
}

lantern_require_ephemeral_macos_runner() {
  node "$(_lantern_guard_script)" check --allow-runner-dev-dir "$@"
}
