import { existsSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { assertSafeTestDataDir } from "./lib/test-data-guard.mjs";

const ENV_VARS = [
  "CHROME_BIN",
  "CHROME_PATH",
  "CHROMIUM_BIN",
  "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
];

// Matches macOS system Chrome bundles (Google Chrome.app, Canary, Beta, Dev)
// while intentionally allowing Playwright's "Google Chrome for Testing.app".
const FORBIDDEN_MAC_CHROME_APP_RE =
  /(?:^|[\\/])Google Chrome(?: (?:Canary|Beta|Dev))?\.app(?:[\\/]|$)/i;

const LINUX_SYSTEM_CANDIDATES = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
];

const activeBrowsers = new Set();
let exitCleanupRegistered = false;

function registerExitCleanup() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once("exit", () => {
    for (const child of activeBrowsers) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore already-exited child
        }
      }
    }
    activeBrowsers.clear();
  });
}

/**
 * Returns true if `candidatePath` refers to macOS's system Google Chrome.app.
 * Launching it with `--headless` makes macOS LaunchServices treat Chrome as
 * already running, breaking Dock clicks after the user quits Chrome.
 */
export function isForbiddenMacSystemChromePath(candidatePath) {
  if (!candidatePath) return false;
  return FORBIDDEN_MAC_CHROME_APP_RE.test(String(candidatePath));
}

function safeRealpath(filePath, realpathFn) {
  try {
    return realpathFn(filePath);
  } catch {
    return filePath;
  }
}

function parseRevision(dirName, prefix) {
  const rest = dirName.slice(prefix.length);
  const match = /^\d+/.exec(rest);
  return match ? Number(match[0]) : -1;
}

function sortedVersionedDirs(cacheDir, prefix, readdirFn) {
  let entries;
  try {
    entries = readdirFn(cacheDir);
  } catch {
    return [];
  }
  return entries
    .filter((name) => name.startsWith(prefix))
    .sort((a, b) => parseRevision(b, prefix) - parseRevision(a, prefix) || b.localeCompare(a));
}

