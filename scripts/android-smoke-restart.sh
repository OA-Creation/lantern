#!/usr/bin/env bash
# "Open with" while Android restarts Lantern's screen during startup.
#
#   scripts/android-smoke-restart.sh <out-dir>
#
# Android destroys and recreates an activity for a change it does not handle
# itself; the process, and Rust in it, live on. Once in a while that happened
# while Lantern was still starting, and every book opened from another app was
# lost until the app was closed. Here the font size changes over and over while
# a book's ACTION_VIEW intent cold-starts the app. Each of the five starts must
# hand the book to the importer once, and must really have been restarted.
#
# Expects a debug Lantern installed (run-as reads its log) and the book that
# android-import-check.sh pushed to Downloads. Writes restart-logcat.txt.
set -uo pipefail

mkdir -p "$1"
OUT=$(cd "$1" && pwd)
PKG=com.klaragraff.lantern
BOOK=The_Great_Gatsby.epub
ROUNDS=5

say() { echo "android-restart: $*"; }
on_device() { adb shell -n "$@" </dev/null | tr -d '\r'; }

id=$(on_device content query --uri content://media/external/file --projection _id \
  --where "_display_name=\'$BOOK\'" | grep -oE '_id=[0-9]+' | head -1 | cut -d= -f2)
[ -n "$id" ] || { say "FAIL: MediaStore does not list $BOOK"; exit 1; }

before=$(on_device settings get system font_scale)
restore() {
  if [ "$before" = null ]; then on_device settings delete system font_scale >/dev/null
  else on_device settings put system font_scale "$before" >/dev/null; fi
}
trap restore EXIT

: >"$OUT/restart-logcat.txt"
fail=0
for round in $(seq "$ROUNDS"); do
  on_device am force-stop "$PKG"
  sleep 1
  adb logcat -b main,events -c
  on_device "am start -a android.intent.action.VIEW -d content://media/external/file/$id \
    -t application/epub+zip --grant-read-uri-permission -p $PKG >/dev/null
    for i in 1 2 3 4 5 6 7 8; do
      settings put system font_scale 1.1; sleep 0.3
      settings put system font_scale 1.0; sleep 0.3
    done"
  for _ in $(seq 20); do
    sleep 2
    adb logcat -b main,events -d >"$OUT/round.txt" 2>/dev/null </dev/null
    grep -q 'book-intake: .*handed to the importer' "$OUT/round.txt" && break
  done
  # By now the screen has stopped restarting: a second copy would show up soon.
  sleep 3
  adb logcat -b main,events -d >"$OUT/round.txt" 2>/dev/null </dev/null
  cat "$OUT/round.txt" >>"$OUT/restart-logcat.txt"
  # Books, not lines: one hand-over can carry several.
  copies=$(grep -oE 'book-intake: open with: [0-9]+ file\(s\) handed to the importer' "$OUT/round.txt" |
    awk '{ n += $4 } END { print n + 0 }')
  restarts=$(grep -cE "wm_relaunch(_resume)?_activity.*$PKG" "$OUT/round.txt")
  say "round $round: screen restarted $restarts time(s), book handed over $copies time(s)"
  if [ "$restarts" = 0 ]; then
    say "FAIL: nothing restarted the screen, so this round proves nothing"
    fail=1
  fi
  if [ "$copies" != 1 ] || grep -q 'book-intake: could not read a file' "$OUT/round.txt"; then
    say "FAIL: the book did not arrive exactly once"
    grep -E "book-intake|wm_(relaunch|on_(create|destroy)).*$PKG" "$OUT/round.txt" | tail -40
    on_device run-as "$PKG" cat logs/lantern.log | grep -E 'lantern start|book intake' | tail -5
    fail=1
  fi
done
rm -f "$OUT/round.txt"
[ "$fail" = 0 ] && say "PASS: a restarted screen loses no book and doubles none"
exit $fail
