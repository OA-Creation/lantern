import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { computeBookOpenPlan, isBookOpenMorphActive } from "../src/utils/book-open-morph.ts";
import { computeBookReturnPlan } from "../src/utils/book-return-morph.ts";
import { routeTransitionRunning, shouldSkipRouteTransition } from "../src/components/route-motion.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

function assertCompositorOnly(frames: readonly Keyframe[], label: string) {
  for (const frame of frames) {
    for (const key of Object.keys(frame)) {
      assert.ok(key === "transform" || key === "opacity", `${label}: non-compositor property "${key}"`);
    }
  }
}

describe("computeBookOpenPlan (book-close flight, reversed)", () => {
  const viewport = { width: 393, height: 812 };
  const source = { left: 32, top: 148, width: 76, height: 106 };

  it("starts the card exactly on the shelf cover and lands it centred", () => {
    const open = computeBookOpenPlan({ viewport, sourceRect: source });
    const close = computeBookReturnPlan({ viewport, targetRect: source });
    assert.equal(open.mode, "cover");
    assert.deepEqual(open.cardKeyframes, [close.cardKeyframes[1], close.cardKeyframes[0]]);
    assert.match(String(open.cardKeyframes[0].transform), /^translate3d\(32px, 148px, 0\) scale3d\(/);
    assert.match(String(open.cardKeyframes[1].transform), /scale3d\(1, 1, 1\)$/);
    assert.equal(open.baseWidth / open.baseHeight, source.width / source.height);
  });

  it("fades the veil and page tint in, and the layer out", () => {
    const open = computeBookOpenPlan({ viewport, sourceRect: source });
    assert.deepEqual(open.veilKeyframes, [{ opacity: 0 }, { opacity: 1 }]);
    assert.deepEqual(open.pageFaceKeyframes, [{ opacity: 0 }, { opacity: 0.85 }]);
    assert.deepEqual(open.layerKeyframes, [{ opacity: 1 }, { opacity: 0 }]);
  });

  it("rises and fades in from the middle when the cover is not on screen", () => {
    const open = computeBookOpenPlan({ viewport, sourceRect: null });
    assert.equal(open.mode, "fallback");
    assert.equal(open.cardKeyframes[0].opacity, 0);
    assert.equal(open.cardKeyframes[1].opacity, 1);
    const offscreen = computeBookOpenPlan({ viewport, sourceRect: { ...source, top: 2000 } });
    assert.equal(offscreen.mode, "fallback");
  });

  it("animates only transform and opacity", () => {
    for (const rect of [source, null]) {
      const plan = computeBookOpenPlan({ viewport, sourceRect: rect });
      assertCompositorOnly(plan.cardKeyframes, "card");
      assertCompositorOnly(plan.veilKeyframes, "veil");
      assertCompositorOnly(plan.pageFaceKeyframes, "pageFace");
      assertCompositorOnly(plan.shelfKeyframes, "shelf");
      assertCompositorOnly(plan.layerKeyframes, "layer");
    }
  });

  it("is idle with no flight running", () => {
    assert.equal(isBookOpenMorphActive(), false);
    assert.equal(routeTransitionRunning(), false);
  });
});

describe("touch route motion skips view transitions", () => {
  it("cuts a workspace (tab) switch under a finger, keeps it on desktop", () => {
    assert.equal(shouldSkipRouteTransition("peer", false, true), true);
    assert.equal(shouldSkipRouteTransition("peer", false, false), false);
    assert.equal(shouldSkipRouteTransition("book-open", false, true), false);
  });

  it("routes a touch book-open through the compositor flight, not startViewTransition", () => {
    const history = read("src/utils/route-history.ts");
    assert.match(history, /kind === "book-open" && coarse[\s\S]*?runBookOpenMorph\(/);
    assert.match(history, /cancelBookOpenMorph\(\);/);
    const morph = read("src/utils/book-open-morph.ts");
    assert.doesNotMatch(morph, /startViewTransition/);
    assert.doesNotMatch(morph, /requestAnimationFrame/);
  });
});
