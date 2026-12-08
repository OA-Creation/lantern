#!/usr/bin/env python3
"""Pick the slow checks a merge-queue group needs.

Each check with a list in .github/ci-paths/<check>.txt runs when a file the
group changes (merge_group base_sha..head_sha) matches one of its patterns. The patterns are
the ones the workflows had under `pull_request: paths:` before the slow checks
moved into the merge queue, and use the same glob rules: `*` stays inside one
path segment, `**` crosses segments, `?` is one character.

    python3 .github/scripts/queue-select.py <base-sha> <head-sha>

Writes `run=<JSON list of check names>` to $GITHUB_OUTPUT (stdout without it).
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path


def glob_re(pattern: str) -> re.Pattern:
    out, i = "", 0
    while i < len(pattern):
        c = pattern[i]
        if pattern.startswith("**", i):
            out += ".*"
            i += 2
            if pattern.startswith("/", i):  # "a/**/b" also matches "a/b"
                out = out[:-2] + "(?:.*/)?"
                i += 1
            continue
        out += {"*": "[^/]*", "?": "[^/]"}.get(c, re.escape(c))
        i += 1
    return re.compile(out + r"\Z")


def select(paths_by_check: dict, changed: list) -> list:
    picked = []
    for check, patterns in paths_by_check.items():
        regexes = [glob_re(p) for p in patterns]
        if any(r.match(f) for f in changed for r in regexes):
            picked.append(check)
    return sorted(picked)


def load_paths(root: Path) -> dict:
    """{check: [glob, ...]} from .github/ci-paths/<check>.txt (# comments, blank lines skipped)."""
    out = {}
    for f in sorted((root / ".github" / "ci-paths").glob("*.txt")):
        lines = (l.strip() for l in f.read_text().splitlines())
        out[f.stem] = [l for l in lines if l and not l.startswith("#")]
    return out


# The Mac's two lanes (scripts/mac-runner/setup.sh): how many checks of one
# group may go to the Mac. Its window lane runs one at a time, its build lane
# two; one more of each may wait there. The rest of the group's Mac checks go
# to GitHub's Macs at once (queue.yml passes them `mac_want: hosted`), so a
# group with seven window checks does not queue seven deep on one Mac.
# mac-route.yml still decides for the ones kept (health, other runs' jobs).
MAC_LANES = {
    # The window lane runs one check at a time, so a group keeps two window
    # checks on the Mac and sends the rest to GitHub at once (2026-12-06: eight
    # in a row took over half an hour). e2e-window-zoom stays on GitHub
    # (its workflow says so): on the Mac CI account the traffic lights do not
    # sit on one line (controlsLevel), a difference of that screen, not of code.
    "window": (2, ["e2e-window-chrome", "e2e-images", "e2e-weave", "e2e-ios-sim",
                   "e2e-pages", "e2e-dock-morph", "e2e-pregloss", "e2e-window-zoom"]),
    "build": (4, ["https-tls", "e2e-backup-restore", "cover-decode", "icons-check"]),
}


# Checks that open a window or the iOS Simulator: they wait for a Mac (the window
# lane runs one at a time, GitHub's Macs are shared across the organisation:
# 20 to 60 minutes of queueing for 5 of running, 2026-12-07) and one stuck job holds
# every pull request behind it. They run after the merge, in the batch
# (batch-verify.yml, on main), and before the merge only for the high-risk
# changes docs/guide/verification.md lists, started by hand on the branch.
# Their path lists stay: check-ci-paths.mjs keeps them equal to the workflows'.
AFTER_MERGE = {"e2e-window-chrome", "e2e-window-zoom", "e2e-ios-sim", "e2e-pages",
               "e2e-dock-morph", "e2e-pregloss", "e2e-weave", "e2e-images"}


def overflow(picked: list) -> list:
    """The picked Mac checks beyond what each lane takes, in MAC_LANES order."""
    out = []
    for keep, checks in MAC_LANES.values():
        mine = [c for c in checks if c in picked]
        out += mine[keep:]
    return sorted(out)


def main() -> None:
    base, head = sys.argv[1], sys.argv[2]
    changed = subprocess.run(
        ["git", "diff", "--name-only", f"{base}...{head}"],
        check=True, capture_output=True, text=True,
    ).stdout.split()
    root = Path(__file__).resolve().parents[2]
    paths = load_paths(root)
    picked = [c for c in select(paths, changed) if c not in AFTER_MERGE]
    extra = overflow(picked)
    line = f"run={json.dumps(picked)}\noverflow={json.dumps(extra)}"
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a") as fh:
            fh.write(line + "\n")
    print(line)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as fh:
            fh.write(f"### Merge queue: {len(changed)} changed file(s)\n\n")
            fh.write("Slow checks for this group: " + (", ".join(f"`{c}`" for c in picked) or "none") + "\n")
            if extra:
                fh.write("\nStraight to GitHub's Macs (the Mac's lanes are full for this group): "
                         + ", ".join(f"`{c}`" for c in extra) + "\n")


if __name__ == "__main__":
    main()
