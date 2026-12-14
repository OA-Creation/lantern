import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { ReaderSettingsState } from "../src/components/ReaderSettings";
import {
  diffGlobalReaderSettings,
  globalSettingKeys,
  perBookOverrideKeys,
  perBookSettingKeys,
} from "../src/pages/reader/reader-settings-scope.ts";
import { globalsForFormat } from "../src/pages/reader/reading-mode-default.ts";
import {
  createDefaultReaderSettings,
  filterPendingSettingsChange,
  resolveReaderSettings,
} from "../src/pages/reader/useReaderSettingsSync.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRepo = (relPath: string) => readFileSync(path.join(REPO_ROOT, relPath), "utf8");

const baseState: ReaderSettingsState = {
  theme: "paper",
  customTheme: { color: "#DDE8D8", opacity: 70 },
  background: null,
  font: "palatino",
  cjkFont: "system",
  fontSize: 22,
  narrowFontShrink: true,
  readingMode: "paginated",
  pageColumns: 2,
  pageTurnAnimation: "cover",
  scrollChapterJoin: "continuous",
  showChapterProgress: true,
  showBookProgress: true,
  showPageNumbers: false,
  previousPageBinding: "key:ArrowLeft",
  nextPageBinding: "key:ArrowRight",
  lineSpacing: "auto",
  charSpacing: 0,
  wordSpacing: 0,
  textJustification: true,
  paragraphSpacing: "loose",
  firstLineIndent: false,
  margins: 4,
  showLookupMarkers: true,
  showNewVocabMarkers: true,
  showLearningMarkers: true,
  chapterEndReviewHint: true,
  bookFinishedHint: true,
  lookupMarkersNeverFade: false,
};

test("globalSettingKeys maps every per-book key and agrees with Rust reader_global_key()", () => {
  const rustSource = readRepo("src-tauri/src/commands/settings.rs");
  const match = rustSource.match(/fn reader_global_key\(book_key: &str\) -> Option<&'static str>\s*\{([\s\S]*?)\n\}/);
  assert.ok(match, "Could not locate reader_global_key() in src-tauri/src/commands/settings.rs");

  const rustMap = new Map<string, string>();
  for (const arm of match[1].matchAll(/"([^"]+)"\s*=>\s*Some\("([^"]+)"\)/g)) {
    rustMap.set(arm[1], arm[2]);
  }

  for (const key of perBookOverrideKeys) {
    const bookKey = perBookSettingKeys[key];
    assert.equal(
      globalSettingKeys[key],
      rustMap.get(bookKey),
      `globalSettingKeys.${key} must match Rust reader_global_key("${bookKey}")`,
    );
  }
});

test("global-mode edits write to global settings and leave book_settings clean when no override exists", () => {
  const next: ReaderSettingsState = {
    ...baseState,
    fontSize: 26,
    lineSpacing: 1.8,
    font: "georgia",
    theme: "dark",
    showLookupMarkers: false,
  };
  const result = diffGlobalReaderSettings(baseState, next, baseState, {}, "epub");
  assert.deepEqual(result.globalToWrite, {
    font_size: "26",
    line_spacing: "1.8",
    font_family: "georgia",
    reader_theme: "dark",
    show_lookup_markers: "false",
  });
  assert.deepEqual(result.bookToWrite, {});
  assert.deepEqual(result.bookToDelete, []);
});

test("global-mode edit clears only the edited key's existing per-book override and keeps untouched overrides", () => {
  const previous: ReaderSettingsState = {
    ...baseState,
    fontSize: 18,
    theme: "dark",
    font: "literata",
  };
  const next: ReaderSettingsState = {
    ...previous,
    fontSize: 24,
  };
  const currentOverrides = {
    font_size: "18",
    theme: "dark",
    font: "literata",
  };
  const result = diffGlobalReaderSettings(previous, next, baseState, currentOverrides, "epub");
  assert.deepEqual(result.globalToWrite, { font_size: "24" });
  assert.deepEqual(result.bookToWrite, {});
  assert.deepEqual(result.bookToDelete, ["font_size"]);
});

test("global-mode edit on an overridden key matching the current global value still clears the override", () => {
  const previous: ReaderSettingsState = { ...baseState, font: "literata" };
  const next: ReaderSettingsState = { ...baseState, font: "palatino" };
  const result = diffGlobalReaderSettings(previous, next, baseState, { font: "literata" }, "epub");
  assert.deepEqual(result.globalToWrite, { font_family: "palatino" });
  assert.deepEqual(result.bookToWrite, {});
  assert.deepEqual(result.bookToDelete, ["font"]);
});

test("on a PDF, global-mode readingMode changes stay per-book while theme changes still write globally", () => {
  const globals = { reading_mode: "paginated", reader_theme: "paper" };
  const pdfGlobal = resolveReaderSettings(
    createDefaultReaderSettings(),
    globalsForFormat(globals, "pdf"),
  );
  assert.equal(pdfGlobal.readingMode, "scrolling");

  const toPaginated = diffGlobalReaderSettings(
    pdfGlobal,
    { ...pdfGlobal, readingMode: "paginated", theme: "dark" },
    pdfGlobal,
    {},
    "pdf",
  );
  assert.deepEqual(toPaginated.globalToWrite, { reader_theme: "dark" });
  assert.deepEqual(toPaginated.bookToWrite, { reading_mode: "paginated" });
  assert.deepEqual(toPaginated.bookToDelete, []);

  const backToScrolling = diffGlobalReaderSettings(
    { ...pdfGlobal, readingMode: "paginated" },
    { ...pdfGlobal, readingMode: "scrolling" },
    pdfGlobal,
    { reading_mode: "paginated" },
    "pdf",
  );
  assert.deepEqual(backToScrolling.globalToWrite, {});
  assert.deepEqual(backToScrolling.bookToWrite, {});
  assert.deepEqual(backToScrolling.bookToDelete, ["reading_mode"]);
});

test("filterPendingSettingsChange drops stale echoed broadcasts for keys with newer pending writes", () => {
  const filtered = filterPendingSettingsChange(
    { font_size: "22", reader_theme: "dark", font_family: null },
    { font_size: "24" },
  );
  assert.deepEqual(filtered, {
    reader_theme: "dark",
    font_family: null,
  });
});

test("ReaderSettings defaults to global writes and exposes an opt-in only-this-book toggle", () => {
  const readerSettingsSource = readRepo("src/components/ReaderSettings.tsx");
  const syncHookSource = readRepo("src/pages/reader/useReaderSettingsSync.ts");

  assert.match(readerSettingsSource, /const \[onlyThisBook,\s*setOnlyThisBook\]\s*=\s*useState\(false\)/);
  assert.match(readerSettingsSource, /data-reader-scope-toggle/);
  assert.match(readerSettingsSource, /readerSettings\.scope\.onlyThisBook/);
  assert.match(readerSettingsSource, /scope:\s*onlyThisBook\s*\?\s*"book"\s*:\s*"global"/);
  assert.match(syncHookSource, /const scope\s*=\s*options\?\.scope\s*\?\?\s*"global"/);
});
