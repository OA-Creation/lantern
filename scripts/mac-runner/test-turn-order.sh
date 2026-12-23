#!/bin/bash
# Who goes first in mac-ci-turn's queue: short runs, turns that waited long
# enough, Moments, then first come. Runs turn.sh for real on a throwaway state
# directory, against stand-in turns; about 15 s, on macOS (bash 3.2) and Linux.
#   bash scripts/mac-runner/test-turn-order.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/turn-order.XXXXXX")
PIDS=
# shellcheck disable=SC2086 # a list of PIDs
trap '[ -z "$PIDS" ] || kill $PIDS 2>/dev/null; rm -rf "$T"' EXIT
unset MAC_CI_MINUTES
S=$T/state
sed -e "s|^STATE=.*|STATE=$S|" -e "s|^LOCK=.*|LOCK=$T/lock|" -e "s|^CAP_FILE=.*|CAP_FILE=$T/slots|" \
  -e "s|^VM_BOOT_LOCK=.*|VM_BOOT_LOCK=$T/boot|" -e "s|/usr/local/libexec/maple-mac-ci/|$T/|" "$HERE/turn.sh" >"$T/turn"
mkdir "$T/other" "$T/moments"
git init -q "$T/moments"
git -C "$T/moments" remote add origin https://github.com/OA-Creation/moments-photo-memory.git
cd "$T/other" || exit 1
fail=0
check() { # description expected got
  if [ "$2" = "$3" ]; then echo "  ok    $1"; else echo "  FAIL  $1 (expected $2, got $3)"; fail=1; fi
}
reset() { # slots
  # shellcheck disable=SC2086
  [ -z "$PIDS" ] || { kill $PIDS; wait $PIDS; } 2>/dev/null
  PIDS=
  rm -rf "$S" "$T/log" "$T/order"
  mkdir "$S"
  echo "$1" >"$T/slots"
  echo 100 >"$S/local.seq"
}
stand_in() { # sets P to a live process named bash
  bash -c 'while :; do read -r -t 60 _ <>"$0"; done' "$T/fifo" &
  P=$!
  PIDS="$PIDS $P"
}
mkfifo "$T/fifo"
waiter() { # kind, minutes already waited, contents of its want file
  stand_in
  echo "$3" >"$S/want.$1.L$P"
  touch -t "$(date -v-"$2"M +%Y%m%d%H%M.%S 2>/dev/null || date -d "$2 minutes ago" +%Y%m%d%H%M.%S)" "$S/want.$1.L$P"
}
holder() { stand_in; mkdir "$S/hold.L$P"; echo "$1" >"$S/hold.L$P/mode"; }
turn() { # a turn that goes now or not at all: prints 0 (went) or 75 (someone is ahead)
  local rc=0
  bash "$T/turn" "$@" --wait 0 true >>"$T/log" 2>&1 || rc=$?
  echo "$rc"
}

echo "1. one place, one turn already waiting"
reset 1; waiter build 5 "50 3 1"
check "a short run passes a long one" 0 "$(turn --minutes 5)"
check "so does a medium one" 0 "$(turn --minutes 30)"
check "MAC_CI_MINUTES says the same" 0 "$(MAC_CI_MINUTES=5 turn)"
check "a run that says 31 minutes does not" 75 "$(turn --minutes 31)"
check "nor one that says nothing" 75 "$(turn)"
check "nor one that says nonsense" 75 "$(turn --minutes soon)"
reset 1; waiter build 5 "50 1 1"
check "a short run waits for a short one that came first" 75 "$(turn --minutes 1)"
check "a medium run waits for a short one" 75 "$(turn --minutes 20)"

echo "2. waiting 30 minutes ends the passing"
reset 1; waiter build 31 "50 3 1"
check "a short run no longer passes" 75 "$(turn --minutes 5)"
echo 3600 >"$S/max-wait"
check "max-wait=3600: it still does" 0 "$(turn --minutes 5)"
echo junk >"$S/max-wait"
check "an unreadable max-wait means 30 minutes" 75 "$(turn --minutes 5)"
reset 1; waiter build 5 "50 3 1"; echo 0 >"$S/max-wait"
check "max-wait=0: first come, first served" 75 "$(turn --minutes 5)"

