import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertSafeTestDataDir,
  assertSafeTestEnvironment,
  findRealUserDataMatch,
} from "../scripts/lib/test-data-guard.mjs";
import { stopBrowserProcess } from "../scripts/headless-browser.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GUARD_CLI = path.join(REPO_ROOT, "scripts/lib/test-data-guard.mjs");
const GUARD_SH = path.join(REPO_ROOT, "scripts/lib/test-data-guard.sh");

test("blocks all macOS real Lantern user data directories", () => {
  const opts = {
    platform: "darwin",
    homedir: "/Users/maple",
    tmpdir: "/var/folders/aa/bb/T",
    env: {},
    realpathFn: null,
  };

  const forbidden = [
    "/Users/maple/Library/Application Support/com.klaragraff.lantern",
    "/Users/maple/Library/Application Support/com.klaragraff.lantern/lantern.db",
    "/Users/maple/Library/Application Support/com.klaragraff.lantern-dev",
    "/Users/maple/Library/Application Support/Lantern/settings.json",
    "/Users/maple/Library/Application Support/lantern",
    "/private/Users/maple/Library/Application Support/com.klaragraff.lantern",
    "/Users/maple/Library/Application Support/../Application Support/com.klaragraff.lantern",
    "/Users/maple/Library/Caches/com.klaragraff.lantern",
    "/Users/maple/Library/Caches/com.klaragraff.lantern-dev/WebKit",
    "/Users/maple/Library/Caches/Lantern",
    "/Users/maple/Library/Preferences/com.klaragraff.lantern.plist",
    "/Users/maple/Library/Preferences/com.klaragraff.lantern-dev.plist",
    "/Users/maple/Library/Preferences/Lantern.plist",
    "/Users/maple/Library/Containers/com.klaragraff.lantern",
    "/Users/maple/Library/WebKit/com.klaragraff.lantern/WebsiteData",
    "/Users/maple/Library/Logs/com.klaragraff.lantern/lantern.log",
    "/Users/maple/Library/Logs/com.klaragraff.lantern-dev",
    "/Users/maple/Library/Logs/Lantern",
    "/Users/maple/Library/Mobile Documents/iCloud~com~klaragraff~lantern/Documents",
  ];

  for (const target of forbidden) {
    assert.throws(
      () => assertSafeTestDataDir(target, opts),
      /Refusing to use real Lantern user data path/,
      `expected real macOS path to throw: ${target}`,
    );
  }
});

test("blocks Windows and Linux real Lantern user data directories", () => {
  const winOpts = {
    platform: "win32",
    homedir: "C:\\Users\\maple",
    tmpdir: "C:\\Users\\maple\\AppData\\Local\\Temp",
    env: {
      APPDATA: "C:\\Users\\maple\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\maple\\AppData\\Local",
    },
    realpathFn: null,
  };
  for (const target of [
    "C:\\Users\\maple\\AppData\\Roaming\\com.klaragraff.lantern",
    "C:\\Users\\maple\\AppData\\Roaming\\com.klaragraff.lantern-dev\\lantern.db",
    "C:\\Users\\maple\\AppData\\Local\\Lantern",
    "c:\\users\\maple\\appdata\\local\\com.klaragraff.lantern\\logs",
  ]) {
    assert.throws(
      () => assertSafeTestDataDir(target, winOpts),
      /Refusing to use real Lantern user data path/,
      `expected real Windows path to throw: ${target}`,
    );
  }

  const linuxOpts = {
    platform: "linux",
    homedir: "/home/maple",
    tmpdir: "/tmp",
    env: {},
    realpathFn: null,
  };
  for (const target of [
    "/home/maple/.local/share/com.klaragraff.lantern",
    "/home/maple/.local/share/com.klaragraff.lantern-dev/lantern.db",
    "/home/maple/.config/com.klaragraff.lantern",
    "/home/maple/.cache/lantern",
  ]) {
    assert.throws(
      () => assertSafeTestDataDir(target, linuxOpts),
      /Refusing to use real Lantern user data path/,
      `expected real Linux path to throw: ${target}`,
    );
  }
});

test("allows isolated temp directories and unrelated sibling paths", () => {
  const opts = {
    platform: "darwin",
    homedir: "/Users/maple",
    tmpdir: "/var/folders/aa/bb/T",
    env: {},
    realpathFn: null,
  };

  for (const allowed of [
    "/var/folders/aa/bb/T/lantern-e2e-abc/Library/Application Support/com.klaragraff.lantern-dev",
    "/tmp/lantern-test/Library/Application Support/com.klaragraff.lantern",
    "/Users/maple/Library/Application Support/com.klaragraff.lantern-custom-sandbox",
    "/Users/maple/Creation/lantern/src-tauri",
  ]) {
    assert.equal(findRealUserDataMatch(allowed, opts), null, `should allow: ${allowed}`);
    assert.equal(assertSafeTestDataDir(allowed, opts), allowed);
  }
});

