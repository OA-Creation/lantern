#!/usr/bin/env bash
# Headless iPhone / iPad Simulator release verification runner.
# NEVER opens Simulator.app (uses `xcrun simctl` strictly headlessly).
#
# Usage:
#   scripts/e2e-ios-release-verify.sh <iphone|ipad> <Lantern.app> <book.epub> <out-dir>
set -euo pipefail

KIND="${1:?usage: e2e-ios-release-verify.sh <iphone|ipad> <Lantern.app> <book.epub> <out-dir>}"
APP=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
EPUB=$(cd "$(dirname "$3")" && pwd)/$(basename "$3")
mkdir -p "$4"
OUT=$(cd "$4" && pwd)
ROOT=$(cd "$(dirname "$0")/.." && pwd)
BUNDLE_ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")
DATA_ID=com.klaragraff.lantern-dev
AI_PORT=$((4892 + (RANDOM % 200)))

pick_device() {
  xcrun simctl list devices available -j | python3 -c '
import json, sys
kind = sys.argv[1]
devices = json.load(sys.stdin)["devices"]
best = None
for runtime, items in devices.items():
    if "iOS" not in runtime:
        continue
    version = tuple(int(x) for x in runtime.rsplit("iOS-", 1)[-1].split("-") if x.isdigit())
    for d in items:
        name = d["name"]
        if kind == "iphone":
            if not name.startswith("iPhone") or "SE" in name:
                continue
            pref = ("Pro" in name and "Max" not in name)
        elif kind == "ipad":
            if not name.startswith("iPad") or "mini" in name.lower():
                continue
            pref = ("Pro 13" in name or "Pro (12.9" in name or "Pro 11" in name)
        else:
            sys.exit(f"unknown kind: {kind}")
        key = (version, pref, d.get("state") == "Booted", name)
        if best is None or key > best[0]:
            best = (key, d["udid"], name, runtime)
if best is None:
    sys.exit(f"no available simulator for {kind}")
print(best[1], best[2], best[3], sep="|")' "$KIND"
}

DEVICE=$(pick_device)
UDID=${DEVICE%%|*}
echo "e2e($KIND): simulator $DEVICE"
echo "$DEVICE" >"$OUT/device.txt"

# Enforce whole-machine VM/simulator quota (total budget 2.0: Tart VM = 1.0, iOS/Android sim = 0.25).
while true; do
  BOOTED_LIST=$(xcrun simctl list devices booted 2>/dev/null || true)
  if grep -q "$UDID" <<<"$BOOTED_LIST"; then
    break
  fi
  IOS_BOOTED=$( (grep -c "(Booted)" <<<"$BOOTED_LIST" 2>/dev/null || true) | tail -n 1 | tr -d '[:space:]' )
  TART_RUNNING=$( (command -v tart >/dev/null 2>&1 && pgrep -f '^([^[:space:]]*/)?tart[[:space:]]+run([[:space:]]|$)' 2>/dev/null || true) | wc -l | tr -d '[:space:]' )
  ANDROID_RUNNING=$( (pgrep -f "qemu-system-.*avd" 2>/dev/null || true) | wc -l | tr -d '[:space:]' )
  IOS_BOOTED=${IOS_BOOTED:-0}; TART_RUNNING=${TART_RUNNING:-0}; ANDROID_RUNNING=${ANDROID_RUNNING:-0}
  ALLOW=$(python3 -c "used = $TART_RUNNING * 1.0 + ($IOS_BOOTED + $ANDROID_RUNNING) * 0.25; print('ok' if used + 0.25 <= 2.0 else f'wait:{used:.2f}')")
  if [ "$ALLOW" = "ok" ]; then
    break
  fi
  echo "e2e($KIND): waiting for VM/simulator quota (${ALLOW#wait:}/2.00 used)..."
  sleep 10
done

xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b

node "$ROOT/scripts/e2e-fake-ai.mjs" "$AI_PORT" "$OUT/fake-ai-requests.log" >"$OUT/fake-ai.out" 2>&1 &
AI_PID=$!
trap 'kill "$AI_PID" 2>/dev/null || true; xcrun simctl terminate "$UDID" "$BUNDLE_ID" 2>/dev/null || true; xcrun simctl shutdown "$UDID" 2>/dev/null || true' EXIT

