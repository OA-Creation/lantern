#!/bin/bash
# mac-ci-turn: run something heavy by hand on maple's Mac, in the same queue
# as the CI jobs.
#
#   mac-ci-turn [--build|--window|--alone] [--wait SECONDS] <command> [args...]
#
# The self-hosted runners (scripts/mac-runner) share the Mac through places in
# /tmp/maple-mac-ci.d; guard.sh gives them to jobs: at most CAP at a time
# (file `slots`, default 2), at most one of them with a window. By default
# (--build) this takes one build place for a headless build, unit test or
# script, so up to CAP builds (or 1 window + CAP-1 builds) may run side by
# side. With --window it takes the single window place (at most one globally),
# for a real window, GUI test or simulator run. With --alone it takes the whole
# Mac, for a timing that nothing may disturb. In every mode it goes ahead of
# waiting CI jobs, waits for runs in its way to finish (by default as long as
# it takes; with --wait, it gives up after that many seconds and exits 75),
# runs the command, and gives the place back when the command ends or this
# script is interrupted. If it is killed outright, the guards and later turns
# notice that its process is gone.
#
# setup.sh installs it as /usr/local/bin/mac-ci-turn. The name matters: the
# guards recognise a live turn by `mac-ci-turn` in its command line.
set -u
STATE=/tmp/maple-mac-ci.d
LOCK=/tmp/maple-mac-ci.lock
CAP_FILE=/usr/local/libexec/maple-mac-ci/slots
STALE_AFTER=1800
WAIT=
KIND=build
while :; do
  case "${1:-}" in
    --build) KIND=build; shift ;;
    --window) KIND=window; shift ;;
    --alone) KIND=alone; shift ;;
    --wait) WAIT=${2:?--wait needs a number of seconds}; shift 2 ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || { sed -n '2,6p' "$0"; exit 64; }
CAP=$(cat "$CAP_FILE" 2>/dev/null)
case "$CAP" in [1-9] | [1-9][0-9]) ;; *) CAP=2 ;; esac

ME=L$$
WANT=$STATE/want.$KIND.$ME
MY_SEQ=
IN_MUTEX=0
age() {
  local m
  m=$(stat -f %m "$1" 2>/dev/null || stat -c %Y "$1" 2>/dev/null)
  case "$m" in '' | *[!0-9]*) echo 0 ;; *) echo $(($(date +%s) - m)) ;; esac
}
live() {
  local id=${1##*.}
  [ -e "$1" ] || return 1
  case "$id" in
    u*) [ "$(age "$1")" -le "$STALE_AFTER" ] ;;
    L*) case "$(ps -o command= -p "${id#L}" 2>/dev/null)" in *mac-ci-turn*) return 0 ;; esac; return 1 ;;
    *) case "$(ps -o command= -p "$id" 2>/dev/null)" in *Runner.Worker*) return 0 ;; esac; return 1 ;;
  esac
}
mkdir -p "$STATE" 2>/dev/null && chmod 1777 "$STATE" 2>/dev/null
MUTEX=$STATE/mutex
enter() {
  local n=0
  until mkdir "$MUTEX" 2>/dev/null; do
    n=$((n + 1))
    # A guard that died inside its critical section: the guards clear it after
    # 20 s; this script may not be allowed to, so it only stops waiting for it.
    if [ "$n" -gt 150 ]; then rmdir "$MUTEX" 2>/dev/null; return 0; fi
    sleep 0.2
  done
  IN_MUTEX=1
}
leave() {
  if [ "$IN_MUTEX" = 1 ]; then
    rmdir "$MUTEX" 2>/dev/null
    IN_MUTEX=0
  fi
}
reap_local() {
  local d
  for d in "$STATE"/hold.L* "$STATE"/want.*.L* "$STATE"/want-excl.L*; do
    [ -e "$d" ] || continue
    live "$d" || rm -rf "$d" 2>/dev/null
  done
}
earlier() { # is live want file $1 earlier in the queue than $WANT?
  local other
  if [ -n "$MY_SEQ" ]; then
    other=$(cat "$1" 2>/dev/null)
    case "$other" in
      '' | *[!0-9]*) ;;
      *) [ "$other" -lt "$MY_SEQ" ]; return ;;
    esac
  fi
  [ "$1" -ot "$WANT" ]
}
busy() { # prints what is in the way; empty when this run may start
  local d out= n_build=0 n_window=0 n_alone=0 running=0 free mode
  local e_alone=0 e_window=0 e_build=0 need_win=0
  for d in "$STATE"/hold.*; do
    [ "$d" = "$STATE/hold.$ME" ] && continue
    live "$d" || continue
    mode=$(cat "$d/mode" 2>/dev/null)
    case "$mode" in
      build | shared)
        n_build=$((n_build + 1))
        [ "$KIND" = alone ] && out="$out$(cat "$d/owner" 2>/dev/null || echo "${d##*.}"); "
        ;;
      window)
        n_window=$((n_window + 1))
        [ "$KIND" != build ] && out="$out$(cat "$d/owner" 2>/dev/null || echo "${d##*.}"); "
        ;;
      *)
        n_alone=$((n_alone + 1))
        out="$out$(cat "$d/owner" 2>/dev/null || echo "${d##*.}"); "
        ;;
    esac
  done
  if [ -d "$LOCK" ]; then
    n_alone=$((n_alone + 1))
    out="$out$(cat "$LOCK/owner" 2>/dev/null || echo 'an old lock'); "
  fi
  running=$((n_build + n_window + n_alone))
  free=$((CAP - running))
  [ -z "$out" ] && [ "$KIND" != alone ] && [ "$free" -le 0 ] && out="$running jobs running, $CAP at most; "

  # Earlier local turns still waiting go first (FIFO). A waiting --alone holds
  # off all later arrivals so it cannot be starved; a waiting --window reserves
  # one place only when the window lane is actually free, so builds can keep
  # using free build places while a window run is already in progress.
  for d in "$STATE"/want.alone.L* "$STATE"/want-excl.L*; do
    [ "$d" = "$WANT" ] && continue
    live "$d" && earlier "$d" && e_alone=$((e_alone + 1))
  done
  for d in "$STATE"/want.window.L*; do
    [ "$d" = "$WANT" ] && continue
    live "$d" && earlier "$d" && e_window=$((e_window + 1))
  done
  for d in "$STATE"/want.build.L*; do
    [ "$d" = "$WANT" ] && continue
    live "$d" && earlier "$d" && e_build=$((e_build + 1))
  done

  if [ "$e_alone" -gt 0 ]; then
    out="${out}an earlier local --alone run; "
  elif [ "$KIND" = alone ]; then
    [ $((e_window + e_build)) -gt 0 ] && out="${out}an earlier local run; "
  elif [ "$KIND" = window ]; then
    if [ "$e_window" -gt 0 ]; then
      out="${out}an earlier local --window run; "
    elif [ "$free" -gt 0 ] && [ "$e_build" -ge "$free" ]; then
      out="${out}an earlier local run; "
    fi
  else
    [ "$n_window" = 0 ] && [ "$e_window" -gt 0 ] && need_win=1
    if [ "$free" -gt 0 ] && [ $((e_build + need_win)) -ge "$free" ]; then
      out="${out}an earlier local run; "
    fi
  fi

  printf %s "$out"
}
give_back() { rm -rf "$STATE/hold.$ME" "$WANT" 2>/dev/null; leave; }
trap 'give_back; exit 130' INT TERM HUP
trap give_back EXIT

