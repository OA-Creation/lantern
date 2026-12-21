#!/bin/bash
# Run the real queue against fake process names. Never inspect host processes.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d /tmp/mac-ci-owner.XXXXXX)
case "$T" in /tmp/mac-ci-owner.??????) ;; *) exit 1 ;; esac
trap 'rm -rf "$T"' EXIT
export T HOME="$T" TMPDIR="$T" PATH="$T:/usr/bin:/bin"
mkdir "$T/state"
echo 1 >"$T/slots"
cat >"$T/ps" <<'PS'
#!/bin/bash
# Fake ps. ucomm is the kernel's name for a process; comm follows argv[0].
# $T/scan is what enumeration prints; flag files make probes fail.
if [ "$1" = -axo ]; then
  [ ! -e "$T/noscan" ] || { echo "ps: enumeration failed" >&2; exit 1; }
  case "$2" in user=,pid=,ucomm= | user=,pid=,comm=) cat "$T/scan" ;; *) echo unexpected-scan >>"$T/error" ;; esac
  exit 0
fi
if [ "$#" != 4 ] || [ "$1" != -p ] || [ "$3" != -o ]; then
  echo unexpected-probe >>"$T/error"
  exit 1
fi
case "$4" in
  ucomm=) [ ! -e "$T/no-ucomm" ] || { echo "ps: ucomm: keyword not found" >&2; exit 1; } ;;
  comm=) ;;
  *) echo unexpected-field >>"$T/error"; exit 1 ;;
esac
case "$2" in
  900001) echo bash ;;
  900002) echo 'bash   ' ;; # macOS may pad the name
  900003) exit 1 ;;         # no such process: status 1 and not a word
  900004) echo bashful ;;
  900005) echo 'Runner.Worker   ' ;;
  900006) echo Runner.Worker.old ;;
  900007) echo mac-ci-turn ;; # a shebang launch on some systems
  900008) if [ "$4" = comm= ]; then echo turn-wrapper; else echo bash; fi ;; # aliased argv[0]
  900020) echo "ps: cannot get process list" >&2; exit 1 ;;
  900021) exit 137 ;;
  900022) ;;                  # success without a name
  '' | *[!0-9]*) echo unexpected-pid >>"$T/error"; exit 1 ;;
  900*) echo unexpected-pid >>"$T/error"; exit 1 ;;
  *) # the script asking about itself
    [ ! -e "$T/noself" ] || exit 1
    echo bash ;;
esac
PS
# Keep VM capacity full, so no boot watcher or real process scan can start.
printf '#!/bin/bash\necho 900010\n' >"$T/pgrep"
chmod +x "$T/ps" "$T/pgrep"
export MAC_CI_VM_MAX=1
sed -e "s|/tmp/maple-mac-ci.d|$T/state|g" -e "s|/tmp/maple-mac-ci.lock|$T/lock|g" \
    -e "s|/usr/local/libexec/maple-mac-ci/|$T/|g" -e "s|/tmp/mac-ci-vm-boot.lock|$T/boot|g" \
    "$here/turn.sh" >"$T/turn"
if grep -Eq '/tmp/(maple-mac-ci|mac-ci-vm-boot)|/usr/local/libexec/' "$T/turn"; then
  echo "Unredirected queue path" >&2
  exit 1
fi
# Intercept even a shell builtin before running the copied script.
echo 'kill() { echo unexpected-signal >>"$T/error"; return 1; }' >"$T/env"
export BASH_ENV="$T/env"
expect() {
  local rc=0
  bash "$T/turn" "${@:2}" --wait 0 true >"$T/log" 2>&1 || rc=$?
  if [ "$rc" != "$1" ] || [ -e "$T/error" ]; then
    cat "$T/log" >&2
    [ ! -e "$T/error" ] || cat "$T/error" >&2
    echo "Expected $1, got $rc" >&2
    exit 1
  fi
}
for id in L900008 L900001 L900002 L900007 900005; do
  mkdir "$T/state/hold.$id"
  expect 75
  rmdir "$T/state/hold.$id"
done
mkdir "$T/state/hold.L900003" "$T/state/hold-vm.L900004" "$T/state/hold.900006"
touch "$T/state/want.alone.L900004" "$T/state/want.build.Linvalid"
expect 0
# Only the CI guard reaps CI markers, even ones whose owner is gone.
[ -d "$T/state/hold.900006" ] || { echo "CI marker removed by a local turn" >&2; exit 1; }
# A probe that failed says nothing about the owner: the place stays taken.
rmdir "$T/state/hold.900006"
for id in L900020 L900021 L900022 900020; do
  mkdir "$T/state/hold.$id"
  expect 75
  [ -d "$T/state/hold.$id" ] || { echo "hold.$id reclaimed after a failed probe" >&2; exit 1; }
  rmdir "$T/state/hold.$id"
done
# "No such process" is not believed while ps cannot even see the caller.
mkdir "$T/state/hold.L900003"
touch "$T/noself"
expect 75
rm "$T/noself"
[ -d "$T/state/hold.L900003" ]
rmdir "$T/state/hold.L900003"
# Local turns remove local stale markers. Only the CI guard reaps CI markers.
for marker in "$T/state"/hold*.L* "$T/state"/want.*; do
  [ ! -e "$marker" ] || { echo "Stale marker left: $marker" >&2; exit 1; }
