import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  acquireDrawerDragging,
  activeDrawerDraggingCount,
  HorizontalSwipeController,
  PHONE_SPRING_MAX_DT_SEC,
  PHONE_SPRING_OMEGA,
  SETTINGS_BACK_EDGE_ZONE_PX,
  stepAnalyticalSpring,
  SWIPE_HORIZONTAL_DOMINANCE,
  SWIPE_SLOP_PX,
  SWIPE_STAGE_HORIZONTAL_DOMINANCE,
  SWIPE_VELOCITY_STALE_MS,
} from "../src/components/phone-swipe-engine.ts";

describe("stepAnalyticalSpring (120Hz real-dt critically-damped oscillator)", () => {
  it("produces frame-rate-independent trajectories across 60Hz and 120Hz", () => {
    let pos60 = 0;
    let vel60 = 2.5;
    for (let i = 0; i < 6; i += 1) {
      const next = stepAnalyticalSpring(pos60, 1, vel60, 1 / 60, PHONE_SPRING_OMEGA);
      pos60 = next.position;
      vel60 = next.velocity;
    }

    let pos120 = 0;
    let vel120 = 2.5;
    for (let i = 0; i < 12; i += 1) {
      const next = stepAnalyticalSpring(pos120, 1, vel120, 1 / 120, PHONE_SPRING_OMEGA);
      pos120 = next.position;
      vel120 = next.velocity;
    }

    assert.ok(Math.abs(pos60 - pos120) < 1e-6, `60Hz (${pos60}) vs 120Hz (${pos120}) drifted`);
    assert.ok(Math.abs(vel60 - vel120) < 1e-5, `60Hz vel (${vel60}) vs 120Hz vel (${vel120}) drifted`);
  });

  it("clamps oversized dt spikes to PHONE_SPRING_MAX_DT_SEC so GC stalls never teleport", () => {
    const clamped = stepAnalyticalSpring(0, 1, 0, PHONE_SPRING_MAX_DT_SEC, PHONE_SPRING_OMEGA);
    const spike = stepAnalyticalSpring(0, 1, 0, 0.5, PHONE_SPRING_OMEGA);
    assert.equal(spike.position, clamped.position);
    assert.equal(spike.velocity, clamped.velocity);
    assert.equal(spike.settled, false);
  });

  it("converges monotonically with zero overshoot and preserves positive/negative flick velocity", () => {
    let pos = 0;
    let vel = 0;
    let settled = false;
    for (let frame = 0; frame < 60; frame += 1) {
      const next = stepAnalyticalSpring(pos, 1, vel, 1 / 120, PHONE_SPRING_OMEGA);
      assert.ok(next.position >= pos - 1e-9, `non-monotonic open at frame ${frame}`);
      assert.ok(next.position <= 1, `overshoot open at frame ${frame}`);
      pos = next.position;
      vel = next.velocity;
      if (next.settled) {
        settled = true;
        break;
      }
    }
    assert.equal(settled, true);
    assert.equal(pos, 1);

    const openSlow = stepAnalyticalSpring(0.25, 1, 0, 0.016, PHONE_SPRING_OMEGA);
    const openFlick = stepAnalyticalSpring(0.25, 1, 6, 0.016, PHONE_SPRING_OMEGA);
    assert.ok(openFlick.position > openSlow.position + 0.05, "positive velocity must accelerate open");

    const closeSlow = stepAnalyticalSpring(0.75, 0, 0, 0.016, PHONE_SPRING_OMEGA);
    const closeFlick = stepAnalyticalSpring(0.75, 0, -6, 0.016, PHONE_SPRING_OMEGA);
    assert.ok(closeFlick.position < closeSlow.position - 0.05, "negative velocity must accelerate close");
  });
});

