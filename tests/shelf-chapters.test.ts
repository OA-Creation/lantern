import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { shelfAutoView, showsShelfAutoLine, type ShelfAutoStatus, type ShelfChapters } from "../src/hooks/useShelfAutoStatus.ts";
import { chapterRunsLabel, nextRun, readyOfOrder } from "../src/utils/shelfChapters.ts";

const copy = JSON.parse(readFileSync(new URL("../src/i18n/zh.json", import.meta.url), "utf8"));
const t = (key: string, values?: Record<string, unknown>) =>
  copy[key].replace(/\{\{(\w+)\}\}/g, (_: string, name: string) => String(values?.[name]));

const chapters: ShelfChapters = {
  pages: false,
  count: 364,
  ready: 12,
  readyRanges: [[1, 3], [130, 137], [160, 160]],
  askedRanges: [[130, 149], [155, 170]],
  total: 36,
  done: 9,
  next: 150,
};

test("what of an order is ready is told apart from what was ready before", () => {
  assert.deepEqual(readyOfOrder(chapters), [[130, 137], [160, 160]]);
  assert.equal(chapterRunsLabel(chapters, readyOfOrder(chapters), t), "第 130–137、160 章");
  assert.equal(chapterRunsLabel({ pages: true }, [[4, 9]], t), "第 4–9 页");
});

test("going on stops at the last chapter, and there is nothing after it", () => {
  assert.deepEqual(nextRun(chapters), [150, 169]);
  assert.deepEqual(nextRun({ next: 360, count: 364 }), [360, 364]);
  assert.equal(nextRun({ count: 364 }), null);
});

test("a paused book stays paused while background work is held", () => {
  const status: ShelfAutoStatus = { bookId: "book", state: "queued", items: [], paused: true, chapters };
  const hold = { kind: "quota" } as never;
  assert.equal(shelfAutoView(status, hold).state, "queued");
  assert.equal(shelfAutoView({ ...status, paused: false }, hold).state, "failed");
  assert.ok(showsShelfAutoLine(shelfAutoView({ ...status, state: "done" }, null), true), "also of a book being read");
});
