import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  acquireBookMorphIsolation,
  activeBookMorphIsolationCount,
  afterBookReturnMorph,
  beginBookReturnMorph,
  computeBookReturnPlan,
  isBookReturnMorphActive,
  readBookCloseDurationMs,
  scaleBorderRadius,
  settleBookReturnMorph,
} from "../src/utils/book-return-morph.ts";
import { routeTransitionRunning } from "../src/components/route-motion.ts";
import { getBookCoverSnapshot, setBookCoverSnapshot } from "../src/utils/book-transition.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
const COMPOSITOR_ONLY_KEYS = new Set(["transform", "opacity"]);

function assertCompositorOnlyKeyframes(frames: readonly Keyframe[], label: string) {
  assert.ok(frames.length >= 2, `${label}: expected >= 2 keyframes`);
  for (const frame of frames) {
    const keys = Object.keys(frame);
    assert.ok(keys.length > 0, `${label}: empty keyframe`);
    for (const key of keys) {
      assert.ok(
        COMPOSITOR_ONLY_KEYS.has(key),
        `${label}: forbidden non-compositor property "${key}"`,
      );
    }
  }
}

describe("computeBookReturnPlan (pure GPU FLIP geometry & keyframes)", () => {
  it("computes uniform-aspect translate3d/scale3d keyframes that land exactly on a phone continue cover", () => {
    const target = { left: 32, top: 148, width: 76, height: 106 };
    const plan = computeBookReturnPlan({
      viewport: { width: 393, height: 812 },
      targetRect: target,
    });

    assert.equal(plan.mode, "cover");
    assertCompositorOnlyKeyframes(plan.cardKeyframes, "phone.card");
    assertCompositorOnlyKeyframes(plan.pageFaceKeyframes, "phone.pageFace");
    assertCompositorOnlyKeyframes(plan.veilKeyframes, "phone.veil");
    assertCompositorOnlyKeyframes(plan.shelfKeyframes, "phone.shelf");

    // Start and end transforms use translate3d + scale3d exclusively
    const startTransform = String(plan.cardKeyframes[0].transform);
    const endTransform = String(plan.cardKeyframes[1].transform);
    assert.match(startTransform, /^translate3d\([^)]+\) scale3d\(1, 1, 1\)$/);
    assert.match(endTransform, /^translate3d\(32px, 148px, 0\) scale3d\(/);

    // Uniform scale preserves cover aspect ratio with zero stretch/squish
    const scaleMatch = endTransform.match(/scale3d\(([^,]+),\s*([^,]+),\s*1\)/);
    assert.ok(scaleMatch, "expected scale3d in end transform");
    const sx = Number(scaleMatch[1]);
    const sy = Number(scaleMatch[2]);
    assert.ok(Math.abs(sx - sy) < 1e-6, `aspect mismatch: sx=${sx} sy=${sy}`);

    // Exact sub-pixel landing rect alignment
    assert.ok(Math.abs(plan.landingRect.left - target.left) < 0.01);
    assert.ok(Math.abs(plan.landingRect.top - target.top) < 0.01);
    assert.ok(Math.abs(plan.landingRect.width - target.width) < 0.01);
    assert.ok(Math.abs(plan.landingRect.height - target.height) < 0.01);

    // Shelf settle uses pure scale3d without filter:brightness
    assert.equal(plan.shelfKeyframes[0].transform, "scale3d(0.96, 0.96, 1)");
    assert.equal(plan.shelfKeyframes[1].transform, "scale3d(1, 1, 1)");
    assert.equal(plan.pageFaceKeyframes[0].opacity, 0.85);
    assert.equal(plan.pageFaceKeyframes[1].opacity, 0);
  });

  it("preserves exact cover aspect ratio and landing rect on wide desktop viewports", () => {
    const target = { left: 180, top: 320, width: 156, height: 208 };
    const plan = computeBookReturnPlan({
      viewport: { width: 1280, height: 800 },
      targetRect: target,
    });

    assert.equal(plan.mode, "cover");
    assert.ok(Math.abs(plan.baseWidth / plan.baseHeight - target.width / target.height) < 1e-6);
    assert.ok(Math.abs(plan.landingRect.left - target.left) < 0.01);
    assert.ok(Math.abs(plan.landingRect.top - target.top) < 0.01);
    assert.ok(Math.abs(plan.landingRect.width - target.width) < 0.01);
    assert.ok(Math.abs(plan.landingRect.height - target.height) < 0.01);
    assert.ok(plan.baseHeight <= 800 * 0.88 + 0.01, "desktop flight card must fit viewport height");
  });

  it("falls back to centered pure-GPU shrink-fade when target cover is null or scrolled off-screen", () => {
    for (const targetRect of [
      null,
      { left: 32, top: -240, width: 76, height: 106 },
      { left: 32, top: 920, width: 76, height: 106 },
    ]) {
      const plan = computeBookReturnPlan({
        viewport: { width: 393, height: 812 },
        targetRect,
      });
      assert.equal(plan.mode, "fallback");
      assertCompositorOnlyKeyframes(plan.cardKeyframes, "fallback.card");
      assert.equal(plan.cardKeyframes[0].opacity, 1);
      assert.equal(plan.cardKeyframes[1].opacity, 0);
      assert.match(String(plan.cardKeyframes[1].transform), /scale3d\(0\.92, 0\.92, 1\)/);
    }
  });
});

describe("scaleBorderRadius (static corner-radius compensation without per-frame border-radius animation)", () => {
  it("scales asymmetric book cover radii and caps oversized values", () => {
    assert.equal(scaleBorderRadius("3px 8px 8px 3px", 4), "12px 32px 32px 12px");
    assert.equal(scaleBorderRadius("4px 8px 8px 4px", 10), "40px 44px 44px 40px");
    assert.equal(scaleBorderRadius("8px", 3.5), "28px");
    assert.equal(scaleBorderRadius("", 3), "");
  });
});

