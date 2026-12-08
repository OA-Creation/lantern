import assert from "node:assert/strict";
import test from "node:test";

import { canScrollFixedLayout } from "../src/pages/reader/fixed-layout-scroll.ts";

const box = (over: Partial<Record<string, number>> = {}) => ({
  scrollTop: 0,
  scrollLeft: 0,
  scrollHeight: 1600,
  scrollWidth: 800,
  clientHeight: 700,
  clientWidth: 800,
  ...over,
});

test("a fit-width page taller than the window scrolls down from its top", () => {
  assert.equal(canScrollFixedLayout(box(), "y", 1), true);
  assert.equal(canScrollFixedLayout(box(), "y", -1), false);
});

test("at the bottom edge the page can only go back up", () => {
  const bottom = box({ scrollTop: 900 });
  assert.equal(canScrollFixedLayout(bottom, "y", 1), false);
  assert.equal(canScrollFixedLayout(bottom, "y", -1), true);
});

test("a page that fits never claims the wheel", () => {
  const fits = box({ scrollHeight: 700 });
  assert.equal(canScrollFixedLayout(fits, "y", 1), false);
  assert.equal(canScrollFixedLayout(fits, "x", 1), false);
  assert.equal(canScrollFixedLayout(null, "y", 1), false);
});

test("sub-pixel rounding at an edge counts as the edge", () => {
  assert.equal(canScrollFixedLayout(box({ scrollTop: 899 }), "y", 1), false);
});

test("a zoomed page wider than the window scrolls sideways", () => {
  const wide = box({ scrollWidth: 1400 });
  assert.equal(canScrollFixedLayout(wide, "x", 1), true);
  assert.equal(canScrollFixedLayout(wide, "x", -1), false);
});
