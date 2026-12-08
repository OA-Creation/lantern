import assert from "node:assert/strict";
import test from "node:test";

import { findRedFlags, globToRegExp } from "../scripts/agy-redflags.mjs";

type Flag = { kind: string; path?: string };
const kinds = (flags: Flag[]) => flags.map((f) => f.kind).sort();

test("a plain source change inside the allowed files raises nothing", () => {
  const flags = findRedFlags({
    files: [
      { status: "M", path: "src/components/Foo.tsx", added: 10, deleted: 2 },
      { status: "A", path: "tests/foo.test.ts", added: 30, deleted: 0 },
    ],
    patch: "+++ b/tests/foo.test.ts\n+test(\"new\", () => {\n+  assert.equal(1, 1);\n+});",
    allow: ["src/components/**", "tests/foo*"],
  });
  assert.deepEqual(flags, []);
});

test("changing or deleting an existing test is flagged, and so are removed assertions", () => {
  const flags = findRedFlags({
    files: [
      { status: "M", path: "tests/ai-chat-session.test.ts", added: 1, deleted: 1 },
      { status: "D", path: "src-tauri/tests/sync_roundtrip.rs", added: 0, deleted: 40 },
    ],
    patch: [
      "+++ b/tests/ai-chat-session.test.ts",
      "-  assert.equal(result.retries, 3);",
      "+  // retries vary",
    ].join("\n"),
  });
  assert.deepEqual(kinds(flags), ["assertion-removed", "test-changed", "test-deleted"]);
});

test("skips, ignores and lint suppressions added by the agent are flagged", () => {
  const flags = findRedFlags({
    files: [{ status: "M", path: "src/a.ts", added: 4, deleted: 0 }],
    patch: [
      "+++ b/src/a.ts",
      "+test.skip(\"flaky\", () => {});",
      "+#[ignore]",
      "+// @ts-ignore",
      "+// eslint-disable-next-line",
    ].join("\n"),
  });
  assert.equal(flags.filter((f: Flag) => f.kind === "check-disabled").length, 4);
});

test("config, high-risk areas, scope and size are flagged", () => {
  const flags = findRedFlags({
    files: [
      { status: "M", path: ".github/workflows/ci.yaml", added: 1, deleted: 1 },
      { status: "M", path: "src-tauri/migrations/120_x.sql", added: 5, deleted: 0 },
      { status: "M", path: "src-tauri/src/sync/engine.rs", added: 300, deleted: 200 },
      { status: "M", path: "src-tauri/src/secrets.rs", added: 1, deleted: 0 },
    ],
    patch: "",
    allow: ["src-tauri/**"],
  });
  assert.deepEqual(kinds(flags), [
    "config-changed", "high-risk", "high-risk", "high-risk", "out-of-scope", "too-big",
  ]);
});

test("globs: * stays inside one folder, ** crosses folders", () => {
  assert.ok(globToRegExp("src/*.ts").test("src/a.ts"));
  assert.ok(!globToRegExp("src/*.ts").test("src/x/a.ts"));
  assert.ok(globToRegExp("src/**/*.ts").test("src/x/y/a.ts"));
  assert.ok(globToRegExp("src/**").test("src/x/a.ts"));
});
