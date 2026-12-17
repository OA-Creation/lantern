#!/bin/bash
# Build the golden Tart VM image `maple-ci-moments` from a verified macOS 27
# IPSW and the host's /Applications/Xcode.app (copied in read-only during build
# only; CI job VMs never mount any host directory).
#
# Zero host GUI popups: uses `tart run --no-graphics` and macOS 27's native
# `--provisioning-opts` (VZMacGuestProvisioningOptions) for unattended auto-login
# and SSH enablement. No host sudo required.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VM_NAME="${VM_NAME:-maple-ci-moments}"
IPSW_PATH="${IPSW_PATH:-$HOME/.tart/cache/IPSWs/UniversalMac_27.2.1_26B131_Restore.ipsw}"
IPSW_SHA256="${IPSW_SHA256:-233e85a09887579d47d0b195e7db72be7f204261059c6946f719acf6b300814f}"
HOST_XCODE="${HOST_XCODE:-/Applications/Xcode.app}"
DISK_SIZE_GB="${DISK_SIZE_GB:-120}"
VM_CPU="${VM_CPU:-6}"
VM_MEMORY_MB="${VM_MEMORY_MB:-16384}"
VM_DISPLAY="${VM_DISPLAY:-1440x900}"
VM_USER="${VM_USER:-admin}"

CONFIG_DIR="${CONFIG_DIR:-$HOME/.config/maple-mac-vm}"
SSH_KEY="$CONFIG_DIR/id_ed25519"
VM_PASS_FILE="$CONFIG_DIR/vm-admin-pass"

# Pinned tool versions matching OA-Creation/moments-photo-memory CI
XCODEGEN_VERSION="${XCODEGEN_VERSION:-2.49.0}"
XCODEGEN_SHA256="${XCODEGEN_SHA256:-ae5598b33a19ad1e23e775d6648f97375c3529c970905f489358a21055b65e53}"
RUNNER_VERSION="${RUNNER_VERSION:-}" # auto-resolves latest osx-arm64 release if empty
RUNNER_TARBALL="${RUNNER_TARBALL:-}" # optional local pre-downloaded actions-runner tar.gz

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

die() { echo "ERROR: $*" >&2; exit 1; }
log() { printf '[%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"; }

command -v tart >/dev/null || die "tart not found"
[ -f "$IPSW_PATH" ] || die "IPSW not found at $IPSW_PATH (run download-ipsw.sh first)"
[ -d "$HOST_XCODE" ] || die "Host Xcode not found at $HOST_XCODE"

if [ ! -f "$IPSW_PATH.sha256.ok" ]; then
  log "Verifying IPSW SHA-256..."
  got=$(shasum -a 256 "$IPSW_PATH" | awk '{print $1}')
  [ "$got" = "$IPSW_SHA256" ] || die "IPSW SHA-256 mismatch: expected=$IPSW_SHA256 got=$got"
  printf '%s  %s\n' "$got" "$IPSW_PATH" > "$IPSW_PATH.sha256.ok"
fi

if [ -f "${TART_HOME:-$HOME/.tart}/vms/$VM_NAME/config.json" ]; then
  die "VM '$VM_NAME' already exists; delete it first ('tart delete $VM_NAME') or set VM_NAME"
fi

# Resolve latest GitHub Actions runner version for macOS arm64 if not pinned.
if [ -z "$RUNNER_VERSION" ]; then
  RUNNER_VERSION=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest \
    | python3 -c "import sys,json; print(json.load(sys.stdin)['tag_name'].lstrip('v'))")
fi
log "Using actions/runner v${RUNNER_VERSION}, XcodeGen ${XCODEGEN_VERSION}"

# Generate a dedicated local SSH key and ephemeral VM admin password (mode 600).
mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"
if [ ! -f "$SSH_KEY" ]; then
  ssh-keygen -t ed25519 -N "" -C "maple-mac-vm" -f "$SSH_KEY" >/dev/null
  chmod 600 "$SSH_KEY"
fi
if [ ! -f "$VM_PASS_FILE" ]; then
  python3 -c "import secrets; print(secrets.token_urlsafe(18))" > "$VM_PASS_FILE"
  chmod 600 "$VM_PASS_FILE"
fi
VM_PASS=$(cat "$VM_PASS_FILE")
PUB_KEY=$(cat "$SSH_KEY.pub")

log "Creating Tart VM '$VM_NAME' from IPSW (disk=${DISK_SIZE_GB}G, format=asif)..."
tart create "$VM_NAME" --from-ipsw "$IPSW_PATH" --disk-size "$DISK_SIZE_GB" --disk-format asif
tart set "$VM_NAME" --cpu "$VM_CPU" --memory "$VM_MEMORY_MB" --display "$VM_DISPLAY"

