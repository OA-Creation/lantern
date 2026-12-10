#!/bin/bash
# Resumable, night-only rate-limited downloader for the macOS 27.2.1 IPSW
# used to build the maple-ci-moments Tart VM image.
#
# Rate schedule (UTC):
#   - Daytime  UTC 07:00-23:00 (Morocco 08:00-24:00): PAUSED (0 KB/s; polls local
#     file every 5 min so a manually copied IPSW is verified and accepted at once)
#   - Night    UTC 23:00-07:00 (Morocco 00:00-08:00): starts at 200 KB/s
#
# Adaptive heartbeat guard (night window):
#   - Before each 15-minute chunk, checks recent completed heartbeat runs across
#     OA-Creation/{moments-photo-memory,lantern,XL_Translator}.
#   - Any new timeout/slow heartbeat halves the night rate (floor 12 KB/s) and
#     resets the clean-chunk counter.
#   - Two consecutive clean chunks recover one step (x2, capped at 200 KB/s).
#
# Exits 0 once the IPSW passes SHA-256 verification (so a LaunchAgent with
# KeepAlive.SuccessfulExit=false stops automatically).
set -euo pipefail

IPSW_URL="${IPSW_URL:-https://updates.cdn-apple.com/2026FallFCS/c202a724-db7e-4d56-917b-110aa0226507/UniversalMac_27.2.1_26B131_Restore.ipsw}"
IPSW_SHA256="${IPSW_SHA256:-233e85a09887579d47d0b195e7db72be7f204261059c6946f719acf6b300814f}"
IPSW_SIZE="${IPSW_SIZE:-25595954706}"
IPSW_PATH="${IPSW_PATH:-$HOME/.tart/cache/IPSWs/UniversalMac_27.2.1_26B131_Restore.ipsw}"
LOG_FILE="${LOG_FILE:-$HOME/.config/maple-mac-vm/logs/download.log}"
STATE_DIR="${STATE_DIR:-$HOME/.config/maple-mac-vm/download}"
MAX_NIGHT_RATE_KB="${MAX_NIGHT_RATE_KB:-200}"
MIN_NIGHT_RATE_KB="${MIN_NIGHT_RATE_KB:-12}"
CHUNK_SECONDS="${CHUNK_SECONDS:-900}"
DAY_POLL_SECONDS="${DAY_POLL_SECONDS:-300}"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

mkdir -p "$(dirname "$IPSW_PATH")" "$(dirname "$LOG_FILE")" "$STATE_DIR"

LOCK_DIR="$STATE_DIR/lock"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  old_pid=$(cat "$LOCK_DIR/pid" 2>/dev/null || true)
  if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
    exit 0
  fi
  rm -rf "$LOCK_DIR"
  mkdir "$LOCK_DIR"
fi
echo "$$" > "$LOCK_DIR/pid"
CHILD_PID=""
cleanup_proc() {
  [ -n "$CHILD_PID" ] && kill "$CHILD_PID" 2>/dev/null || true
  rm -rf "$LOCK_DIR"
}
trap cleanup_proc EXIT INT TERM HUP

log() {
  local ts
  ts=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
  printf '[%s] %s\n' "$ts" "$*" | tee -a "$LOG_FILE" >&2
}

NIGHT_RATE_FILE="$STATE_DIR/night_rate_kb"
CLEAN_STREAK_FILE="$STATE_DIR/clean_streak"
STARTED_AT_FILE="$STATE_DIR/started_at"
SEEN_BAD_FILE="$STATE_DIR/seen_bad_heartbeats"
VERIFIED_FILE="$IPSW_PATH.sha256.ok"

if [ ! -f "$NIGHT_RATE_FILE" ]; then
  echo "$MAX_NIGHT_RATE_KB" > "$NIGHT_RATE_FILE"
fi
if [ ! -f "$CLEAN_STREAK_FILE" ]; then
  echo "0" > "$CLEAN_STREAK_FILE"
fi
if [ ! -f "$STARTED_AT_FILE" ]; then
  date -u '+%Y-%m-%dT%H:%M:%SZ' > "$STARTED_AT_FILE"
fi
touch "$SEEN_BAD_FILE"

file_size() {
  if [ -f "$1" ]; then
    stat -f %z "$1" 2>/dev/null || stat -c %s "$1"
  else
    echo 0
  fi
}

# Compute window (day=paused / night=active) and seconds until next boundary (UTC 07:00 or 23:00).
window_info() {
  local night_rate="$1"
  python3 - "$night_rate" "$CHUNK_SECONDS" "$DAY_POLL_SECONDS" <<'PY'
import datetime, sys
night_rate, max_chunk, day_poll = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
now = datetime.datetime.now(datetime.timezone.utc)
h = now.hour
if 7 <= h < 23:
    boundary = now.replace(hour=23, minute=0, second=0, microsecond=0)
    secs = max(30, min(day_poll, int((boundary - now).total_seconds()) + 5))
    print(f"day 0 {secs}")
else:
    if h >= 23:
        boundary = (now + datetime.timedelta(days=1)).replace(hour=7, minute=0, second=0, microsecond=0)
    else:
        boundary = now.replace(hour=7, minute=0, second=0, microsecond=0)
    secs = max(30, min(max_chunk, int((boundary - now).total_seconds()) + 5))
    print(f"night {night_rate} {secs}")
PY
}

