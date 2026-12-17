#!/bin/bash
# User-level control helper for the Mac CI VM pilot LaunchAgents (no sudo).
#
#   ctl.sh install-downloader | uninstall-downloader
#   ctl.sh install-scheduler  | uninstall-scheduler
#   ctl.sh status
#   ctl.sh rollback [--delete-image]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNTIME_DIR="${RUNTIME_DIR:-$HOME/.local/libexec/maple-mac-vm}"
AGENTS_DIR="$HOME/Library/LaunchAgents"
LOGS_DIR="$HOME/Library/Logs/maple-mac-vm"
UID_NUM="$(id -u)"

DL_LABEL="com.maple.mac-vm-ipsw-download"
SC_LABEL="com.maple.mac-vm-pilot"

install_agent() {
  local label="$1" tmpl="$2"
  mkdir -p "$RUNTIME_DIR" "$AGENTS_DIR" "$LOGS_DIR"
  cp "$SCRIPT_DIR/download-ipsw.sh" "$SCRIPT_DIR/scheduler.py" "$RUNTIME_DIR/"
  chmod +x "$RUNTIME_DIR/download-ipsw.sh" "$RUNTIME_DIR/scheduler.py"
  local plist="$AGENTS_DIR/${label}.plist"
  sed -e "s|__SCRIPT_DIR__|$RUNTIME_DIR|g" -e "s|__HOME__|$HOME|g" "$SCRIPT_DIR/$tmpl" > "$plist"
  plutil -lint "$plist" >/dev/null
  launchctl bootout "gui/${UID_NUM}/${label}" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    launchctl print "gui/${UID_NUM}/${label}" >/dev/null 2>&1 || break
    sleep 0.5
  done
  launchctl bootstrap "gui/${UID_NUM}" "$plist"
  echo "Loaded $label ($plist)"
}

uninstall_agent() {
  local label="$1"
  launchctl bootout "gui/${UID_NUM}/${label}" 2>/dev/null || true
  rm -f "$AGENTS_DIR/${label}.plist"
  echo "Removed $label"
}

show_status() {
  for label in "$DL_LABEL" "$SC_LABEL"; do
    echo "=== $label ==="
    if launchctl print "gui/${UID_NUM}/${label}" 2>/dev/null | grep -E "state =|pid =|last exit"; then
      :
    else
      echo "  not loaded"
    fi
  done
  echo "=== Tart VMs ==="
  tart list 2>/dev/null || true
  if [ -f "$HOME/.config/maple-mac-vm/logs/download.log" ]; then
    echo "=== Recent download.log ==="
    tail -n 5 "$HOME/.config/maple-mac-vm/logs/download.log"
  fi
}

rollback() {
  local delete_image="${1:-}"
  uninstall_agent "$SC_LABEL"
  uninstall_agent "$DL_LABEL"
  local tart_vms_dir="${TART_HOME:-$HOME/.tart}/vms"
  local cfg vm
  for cfg in "$tart_vms_dir"/maple-ci-moments-job-*/config.json; do
    [ -f "$cfg" ] || continue
    vm=$(basename "$(dirname "$cfg")")
    tart stop --timeout 10 "$vm" 2>/dev/null || true
    tart delete "$vm" 2>/dev/null || true
  done
  if [ "$delete_image" = "--delete-image" ]; then
    if [ -f "$tart_vms_dir/maple-ci-moments/config.json" ]; then
      tart delete maple-ci-moments
      echo "Deleted golden image maple-ci-moments"
    fi
  fi
  echo "Rollback complete (existing macci runners and /usr/local/libexec/maple-mac-ci untouched)."
}

case "${1:-}" in
  install-downloader) install_agent "$DL_LABEL" "com.maple.mac-vm-ipsw-download.plist.tmpl" ;;
  uninstall-downloader) uninstall_agent "$DL_LABEL" ;;
  install-scheduler) install_agent "$SC_LABEL" "com.maple.mac-vm-pilot.plist.tmpl" ;;
  uninstall-scheduler) uninstall_agent "$SC_LABEL" ;;
  status) show_status ;;
  rollback) rollback "${2:-}" ;;
  *)
    sed -n '2,8p' "$0"
    exit 64
    ;;
esac
