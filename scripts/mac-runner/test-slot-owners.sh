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
if [ "$#" != 4 ] || [ "$1" != -p ] || [ "$3" != -o ] || [ "$4" != comm= ]; then
  echo unexpected-probe >>"$T/error"
  exit 1
fi
case "$2" in
  900001) echo /bin/bash ;;
  900002) echo bash ;;
  900003) exit 1 ;;
  900004) echo /bin/bashful ;;
  900005) echo /runner/bin/Runner.Worker ;;
  900006) echo Runner.Worker.old ;;
  900007) echo mac-ci-turn ;;
  *) # The queue also probes its own freshly written marker.
    { [ -f "$T/state/want.build.L$2" ] || [ -f "$T/state/want.vm.L$2" ]; } && [ "$2" != invalid ] || {
      echo unexpected-pid >>"$T/error"
      exit 1
    }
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
for id in L900001 L900002 L900007 900005; do
  mkdir "$T/state/hold.$id"
  expect 75
  rmdir "$T/state/hold.$id"
done
mkdir "$T/state/hold.L900003" "$T/state/hold-vm.L900004" "$T/state/hold.900006"
touch "$T/state/want.alone.L900004" "$T/state/want.build.Linvalid"
expect 0
# Local turns remove local stale markers. Only the CI guard reaps CI markers.
for marker in "$T/state"/hold*.L* "$T/state"/want.*; do
  [ ! -e "$marker" ] || { echo "Stale marker left: $marker" >&2; exit 1; }
done
mkdir "$T/boot"
date +%s >"$T/boot/started"
echo 900001 >"$T/boot/pid"
expect 75 --vm
[ -d "$T/boot" ]
echo 900004 >"$T/boot/pid"
expect 75 --vm
[ ! -d "$T/boot" ]
echo "Slot owner checks passed"
