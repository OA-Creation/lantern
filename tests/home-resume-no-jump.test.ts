import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 2026-12-08: "continue reading" opened the book with `?cfi=<saved position>`.
// The reader treats a `cfi` arrival as a jump: it flashes the target purple for
// three seconds and shows "Back". The saved position is the range that was on
// screen, so every resumed book opened with its whole first screen purple.
test("continue reading resumes without a jump target", () => {
  const source = readFileSync(path.join(root, "src/pages/home/HomeDashboard.tsx"), "utf8");
  assert.doesNotMatch(source, /openInReader\([^)]*current_cfi/);
  assert.match(source, /openInReader\(book\.id\)/);
});