describe("acquireBookMorphIsolation (reference-counted backdrop-filter freeze)", () => {
  it("toggles documentElement.dataset.bookMorph with reference counting and idempotent release", () => {
    const dataset: Record<string, string | undefined> = {};
    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      documentElement: { dataset },
    };
    try {
      assert.equal(activeBookMorphIsolationCount(), 0);
      const r1 = acquireBookMorphIsolation();
      assert.equal(activeBookMorphIsolationCount(), 1);
      assert.equal(dataset.bookMorph, "true");

      const r2 = acquireBookMorphIsolation();
      assert.equal(activeBookMorphIsolationCount(), 2);
      assert.equal(dataset.bookMorph, "true");

      r1();
      r1(); // idempotent double release
      assert.equal(activeBookMorphIsolationCount(), 1);
      assert.equal(dataset.bookMorph, "true");

      r2();
      assert.equal(activeBookMorphIsolationCount(), 0);
      assert.equal("bookMorph" in dataset, false);
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });
});

describe("book-return morph settle gate (staggered post-flight refresh)", () => {
  it("holds deferred refresh listeners until settle, signals routeTransitionRunning, and honours fallback timeout", async () => {
    settleBookReturnMorph();
    assert.equal(isBookReturnMorphActive(), false);

    const gen = beginBookReturnMorph(2000);
    assert.equal(isBookReturnMorphActive(), true);
    assert.equal(routeTransitionRunning(), true);

    const log: string[] = [];
    const unsubCancelled = afterBookReturnMorph(() => log.push("cancelled"));
    afterBookReturnMorph(() => log.push("refresh-home"));
    unsubCancelled();

    // Stale generation settle is ignored
    settleBookReturnMorph(gen - 1);
    assert.equal(isBookReturnMorphActive(), true);
    assert.equal(log.length, 0);

    // Matching generation settle flushes listeners once
    settleBookReturnMorph(gen);
    assert.equal(isBookReturnMorphActive(), false);
    assert.deepEqual(log, ["refresh-home"]);

    // Listeners registered when idle run promptly on microtask
    afterBookReturnMorph(() => log.push("idle-immediate"));
    await Promise.resolve();
    assert.deepEqual(log, ["refresh-home", "idle-immediate"]);

    // Fallback safety timer guarantees deferred refreshes still fire even without explicit settle
    beginBookReturnMorph(60);
    assert.equal(isBookReturnMorphActive(), true);
    const settledByTimer = await new Promise<boolean>((resolve) => {
      afterBookReturnMorph(() => resolve(true));
    });
    assert.equal(settledByTimer, true);
    assert.equal(isBookReturnMorphActive(), false);
  });

  it("caches cover snapshots per book and reads default close duration safely", () => {
    setBookCoverSnapshot("book-112", {
      coverSrc: "asset://localhost/thumb.webp",
      title: "Dune",
      borderRadius: "4px 8px 8px 4px",
    });
    assert.deepEqual(getBookCoverSnapshot("book-112"), {
      coverSrc: "asset://localhost/thumb.webp",
      title: "Dune",
      borderRadius: "4px 8px 8px 4px",
    });
    assert.equal(readBookCloseDurationMs(), 340);
  });
});

describe("Item 112 wiring invariants across route-history, Home, HomeDashboard, and index.css", () => {
  it("routes book-close through pure-GPU runBookReturnMorph, freezes glass during morph, and staggers Home refreshes", () => {
    const routeHistory = read("src/utils/route-history.ts");
    const home = read("src/pages/Home.tsx");
    const dashboard = read("src/pages/home/HomeDashboard.tsx");
    const useBooks = read("src/hooks/useBooks.ts");
    const useCollections = read("src/hooks/useCollections.ts");
    const css = read("src/index.css");

    // route-history uses runBookReturnMorph for book-close and isolates backdrop-filter on book-open
    assert.match(routeHistory, /if \(kind === "book-close"\)/);
    assert.match(routeHistory, /runBookReturnMorph\(/);
    assert.match(routeHistory, /acquireBookMorphIsolation\(\)/);
    assert.match(routeHistory, /cancelBookReturnMorph\(\)/);

    // Home & Dashboard stagger heavy mount IPC refreshes until after book-return settles
    assert.match(home, /isBookReturnMorphActive\(\)/);
    assert.match(home, /afterBookReturnMorph\(/);
    assert.match(home, /deferCachedRefresh:\s*deferMountRefresh/);
    assert.match(home, /deferInitialRefresh:\s*deferMountRefresh/);
    assert.match(home, /deferRefresh=\{deferMountRefresh\}/);
    assert.match(dashboard, /if \(deferRefresh\) return;/);
    assert.match(useBooks, /deferCachedRefresh/);
    assert.match(useCollections, /deferInitialRefresh/);

    // index.css freezes glass-bar & edge-fade backdrop-filter during data-book-morph="true"
    assert.match(css, /:root\[data-book-morph="true"\]\s*:is\(\.glass-bar,\s*\.toolbar-group,\s*\.toolbar-search\)/);
    assert.match(css, /:root\[data-book-morph="true"\]\s*\.edge-fade-top::before/);
    assert.match(css, /:root\[data-book-morph="true"\]\s*\.edge-fade-bottom::before/);
    assert.match(css, /\.book-return-morph-card\b/);
    assert.match(css, /will-change:\s*transform,\s*opacity/);
  });
});
