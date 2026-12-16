import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeTestEnvironment } from "./lib/test-data-guard.mjs";

assertSafeTestEnvironment(process.env);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TESTS_DIR = path.join(REPO_ROOT, "tests");
// `ai-eval.test.ts` asserts against real Rust-assembled prompts (`LANTERN_EVAL_PROMPTS`)
// and runs via `npm run test:ai-eval` (CI backend job).
const EXCLUDED = new Set(["ai-eval.test.ts"]);
const BROWSER_TEST_MARKER = /^\/\/\s*@browser-test\b/;
const BROWSER_LAUNCH_PATTERNS = [
  /--headless(?:=new|=old)?\b/,
  /--remote-debugging-port\b/,
  /\bDevToolsActivePort\b/,
  /DevTools listening on/,
  /\b(?:from|require\s*\()\s*["']playwright(?:-core)?["']/,
  /headless-chrome-helper/,
];

function hasBrowserMarker(source) {
  return source
    .split(/\r?\n/, 5)
    .some((line) => BROWSER_TEST_MARKER.test(line.trim()));
}

function launchesBrowser(source) {
  return BROWSER_LAUNCH_PATTERNS.some((pattern) => pattern.test(source));
}

const files = fs
  .readdirSync(TESTS_DIR)
  .filter((name) => name.endsWith(".test.ts") && !EXCLUDED.has(name))
  .sort()
  .map((name) => path.join("tests", name));

const nodeFiles = [];
const browserFiles = [];
const unmarkedBrowserFiles = [];

for (const relPath of files) {
  const source = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
  if (hasBrowserMarker(source)) {
    browserFiles.push(relPath);
  } else if (launchesBrowser(source)) {
    unmarkedBrowserFiles.push(relPath);
  } else {
    nodeFiles.push(relPath);
  }
}

if (unmarkedBrowserFiles.length > 0) {
  console.error(
    "Browser-launching test file(s) missing `// @browser-test` header marker:\n" +
      unmarkedBrowserFiles.map((file) => `  - ${file}`).join("\n") +
      "\nAdd `// @browser-test` within the first 5 lines so `scripts/run-unit-tests.mjs` runs them serially after pure-Node tests.",
  );
  process.exit(1);
}

function runPhase(phaseFiles, extraArgs = []) {
  if (phaseFiles.length === 0) return 0;
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--test", ...extraArgs, ...phaseFiles],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, LANTERN_TEST: "1" },
      stdio: "inherit",
    },
  );
  if (result.error) {
    console.error(result.error.message);
    return 1;
  }
  if (result.signal) {
    console.error(`Test runner terminated by signal ${result.signal}`);
    return 1;
  }
  return result.status ?? 1;
}

// Phase 1: run pure-Node unit tests in parallel.
// Phase 2: run headless-browser tests serially so Chrome cold starts never
// contend with dozens of parallel Node workers or with each other.
const nodeStatus = runPhase(nodeFiles);
const browserStatus = runPhase(browserFiles, ["--test-concurrency=1"]);

process.exit(nodeStatus !== 0 ? nodeStatus : browserStatus);
