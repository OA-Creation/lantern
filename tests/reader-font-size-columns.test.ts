import assert from "node:assert/strict";
import test from "node:test";

import {
  defaultFontSizeFor,
  fitPageColumnsToFontSize,
  fontSizeStepFor,
  getReaderMeasure,
  isSinglePageForFontSize,
} from "../src/components/reader-settings.ts";
import { boundPunctuation } from "../src/components/passive-vocab.ts";
import { PHONE_FONT_SIZE_MARKER, phoneFontSizeRows } from "../src/pages/reader/reading-mode-default.ts";

const desktop = {
  readingMode: "paginated" as const,
  pageColumns: 2 as const,
  margins: 4,
  fontSize: 22,
  narrowFontShrink: true,
};

test("phone and desktop defaults and steps differ", () => {
  assert.equal(defaultFontSizeFor(true), 18);
  assert.equal(defaultFontSizeFor(false), 22);
  assert.equal(fontSizeStepFor(true), 1);
  assert.equal(fontSizeStepFor(false), 2);
});

test("a phone-width column renders the size the reader chose when shrink is off", () => {
  for (const fontSize of [16, 17, 18, 19, 20, 22]) {
    const measure = getReaderMeasure({ ...desktop, readingMode: "scrolling", fontSize, narrowFontShrink: false }, 402, 874);
    assert.equal(measure.fontSize, fontSize);
  }
});

test("two pages fall back to one when the font size would not fit a full line", () => {
  // 1440 wide, 4% margins: each page gets ~691px. 25em × 22 = 550 fits; × 30 = 750 does not.
  assert.equal(getReaderMeasure(desktop, 1440, 900).columns, 2);
  const large = getReaderMeasure({ ...desktop, fontSize: 30 }, 1440, 900);
  assert.equal(large.columns, 1);
  // Single page at that size keeps the chosen size instead of shrinking.
  assert.equal(large.fontSize, 30);
  assert.equal(isSinglePageForFontSize({ ...desktop, fontSize: 30 }, 1440, 900), true);
  assert.equal(isSinglePageForFontSize(desktop, 1440, 900), false);
  // A window too narrow for two pages anyway is not the font size's doing.
  assert.equal(isSinglePageForFontSize({ ...desktop, fontSize: 30 }, 800, 900), false);
  assert.equal(fitPageColumnsToFontSize(1, 48, 100), 1);
});

test("punctuation touching a glossed word is bound to it", () => {
  assert.deepEqual(boundPunctuation("he said ", ". Then"), { lead: 0, trail: 1 });
  assert.deepEqual(boundPunctuation("said “", "!” and"), { lead: 1, trail: 2 });
  assert.deepEqual(boundPunctuation("a ", " b"), { lead: 0, trail: 0 });
});

test("the phone font-size reset runs once and only on a phone", () => {
  assert.deepEqual(phoneFontSizeRows({ font_size: "22" }, true, 18), { font_size: "18", [PHONE_FONT_SIZE_MARKER]: "1" });
  assert.equal(phoneFontSizeRows({ font_size: "22", [PHONE_FONT_SIZE_MARKER]: "1" }, true, 18), null);
  assert.equal(phoneFontSizeRows({ font_size: "22" }, false, 18), null);
});
