import assert from "node:assert/strict";
import test from "node:test";

import { globalsForFormat } from "../src/pages/reader/reading-mode-default.ts";
import { diffBookOverrides } from "../src/pages/reader/reader-settings-scope.ts";
import {
  createDefaultReaderSettings,
  resolveReaderSettings,
} from "../src/pages/reader/useReaderSettingsSync.ts";

const resolve = (globals: Record<string, string>, perBook: Record<string, string>, format: string) =>
  resolveReaderSettings(createDefaultReaderSettings(), globalsForFormat(globals, format), perBook);

test("a PDF opens scrolling even where the device turns pages", () => {
  const globals = { reading_mode: "paginated", reading_mode_default_v1: "1" };
  assert.equal(resolve(globals, {}, "pdf").readingMode, "scrolling");
  assert.equal(resolve(globals, {}, "epub").readingMode, "paginated");
});

test("a PDF the reader set to page turning keeps it", () => {
  const globals = { reading_mode: "scrolling" };
  assert.equal(resolve(globals, { reading_mode: "paginated" }, "pdf").readingMode, "paginated");
});

test("choosing page turning in a PDF's panel is stored as that book's choice", () => {
  const globals = { reading_mode: "paginated" };
  const global = resolveReaderSettings(createDefaultReaderSettings(), globalsForFormat(globals, "pdf"));
  const previous = resolve(globals, {}, "pdf");
  const next = { ...previous, readingMode: "paginated" as const };
  const { toWrite } = diffBookOverrides(previous, next, global, {});
  assert.deepEqual(toWrite, { reading_mode: "paginated" });
});

test("the global row itself is left alone", () => {
  const globals = { reading_mode: "paginated" };
  globalsForFormat(globals, "pdf");
  assert.equal(globals.reading_mode, "paginated");
});
