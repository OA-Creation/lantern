#!/usr/bin/env python3
"""Unit tests for scripts/mac-vm (stdlib only, no live Tart or GitHub calls)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
import scheduler  # noqa: E402


class TrustFilterTests(unittest.TestCase):
    def test_allows_same_repo_events(self) -> None:
        base = {"repository": {"full_name": "OA-Creation/moments-photo-memory", "id": 1424709839}}
        for ev in ("push", "workflow_dispatch", "schedule", "merge_group"):
            self.assertTrue(scheduler.is_trusted_non_fork_run({**base, "event": ev}), ev)
        pr = {
            **base,
            "event": "pull_request",
            "head_repository": {"full_name": "OA-Creation/moments-photo-memory", "id": 1424709839},
        }
        self.assertTrue(scheduler.is_trusted_non_fork_run(pr))

    def test_rejects_fork_pr_and_unexpected_events(self) -> None:
        base = {"repository": {"full_name": "OA-Creation/moments-photo-memory", "id": 1424709839}}
        fork_pr = {
            **base,
            "event": "pull_request",
            "head_repository": {"full_name": "stranger/moments-photo-memory", "id": 9999},
        }
        self.assertFalse(scheduler.is_trusted_non_fork_run(fork_pr))
        self.assertFalse(scheduler.is_trusted_non_fork_run({**base, "event": "pull_request"}))
        self.assertFalse(scheduler.is_trusted_non_fork_run({**base, "event": "pull_request_target"}))
        self.assertFalse(scheduler.is_trusted_non_fork_run({**base, "event": "issue_comment"}))
        wrong_repo = {
            "event": "push",
            "repository": {"full_name": "OA-Creation/lantern", "id": 111},
        }
        self.assertFalse(scheduler.is_trusted_non_fork_run(wrong_repo))


class JobSelectionTests(unittest.TestCase):
    def test_selects_only_queued_matching_label(self) -> None:
        jobs = [
            {"id": 1, "status": "in_progress", "labels": ["self-hosted", "maple-mac-vm"]},
            {"id": 2, "status": "queued", "labels": ["self-hosted", "moments-photo-memory-mac-window"]},
            {"id": 3, "status": "queued", "labels": ["self-hosted", "macOS", "ARM64", "maple-mac-vm"]},
            {"id": 4, "status": "queued", "labels": ["self-hosted", "maple-mac-vm"]},
        ]
        picked = scheduler.select_matching_queued_job(jobs)
        self.assertIsNotNone(picked)
        assert picked is not None
        self.assertEqual(picked["id"], 3)

    def test_returns_none_when_no_match(self) -> None:
        self.assertIsNone(scheduler.select_matching_queued_job([
            {"id": 1, "status": "completed", "labels": ["maple-mac-vm"]},
        ]))

    def test_find_next_vm_job_skips_fork_and_finds_in_progress_run_with_queued_vm_job(self) -> None:
        def fake_api(path: str, **_kwargs):
            if "status=queued" in path:
                return {"workflow_runs": [{
                    "id": 10, "event": "pull_request",
                    "repository": {"full_name": "OA-Creation/moments-photo-memory", "id": 1424709839},
                    "head_repository": {"full_name": "forker/moments-photo-memory", "id": 1},
                }]}
            if "status=in_progress" in path:
                return {"workflow_runs": [{
                    "id": 11, "event": "workflow_dispatch",
                    "repository": {"full_name": "OA-Creation/moments-photo-memory", "id": 1424709839},
                }]}
            if path.endswith("/runs/11/jobs?per_page=100"):
                return {"jobs": [
                    {"id": 110, "status": "completed", "labels": ["ubuntu-latest"]},
                    {"id": 111, "status": "queued", "labels": ["self-hosted", "macOS", "ARM64", "maple-mac-vm"]},
                ]}
            raise AssertionError(f"Unexpected path (fork run must never fetch jobs): {path}")

        with mock.patch.object(scheduler, "gh_api", side_effect=fake_api):
            self.assertEqual(scheduler.find_next_vm_job(), (11, 111))


class SingleJobLifecycleTests(unittest.TestCase):
    def _mock_gh_api(self, path: str, method: str = "GET", **_kwargs):
        if path == "repos/OA-Creation/moments-photo-memory/actions/runs/100":
            return {
                "id": 100,
                "event": "workflow_dispatch",
                "repository": {"full_name": "OA-Creation/moments-photo-memory", "id": 1424709839},
            }
        if path == "repos/OA-Creation/moments-photo-memory/actions/jobs/200":
            return {"id": 200, "status": "queued", "labels": ["self-hosted", "maple-mac-vm"]}
        if path == "repos/OA-Creation/moments-photo-memory/actions/runners/generate-jitconfig" and method == "POST":
            return {"runner": {"id": 77}, "encoded_jit_config": "SECRET_JIT_TOKEN"}
        if path == "repos/OA-Creation/moments-photo-memory/actions/runners/77" and method == "GET":
            return {"id": 77, "busy": False}
        if path == "repos/OA-Creation/moments-photo-memory/actions/runners/77" and method == "DELETE":
            return None
        raise AssertionError(f"Unexpected gh_api call: {method} {path}")

    def test_timeout_always_stops_deletes_vm_and_never_mounts_host_or_leaks_jit_arg(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            key = Path(td) / "id_ed25519"
            key.write_text("dummy")

            run_calls: list[list[str]] = []
            popen_calls: list[list[str]] = []

            class FakeVMProc:
                def poll(self):
                    return None
                def terminate(self):
                    pass
                def wait(self, timeout=None):
                    return 0
                def kill(self):
                    pass

            class FakeSSHProc:
                def __init__(self):
                    self.stdin = mock.MagicMock()
                    self._terminated = False
                def poll(self):
                    return None if not self._terminated else -15
                def wait(self, timeout=None):
                    if not self._terminated:
                        raise subprocess.TimeoutExpired(cmd="ssh", timeout=timeout or 1)
                    return -15
                def terminate(self):
                    self._terminated = True
                def kill(self):
                    self._terminated = True

            def fake_run(cmd, **_kwargs):
                run_calls.append(cmd)
                if cmd[:2] == ["tart", "ip"]:
                    return subprocess.CompletedProcess(cmd, 0, stdout="192.168.64.9\n", stderr="")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            def fake_popen(cmd, **_kwargs):
                popen_calls.append(cmd)
                if cmd[0] == "tart":
                    return FakeVMProc()
                if cmd[0] == "ssh":
                    return FakeSSHProc()
                raise AssertionError(f"Unexpected Popen: {cmd}")

            with mock.patch.object(scheduler, "SSH_KEY", key), \
                 mock.patch.object(scheduler, "gh_api", side_effect=self._mock_gh_api) as gh_mock, \
                 mock.patch.object(scheduler, "wait_for_ssh"), \
                 mock.patch.object(scheduler.subprocess, "run", side_effect=fake_run), \
                 mock.patch.object(scheduler.subprocess, "Popen", side_effect=fake_popen):
                rc = scheduler.run_single_job(100, 200)

            self.assertEqual(rc, 124)
            # Verify headless Tart run with zero host directory mounts.
            tart_run = [c for c in popen_calls if c[:2] == ["tart", "run"]][0]
            self.assertIn("--no-graphics", tart_run)
            self.assertFalse(any(arg.startswith("--dir") for arg in tart_run))
            # Verify JIT token is never exposed in ssh command line args.
            ssh_cmd = [c for c in popen_calls if c[0] == "ssh"][0]
            self.assertFalse(any("SECRET_JIT_TOKEN" in arg for arg in ssh_cmd))
            # Verify VM was stopped and deleted, and unused runner was deleted.
            self.assertIn(["tart", "stop", "--timeout", "15", "maple-ci-moments-job-200"], run_calls)
            self.assertIn(["tart", "delete", "maple-ci-moments-job-200"], run_calls)
            delete_calls = [c for c in gh_mock.call_args_list if c.kwargs.get("method") == "DELETE"]
            self.assertEqual(len(delete_calls), 1)


class JobGuardScriptTests(unittest.TestCase):
    def _run_guard(self, env_extra: dict[str, str]) -> subprocess.CompletedProcess[str]:
        env = {
            "PATH": "/usr/bin:/bin",
            "GITHUB_REPOSITORY": "OA-Creation/moments-photo-memory",
            "GITHUB_REPOSITORY_ID": "1424709839",
            **env_extra,
        }
        return subprocess.run(
            ["/bin/bash", str(SCRIPT_DIR / "job-guard.sh")],
            env=env, capture_output=True, text=True, timeout=10,
        )

    def test_allows_merge_group_and_same_repo_pr(self) -> None:
        self.assertEqual(self._run_guard({"GITHUB_EVENT_NAME": "merge_group"}).returncode, 0)
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump({"pull_request": {"head": {"repo": {"full_name": "OA-Creation/moments-photo-memory", "id": 1424709839}}}}, tf)
            path = tf.name
        try:
            self.assertEqual(self._run_guard({"GITHUB_EVENT_NAME": "pull_request", "GITHUB_EVENT_PATH": path}).returncode, 0)
        finally:
            os.unlink(path)

    def test_blocks_fork_pr_and_other_repo(self) -> None:
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump({"pull_request": {"head": {"repo": {"full_name": "evil/moments-photo-memory", "id": 7}}}}, tf)
            path = tf.name
        try:
            res = self._run_guard({"GITHUB_EVENT_NAME": "pull_request", "GITHUB_EVENT_PATH": path})
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("fork", res.stdout)
        finally:
            os.unlink(path)

        res2 = self._run_guard({
            "GITHUB_EVENT_NAME": "push",
            "GITHUB_REPOSITORY": "OA-Creation/lantern",
            "GITHUB_REPOSITORY_ID": "999",
        })
        self.assertNotEqual(res2.returncode, 0)


class TemplatesAndSyntaxTests(unittest.TestCase):
    def test_shell_scripts_have_valid_bash_syntax(self) -> None:
        for name in ("download-ipsw.sh", "build-image.sh", "job-guard.sh", "ctl.sh"):
            res = subprocess.run(["bash", "-n", str(SCRIPT_DIR / name)], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, f"{name}: {res.stderr}")

    def test_plist_templates_are_valid_xml(self) -> None:
        for name in ("com.maple.mac-vm-pilot.plist.tmpl", "com.maple.mac-vm-ipsw-download.plist.tmpl"):
            ET.parse(SCRIPT_DIR / name)

    def test_downloader_accepts_preexisting_verified_file(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            ipsw = Path(td) / "test.ipsw"
            data = b"verified-ipsw-payload"
            ipsw.write_bytes(data)
            import hashlib
            sha = hashlib.sha256(data).hexdigest()
            log = Path(td) / "download.log"
            env = {
                "PATH": "/usr/bin:/bin",
                "IPSW_PATH": str(ipsw),
                "IPSW_SIZE": str(len(data)),
                "IPSW_SHA256": sha,
                "LOG_FILE": str(log),
                "STATE_DIR": str(Path(td) / "state"),
            }
            res = subprocess.run(["/bin/bash", str(SCRIPT_DIR / "download-ipsw.sh")], env=env, capture_output=True, text=True, timeout=15)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertTrue(Path(f"{ipsw}.sha256.ok").exists())
            self.assertIn("DONE verified", log.read_text())


if __name__ == "__main__":
    unittest.main()