if [ ! -d "$STATE" ] || [ ! -w "$STATE" ]; then
  echo "mac-ci-turn: cannot write to $STATE; run scripts/mac-runner/setup.sh start once. Not running." >&2
  exit 73
fi
enter
seq=$(cat "$STATE/local.seq" 2>/dev/null)
case "$seq" in '' | *[!0-9]*) seq=0 ;; esac
seq=$((seq + 1))
if echo "$seq" 2>/dev/null >"$STATE/local.seq"; then
  chmod 666 "$STATE/local.seq" 2>/dev/null
  MY_SEQ=$seq
fi
if ! printf '%s\n' "$MY_SEQ" 2>/dev/null >"$WANT"; then
  leave
  echo "mac-ci-turn: cannot write to $STATE; run scripts/mac-runner/setup.sh start once. Not running." >&2
  exit 73
fi
chmod 644 "$WANT" 2>/dev/null
leave

started=$(date +%s)
said=
while :; do
  enter
  reap_local
  who=$(busy)
  if [ -z "$who" ]; then
    mkdir "$STATE/hold.$ME" || { leave; echo "mac-ci-turn: cannot take a place in $STATE. Not running." >&2; exit 73; }
    echo "$KIND" >"$STATE/hold.$ME/mode"
    echo "local $(id -un) mac-ci-turn: $1" >"$STATE/hold.$ME/owner"
    chmod -R a+rX "$STATE/hold.$ME" 2>/dev/null
    rm -f "$WANT"
    leave
    break
  fi
  leave
  now=$(date +%s)
  if [ -n "$WAIT" ] && [ $((now - started)) -ge "$WAIT" ]; then
    echo "mac-ci-turn: still busy after ${WAIT}s ($who); not running" >&2
    exit 75
  fi
  if [ -z "$said" ] || [ $((now - said)) -ge 60 ]; then
    echo "mac-ci-turn: waiting $(((now - started) / 60)) min for: $who" >&2
    said=$now
  fi
  sleep 1 &
  wait $!
done
case "$KIND" in
  alone) echo "mac-ci-turn: the Mac is yours alone; other runs wait until this ends" >&2 ;;
  window) echo "mac-ci-turn: you have the window place (at most $CAP runs at a time, 1 window)" >&2 ;;
  *) echo "mac-ci-turn: you have a build place (at most $CAP runs at a time)" >&2 ;;
esac
"$@"
status=$?
give_back
exit "$status"
