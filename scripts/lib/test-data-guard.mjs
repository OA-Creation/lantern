#!/usr/bin/env node
/**
 * Guard preventing tests and e2e scripts from reading or writing Lantern's real
 * user data directories (Application Support, Caches, Preferences, Containers,
 * WebKit, Logs, iCloud Drive, AppData, XDG).
 *
 * Can be imported by Node test runners/scripts or invoked as a CLI by shell e2e
 * scripts:
 *   node scripts/lib/test-data-guard.mjs check [--allow-runner-dev-dir] <path...>
 */
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP_NAMES = [
  { name: "com.klaragraff.lantern", isDev: false },
  { name: "com.klaragraff.lantern-dev", isDev: true },
  { name: "Lantern", isDev: false },
];

const GUARDED_ENV_PATH_KEYS = [
  "LANTERN_DATA_DIR",
  "LANTERN_E2E_DIR",
  "LANTERN_TEST_DATA_DIR",
  "LANTERN_LOG_DIR",
];

function isTruthy(value) {
  if (value === undefined || value === null) return false;
  const trimmed = String(value).trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== "0" && trimmed !== "false";
}

export function isEphemeralCi(env = process.env) {
  return isTruthy(env.CI) || isTruthy(env.GITHUB_ACTIONS);
}