# Check whether any of the three repos' Mac heartbeats timed out / slowed down
# since download started. Prints newly-seen bad run identifiers (one per line).
check_heartbeats() {
  command -v gh >/dev/null 2>&1 || return 0
  local started_at
  started_at=$(cat "$STARTED_AT_FILE")
  python3 - "$started_at" "$SEEN_BAD_FILE" <<'PY'
import json, subprocess, sys

started_at, seen_path = sys.argv[1], sys.argv[2]
with open(seen_path) as f:
    seen = {line.strip() for line in f if line.strip()}

checks = [
    ("OA-Creation/moments-photo-memory", "mac-heartbeat.yml", "moments"),
    ("OA-Creation/lantern", "mac-health.yml", "lantern"),
    ("OA-Creation/XL_Translator", "mac-health.yml", "xl"),
]

bad = []
for repo, wf, tag in checks:
    try:
        out = subprocess.check_output(
            ["gh", "api", f"repos/{repo}/actions/workflows/{wf}/runs?per_page=3&status=completed"],
            stderr=subprocess.DEVNULL, text=True, timeout=15,
        )
        runs = json.loads(out).get("workflow_runs", [])
    except Exception:
        continue
    for r in runs:
        created = r.get("created_at") or ""
        if created < started_at:
            continue
        rid = f"{tag}:{r['id']}"
        if rid in seen:
            continue
        concl = r.get("conclusion") or ""
        if concl in ("failure", "cancelled", "timed_out"):
            bad.append(f"{rid}:{concl}")
            continue
        if tag == "moments" and concl == "success":
            try:
                jout = subprocess.check_output(
                    ["gh", "api", f"repos/{repo}/actions/runs/{r['id']}/jobs"],
                    stderr=subprocess.DEVNULL, text=True, timeout=15,
                )
                for j in json.loads(jout).get("jobs", []):
                    for s in j.get("steps", []):
                        if s.get("name") == "Fast enough for jobs" and s.get("conclusion") != "success":
                            bad.append(f"{rid}:slow({s.get('conclusion')})")
            except Exception:
                pass

for item in bad:
    print(item)
PY
}

# Adjust night rate after checking heartbeats:
#   - On any new bad heartbeat(s): halve rate once per chunk (floor MIN_NIGHT_RATE_KB) and reset clean streak.
#   - Otherwise (when invoked after a completed chunk): increment clean streak; at 2 clean chunks, step up x2 (cap MAX_NIGHT_RATE_KB).
adjust_night_rate() {
  local completed_chunk="${1:-0}"
  local hits cur streak next item rid
  hits=$(check_heartbeats || true)
  cur=$(cat "$NIGHT_RATE_FILE")
  streak=$(cat "$CLEAN_STREAK_FILE")

  if [ -n "$hits" ]; then
    while IFS= read -r item; do
      [ -n "$item" ] || continue
      rid="${item%:*}"
      echo "$rid" >> "$SEEN_BAD_FILE"
    done <<< "$hits"
    next=$((cur / 2))
    if [ "$next" -lt "$MIN_NIGHT_RATE_KB" ]; then
      next="$MIN_NIGHT_RATE_KB"
    fi
    echo "$next" > "$NIGHT_RATE_FILE"
    echo "0" > "$CLEAN_STREAK_FILE"
    log "HEARTBEAT-BACKOFF detected $(echo "$hits" | tr '\n' ' '): night rate ${cur} KB/s -> ${next} KB/s (clean_streak=0)"
    return 0
  fi

  if [ "$completed_chunk" = "1" ]; then
    streak=$((streak + 1))
    if [ "$streak" -ge 2 ] && [ "$cur" -lt "$MAX_NIGHT_RATE_KB" ]; then
      next=$((cur * 2))
      if [ "$next" -gt "$MAX_NIGHT_RATE_KB" ]; then
        next="$MAX_NIGHT_RATE_KB"
      fi
      echo "$next" > "$NIGHT_RATE_FILE"
      echo "0" > "$CLEAN_STREAK_FILE"
      log "HEARTBEAT-RECOVER 2 clean chunks: night rate ${cur} KB/s -> ${next} KB/s"
    else
      echo "$streak" > "$CLEAN_STREAK_FILE"
    fi
  fi
}

