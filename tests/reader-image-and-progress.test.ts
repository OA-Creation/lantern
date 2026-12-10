import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  fractionToProgressPercent,
  sanitizeProgressPercent,
} from "../src/pages/reader/progress-readout.ts";
import {
  isReaderMediaTapTarget,
  resolveNarrowHostTapZone,
} from "../src/pages/reader/tap-zones.ts";
import { SectionProgress } from "../public/foliate-js/progress.js";

// DOM-free harness matching tests/paginator-touch-align.test.ts.
Object.assign(globalThis, {
  NodeFilter: {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    SHOW_CDATA_SECTION: 8,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  },
  HTMLElement: class {},
  customElements: { define() {} },
});

const {
  computeExpandedPageCount,
  computePaginatedRelocateMetrics,
} = await import("../public/foliate-js/paginator.js") as {
  computeExpandedPageCount: (contentSize: number, size: number) => number;
  computePaginatedRelocateMetrics: (input: {
    page: number;
    pages: number;
  }) => { fraction: number; size: number };
};

test("computeExpandedPageCount floors zero-content full-image sections at 1 page", () => {
  // Full-page body background-image or out-of-flow illustration: contentRange width is 0.
  assert.equal(computeExpandedPageCount(0, 393), 1);
  assert.equal(computeExpandedPageCount(-12, 393), 1);
  assert.equal(computeExpandedPageCount(Number.NaN, 393), 1);
  assert.equal(computeExpandedPageCount(393, 0), 1);
  assert.equal(computeExpandedPageCount(393, Number.NaN), 1);

  // Normal single- and multi-page chapters keep exact ceiling counts.
  assert.equal(computeExpandedPageCount(393, 393), 1);
  assert.equal(computeExpandedPageCount(394, 393), 2);
  assert.equal(computeExpandedPageCount(1179, 393), 3);
});

test("computePaginatedRelocateMetrics never emits NaN or Infinity when pages <= 2", () => {
  // Degenerate 2-page container (no text pages between leading/trailing buffers)
  assert.deepEqual(computePaginatedRelocateMetrics({ page: 1, pages: 2 }), { fraction: 0, size: 1 });
  assert.deepEqual(computePaginatedRelocateMetrics({ page: 0, pages: 2 }), { fraction: 0, size: 1 });
  assert.deepEqual(computePaginatedRelocateMetrics({ page: Number.NaN, pages: Number.NaN }), { fraction: 0, size: 1 });

  // Single-page full-image section (pages = 3 -> 1 content page)
  assert.deepEqual(computePaginatedRelocateMetrics({ page: 1, pages: 3 }), { fraction: 0, size: 1 });

  // Multi-page section (pages = 6 -> 4 content pages)
  assert.deepEqual(computePaginatedRelocateMetrics({ page: 1, pages: 6 }), { fraction: 0, size: 0.25 });
  assert.deepEqual(computePaginatedRelocateMetrics({ page: 2, pages: 6 }), { fraction: 0.25, size: 0.25 });
  assert.deepEqual(computePaginatedRelocateMetrics({ page: 5, pages: 6 }), { fraction: 1, size: 0.25 });
  // Backward boundary turn (page = 0) stays clamped to [0, 1]
  assert.deepEqual(computePaginatedRelocateMetrics({ page: 0, pages: 6 }), { fraction: 0, size: 0.25 });
});

test("SectionProgress handles zero-size illustration sections and non-finite inputs without NaN", () => {
  const mixed = new SectionProgress(
    [
      { size: 1000, linear: "yes" },
      { size: 0, linear: "yes" }, // pure-image divider section
      { size: 3000, linear: "yes" },
      { size: 6000, linear: "yes" },
    ],
    1500,
    1600,
  );
  // Zero-size section sits accurately at 10% (after the 1000-byte opening section).
  assert.equal(mixed.getProgress(1, 0, 1).fraction, 0.1);
  // Even corrupted inputs from an unmeasured layout never poison the fraction with NaN.
  assert.equal(mixed.getProgress(1, Number.NaN, Number.POSITIVE_INFINITY).fraction, 0.1);
  assert.equal(mixed.getProgress(1, undefined as unknown as number, Number.NaN).fraction, 0.1);
  assert.ok(Number.isFinite(mixed.getProgress(2, 0.5, 0.25).fraction));

  // Image-only book where every section reports size 0 falls back to uniform weights.
  const allImages = new SectionProgress(
    [{ size: 0 }, { size: 0 }, { size: 0 }, { size: 0 }],
    1500,
    1600,
  );
  assert.deepEqual(allImages.sectionFractions, [0, 0.25, 0.5, 0.75, 1]);
  assert.equal(allImages.getProgress(0, 0, 1).fraction, 0.25);
  assert.equal(allImages.getProgress(1, 0, 1).fraction, 0.5);
  assert.equal(allImages.getProgress(3, 0, 1).fraction, 1);
  assert.deepEqual(allImages.getSection(0.6), [2, 0.6 * 4 - 2]);

  // Empty section list stays safe and finite.
  const empty = new SectionProgress([], 1500, 1600);
  assert.equal(empty.getProgress(0, 0, 0).fraction, 0);
  assert.deepEqual(empty.getSection(0.5), [0, 0]);
});

