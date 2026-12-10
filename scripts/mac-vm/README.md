# Mac CI Ephemeral Tart VM Pilot (`scripts/mac-vm/`)

Phase 1 pilot running **at most 1 ephemeral macOS Tart VM** (`6 vCPU / 16 GB RAM`, headless `--no-graphics`) exclusively for non-fork `OA-Creation/moments-photo-memory` UI jobs tagged `maple-mac-vm`.

Existing `macci` runners, their launchd daemons, and `/usr/local/libexec/maple-mac-ci/` are never modified. Everything here runs user-level without host `sudo`.

## Files

| File | Purpose |
| --- | --- |
| `download-ipsw.sh` | Resumable, night-only macOS 27.2.1 IPSW downloader (paused `0 KB/s` UTC 07:00–23:00; `200 KB/s` UTC 23:00–07:00, halves on night heartbeat timeout and steps back up after 2 clean chunks), verifies SHA-256 and exits 0 when done |
| `build-image.sh` | Builds golden image `maple-ci-moments` (`120G` ASIF, `6 vCPU`, `16 GB`, `1440x900`) headless via macOS 27 `--provisioning-opts`, streams host `/Applications/Xcode.app` over local SSH (zero host mounts), configures power/`DevToolsSecurity`/`automationmodetool`, installs pinned XcodeGen 2.49.0 (with `SettingPresets`) + unregistered GitHub Actions runner + root-owned `job-guard.sh` |
| `job-guard.sh` | `ACTIONS_RUNNER_HOOK_JOB_STARTED` hook installed inside the VM; rejects forks and non-Moments jobs |
| `scheduler.py` | Single-instance loop polling Moments for non-fork queued `maple-mac-vm` jobs, acquiring a host slot via `mac-ci-turn`, issuing a one-time JIT runner config via `gh api`, running one headless clone (90-min hard timeout), and unconditionally stopping/deleting the VM |
| `ctl.sh` | User-level LaunchAgent helper (`install-downloader`, `install-scheduler`, `status`, `rollback`) |
| `com.maple.mac-vm-*.plist.tmpl` | LaunchAgent templates installed under `~/Library/LaunchAgents/` |
| `test_mac_vm.py` | Unit tests for non-fork filtering, label selection, VM timeout cleanup, `job-guard.sh`, and syntax/XML checks |

## Usage

```sh
# 1. Start background throttled IPSW download (auto-stops after SHA-256 check)
bash scripts/mac-vm/ctl.sh install-downloader

# 2. Once IPSW download completes, build the golden image (no host sudo, no GUI popups)
bash scripts/mac-vm/build-image.sh

# 3. Start the user-level single-VM scheduler LaunchAgent
bash scripts/mac-vm/ctl.sh install-scheduler

# Check status
bash scripts/mac-vm/ctl.sh status
```

## Security & Resource Guarantees

- **Zero host popups**: every `tart run` uses `--no-graphics --no-audio --no-clipboard`.
- **Zero host mounts during CI**: CI VMs mount nothing from the host; no secrets or tokens are baked into `maple-ci-moments`.
- **Double non-fork enforcement**: host `scheduler.py` filters out forks before generating a JIT config or starting a VM, and VM-internal `/usr/local/libexec/maple-vm-guard.sh` re-checks `GITHUB_REPOSITORY_ID` and `GITHUB_EVENT_PATH`.
- **Host concurrency cap**: every VM job acquires a slot via `mac-ci-turn` and holds an exclusive local `flock` (max 1 VM at a time, 90-minute hard timeout, startup orphan sweep).

## Rollback

```sh
# Stop LaunchAgents, remove plists, and clean any ephemeral VMs
bash scripts/mac-vm/ctl.sh rollback

# Also delete the golden image to reclaim disk space
bash scripts/mac-vm/ctl.sh rollback --delete-image
```
