#!/bin/bash
# Job-completed hook (ACTIONS_RUNNER_HOOK_JOB_COMPLETED): gives back the place
# on the Mac that guard.sh took for this job's Runner.Worker.
set +e +o pipefail # the runner starts hooks with -e; nothing here may fail the job
FAKE= # test-guard.sh only
STATE=/tmp/maple-mac-ci.d
LOCK=/tmp/maple-mac-ci.lock
# Installed as a standalone script. comm may include the executable path.
process_is() {
  local name
  case "$1" in '' | 0* | *[!0-9]*) return 1 ;; esac
  name=$(ps -p "$1" -o comm= 2>/dev/null) || return 1
  [ "${name##*/}" = "$2" ]
}
WORKER_NAME=Runner.Worker
[ -z "$FAKE" ] || WORKER_NAME=bash # test-guard.sh runs its stand-in with bash
p=$PPID
for i in 1 2 3 4 5; do
  if process_is "$p" "$WORKER_NAME"; then
    rm -rf "$STATE/hold.$p" "$STATE/want-excl.$p" "$STATE/want.build.$p" "$STATE/want.window.$p"
    [ "$(cat "$LOCK/pid" 2>/dev/null)" = "$p" ] && rm -rf "$LOCK"
    break
  fi
  p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  [ -n "$p" ] && [ "$p" -gt 1 ] || break
done
# A job that started under the first guard holds the one old lock instead.
owner=$(cat "$LOCK/owner" 2>/dev/null) || exit 0
case "$owner" in
  "${RUNNER_NAME:-?} "*) rm -rf "$LOCK" ;;
esac
exit 0