done
mkdir "$T/boot"
date +%s >"$T/boot/started"
for pid in 900001 900008 900020; do
  echo "$pid" >"$T/boot/pid"
  expect 75 --vm
  [ -d "$T/boot" ] || { echo "VM boot lock of $pid reclaimed" >&2; exit 1; }
done
echo 900004 >"$T/boot/pid"
expect 75 --vm
[ ! -d "$T/boot" ]
unset BASH_ENV

# The four installed scripts each carry their own copy of the check.
cat >"$T/probe" <<'PROBE'
set -u
. "$T/functions"
check() { # expected status, pid, name
  local rc=0
  process_is "$2" "$3" || rc=$?
  [ "$rc" = "$1" ] || { echo "$SCRIPT: process_is $2 $3 gave $rc, expected $1 (field $PS_NAME)" >&2; exit 1; }
}
check 0 900001 bash
check 0 900002 bash
check 0 900005 Runner.Worker
check 1 900003 bash
check 1 900004 bash
check 1 900006 Runner.Worker
check 1 0123 bash
check 2 900020 bash
check 2 900021 bash
check 2 900022 bash
[ "$PS_NAME" != ucomm ] || check 0 900008 bash
touch "$T/noself"
check 2 900003 bash
rm "$T/noself"
PROBE
for SCRIPT in turn.sh guard.sh release.sh setup.sh; do
  export SCRIPT
  sed -n '/^PS_NAME=/,/^}/p' "$here/$SCRIPT" >"$T/functions"
  grep -q '^process_is()' "$T/functions" || { echo "$SCRIPT: no process_is with a PS_NAME" >&2; exit 1; }
  bash "$T/probe"
  # A Linux ps without ucomm falls back to comm.
  printf '#!/bin/bash\necho Linux\n' >"$T/uname"
  chmod +x "$T/uname"
  touch "$T/no-ucomm"
  bash "$T/probe"
  rm "$T/uname" "$T/no-ucomm"
  [ ! -e "$T/error" ] || { cat "$T/error" >&2; exit 1; }
done

# setup.sh: the oldest lock has no PID. Run its functions on temporary paths.
sed -n '/^STATE=\/tmp\/maple-mac-ci.d/,/^show_holders()/p' "$here/setup.sh" | sed '$d' |
  sed -e "s|/tmp/maple-mac-ci.d|$T/state|g" -e "s|/tmp/maple-mac-ci.lock|$T/lock|g" >"$T/setup-functions"
if grep -q '/tmp/maple-mac-ci' "$T/setup-functions"; then
  echo "Unredirected setup path" >&2
  exit 1
fi
cat >"$T/legacy" <<'LEGACY'
set -Eeuo pipefail
CI_USER=macci
sudo() { "$@"; }
slug() { echo "$1" | tr '/' '_'; }
. "$T/setup-functions"
printf '%s %s bash\n' "$CI_USER" "$$" >"$T/scan"
[ -z "${WORKER_LINE:-}" ] || printf '%s\n' "$WORKER_LINE" >>"$T/scan"
[ -z "${EMPTY_SCAN:-}" ] || : >"$T/scan"
clear_dead_lock >/dev/null
LEGACY
legacy() { # expected: kept | cleared, then why
  mkdir -p "$T/lock"
  echo 'runner OA-Creation/lantern' >"$T/lock/owner"
  bash "$T/legacy"
  local got=cleared
  [ ! -d "$T/lock" ] || got=kept
  [ "$got" = "$1" ] || { echo "Legacy lock $got, expected $1: $2" >&2; exit 1; }
  rm -rf "$T/lock"
}
rm -rf "$T/state"
mkdir "$T/state"
# A want file left by another repository, whose PID the worker now has.
echo OA-Creation_other >"$T/state/want.build.900005"
WORKER_LINE='macci 900005 Runner.Worker   ' legacy kept "a worker, with a leftover want file"
rm "$T/state/want.build.900005"
WORKER_LINE='macci 900005 Runner.Worker' legacy kept "a worker"
touch "$T/noscan"
legacy kept "enumeration failed"
rm "$T/noscan"
EMPTY_SCAN=1 legacy kept "enumeration printed nothing"
WORKER_LINE='other 900005 Runner.Worker' legacy cleared "no worker of the CI user"
WORKER_LINE='macci 900006 Runner.Worker.old' legacy cleared "no worker"
# A recorded PID, and setup's own sweep of places: a failed probe keeps them.
mkdir "$T/lock"
echo 900020 >"$T/lock/pid"
mkdir "$T/state/hold.900020" "$T/state/hold.L900021" "$T/state/hold.900003"
bash "$T/legacy"
[ -d "$T/lock" ] && [ -d "$T/state/hold.900020" ] && [ -d "$T/state/hold.L900021" ] ||
  { echo "setup reclaimed after a failed probe" >&2; exit 1; }
[ ! -d "$T/state/hold.900003" ] || { echo "setup left a dead place" >&2; exit 1; }
[ ! -e "$T/error" ] || { cat "$T/error" >&2; exit 1; }
echo "Slot owner checks passed"