test("sanitizeProgressPercent and fractionToProgressPercent never yield NaN, Infinity, or -0", () => {
  assert.equal(sanitizeProgressPercent(0), 0);
  assert.equal(Object.is(sanitizeProgressPercent(-0), 0), true);
  assert.equal(Object.is(sanitizeProgressPercent(-0.4), 0), true);
  assert.equal(sanitizeProgressPercent(42.6), 43);
  assert.equal(sanitizeProgressPercent(150), 100);
  assert.equal(sanitizeProgressPercent(Number.NaN), 0);
  assert.equal(sanitizeProgressPercent(Number.NaN, 28), 28);
  assert.equal(sanitizeProgressPercent(Number.POSITIVE_INFINITY, 28), 28);
  assert.equal(sanitizeProgressPercent(Number.NEGATIVE_INFINITY, Number.NaN), 0);
  assert.equal(sanitizeProgressPercent(undefined, 15), 15);

  assert.equal(fractionToProgressPercent(0.246), 25);
  assert.equal(fractionToProgressPercent(Number.NaN, 31), 31);
  assert.equal(fractionToProgressPercent(Number.POSITIVE_INFINITY, 31), 31);
  assert.equal(fractionToProgressPercent(undefined, 12), 12);
  assert.equal(Object.is(fractionToProgressPercent(-0.001), 0), true);
});

test("isReaderMediaTapTarget detects HTML and XHTML/SVG media nodes without claiming text", () => {
  const fakeElement = (tagName: string) => ({ nodeType: 1, tagName }) as unknown as EventTarget;
  const fakeText = (parentTag: string) => ({
    nodeType: 3,
    parentElement: { nodeType: 1, tagName: parentTag },
  }) as unknown as EventTarget;

  for (const tag of ["IMG", "img", "IMAGE", "image", "SVG", "svg", "VIDEO", "PICTURE"]) {
    assert.equal(isReaderMediaTapTarget(fakeElement(tag)), true, `expected ${tag} to be media`);
  }
  for (const tag of ["P", "SPAN", "DIV", "FIGCAPTION", "TEXT", "text", "TSPAN", "tspan"]) {
    assert.equal(isReaderMediaTapTarget(fakeElement(tag)), false, `expected ${tag} not to be media`);
  }
  assert.equal(isReaderMediaTapTarget(fakeText("p")), false);
  assert.equal(isReaderMediaTapTarget(null), false);
});

test("resolveNarrowHostTapZone routes outer-margin and full-image taps on phones", () => {
  const base = {
    narrow: true,
    bookReady: true,
    chromeOpen: false,
    hasActiveSelection: false,
    hasOpenOverlay: false,
    button: 0,
    hasModifierKey: false,
    defaultPrevented: false,
    interactiveTarget: false,
    box: { left: 0, width: 390 },
    oneHand: false,
  };

  // Left, middle, right thirds on a full-image page or outer margin
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 20 }), "previous");
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 195 }), "menu");
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 370 }), "next");

  // One-handed mode turns left edge forward too
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 20, oneHand: true }), "next");

  // Raised chrome: any tap dismisses it
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 370, chromeOpen: true }), "menu");

  // Desktop, active selection, open overlay, or interactive targets stand down
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 370, narrow: false }), null);
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 370, bookReady: false }), null);
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 370, hasActiveSelection: true }), null);
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 370, hasOpenOverlay: true }), null);
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 370, interactiveTarget: true }), null);
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 370, button: 2 }), null);
  assert.equal(resolveNarrowHostTapZone({ ...base, clientX: 370, hasModifierKey: true }), null);
});

test("full-image page interactions wire drag prevention, media tap routing, and finite progress", () => {
  const paginator = readFileSync("public/foliate-js/paginator.js", "utf8");
  const interactions = readFileSync("src/pages/reader/useReaderInteractions.ts", "utf8");
  const theme = readFileSync("src/pages/reader/reader-theme.ts", "utf8");
  const reader = readFileSync("src/pages/Reader.tsx", "utf8");
  const foliateView = readFileSync("src/pages/reader/useFoliateView.ts", "utf8");

  assert.match(paginator, /computeExpandedPageCount\(/);
  assert.match(paginator, /computePaginatedRelocateMetrics\(/);
  assert.match(interactions, /addEventListener\("dragstart"/);
  assert.match(interactions, /!isReaderMediaTapTarget\(event\.target\)/);
  assert.match(theme, /-webkit-user-drag:\s*none;/);
  assert.match(reader, /resolveNarrowHostTapZone\(/);
  assert.match(foliateView, /fractionToProgressPercent\(/);
});