function pathApi(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function normalizePath(rawPath, platform) {
  const api = pathApi(platform);
  let normalized = api.normalize(String(rawPath));
  if (platform === "darwin") {
    for (const prefix of ["/private/Users", "/private/var", "/private/tmp"]) {
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
        normalized = normalized.slice("/private".length);
        break;
      }
    }
  }
  while (normalized.length > 1 && (normalized.endsWith("/") || normalized.endsWith("\\"))) {
    if (platform === "win32" && /^[a-zA-Z]:\\$/.test(normalized)) break;
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function splitSegments(normalized, platform) {
  const sep = platform === "win32" ? "\\" : "/";
  const parts = normalized.split(sep).filter(Boolean);
  if (platform === "darwin" || platform === "win32") {
    return parts.map((segment) => segment.toLowerCase());
  }
  return parts;
}

function isSameOrDescendant(candidate, root, platform) {
  const normCandidate = normalizePath(candidate, platform);
  const normRoot = normalizePath(root, platform);
  const candParts = splitSegments(normCandidate, platform);
  const rootParts = splitSegments(normRoot, platform);
  if (rootParts.length === 0 || candParts.length < rootParts.length) return false;
  for (let i = 0; i < rootParts.length; i += 1) {
    if (candParts[i] !== rootParts[i]) return false;
  }
  return true;
}

function isUnderTempDir(candidate, platform, tmpDir) {
  if (!candidate || !tmpDir) return false;
  return isSameOrDescendant(candidate, tmpDir, platform);
}

export function getRealHomeDir({
  platform = process.platform,
  env = process.env,
  homedir,
  tmpdir = os.tmpdir(),
} = {}) {
  if (homedir) return homedir;
  try {
    const infoHome = os.userInfo().homedir;
    if (infoHome && !isUnderTempDir(infoHome, platform, tmpdir)) {
      return infoHome;
    }
  } catch {
    // Fall back to env below when passwd lookup is unavailable.
  }
  const fallback = platform === "win32" ? env.USERPROFILE : env.HOME;
  if (fallback && !isUnderTempDir(fallback, platform, tmpdir)) {
    return fallback;
  }
  return null;
}

export function getRealUserDataRoots({
  platform = process.platform,
  env = process.env,
  homedir,
  tmpdir = os.tmpdir(),
} = {}) {
  const api = pathApi(platform);
  const home = getRealHomeDir({ platform, env, homedir, tmpdir });
  const roots = [];

  if (platform === "darwin") {
    if (!home) return roots;
    const library = api.join(home, "Library");
    for (const { name, isDev } of APP_NAMES) {
      for (const parent of [
        "Application Support",
        "Caches",
        "Containers",
        "WebKit",
        "Logs",
        "Preferences",
      ]) {
        roots.push({ path: api.join(library, parent, name), isDev });
      }
      roots.push({ path: api.join(library, "Preferences", `${name}.plist`), isDev });
    }
    roots.push({
      path: api.join(library, "Mobile Documents", "iCloud~com~klaragraff~lantern"),
      isDev: false,
    });
    return roots;
  }

  if (platform === "win32") {
    const bases = [];
    for (const key of ["APPDATA", "LOCALAPPDATA"]) {
      const value = env[key];
      if (value && !isUnderTempDir(value, platform, tmpdir)) {
        bases.push(value);
      }
    }
    if (home) {
      bases.push(api.join(home, "AppData", "Roaming"));
      bases.push(api.join(home, "AppData", "Local"));
    }
    for (const base of bases) {
      for (const { name, isDev } of APP_NAMES) {
        roots.push({ path: api.join(base, name), isDev });
      }
    }
    return roots;
  }

  const bases = [];
  for (const key of ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) {
    const value = env[key];
    if (value && !isUnderTempDir(value, platform, tmpdir)) {
      bases.push(value);
    }
  }
  if (home) {
    bases.push(api.join(home, ".local", "share"));
    bases.push(api.join(home, ".config"));
    bases.push(api.join(home, ".cache"));
  }
  for (const base of bases) {
    for (const { name, isDev } of APP_NAMES) {
      roots.push({ path: api.join(base, name), isDev });
    }
    roots.push({ path: api.join(base, "lantern"), isDev: false });
  }
  return roots;
}

function tryRealpath(candidate, realpathFn) {
  if (!realpathFn) return null;
  try {
    return realpathFn(candidate);
  } catch {
    return null;
  }
}

export function findRealUserDataMatch(
  targetPath,
  {
    platform = process.platform,
    env = process.env,
    homedir,
    tmpdir = os.tmpdir(),
    realpathFn = platform === process.platform ? realpathSync : null,
    allowRunnerDevDir = false,
  } = {},
) {
  if (!targetPath) return null;
  const api = pathApi(platform);
  const absolute = api.isAbsolute(targetPath) ? targetPath : api.resolve(targetPath);
  const candidates = [absolute];
  const resolved = tryRealpath(absolute, realpathFn);
  if (resolved && resolved !== absolute) candidates.push(resolved);

  const allowDev = allowRunnerDevDir && isEphemeralCi(env);
  const roots = getRealUserDataRoots({ platform, env, homedir, tmpdir });
  for (const candidate of candidates) {
    for (const root of roots) {
      if (root.isDev && allowDev) continue;
      if (isSameOrDescendant(candidate, root.path, platform)) {
        return root;
      }
    }
  }
  return null;
}

export function assertSafeTestDataDir(targetPath, options = {}) {
  const matched = findRealUserDataMatch(targetPath, options);
  if (matched) {
    const label = options.label ? ` (${options.label})` : "";
    throw new Error(
      `Refusing to use real Lantern user data path${label}: "${targetPath}" ` +
        `(matched "${matched.path}"). Point tests at a temporary directory instead.`,
    );
  }
  return targetPath;
}

export function assertSafeTestEnvironment(env = process.env, options = {}) {
  for (const key of GUARDED_ENV_PATH_KEYS) {
    const value = env[key];
    if (value) {
      assertSafeTestDataDir(value, { ...options, env, label: key });
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const command = args.shift();
  if (command !== "check") {
    console.error("usage: test-data-guard.mjs check [--allow-runner-dev-dir] <path...>");
    process.exit(2);
  }
  let allowRunnerDevDir = false;
  const paths = [];
  for (const arg of args) {
    if (arg === "--allow-runner-dev-dir") allowRunnerDevDir = true;
    else paths.push(arg);
  }
  if (paths.length === 0) {
    console.error("test-data-guard: at least one path is required");
    process.exit(2);
  }
  try {
    for (const target of paths) {
      assertSafeTestDataDir(target, { allowRunnerDevDir });
    }
  } catch (error) {
    console.error(`test-data-guard: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
