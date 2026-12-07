import assert from "node:assert/strict";
import test from "node:test";

import { difficultyGap, failureCopyKey } from "../src/hooks/useBookDifficulty.ts";

const row = (status: string, totalTokens: number, error: string | null = null) =>
  ({ status, totalTokens, error }) as Parameters<typeof difficultyGap>[0];

test("a short file with words in it is too short", () => {
  assert.equal(difficultyGap(row("too_short", 1_200)), "tooShort");
});

test("a 'too short' row with no words at all is a reading that found no text, not a short book", () => {
  // The 4.0.0 open card told a whole novel "only 0 words, this file will never get longer".
  assert.equal(difficultyGap(row("too_short", 0)), "noText");
});

test("stored failure codes map to their own explanations", () => {
  assert.equal(difficultyGap(row("failed", 0, "NO_READABLE_TEXT")), "noText");
  assert.equal(difficultyGap(row("failed", 0, "EPUB_DRM_PROTECTED")), "drm");
  assert.equal(difficultyGap(row("failed", 0, "EPUB error: bad zip")), "other");
  assert.equal(difficultyGap(row("unsupported", 0)), "unsupported");
});

test("in-progress and finished rows have no gap", () => {
  for (const status of ["pending", "running", "done"]) assert.equal(difficultyGap(row(status, 0)), null);
});

test("failure codes never reach the screen raw", () => {
  assert.equal(failureCopyKey("NO_READABLE_TEXT"), "bookDifficulty.failed.noText");
  assert.equal(failureCopyKey("EPUB_DRM_PROTECTED"), "bookDifficulty.failed.drm");
  assert.equal(failureCopyKey("Some prose message"), null);
  assert.equal(failureCopyKey(null), null);
});