echo "3. Moments goes first among runs of like length"
reset 1; waiter build 5 "50 3 1"
cd "$T/moments" || exit 1
check "a long Moments run passes a long one" 0 "$(turn)"
reset 1; waiter build 5 "50 1 1"
check "but not a short one" 75 "$(turn)"
reset 1; waiter build 31 "50 3 1"
check "nor one that has waited 30 minutes" 75 "$(turn)"
cd "$T/other" || exit 1
reset 1; waiter build 0 "900 3 0"
check "a long run lets a later long Moments run by" 75 "$(turn)"

echo "4. turns of the version before this one"
reset 1; waiter build 5 50
check "count as long: a short run passes" 0 "$(turn --minutes 5)"
check "and a long one does not" 75 "$(turn)"
reset 1; waiter build 31 50
check "and are not passed after 30 minutes" 75 "$(turn --minutes 5)"

echo "5. dead turns"
reset 1; waiter build 31 "50 1 0"; kill "$P"; wait "$P" 2>/dev/null
check "a turn that died waiting holds nobody up" 0 "$(turn)"
check "and its marker is cleared" "" "$(ls "$S" | grep '^want' || true)"

# One that gives up removes its file, perhaps just as another turn looks at it.
sed -n -e '/^age()/,/^}/p' -e '/^ahead()/,/^}/p' "$T/turn" >"$T/functions"
check "one that leaves while being looked at ends nobody's turn" "not ahead" "$(
  set -u
  . "$T/functions"
  WANT=$S/want.build.L1 MY_SEQ=5 MY_GROUP=3 MY_FIRST=1 MY_AGE=5 MAX_WAIT=1800
  touch "$WANT"
  if ahead "$S/gone"; then echo ahead; else echo "not ahead"; fi 2>&1
)"

echo "6. windows"
reset 2; holder window; waiter window 31 "50 3 1"
check "a window run past its limit, lane taken: a long build still goes" 0 "$(turn)"
check "but another window run does not" 75 "$(turn --window --minutes 5)"
reset 2; holder build; waiter window 31 "50 3 1"
check "lane free: the last place is kept for it" 75 "$(turn --minutes 5)"
reset 2; holder build; waiter window 5 "50 3 1"
check "before its limit a short build passes it" 0 "$(turn --minutes 5)"

echo "7. --alone and --vm"
reset 2; waiter alone 5 "50 3 1"
check "a short build passes a waiting --alone" 0 "$(turn --minutes 5)"
reset 2; waiter alone 31 "50 3 1"
check "not after 30 minutes" 75 "$(turn --minutes 5)"
reset 2; waiter build 31 "50 3 1"
check "--alone waits for a turn past its limit" 75 "$(turn --alone --minutes 5)"

echo "8. real turns: two past their limit, then short, medium, long"
reset 1; holder build
join() { bash "$T/turn" "${@:2}" sh -c "echo $1 >>'$T/order'" >>"$T/log" 2>&1 & JOINED="$JOINED $!"; sleep 0.5; }
JOINED=
join old1; join old2 --minutes 90
for f in "$S"/want.build.*; do touch -t 202001010000 "$f"; done
join long; join cancelled --minutes 1; c=${JOINED##* }; join medium --minutes 20; join short --minutes 5
kill -TERM "$c"
sleep 1.5
kill "$P"
# shellcheck disable=SC2086
wait $JOINED 2>/dev/null
check "order" "old1 old2 short medium long" "$(tr '\n' ' ' <"$T/order" | sed 's/ $//')"
check "nothing is left behind" "local.seq" "$(ls "$S")"

[ "$fail" = 0 ] && echo "ALL PASSED" || { cat "$T/log"; echo "SOME FAILED"; }
exit "$fail"