describe("HorizontalSwipeController (IDLE -> PENDING -> HORIZONTAL | VERTICAL)", () => {
  function makeHarness(width = 312) {
    let clock = 0;
    const ctrl = new HorizontalSwipeController({ width: () => width, now: () => clock });
    return {
      ctrl,
      advance: (ms: number) => {
        clock += ms;
      },
      begin: (x: number, y: number, options: Parameters<HorizontalSwipeController["begin"]>[1]) =>
        ctrl.begin({ id: 1, x, y }, options),
      move: (x: number, y: number, dtMs = 8) => {
        clock += dtMs;
        return ctrl.move({ id: 1, x, y });
      },
      end: (x: number, y: number, dtMs = 8) => {
        clock += dtMs;
        return ctrl.end({ id: 1, x, y });
      },
    };
  }

  it("locks HORIZONTAL on a fast 120Hz diagonal thumb arc (dx=22, dy=9) without false vertical rejection", () => {
    const h = makeHarness();
    assert.equal(h.begin(80, 300, { baseFraction: 0, horizontalDominance: SWIPE_STAGE_HORIZONTAL_DOMINANCE }), true);
    assert.equal(h.ctrl.getPhase(), "PENDING");

    // First 120Hz delta has |dy|=9 > 8px slop, but |dx|=22 > 9 * 1.25 = 11.25 -> must lock HORIZONTAL.
    const lock = h.move(102, 309, 8);
    assert.equal(lock.phase, "HORIZONTAL");
    // 0.0px first-frame jump: originX = 102, so claim frame stays at baseFraction 0.
    assert.equal(lock.fraction, 0);

    // Next 31.2px moves cleanly to 0.1.
    const next = h.move(133.2, 310, 8);
    assert.equal(next.phase, "HORIZONTAL");
    assert.ok(Math.abs(next.fraction - 0.1) < 1e-6);
  });

  it("locks VERTICAL immediately on vertical scroll and ignores subsequent sideways drift", () => {
    const h = makeHarness();
    h.begin(80, 300, { baseFraction: 0, horizontalDominance: SWIPE_STAGE_HORIZONTAL_DOMINANCE });
    const v = h.move(84, 315, 8);
    assert.equal(v.phase, "VERTICAL");
    assert.equal(v.fraction, 0);

    // Finger drifts far right later in the scroll: stays locked VERTICAL forever.
    const drift = h.move(280, 320, 8);
    assert.equal(drift.phase, "VERTICAL");
    assert.equal(drift.fraction, 0);

    const end = h.end(280, 320, 8);
    assert.equal(end?.wasHorizontal, false);
  });

  it("compensates 8px slop for exact 0.0px first-frame glide", () => {
    const h = makeHarness(300);
    h.begin(10, 400, { baseFraction: 0, horizontalDominance: SWIPE_HORIZONTAL_DOMINANCE });
    for (let dx = 1; dx < SWIPE_SLOP_PX; dx += 1) {
      const m = h.move(10 + dx, 400, 8);
      assert.equal(m.phase, "PENDING");
      assert.equal(m.fraction, 0);
    }
    const claim = h.move(10 + SWIPE_SLOP_PX, 400, 8);
    assert.equal(claim.phase, "HORIZONTAL");
    assert.equal(claim.fraction, 0);

    const step1 = h.move(10 + SWIPE_SLOP_PX + 1, 400, 8);
    assert.ok(Math.abs(step1.fraction - 1 / 300) < 1e-6);
  });

  it("rejects wrong-way drags at closed/open bounds and rightOnly mode", () => {
    const closed = makeHarness();
    closed.begin(200, 300, { baseFraction: 0 });
    assert.equal(closed.move(180, 300, 8).phase, "VERTICAL");
    closed.end(180, 300, 8);

    const open = makeHarness();
    open.begin(100, 300, { baseFraction: 1 });
    assert.equal(open.move(120, 300, 8).phase, "VERTICAL");
    open.end(120, 300, 8);

    const backOnly = makeHarness(393);
    backOnly.begin(10, 300, { baseFraction: 0, rightOnly: true });
    assert.equal(backOnly.move(0, 300, 8).phase, "VERTICAL");
    backOnly.end(0, 300, 8);
  });

  it("tracks EWMA velocity for fast flicks and decays to 0 when held stationary > 70ms", () => {
    // Fast flick open well before halfway
    const flick = makeHarness(312);
    flick.begin(5, 300, { baseFraction: 0 });
    flick.move(15, 300, 8); // locks HORIZONTAL at originX=15
    flick.move(45, 300, 16);
    flick.move(85, 300, 16); // ~2500 px/s
    const flickEnd = flick.end(85, 300, 4);
    assert.ok(flickEnd);
    assert.equal(flickEnd.wasHorizontal, true);
    assert.equal(flickEnd.target, 1);
    assert.ok(flickEnd.velocityPxPerSec > 1000);

    // Paused > 70ms after a short drag -> velocity decays to 0 and cancels cleanly
    const paused = makeHarness(393);
    paused.begin(5, 300, { baseFraction: 0, rightOnly: true });
    paused.move(15, 300, 10);
    paused.move(70, 300, 20); // ~2750 px/s, ~14% progress
    const pausedEnd = paused.end(70, 300, SWIPE_VELOCITY_STALE_MS + 20);
    assert.ok(pausedEnd);
    assert.equal(pausedEnd.velocityPxPerSec, 0);
    assert.equal(pausedEnd.target, 0);
  });

  it("supports mid-flight spring catch in either direction with zero jump", () => {
    const h = makeHarness(300);
    h.begin(180, 300, { baseFraction: 0.48, allowBothDirections: true });
    // Drag left from mid-flight
    const lock = h.move(170, 300, 8);
    assert.equal(lock.phase, "HORIZONTAL");
    assert.equal(lock.fraction, 0.48);

    const movedLeft = h.move(140, 300, 8);
    assert.ok(Math.abs(movedLeft.fraction - (0.48 - 30 / 300)) < 1e-6);

    // Reverse right across start point seamlessly
    const movedRight = h.move(230, 300, 16);
    assert.ok(Math.abs(movedRight.fraction - (0.48 + 60 / 300)) < 1e-6);

    const end = h.end(230, 300, 80);
    assert.equal(end?.target, 1);
  });

  it("settles cancel() strictly by position with zero velocity", () => {
    const h = makeHarness(300);
    h.begin(5, 300, { baseFraction: 0 });
    h.move(15, 300, 8);
    h.move(100, 300, 8); // fast, but only ~28% open
    const cancelled = h.ctrl.cancel(1);
    assert.ok(cancelled);
    assert.equal(cancelled.velocityPxPerSec, 0);
    assert.equal(cancelled.target, 0);
  });
});

