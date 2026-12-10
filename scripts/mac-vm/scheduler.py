#!/usr/bin/env python3
"""Minimal single-VM ephemeral scheduler for OA-Creation/moments-photo-memory.

Loop mode (default):
  - Holds a single-instance flock so at most 1 VM ever runs.
  - Cleans up any leftover `maple-ci-moments-job-*` ephemeral VMs on startup.
  - Polls OA-Creation/moments-photo-memory for queued jobs requiring the
    `maple-mac-vm` label from non-fork runs (push, workflow_dispatch, schedule,
    merge_group, or same-repo pull_request).
  - Reserves a host heavy-work slot via `mac-ci-turn`, then delegates to
    `--run-job <job_id>` inside that slot.

Single-job mode (`--run-job <job_id>`, invoked inside `mac-ci-turn`):
  - Re-verifies the job is still queued and non-fork.
  - Generates a one-time JIT runner config via `gh api`.
  - Clones `maple-ci-moments`, starts it with `tart run --no-graphics
    --no-audio --no-clipboard` (no host directories mounted), pipes the JIT
    config over SSH stdin, and enforces a 90-minute hard timeout.
  - Unconditionally stops and deletes the ephemeral VM and removes any unused
    GitHub runner registration on exit, crash, or timeout.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import signal
import socket
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO = os.environ.get("MAPLE_VM_REPO", "OA-Creation/moments-photo-memory")
REPO_ID = int(os.environ.get("MAPLE_VM_REPO_ID", "1424709839"))
REQUIRED_LABEL = os.environ.get("MAPLE_VM_LABEL", "maple-mac-vm")
BASE_IMAGE = os.environ.get("MAPLE_VM_IMAGE", "maple-ci-moments")
EPHEMERAL_PREFIX = f"{BASE_IMAGE}-job-"
VM_CPU = int(os.environ.get("MAPLE_VM_CPU", "6"))
VM_MEMORY_MB = int(os.environ.get("MAPLE_VM_MEMORY_MB", "16384"))
VM_USER = os.environ.get("MAPLE_VM_USER", "admin")
POLL_INTERVAL = int(os.environ.get("MAPLE_VM_POLL_SECONDS", "30"))
JOB_TIMEOUT = int(os.environ.get("MAPLE_VM_TIMEOUT_SECONDS", "5400"))  # 90 min
TURN_WAIT = int(os.environ.get("MAPLE_VM_TURN_WAIT_SECONDS", "120"))

STATE_DIR = Path(os.environ.get("MAPLE_VM_STATE_DIR", Path.home() / ".config/maple-mac-vm"))
SSH_KEY = Path(os.environ.get("MAPLE_VM_SSH_KEY", STATE_DIR / "id_ed25519"))

ALLOWED_EVENTS = frozenset({"push", "workflow_dispatch", "schedule", "merge_group", "pull_request"})


def log(msg: str) -> None:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"[{ts}] {msg}", flush=True)


def is_trusted_non_fork_run(run: dict[str, Any], repo: str = REPO, repo_id: int = REPO_ID) -> bool:
    """Return True iff the workflow run belongs to `repo` and is not from a fork."""
    event = run.get("event") or ""
    if event not in ALLOWED_EVENTS:
        return False
    base_repo = run.get("repository") or {}
    if base_repo:
        if base_repo.get("full_name") != repo:
            return False
        if repo_id and base_repo.get("id") not in (None, repo_id):
            return False
    if event == "pull_request":
        head_repo = run.get("head_repository") or {}
        if head_repo.get("full_name") != repo:
            return False
        if repo_id and head_repo.get("id") not in (None, repo_id):
            return False
    return True


def select_matching_queued_job(jobs: list[dict[str, Any]], label: str = REQUIRED_LABEL) -> dict[str, Any] | None:
    """Return the first queued job whose labels include `label`, or None."""
    for job in jobs:
        if job.get("status") != "queued":
            continue
        labels = job.get("labels") or []
        if label in labels:
            return job
    return None


def gh_api(path: str, method: str = "GET", fields: list[str] | None = None, raw_fields: list[str] | None = None) -> Any:
    cmd = ["gh", "api", path]
    if method != "GET":
        cmd.extend(["-X", method])
    for item in fields or []:
        cmd.extend(["-f", item])
    for item in raw_fields or []:
        cmd.extend(["-F", item])
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if proc.returncode != 0:
        raise RuntimeError(f"gh api {method} {path} failed ({proc.returncode}): {proc.stderr.strip()}")
    if not proc.stdout.strip():
        return None
    return json.loads(proc.stdout)


def find_next_vm_job(repo: str = REPO, repo_id: int = REPO_ID, label: str = REQUIRED_LABEL) -> tuple[int, int] | None:
    """Poll active/queued runs and return (run_id, job_id) for the first eligible queued VM job."""
    seen_runs: set[int] = set()
    for status in ("queued", "in_progress"):
        data = gh_api(f"repos/{repo}/actions/runs?status={status}&per_page=20")
        for run in (data or {}).get("workflow_runs") or []:
            run_id = run["id"]
            if run_id in seen_runs:
                continue
            seen_runs.add(run_id)
            if not is_trusted_non_fork_run(run, repo=repo, repo_id=repo_id):
                continue
            jobs_data = gh_api(f"repos/{repo}/actions/runs/{run_id}/jobs?per_page=100")
            job = select_matching_queued_job((jobs_data or {}).get("jobs") or [], label=label)
            if job:
                return run_id, job["id"]
    return None


def cleanup_ephemeral_vms(prefix: str = EPHEMERAL_PREFIX) -> None:
    """Stop and delete any leftover ephemeral VMs matching `prefix`."""
    proc = subprocess.run(["tart", "list", "-q"], capture_output=True, text=True, timeout=15)
    if proc.returncode != 0:
        return
    for name in proc.stdout.splitlines():
        name = name.strip()
        if not name.startswith(prefix):
            continue
        log(f"Cleaning up leftover ephemeral VM: {name}")
        subprocess.run(["tart", "stop", "--timeout", "15", name], capture_output=True, timeout=30)
        subprocess.run(["tart", "delete", name], capture_output=True, timeout=30)


def wait_for_ssh(ip: str, timeout: int = 120) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with socket.create_connection((ip, 22), timeout=3):
                return
        except OSError:
            time.sleep(2)
    raise TimeoutError(f"SSH port 22 on {ip} did not open within {timeout}s")


def delete_runner_if_idle(runner_id: int, repo: str = REPO) -> None:
    """Best-effort cleanup of a JIT runner registration if the VM crashed before using it."""
    try:
        info = gh_api(f"repos/{repo}/actions/runners/{runner_id}")
        if info and not info.get("busy"):
            gh_api(f"repos/{repo}/actions/runners/{runner_id}", method="DELETE")
            log(f"Removed unused JIT runner registration id={runner_id}")
    except Exception:
        # 404 is expected once an ephemeral JIT runner completes normally.
        pass


def run_single_job(run_id: int, job_id: int) -> int:
    """Execute one ephemeral Tart VM for (run_id, job_id). Must be called inside mac-ci-turn."""
    # Re-verify run trust and job queued state after waiting for mac-ci-turn.
    run = gh_api(f"repos/{REPO}/actions/runs/{run_id}")
    if not is_trusted_non_fork_run(run):
        log(f"Refusing untrusted/fork run {run_id}")
        return 1
    job = gh_api(f"repos/{REPO}/actions/jobs/{job_id}")
    if job.get("status") != "queued" or REQUIRED_LABEL not in (job.get("labels") or []):
        log(f"Job {job_id} is no longer queued for {REQUIRED_LABEL} (status={job.get('status')}); skipping")
        return 0

    if not SSH_KEY.exists():
        raise FileNotFoundError(f"VM SSH key missing: {SSH_KEY} (run build-image.sh first)")

    vm_name = f"{EPHEMERAL_PREFIX}{job_id}"
    runner_name = f"maple-mac-vm-{job_id}"
    runner_id: int | None = None
    vm_proc: subprocess.Popen[Any] | None = None
    ssh_proc: subprocess.Popen[Any] | None = None

    def _terminate(signum: int, _frame: Any) -> None:
        raise KeyboardInterrupt(f"received signal {signum}")

    signal.signal(signal.SIGTERM, _terminate)
    signal.signal(signal.SIGINT, _terminate)

    try:
        log(f"Generating one-time JIT runner config for job {job_id} (run {run_id})...")
        jit_resp = gh_api(
            f"repos/{REPO}/actions/runners/generate-jitconfig",
            method="POST",
            fields=[f"name={runner_name}", f"labels[]={REQUIRED_LABEL}", "work_folder=_work"],
            raw_fields=["runner_group_id=1"],
        )
        runner_id = int(jit_resp["runner"]["id"])
        encoded_jit = jit_resp["encoded_jit_config"]

        log(f"Cloning {BASE_IMAGE} -> {vm_name} ({VM_CPU} vCPU, {VM_MEMORY_MB} MB)...")
        subprocess.run(["tart", "clone", BASE_IMAGE, vm_name], check=True, timeout=120)
        subprocess.run(
            ["tart", "set", vm_name, "--cpu", str(VM_CPU), "--memory", str(VM_MEMORY_MB), "--random-mac"],
            check=True, timeout=30,
        )

        log(f"Starting {vm_name} headless (--no-graphics, no host mounts)...")
        vm_proc = subprocess.Popen(
            ["tart", "run", "--no-graphics", "--no-audio", "--no-clipboard", vm_name],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )

        ip_proc = subprocess.run(["tart", "ip", "--wait", "90", vm_name], capture_output=True, text=True, check=True, timeout=100)
        vm_ip = ip_proc.stdout.strip()
        log(f"{vm_name} IP={vm_ip}; waiting for SSH...")
        wait_for_ssh(vm_ip, timeout=120)

        log(f"Launching JIT runner inside {vm_name} (timeout={JOB_TIMEOUT}s)...")
        remote_cmd = (
            "set -euo pipefail; umask 077; "
            "IFS= read -r jit; "
            "cd \"$HOME/actions-runner\"; "
            "exec ./run.sh --jitconfig \"$jit\""
        )
        ssh_proc = subprocess.Popen(
            [
                "ssh",
                "-i", str(SSH_KEY),
                "-o", "StrictHostKeyChecking=no",
                "-o", "UserKnownHostsFile=/dev/null",
                "-o", "IdentitiesOnly=yes",
                "-o", "BatchMode=yes",
                "-o", "ServerAliveInterval=30",
                "-o", "ServerAliveCountMax=6",
                f"{VM_USER}@{vm_ip}",
                remote_cmd,
            ],
            stdin=subprocess.PIPE,
        )
        assert ssh_proc.stdin is not None
        ssh_proc.stdin.write((encoded_jit + "\n").encode("utf-8"))
        ssh_proc.stdin.close()

        rc = ssh_proc.wait(timeout=JOB_TIMEOUT)
        log(f"Runner in {vm_name} finished with rc={rc}")
        return rc
    except subprocess.TimeoutExpired:
        log(f"ERROR: Job {job_id} hit {JOB_TIMEOUT}s timeout; killing {vm_name}")
        return 124
    finally:
        if ssh_proc is not None and ssh_proc.poll() is None:
            ssh_proc.terminate()
            try:
                ssh_proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                ssh_proc.kill()
        log(f"Destroying ephemeral VM {vm_name}...")
        subprocess.run(["tart", "stop", "--timeout", "15", vm_name], capture_output=True, timeout=30)
        if vm_proc is not None and vm_proc.poll() is None:
            vm_proc.terminate()
            try:
                vm_proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                vm_proc.kill()
        subprocess.run(["tart", "delete", vm_name], capture_output=True, timeout=30)
        if runner_id is not None:
            delete_runner_if_idle(runner_id)


def poll_loop(once: bool = False) -> int:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    lock_path = STATE_DIR / "scheduler.lock"
    lock_fd = open(lock_path, "w")
    try:
        fcntl.flock(lock_fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        log("Another mac-vm scheduler instance is already running; exiting")
        return 0

    log(f"Starting mac-vm scheduler (repo={REPO}, label={REQUIRED_LABEL}, image={BASE_IMAGE}, poll={POLL_INTERVAL}s)")
    cleanup_ephemeral_vms()

    script_path = str(Path(__file__).resolve())
    while True:
        try:
            found = find_next_vm_job()
            if found is not None:
                run_id, job_id = found
                log(f"Found queued non-fork job {job_id} (run {run_id}); requesting mac-ci-turn slot...")
                proc = subprocess.run(
                    [
                        "mac-ci-turn", "--wait", str(TURN_WAIT),
                        sys.executable, script_path,
                        "--run-job", str(job_id), "--run-id", str(run_id),
                    ]
                )
                if proc.returncode == 75:
                    log("mac-ci-turn busy; will retry on next poll")
                else:
                    log(f"Completed turn for job {job_id} (rc={proc.returncode})")
                cleanup_ephemeral_vms()
        except KeyboardInterrupt:
            log("Scheduler interrupted; cleaning up and exiting")
            cleanup_ephemeral_vms()
            return 0
        except Exception as exc:
            log(f"WARN poll error: {exc}")
            cleanup_ephemeral_vms()

        if once:
            return 0
        time.sleep(POLL_INTERVAL)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Ephemeral Tart VM scheduler for Moments UI CI")
    parser.add_argument("--once", action="store_true", help="Poll once and exit")
    parser.add_argument("--run-job", type=int, help="Internal: run one VM for this job ID (under mac-ci-turn)")
    parser.add_argument("--run-id", type=int, help="Internal: workflow run ID for --run-job")
    args = parser.parse_args(argv)

    if args.run_job is not None:
        if args.run_id is None:
            parser.error("--run-job requires --run-id")
        return run_single_job(args.run_id, args.run_job)
    return poll_loop(once=args.once)


if __name__ == "__main__":
    raise SystemExit(main())