xcrun simctl terminate "$UDID" "$BUNDLE_ID" 2>/dev/null || true
xcrun simctl install "$UDID" "$APP"
CONTAINER=$(xcrun simctl get_app_container "$UDID" "$BUNDLE_ID" data)
DATA_DIR="$CONTAINER/Library/Application Support/$DATA_ID"
LOG="$CONTAINER/Library/Logs/$DATA_ID/lantern.log"
echo "e2e($KIND): data container $CONTAINER"

# Seed the public-domain book into the simulator app's isolated data container.
(cd "$ROOT/src-tauri" && LANTERN_E2E_DIR="$DATA_DIR" LANTERN_E2E_OUT="$OUT" LANTERN_E2E_EPUB="$EPUB" \
  LANTERN_E2E_AI_URL="http://127.0.0.1:$AI_PORT" \
  cargo test --lib -- --ignored --exact --nocapture commands::ai::learning_card::tests::e2e_dock_morph_phase)

# Record current log line count so we only read entries from THIS launch.
SEEN=0
if [ -f "$LOG" ]; then
  SEEN=$(wc -l <"$LOG" | tr -d ' ')
fi

START=$(date +%s)
LAUNCH=$(xcrun simctl launch "$UDID" "$BUNDLE_ID")
APP_PID=${LAUNCH##*: }
echo "e2e($KIND): launched pid $APP_PID"

crashed() {
  ! kill -0 "$APP_PID" 2>/dev/null
}

RESULT="$OUT/result.txt"
: >"$RESULT"
STATUS=
DEADLINE=$((SECONDS + 360))
for _ in $(seq 1 90); do [ -f "$LOG" ] && break; sleep 1; done
while [ -z "$STATUS" ]; do
  if [ "$SECONDS" -gt "$DEADLINE" ]; then STATUS=TIMEOUT; break; fi
  if crashed; then sleep 2; crashed && { STATUS=CRASHED; break; }; fi
  if [ -f "$LOG" ]; then
    TOTAL=$(wc -l <"$LOG" | tr -d ' ')
    [ "$TOTAL" -lt "$SEEN" ] && SEEN=0
    if [ "$TOTAL" -gt "$SEEN" ]; then
      while IFS= read -r line; do
        message=${line#*webview fallback \[e2e-ios\]: }
        case "$message" in
          "STEP "*)
            name=${message#STEP }
            xcrun simctl io "$UDID" screenshot "$OUT/$name.png" >/dev/null 2>&1 && echo "e2e($KIND): screenshot $name.png" ;;
          "RESULT "*)
            printf '%s' "${message#RESULT * }" >>"$RESULT" ;;
          "DONE "*)
            STATUS=${message#DONE } ;;
          "START") echo "e2e($KIND): driver started after $(( $(date +%s) - START ))s" ;;
        esac
      done < <(sed -n "$((SEEN + 1)),${TOTAL}p" "$LOG" | grep "webview fallback \[e2e-ios\]" || true)
      SEEN=$TOTAL
    fi
  fi
  sleep 0.3
done

[ "$STATUS" = PASS ] || [ "$STATUS" = FAIL ] || xcrun simctl io "$UDID" screenshot "$OUT/$KIND-end-$STATUS.png" >/dev/null 2>&1 || true

python3 -c 'import json,sys; json.dump(json.loads(open(sys.argv[1]).read() or "{}"), open(sys.argv[2], "w"), indent=2, ensure_ascii=False)' \
  "$RESULT" "$OUT/report.json" || true
python3 - "$OUT/report.json" <<'EOF' || true
import json, sys
report = json.load(open(sys.argv[1]))
for name, check in report.get("checks", {}).items():
    print("e2e:", "PASS" if check["ok"] else "FAIL", name, "" if check["ok"] else json.dumps(check.get("detail"), ensure_ascii=False)[:400])
print("e2e: failures", report.get("failures"))
EOF
[ -f "$LOG" ] && awk '/lantern start/{buf=""} {buf=buf $0 "\n"} END{printf "%s", buf}' "$LOG" | tail -n 200 >"$OUT/lantern-log.txt"
echo "e2e($KIND): driver says $STATUS"
[ "$STATUS" = PASS ] || exit 1
echo "e2e($KIND): PASS"