estimate_eta() {
  local done_bytes="$1"
  local night_rate="$2"
  python3 - "$done_bytes" "$IPSW_SIZE" "$night_rate" <<'PY'
import datetime, sys
done, total, night_kb = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
rem = max(0, total - done)
now = datetime.datetime.now(datetime.timezone.utc)
t = now
for _ in range(400):
    if rem <= 0:
        break
    h = t.hour
    if 7 <= h < 23:
        t = t.replace(hour=23, minute=0, second=0, microsecond=0)
        continue
    rate = night_kb * 1024
    if h >= 23:
        nxt = (t + datetime.timedelta(days=1)).replace(hour=7, minute=0, second=0, microsecond=0)
    else:
        nxt = t.replace(hour=7, minute=0, second=0, microsecond=0)
    span = (nxt - t).total_seconds()
    cap = rate * span
    if rem <= cap:
        t += datetime.timedelta(seconds=rem / rate)
        rem = 0
    else:
        rem -= cap
        t = nxt
hrs = (t - now).total_seconds() / 3600.0
print(f"{t.strftime('%Y-%m-%dT%H:%MZ')} (~{hrs:.1f}h)")
PY
}

verify_sha256() {
  log "Verifying SHA-256 of $IPSW_PATH..."
  local got
  got=$(shasum -a 256 "$IPSW_PATH" | awk '{print $1}')
  if [ "$got" = "$IPSW_SHA256" ]; then
    printf '%s  %s\n' "$got" "$IPSW_PATH" > "$VERIFIED_FILE"
    log "DONE verified sha256=$got size=$(file_size "$IPSW_PATH") bytes"
    return 0
  else
    log "ERROR sha256 mismatch: expected=$IPSW_SHA256 got=$got (file left intact for inspection)"
    return 1
  fi
}

if [ -f "$VERIFIED_FILE" ] && [ "$(file_size "$IPSW_PATH")" = "$IPSW_SIZE" ]; then
  log "IPSW already downloaded and verified at $IPSW_PATH"
  exit 0
fi

log "Starting IPSW download manager (night-only) -> $IPSW_PATH (target=${IPSW_SIZE} bytes, day=0 KB/s paused UTC 07-23, night=$(cat "$NIGHT_RATE_FILE")/${MAX_NIGHT_RATE_KB} KB/s UTC 23-07)"

last_paused_log=0

while :; do
  cur_size=$(file_size "$IPSW_PATH")
  if [ "$cur_size" -ge "$IPSW_SIZE" ]; then
    verify_sha256
    exit $?
  fi

  night_rate=$(cat "$NIGHT_RATE_FILE")
  read -r window rate_kb secs <<< "$(window_info "$night_rate")"

  if [ "$window" = "day" ]; then
    now_ts=$(date +%s)
    # Log daytime paused state on start and every 60 minutes.
    if [ $((now_ts - last_paused_log)) -ge 3600 ]; then
      pct=$(python3 -c "print(f'{int($cur_size)*100/int($IPSW_SIZE):.2f}')")
      eta=$(estimate_eta "$cur_size" "$night_rate")
      log "PAUSED (daytime UTC 07-23, 0 KB/s) ${cur_size}/${IPSW_SIZE} bytes (${pct}%) | night=${night_rate}KB/s | eta=${eta}"
      last_paused_log="$now_ts"
    fi
    sleep "$secs" &
    CHILD_PID=$!
    wait "$CHILD_PID" || true
    CHILD_PID=""
    continue
  fi

  last_paused_log=0
  # Seed seen heartbeats / react if an anomaly appeared right before chunk start.
  adjust_night_rate 0
  night_rate=$(cat "$NIGHT_RATE_FILE")
  read -r window rate_kb secs <<< "$(window_info "$night_rate")"
  [ "$window" = "night" ] || continue

  pct=$(python3 -c "print(f'{int($cur_size)*100/int($IPSW_SIZE):.2f}')")
  eta=$(estimate_eta "$cur_size" "$night_rate")
  log "PROGRESS ${cur_size}/${IPSW_SIZE} bytes (${pct}%) | window=night limit=${rate_kb}KB/s chunk=${secs}s | eta=${eta}"

  before="$cur_size"
  t0=$(date +%s)
  rc=0
  curl -sS -L --fail --continue-at - \
    --limit-rate "${rate_kb}K" \
    --connect-timeout 30 \
    --max-time "$secs" \
    -o "$IPSW_PATH" \
    "$IPSW_URL" &
  CHILD_PID=$!
  wait "$CHILD_PID" || rc=$?
  CHILD_PID=""
  dt=$(( $(date +%s) - t0 ))
  [ "$dt" -gt 0 ] || dt=1
  after=$(file_size "$IPSW_PATH")
  delta=$(( after - before ))
  avg_kb=$(( delta / 1024 / dt ))

  if [ "$rc" -eq 0 ] && [ "$after" -ge "$IPSW_SIZE" ]; then
    log "Transfer finished (+$((delta / 1024)) KB in ${dt}s, avg ${avg_kb} KB/s)"
    verify_sha256
    exit $?
  elif [ "$rc" -eq 28 ]; then
    log "Chunk complete: +$((delta / 1024)) KB in ${dt}s (avg ${avg_kb} KB/s)"
    adjust_night_rate 1
  else
    log "WARN curl exited rc=${rc} after ${dt}s (+$((delta / 1024)) KB); retrying after 30s"
    sleep 30
  fi
done