describe("acquireDrawerDragging (reference-counted compositor isolation)", () => {
  it("toggles documentElement.dataset.drawerDragging with reference counting and idempotent release", () => {
    const dataset: Record<string, string | undefined> = {};
    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      documentElement: { dataset },
    };
    try {
      assert.equal(activeDrawerDraggingCount(), 0);
      const r1 = acquireDrawerDragging();
      assert.equal(activeDrawerDraggingCount(), 1);
      assert.equal(dataset.drawerDragging, "true");

      const r2 = acquireDrawerDragging();
      assert.equal(activeDrawerDraggingCount(), 2);
      assert.equal(dataset.drawerDragging, "true");

      r1();
      r1(); // idempotent double release must not underflow
      assert.equal(activeDrawerDraggingCount(), 1);
      assert.equal(dataset.drawerDragging, "true");

      r2();
      assert.equal(activeDrawerDraggingCount(), 0);
      assert.equal("drawerDragging" in dataset, false);
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });
});

describe("PhoneDrawer + SettingsModal + index.css compositor architecture invariants", () => {
  it("wires passive:false touchmove, analytical dt spring, and zero filter:brightness in mobile stack", () => {
    const drawerSrc = readFileSync("src/components/PhoneDrawer.tsx", "utf8");
    const modalSrc = readFileSync("src/components/SettingsModal.tsx", "utf8");
    const cssSrc = readFileSync("src/index.css", "utf8");

    // PhoneDrawer: non-passive touchmove only on the edge strips + compositor spring settle + dragging isolation
    assert.match(drawerSrc, /addEventListener\("touchmove",[\s\S]*?passive:\s*false/);
    assert.match(drawerSrc, /touchHost\.addEventListener\("touchmove", onTouchMove as EventListener, \{ passive: true \}\)/);
    assert.match(drawerSrc, /runCompositorSpring/);
    assert.doesNotMatch(drawerSrc, /requestAnimationFrame\(tick\)/);
    assert.match(drawerSrc, /acquireDrawerDragging/);
    assert.doesNotMatch(drawerSrc, /filter\s*=\s*`brightness/);

    // SettingsModal: edge-only non-passive touchmove + compositor spring settle + zero filter:brightness + 3A mobile label
    assert.match(modalSrc, /addEventListener\("touchmove",[\s\S]*?passive:\s*false/);
    assert.match(modalSrc, /runCompositorSpring/);
    assert.doesNotMatch(modalSrc, /requestAnimationFrame\(tick\)/);
    assert.match(modalSrc, /acquireDrawerDragging/);
    assert.ok(SETTINGS_BACK_EDGE_ZONE_PX >= 32, "generous edge swipe-back zone expected");
    assert.doesNotMatch(modalSrc, /underlayFrame/);
    assert.doesNotMatch(modalSrc, /runStackTransition/);
    assert.match(modalSrc, /触控与手势/);
    assert.match(modalSrc, /Touch & gestures/);

    // index.css: drag-time background compositor isolation on data-drawer-dragging
    assert.match(cssSrc, /:root\[data-drawer-dragging="true"\]/);
    assert.match(cssSrc, /backdrop-filter:\s*none\s*!important/);
    assert.match(cssSrc, /contain:\s*layout style/);
    assert.match(cssSrc, /backface-visibility:\s*hidden/);
  });
});
