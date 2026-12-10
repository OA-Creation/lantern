#!/bin/bash
# Job-started security guard installed inside the ephemeral macOS VM at
# /usr/local/libexec/maple-vm-guard.sh (root-owned, mode 0755) and wired via
# ACTIONS_RUNNER_HOOK_JOB_STARTED.
#
# Defense in depth alongside the host scheduler's pre-flight filter: refuses
# any job that is not OA-Creation/moments-photo-memory's own push, schedule,
# workflow_dispatch, merge_group, or same-repo pull_request (never forks).
set +e +o pipefail
set -u

REPO="${MAPLE_VM_REPO:-OA-Creation/moments-photo-memory}"
REPO_ID="${MAPLE_VM_REPO_ID:-1424709839}"

deny() {
  echo "::error::maple-mac-vm guard: $1. This VM only runs $REPO's non-fork jobs."
  exit 1
}

same_repo() {
  case "$REPO_ID" in
    '' | *[!0-9]*) [ "$1" = "$REPO" ] ;;
    *) [ "$2" = "$REPO_ID" ] ;;
  esac
}

same_repo "${GITHUB_REPOSITORY:-}" "${GITHUB_REPOSITORY_ID:-}" ||
  deny "repository '${GITHUB_REPOSITORY:-?}' (id=${GITHUB_REPOSITORY_ID:-?})"

case "${GITHUB_EVENT_NAME:-}" in
  push | workflow_dispatch | schedule | merge_group) ;;
  pull_request)
    [ -r "${GITHUB_EVENT_PATH:-}" ] || deny "missing event payload"
    head=$(/usr/bin/python3 -c '
import json, sys
e = json.load(open(sys.argv[1]))
r = ((e.get("pull_request") or {}).get("head") or {}).get("repo") or {}
print(r.get("full_name") or "-", r.get("id") or "-")
' "$GITHUB_EVENT_PATH") || deny "unreadable event payload"
    # shellcheck disable=SC2086 # two words: full_name, id
    same_repo $head || deny "pull request from fork '${head%% *}'"
    ;;
  *)
    deny "event '${GITHUB_EVENT_NAME:-?}'"
    ;;
esac

exit 0
