import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  findHeadlessChromium,
  getPlaywrightCacheDir,
  isForbiddenMacSystemChromePath,
} from "../scripts/headless-browser.mjs";
import {
  checkHeadlessBrowserUsage,
  scanSource,
} from "../scripts/check-headless-browser.mjs";

const MAC_CHROME_APP = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test("isForbiddenMacSystemChromePath rejects system Chrome.app variants and allows Playwright binaries", () => {
  assert.equal(isForbiddenMacSystemChromePath(MAC_CHROME_APP), true);
  assert.equal(
    isForbiddenMacSystemChromePath("/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"),
    true,
  );
  assert.equal(
    isForbiddenMacSystemChromePath(
      "/Users/dev/Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell",
    ),
    false,
  );
  assert.equal(
    isForbiddenMacSystemChromePath(
      "/Users/dev/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ),
    false,
  );
  assert.equal(isForbiddenMacSystemChromePath("/usr/bin/google-chrome"), false);
});

test("findHeadlessChromium on macOS prefers newest Playwright chromium_headless_shell for host arch", () => {
  const home = "/Users/dev";
  const cacheDir = getPlaywrightCacheDir({ platform: "darwin", env: {}, homedir: home });
  const oldBin = path.join(
    cacheDir,
    "chromium_headless_shell-1180",
    "chrome-headless-shell-mac-arm64",
    "chrome-headless-shell",
  );
  const newBin = path.join(
    cacheDir,
    "chromium_headless_shell-1255",
    "chrome-headless-shell-mac-arm64",
    "chrome-headless-shell",
  );
  const existing = new Set([oldBin, newBin, MAC_CHROME_APP]);

  const found = findHeadlessChromium({
    platform: "darwin",
    arch: "arm64",
    env: {},
    homedir: home,
    existsFn: (p) => existing.has(p),
    readdirFn: (dir) =>
      dir === cacheDir
        ? ["chromium_headless_shell-1180", "chromium_headless_shell-1255", "webkit-2388"]
        : [],
    realpathFn: (p) => p,
    resolvePlaywrightExecutable: () => null,
  });

  assert.equal(found, newBin);
});

test("findHeadlessChromium on macOS never falls back to /Applications/Google Chrome.app and gives install hint", () => {
  const existing = new Set([MAC_CHROME_APP]);

  assert.throws(
    () =>
      findHeadlessChromium({
        platform: "darwin",
        arch: "arm64",
        env: {},
        homedir: "/Users/dev",
        existsFn: (p) => existing.has(p),
        readdirFn: () => [],
        realpathFn: (p) => p,
        resolvePlaywrightExecutable: () => null,
      }),
    /npx playwright install chromium-headless-shell/,
  );
});

test("findHeadlessChromium refuses explicit CHROME_BIN / CHROME_PATH pointing to macOS Google Chrome.app", () => {
  for (const key of ["CHROME_BIN", "CHROME_PATH", "CHROMIUM_BIN"]) {
    assert.throws(
      () =>
        findHeadlessChromium({
          platform: "darwin",
          arch: "arm64",
          env: { [key]: MAC_CHROME_APP },
          homedir: "/Users/dev",
          existsFn: (p) => p === MAC_CHROME_APP,
          readdirFn: () => [],
          realpathFn: (p) => p,
          resolvePlaywrightExecutable: () => null,
        }),
      /Refusing to use macOS system Google Chrome\.app/,
    );
  }
});

test("findHeadlessChromium refuses symlink to macOS Google Chrome.app", () => {
  assert.throws(
    () =>
      findHeadlessChromium({
        platform: "darwin",
        arch: "arm64",
        env: { CHROME_BIN: "/tmp/my-chrome-link" },
        homedir: "/Users/dev",
        existsFn: (p) => p === "/tmp/my-chrome-link",
        readdirFn: () => [],
        realpathFn: (p) => (p === "/tmp/my-chrome-link" ? MAC_CHROME_APP : p),
        resolvePlaywrightExecutable: () => null,
      }),
    /Refusing to use macOS system Google Chrome\.app/,
  );
});

test("findHeadlessChromium on Linux falls back to preinstalled CI browser when Playwright cache is absent", () => {
  const existing = new Set(["/usr/bin/google-chrome"]);

  const found = findHeadlessChromium({
    platform: "linux",
    arch: "x64",
    env: {},
    homedir: "/home/runner",
    existsFn: (p) => existing.has(p),
    readdirFn: () => [],
    realpathFn: (p) => p,
    resolvePlaywrightExecutable: () => null,
  });

  assert.equal(found, "/usr/bin/google-chrome");
});

test("findHeadlessChromium uses playwright chromium.executablePath() when available", () => {
  const pwExec = "/opt/pw/chromium-1255/chrome-linux64/chrome";
  const existing = new Set([pwExec, "/usr/bin/google-chrome"]);

  const found = findHeadlessChromium({
    platform: "linux",
    arch: "x64",
    env: {},
    homedir: "/home/runner",
    existsFn: (p) => existing.has(p),
    readdirFn: () => [],
    realpathFn: (p) => p,
    resolvePlaywrightExecutable: () => pwExec,
  });

  assert.equal(found, pwExec);
});

test("check-headless-browser guard detects hardcoded Chrome.app and channel:'chrome' and passes on the repo", () => {
  const sample = [
    `const bin = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";`,
    `await chromium.launch({ channel: "chrome" });`,
    `const ok = findHeadlessChromium();`,
  ].join("\n");

  const flagged = scanSource(sample, "scripts/example.mjs");
  assert.deepEqual(
    flagged.map((f) => f.rule),
    ["macos-chrome-app", "playwright-chrome-channel"],
  );

  assert.deepEqual(checkHeadlessBrowserUsage(), []);
});