export function getPlaywrightCacheDir({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  const override = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (override && override !== "0") {
    return override;
  }
  if (platform === "darwin") {
    return path.join(homedir, "Library", "Caches", "ms-playwright");
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(homedir, "AppData", "Local");
    return path.join(localAppData, "ms-playwright");
  }
  const xdgCache = env.XDG_CACHE_HOME || path.join(homedir, ".cache");
  return path.join(xdgCache, "ms-playwright");
}

function headlessShellRelativePaths(platform, arch) {
  if (platform === "darwin") {
    const primary = arch === "arm64" ? "chrome-headless-shell-mac-arm64" : "chrome-headless-shell-mac-x64";
    const secondary = arch === "arm64" ? "chrome-headless-shell-mac-x64" : "chrome-headless-shell-mac-arm64";
    return [
      path.join(primary, "chrome-headless-shell"),
      path.join(secondary, "chrome-headless-shell"),
      path.join("chrome-mac", "headless_shell"),
    ];
  }
  if (platform === "win32") {
    return [
      path.join("chrome-headless-shell-win64", "chrome-headless-shell.exe"),
      path.join("chrome-headless-shell-win32", "chrome-headless-shell.exe"),
      path.join("chrome-win", "headless_shell.exe"),
    ];
  }
  const primary = arch === "arm64" ? "chrome-headless-shell-linux-arm64" : "chrome-headless-shell-linux64";
  const secondary = arch === "arm64" ? "chrome-headless-shell-linux64" : "chrome-headless-shell-linux-arm64";
  return [
    path.join(primary, "chrome-headless-shell"),
    path.join(secondary, "chrome-headless-shell"),
    path.join("chrome-linux", "headless_shell"),
  ];
}

function fullChromiumRelativePaths(platform, arch) {
  if (platform === "darwin") {
    const primary = arch === "arm64" ? "chrome-mac-arm64" : "chrome-mac-x64";
    const secondary = arch === "arm64" ? "chrome-mac-x64" : "chrome-mac-arm64";
    return [
      path.join(primary, "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      path.join(secondary, "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      path.join("chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
    ];
  }
  if (platform === "win32") {
    return [
      path.join("chrome-win64", "chrome.exe"),
      path.join("chrome-win", "chrome.exe"),
    ];
  }
  return [
    path.join("chrome-linux64", "chrome"),
    path.join("chrome-linux", "chrome"),
    path.join("chrome-linux-arm64", "chrome"),
  ];
}

function defaultResolvePlaywrightExecutable(env) {
  const req = createRequire(import.meta.url);
  const searchSpecifiers = [];
  if (env.PW_DIR) {
    searchSpecifiers.push(
      path.join(env.PW_DIR, "node_modules", "playwright"),
      path.join(env.PW_DIR, "node_modules", "playwright-core"),
    );
  }
  searchSpecifiers.push("playwright", "playwright-core");

  for (const specifier of searchSpecifiers) {
    try {
      const pw = req(specifier);
      const execPath = pw?.chromium?.executablePath?.();
      if (execPath) return execPath;
    } catch {
      // Playwright is an optional external dependency in this repo.
    }
  }
  return null;
}

export function findPlaywrightChromiumCandidates({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  homedir = os.homedir(),
  readdirFn = readdirSync,
  resolvePlaywrightExecutable = defaultResolvePlaywrightExecutable,
} = {}) {
  const candidates = [];
  const cacheDir = getPlaywrightCacheDir({ platform, env, homedir });

  // Prefer Playwright's dedicated headless shell (bare binary, zero .app bundle).
  for (const dir of sortedVersionedDirs(cacheDir, "chromium_headless_shell-", readdirFn)) {
    for (const rel of headlessShellRelativePaths(platform, arch)) {
      candidates.push(path.join(cacheDir, dir, rel));
    }
  }

  // Next, Playwright's own chromium.executablePath() if Playwright is installed.
  const pwExec = resolvePlaywrightExecutable ? resolvePlaywrightExecutable(env) : null;
  if (pwExec) {
    candidates.push(pwExec);
  }

  // Then Playwright's bundled full Chromium / Chrome for Testing cache dirs.
  for (const dir of sortedVersionedDirs(cacheDir, "chromium-", readdirFn)) {
    for (const rel of fullChromiumRelativePaths(platform, arch)) {
      candidates.push(path.join(cacheDir, dir, rel));
    }
  }

  return [...new Set(candidates)];
}

/**
 * Resolve a headless Chromium executable without ever touching macOS's system
 * `/Applications/Google Chrome.app`.
 *
 * Resolution order:
 *   1. Explicit env overrides (`CHROME_BIN`, `CHROME_PATH`, `CHROMIUM_BIN`,
 *      `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`) — throws if pointing to system Chrome.app.
 *   2. Playwright's `chromium_headless_shell` / `chromium` cache and
 *      `playwright.chromium.executablePath()`.
 *   3. On Linux only, preinstalled system Chromium/Chrome binaries (for CI).
 *      On macOS, never falls back to `/Applications/Google Chrome.app`.
 */
export function findHeadlessChromium({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  homedir = os.homedir(),
  existsFn = existsSync,
  readdirFn = readdirSync,
  realpathFn = realpathSync,
  resolvePlaywrightExecutable = defaultResolvePlaywrightExecutable,
} = {}) {
  const tried = [];

  for (const key of ENV_VARS) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    const resolved = existsFn(raw) ? safeRealpath(raw, realpathFn) : raw;
    if (isForbiddenMacSystemChromePath(raw) || isForbiddenMacSystemChromePath(resolved)) {
      throw new Error(
        `Refusing to use macOS system Google Chrome.app from ${key}="${raw}" for headless runs ` +
          `(it breaks launching Chrome from the Dock after quitting). ` +
          `Use Playwright's chromium_headless_shell instead (npx playwright install chromium-headless-shell).`,
      );
    }
    if (existsFn(raw)) return raw;
    tried.push(`${key}=${raw} (missing)`);
  }

  const cacheDir = getPlaywrightCacheDir({ platform, env, homedir });
  const pwCandidates = findPlaywrightChromiumCandidates({
    platform,
    arch,
    env,
    homedir,
    readdirFn,
    resolvePlaywrightExecutable,
  });

  for (const candidate of pwCandidates) {
    if (!existsFn(candidate)) {
      tried.push(candidate);
      continue;
    }
    const resolved = safeRealpath(candidate, realpathFn);
    if (isForbiddenMacSystemChromePath(candidate) || isForbiddenMacSystemChromePath(resolved)) {
      continue;
    }
    return candidate;
  }

  if (pwCandidates.length === 0) {
    tried.push(`${cacheDir} (no chromium_headless_shell-* or chromium-* found)`);
  }

  if (platform === "linux") {
    for (const candidate of LINUX_SYSTEM_CANDIDATES) {
      if (existsFn(candidate)) return candidate;
      tried.push(candidate);
    }
  }

  const macNote =
    platform === "darwin"
      ? " macOS system Google Chrome.app is intentionally disallowed."
      : "";
  throw new Error(
    `No headless Chromium binary found.${macNote}\n` +
      `Tried:\n  ${tried.join("\n  ")}\n` +
      `Install Playwright's headless Chromium:\n` +
      `  npx playwright install chromium-headless-shell\n` +
      `or set CHROME_BIN to a Playwright chromium_headless_shell / Chromium executable.`,
  );
}

/**
 * Register a spawned browser process so an unexpected Node exit still kills it.
 */
export function trackBrowserProcess(child) {
  if (!child) return child;
  for (const arg of child.spawnargs ?? []) {
    if (typeof arg === "string" && arg.startsWith("--user-data-dir=")) {
      const userDataDir = arg.slice("--user-data-dir=".length);
      try {
        assertSafeTestDataDir(userDataDir, { label: "headless browser --user-data-dir" });
      } catch (error) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        throw error;
      }
    }
  }
  registerExitCleanup();
  activeBrowsers.add(child);
  child.once("exit", () => activeBrowsers.delete(child));
  return child;
}

/**
 * Terminate a headless browser child process cleanly and remove its temp profile.
 */
export async function stopBrowserProcess(child, { profileDir = "", graceMs = 2_000 } = {}) {
  if (profileDir) {
    assertSafeTestDataDir(profileDir, { label: "headless browser profileDir" });
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => {
      const timer = setTimeout(resolve, graceMs);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      child.kill("SIGKILL");
    } catch {
      // already exited
    }
    await exited;
  }
  if (profileDir) {
    try {
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // temp dir cleanup race is non-fatal
    }
  }
}
