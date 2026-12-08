import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// DOM-free harness matching tests/paginator-navigation.test.ts.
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

const { isViewportZoomed, resolveSnapPage } = await import(
  "../public/foliate-js/paginator.js"
) as {
  isViewportZoomed: (scale: unknown) => boolean;
  resolveSnapPage: (input: {
    start: number;
    end: number;
    size: number;
    min: number;
    max: number;
    dragOffset?: number;
    velocity?: number;
    rtl?: boolean;
    startPage?: number | null;
  }) => number;
};

test("isViewportZoomed treats float drift around 1.0 as unzoomed and >1.01 as zoomed", () => {
  assert.equal(isViewportZoomed(0.99999), false);
  assert.equal(isViewportZoomed(1), false);
  assert.equal(isViewportZoomed(1.005), false);
  assert.equal(isViewportZoomed(1.01), false);
  assert.equal(isViewportZoomed(1.02), true);
  assert.equal(isViewportZoomed(1.5), true);
  assert.equal(isViewportZoomed(Number.NaN), false);
  assert.equal(isViewportZoomed(undefined), false);
});

test("resolveSnapPage uses compositor dragOffset and clamps one swipe to at most one page", () => {
  const size = 380;
  const base = { start: size * 2, end: size * 3, size, min: size, max: size * 4, startPage: 2 };

  // Short drag snaps back to current page
  assert.equal(resolveSnapPage({ ...base, dragOffset: 60, velocity: 0 }), 2);
  // Drag past half page advances exactly one page
  assert.equal(resolveSnapPage({ ...base, dragOffset: 210, velocity: 0 }), 3);
  // Backward drag past half page retreats exactly one page
  assert.equal(resolveSnapPage({ ...base, dragOffset: -210, velocity: 0 }), 1);
  // Huge flick velocity is clamped to at most one page from startPage
  assert.equal(resolveSnapPage({ ...base, dragOffset: 250, velocity: 10 }), 3);
  assert.equal(resolveSnapPage({ ...base, dragOffset: -250, velocity: -10 }), 1);
});

test("resolveSnapPage ignores non-finite velocity from identical touchmove timestamps (dt=0)", () => {
  const size = 380;
  const base = { start: size * 2, end: size * 3, size, min: size, max: size * 4, startPage: 2 };

  assert.equal(resolveSnapPage({ ...base, dragOffset: 50, velocity: Number.POSITIVE_INFINITY }), 2);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 50, velocity: Number.NEGATIVE_INFINITY }), 2);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 220, velocity: Number.NaN }), 3);
});

test("paginator handles touchcancel, anim.oncancel, no strict scale===1 gate, and no 100ms non-animated sleep", () => {
  const paginator = readFileSync("public/foliate-js/paginator.js", "utf8");
  const interactions = readFileSync("src/pages/reader/useReaderInteractions.ts", "utf8");

  assert.match(paginator, /addEventListener\('touchcancel'/);
  assert.match(paginator, /anim\.oncancel\s*=\s*settle/);
  assert.doesNotMatch(paginator, /visualViewport\.scale\s*===\s*1/);
  assert.doesNotMatch(paginator, /if\s*\(shouldGo\s*\|\|\s*!this\.hasAttribute\('animated'\)\)\s*await\s+wait\(100\)/);
  assert.match(interactions, /nativeSlideDrag/);
});