VM_PID=""
cleanup() {
  if [ -n "$VM_PID" ] && kill -0 "$VM_PID" 2>/dev/null; then
    tart stop --timeout 20 "$VM_NAME" >/dev/null 2>&1 || true
    kill "$VM_PID" 2>/dev/null || true
    wait "$VM_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

log "Booting '$VM_NAME' headless with macOS 27 provisioning (auto-login + SSH, no host mounts)..."
tart run --no-graphics --no-audio --no-clipboard \
  --provisioning-opts="fullName=CI Admin,username=${VM_USER},password=${VM_PASS},logsInAutomatically=true,enablesRemoteLogin=true" \
  "$VM_NAME" > "$CONFIG_DIR/build-vm.log" 2>&1 &
VM_PID=$!

log "Waiting for VM IP..."
VM_IP=$(tart ip --wait 180 "$VM_NAME")
log "VM IP is $VM_IP; waiting for SSH..."

# Wait for TCP/22 and install our dedicated public key over initial password auth.
python3 - "$VM_IP" "$VM_USER" "$VM_PASS" "$PUB_KEY" <<'PY'
import os, pty, select, socket, subprocess, sys, time

ip, user, password, pubkey = sys.argv[1:5]
deadline = time.time() + 240
while time.time() < deadline:
    try:
        with socket.create_connection((ip, 22), timeout=3):
            break
    except OSError:
        time.sleep(3)
else:
    sys.exit("Timed out waiting for SSH port 22 on VM")

remote_cmd = (
    "mkdir -p ~/.ssh && chmod 700 ~/.ssh && "
    f"printf '%s\\n' {pubkey!r} >> ~/.ssh/authorized_keys && "
    "sort -u ~/.ssh/authorized_keys -o ~/.ssh/authorized_keys && "
    "chmod 600 ~/.ssh/authorized_keys && echo KEY_INSTALLED"
)

for attempt in range(1, 13):
    pid, fd = pty.fork()
    if pid == 0:
        os.execvp("ssh", [
            "ssh", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
            "-o", "PreferredAuthentications=password,keyboard-interactive",
            "-o", "PubkeyAuthentication=no", "-o", "ConnectTimeout=15",
            f"{user}@{ip}", remote_cmd,
        ])
    buf = b""
    sent_pw = False
    t0 = time.time()
    while time.time() - t0 < 30:
        r, _, _ = select.select([fd], [], [], 1.0)
        if r:
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
            if not sent_pw and b"password:" in buf.lower():
                os.write(fd, (password + "\n").encode())
                sent_pw = True
        else:
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid:
                break
    try:
        _, status = os.waitpid(pid, 0)
    except ChildProcessError:
        status = 0
    os.close(fd)
    if b"KEY_INSTALLED" in buf:
        print(f"SSH key installed on attempt {attempt}")
        sys.exit(0)
    time.sleep(5)
sys.exit("Failed to install SSH key into provisioned VM")
PY

SSH_OPTS=(
  -i "$SSH_KEY"
  -o StrictHostKeyChecking=no
  -o UserKnownHostsFile=/dev/null
  -o IdentitiesOnly=yes
  -o BatchMode=yes
  -o ConnectTimeout=15
)

vm_ssh() {
  ssh "${SSH_OPTS[@]}" "${VM_USER}@${VM_IP}" "$@"
}

log "Uploading job-guard.sh..."
scp "${SSH_OPTS[@]}" "$SCRIPT_DIR/job-guard.sh" "${VM_USER}@${VM_IP}:/tmp/maple-vm-guard.sh" >/dev/null
if [ -n "$RUNNER_TARBALL" ] && [ -f "$RUNNER_TARBALL" ]; then
  log "Uploading pre-cached actions-runner tarball..."
  scp "${SSH_OPTS[@]}" "$RUNNER_TARBALL" "${VM_USER}@${VM_IP}:/tmp/actions-runner.tar.gz" >/dev/null
fi

log "Streaming ${HOST_XCODE} into VM over local SSH (preserves all framework symlinks)..."
COPYFILE_DISABLE=1 tar -C "$(dirname "$HOST_XCODE")" -cf - "$(basename "$HOST_XCODE")" \
  | vm_ssh 'rm -rf /tmp/xcode-stage && mkdir -p /tmp/xcode-stage && tar -C /tmp/xcode-stage -xf -'

log "Provisioning Xcode, power/UI automation settings, XcodeGen, and GitHub Actions runner inside VM..."
# Upload provisioning script separately so stdin carries only the sudo password.
vm_ssh 'cat > /tmp/provision.sh && chmod 700 /tmp/provision.sh' <<EOF
set -euo pipefail
IFS= read -r SUDO_PW
sudo_run() { printf '%s\n' "\$SUDO_PW" | sudo -S -p '' "\$@"; }

echo "==> Installing streamed Xcode into /Applications/Xcode.app..."
sudo_run rm -rf /Applications/Xcode.app
sudo_run mv "/tmp/xcode-stage/$(basename "$HOST_XCODE")" /Applications/Xcode.app
rm -rf /tmp/xcode-stage
sudo_run chown -R root:wheel /Applications/Xcode.app
sudo_run xcode-select -s /Applications/Xcode.app/Contents/Developer
sudo_run xcodebuild -license accept
sudo_run xcodebuild -runFirstLaunch
xcodebuild -version

echo "==> Configuring power, display, DevToolsSecurity, and automation mode..."
sudo_run pmset -a sleep 0 displaysleep 0 disksleep 0 powernap 0
defaults -currentHost write com.apple.screensaver idleTime 0
sudo_run /usr/sbin/DevToolsSecurity -enable
sudo_run /usr/bin/automationmodetool enable-automationmode-without-authentication
/usr/bin/automationmodetool || true

echo "==> Installing pinned XcodeGen ${XCODEGEN_VERSION}..."
xg_dir="\$HOME/.xcodegen-${XCODEGEN_VERSION}-${XCODEGEN_SHA256}"
mkdir -p "\$xg_dir"
curl -fsSL --retry 3 -o "\$xg_dir/xcodegen.zip" \
  "https://github.com/yonaskolb/XcodeGen/releases/download/${XCODEGEN_VERSION}/xcodegen.zip"
got_xg=\$(shasum -a 256 "\$xg_dir/xcodegen.zip" | awk '{print \$1}')
[ "\$got_xg" = "${XCODEGEN_SHA256}" ] || { echo "XcodeGen SHA mismatch: \$got_xg"; exit 1; }
tmp_xg=\$(mktemp -d)
unzip -q "\$xg_dir/xcodegen.zip" -d "\$tmp_xg"
sudo_run rm -rf /usr/local/xcodegen
sudo_run mkdir -p /usr/local/bin
sudo_run mv "\$tmp_xg/xcodegen" /usr/local/xcodegen
sudo_run ln -sfn /usr/local/xcodegen/bin/xcodegen /usr/local/bin/xcodegen
rm -rf "\$tmp_xg"
/usr/local/bin/xcodegen --version

echo "==> Installing GitHub Actions runner v${RUNNER_VERSION} (unregistered, no secrets)..."
mkdir -p "\$HOME/actions-runner"
if [ ! -f /tmp/actions-runner.tar.gz ]; then
  curl -fsSL --retry 5 --retry-delay 5 -o /tmp/actions-runner.tar.gz \
    "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-osx-arm64-${RUNNER_VERSION}.tar.gz"
fi
tar -xzf /tmp/actions-runner.tar.gz -C "\$HOME/actions-runner"
rm -f /tmp/actions-runner.tar.gz

echo "==> Installing root-owned non-fork job guard..."
sudo_run mkdir -p /usr/local/libexec
sudo_run mv /tmp/maple-vm-guard.sh /usr/local/libexec/maple-vm-guard.sh
sudo_run chown root:wheel /usr/local/libexec/maple-vm-guard.sh
sudo_run chmod 755 /usr/local/libexec/maple-vm-guard.sh

cat > "\$HOME/actions-runner/.env" <<'ENVEOF'
ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/libexec/maple-vm-guard.sh
MAPLE_MAC_CORES=${VM_CPU}
PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
ENVEOF

echo "==> Checking WindowServer & logged-in GUI session..."
ps -ef | grep -i WindowServer | grep -v grep || true
who

echo "==> Provisioning complete; shutting down cleanly..."
sudo_run shutdown -h now || true
EOF
printf '%s\n' "$VM_PASS" | vm_ssh 'bash /tmp/provision.sh; rc=$?; rm -f /tmp/provision.sh; exit $rc' || true

log "Waiting for VM '$VM_NAME' to power off..."
wait "$VM_PID" || true
VM_PID=""
rm -f "$VM_PASS_FILE"

log "Golden image '$VM_NAME' ready!"
tart get "$VM_NAME"
du -sh "$HOME/.tart/vms/$VM_NAME"