test("allowRunnerDevDir permits -dev only on ephemeral CI and never production", () => {
  const devPath = "/Users/maple/Library/Application Support/com.klaragraff.lantern-dev";
  const prodPath = "/Users/maple/Library/Application Support/com.klaragraff.lantern";

  // Host machine (no CI): -dev is still blocked even with allowRunnerDevDir.
  assert.throws(
    () =>
      assertSafeTestDataDir(devPath, {
        platform: "darwin",
        homedir: "/Users/maple",
        env: {},
        allowRunnerDevDir: true,
        realpathFn: null,
      }),
    /Refusing to use real Lantern user data path/,
  );

  // Ephemeral CI: -dev allowed, production still blocked.
  assert.equal(
    assertSafeTestDataDir(devPath, {
      platform: "darwin",
      homedir: "/Users/maple",
      env: { CI: "true" },
      allowRunnerDevDir: true,
      realpathFn: null,
    }),
    devPath,
  );
  assert.throws(
    () =>
      assertSafeTestDataDir(prodPath, {
        platform: "darwin",
        homedir: "/Users/maple",
        env: { CI: "true" },
        allowRunnerDevDir: true,
        realpathFn: null,
      }),
    /Refusing to use real Lantern user data path/,
  );
});

test("assertSafeTestEnvironment rejects real paths in LANTERN_*_DIR env vars", () => {
  assert.throws(
    () =>
      assertSafeTestEnvironment(
        { LANTERN_E2E_DIR: "/Users/maple/Library/Application Support/com.klaragraff.lantern" },
        { platform: "darwin", homedir: "/Users/maple", realpathFn: null },
      ),
    /LANTERN_E2E_DIR/,
  );
  assert.doesNotThrow(() =>
    assertSafeTestEnvironment(
      { LANTERN_E2E_DIR: "/tmp/lantern-e2e-xyz/Library/Application Support/com.klaragraff.lantern-dev" },
      { platform: "darwin", homedir: "/Users/maple", realpathFn: null },
    ),
  );
});

test("CLI and shell helper fail on real host user data dir and pass on temp dir", () => {
  const realHome = os.userInfo().homedir;
  const realProdDir =
    process.platform === "darwin"
      ? path.join(realHome, "Library", "Application Support", "com.klaragraff.lantern")
      : process.platform === "win32"
        ? path.join(realHome, "AppData", "Roaming", "com.klaragraff.lantern")
        : path.join(realHome, ".local", "share", "com.klaragraff.lantern");
  const safeTempDir = path.join(os.tmpdir(), "lantern-guard-self-test", "com.klaragraff.lantern");

  const blocked = spawnSync(process.execPath, [GUARD_CLI, "check", realProdDir], {
    encoding: "utf8",
  });
  assert.notEqual(blocked.status, 0, "CLI should exit non-zero for real user data path");
  assert.match(blocked.stderr, /Refusing to use real Lantern user data path/);

  const allowed = spawnSync(process.execPath, [GUARD_CLI, "check", safeTempDir], {
    encoding: "utf8",
  });
  assert.equal(allowed.status, 0, `CLI should allow temp path, stderr: ${allowed.stderr}`);

  if (process.platform !== "win32") {
    const shBlocked = spawnSync(
      "bash",
      ["-c", `. "${GUARD_SH}" && lantern_assert_safe_test_path "$1"`, "--", realProdDir],
      { encoding: "utf8" },
    );
    assert.notEqual(shBlocked.status, 0, "shell helper should fail on real user data path");
    assert.match(shBlocked.stderr, /Refusing to use real Lantern user data path/);

    const shAllowed = spawnSync(
      "bash",
      ["-c", `. "${GUARD_SH}" && lantern_assert_safe_test_path "$1"`, "--", safeTempDir],
      { encoding: "utf8" },
    );
    assert.equal(shAllowed.status, 0, `shell helper should allow temp path: ${shAllowed.stderr}`);
  }
});

test("stopBrowserProcess refuses to delete a real Lantern user data directory", async () => {
  const realHome = os.userInfo().homedir;
  const realProdDir =
    process.platform === "darwin"
      ? path.join(realHome, "Library", "Application Support", "com.klaragraff.lantern")
      : process.platform === "win32"
        ? path.join(realHome, "AppData", "Roaming", "com.klaragraff.lantern")
        : path.join(realHome, ".local", "share", "com.klaragraff.lantern");

  await assert.rejects(
    () => stopBrowserProcess(null, { profileDir: realProdDir }),
    /Refusing to use real Lantern user data path/,
  );
});
