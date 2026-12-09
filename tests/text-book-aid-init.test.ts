import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseTextLocation } from "../src/components/text-book-location.ts";

test("parseTextLocation returns null at book start so aid resets must fall back to offset 0", () => {
  assert.equal(parseTextLocation(null)?.start ?? 0, 0);
  assert.equal(parseTextLocation(undefined)?.start ?? 0, 0);
  assert.equal(parseTextLocation("textloc:v2:420:420")?.start ?? 0, 420);
});

test("TextBookReader.tsx re-requests pregloss, sentence gloss, and weave at offset 0 when initialLocation is unset", () => {
  const source = readFileSync(
    path.join(import.meta.dirname, "../src/components/TextBookReader.tsx"),
    "utf8",
  );

  assert.match(source, /if \(progressReadyRef\.current\) requestAtRef\.current\?\.\(location\?\.start \?\? 0\);/);
  assert.match(source, /if \(progressReadyRef\.current\) requestWeaveAtRef\.current\?\.\(location\?\.start \?\? 0\);/);
  assert.doesNotMatch(source, /if \(location && progressReadyRef\.current\) request(?:Weave)?AtRef/);
});

test("Reader.tsx waits for settingsReady before mounting TextBookReader", () => {
  const source = readFileSync(
    path.join(import.meta.dirname, "../src/pages/Reader.tsx"),
    "utf8",
  );

  assert.match(
    source,
    /const settingsReady =\s*settingsSettledBookId !== null\s*&& settingsSettledBookId === bookId\s*&& !loading;/,
  );
  assert.match(source, /\{isTextBook \?\s*\(\s*settingsReady \?\s*\(\s*<TextBookReader\b/);
});
