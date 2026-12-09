import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TESTS_DIR = path.join(REPO_ROOT, "tests");
// `ai-eval.test.ts` asserts against real Rust-assembled prompts (`LANTERN_EVAL_PROMPTS`)
// and runs via `npm run test:ai-eval` (CI backend job).
const EXCLUDED = new Set(["ai-eval.test.ts"]);

const files = fs
  .readdirSync(TESTS_DIR)
  .filter((name) => name.endsWith(".test.ts") && !EXCLUDED.has(name))
  .sort()
  .map((name) => path.join("tests", name));

const result = spawnSync(
  process.execPath,
  ["--experimental-strip-types", "--test", ...files],
  { cwd: REPO_ROOT, stdio: "inherit" },
);

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
