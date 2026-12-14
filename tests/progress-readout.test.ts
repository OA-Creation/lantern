import assert from "node:assert/strict";
import test from "node:test";

import {
  defaultProgressReadoutMode,
  fractionToProgressPercent,
  nextProgressReadoutMode,
  pagesLeftInSection,
  parseProgressReadoutMode,
  PROGRESS_READOUT_MODES,
  stepProgressForAdjacentPage,
} from "../src/pages/reader/progress-readout.ts";

test("parseProgressReadoutMode defaults to page for undefined", () => {
  assert.equal(parseProgressReadoutMode(undefined), "page");
});

test("parseProgressReadoutMode defaults to page for garbage input", () => {
  assert.equal(parseProgressReadoutMode("nonsense"), "page");
});

test("parseProgressReadoutMode round-trips every known mode", () => {
  for (const mode of PROGRESS_READOUT_MODES) {
    assert.equal(parseProgressReadoutMode(mode), mode);
  }
});

test("defaultProgressReadoutMode starts hidden only when every progress toggle is off", () => {
  const off = { showChapterProgress: false, showBookProgress: false, showPageNumbers: false };
  assert.equal(defaultProgressReadoutMode(off), "hidden");
  assert.equal(defaultProgressReadoutMode({ ...off, showChapterProgress: true }), "bookProgress");
  assert.equal(defaultProgressReadoutMode({ ...off, showBookProgress: true }), "bookProgress");
  assert.equal(defaultProgressReadoutMode({ ...off, showPageNumbers: true }), "bookProgress");
});

test("nextProgressReadoutMode cycles book progress, local pages, time, and hidden", () => {
  assert.equal(nextProgressReadoutMode("bookProgress"), "page");
  assert.equal(nextProgressReadoutMode("page"), "chapterTime");
  assert.equal(nextProgressReadoutMode("chapterTime"), "bookTime");
  assert.equal(nextProgressReadoutMode("bookTime"), "hidden");
  assert.equal(nextProgressReadoutMode("hidden"), "bookProgress");
});

test("pagesLeftInSection counts what is still ahead of the page or spread on screen", () => {
  assert.equal(pagesLeftInSection(null), 0);
  assert.equal(pagesLeftInSection({ current: 3, total: 10 }), 7);
  // A two-page spread showing pages 3–4 has read both.
  assert.equal(pagesLeftInSection({ current: 3, total: 10, visibleEnd: 4 }), 6);
  assert.equal(pagesLeftInSection({ current: 10, total: 10 }), 0);
  assert.equal(pagesLeftInSection({ current: 9, total: 10, visibleEnd: 10 }), 0);
});

test("stepProgressForAdjacentPage projects whole-book percent and remaining pages forward and back", () => {
  // Chapter spanning 20%..40% of the book over 10 pages (2% per page).
  // Currently on page 5/10 -> fraction 0.30 (30%), 5 pages left.
  const base = {
    progress: 30,
    pageInfo: { current: 5, total: 10 },
    pacePosition: { fraction: 0.3, sectionEnd: 0.4, screen: 0.02 },
  };

  const fwd = stepProgressForAdjacentPage(base, 1);
  assert.equal(fwd.progress, 32);
  assert.equal(fwd.pagesLeft, 4);
  assert.equal(fwd.page, 6);
  assert.ok(fwd.fraction !== null && Math.abs(fwd.fraction - 0.32) < 1e-9);

  const bwd = stepProgressForAdjacentPage(base, -1);
  assert.equal(bwd.progress, 28);
  assert.equal(bwd.pagesLeft, 6);
  assert.equal(bwd.page, 4);
  assert.ok(bwd.fraction !== null && Math.abs(bwd.fraction - 0.28) < 1e-9);
});

test("stepProgressForAdjacentPage handles chapter boundaries and missing pace gracefully", () => {
  // Last page of chapter: forward stays at sectionEnd with 0 pages left (next chapter page count unknown).
  const atEnd = stepProgressForAdjacentPage({
    progress: 40,
    pageInfo: { current: 10, total: 10 },
    pacePosition: { fraction: 0.4, sectionEnd: 0.4, screen: 0.02 },
  }, 1);
  assert.equal(atEnd.progress, 40);
  assert.equal(atEnd.pagesLeft, 0);
  assert.equal(atEnd.page, 10);

  // First page of chapter: backward lands on previous chapter's last page (0 left, fraction = sectionStart).
  const atStart = stepProgressForAdjacentPage({
    progress: 22,
    pageInfo: { current: 1, total: 10 },
    pacePosition: { fraction: 0.22, sectionEnd: 0.4, screen: 0.02 },
  }, -1);
  assert.equal(atStart.progress, 20);
  assert.equal(atStart.pagesLeft, 0);
  assert.equal(atStart.page, 1);

  // Without pacePosition, whole-book percent falls back safely to current progress.
  const noPace = stepProgressForAdjacentPage({
    progress: 37,
    pageInfo: { current: 3, total: 8 },
    pacePosition: null,
  }, 1);
  assert.equal(noPace.progress, 37);
  assert.equal(noPace.fraction, null);
  assert.equal(noPace.pagesLeft, 4);
  assert.equal(noPace.page, 4);

  // Without pageInfo, no NaN and safe percent clamp.
  const noPage = stepProgressForAdjacentPage({
    progress: Number.NaN,
    pageInfo: null,
    pacePosition: null,
  }, -1);
  assert.equal(noPage.progress, 0);
  assert.equal(noPage.pagesLeft, 0);
  assert.equal(noPage.page, null);
});

test("stepProgressForAdjacentPage matches Foliate SectionProgress on every in-chapter turn", async () => {
  const { SectionProgress } = await import("../public/foliate-js/progress.js") as {
    SectionProgress: new (
      sections: Array<{ size: number }>,
      sizePerLoc: number,
      sizePerTimeUnit: number,
    ) => {
      sectionFractions: number[];
      getProgress(index: number, fractionInSection: number, pageFraction: number): { fraction: number };
    };
  };
  const sp = new SectionProgress([{ size: 4200 }, { size: 11800 }, { size: 7500 }], 1500, 1600);
  const sf = sp.sectionFractions.map((x) => x + Number.EPSILON);
  const sectionIndex = 1;
  const total = 15;
  const screen = (sf[sectionIndex + 1] - sf[sectionIndex]) / total;

  for (let current = 1; current <= total; current++) {
    const curFrac = sp.getProgress(sectionIndex, (current - 1) / total, 1 / total).fraction;
    const input = {
      progress: fractionToProgressPercent(curFrac),
      pageInfo: { current, total },
      pacePosition: { fraction: curFrac, sectionEnd: sf[sectionIndex + 1], screen },
    };
    if (current < total) {
      const expected = fractionToProgressPercent(sp.getProgress(sectionIndex, current / total, 1 / total).fraction);
      assert.equal(stepProgressForAdjacentPage(input, 1).progress, expected, `forward from ${current}/${total}`);
    }
    if (current > 1) {
      const expected = fractionToProgressPercent(sp.getProgress(sectionIndex, (current - 2) / total, 1 / total).fraction);
      assert.equal(stepProgressForAdjacentPage(input, -1).progress, expected, `backward from ${current}/${total}`);
    }
  }
});
