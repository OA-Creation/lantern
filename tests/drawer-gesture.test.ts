import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DRAWER_EDGE_ZONE_PX,
  DRAWER_HORIZONTAL_CLAIM_PX,
  DRAWER_SETTLE_MS,
  DRAWER_VELOCITY_STALE_MS,
  DrawerGestureController,
  type DrawerGestureState,
} from "../src/hooks/useDrawerGesture.ts";

const WIDTH = 300;
const POINTER = 7;

/** A controller on a fake clock: every step says how long it took. */
function drawer(initialOpen = false) {
  let clock = 0;
  const frames: DrawerGestureState[] = [];
  let settledCount = 0;

  const controller = new DrawerGestureController({
    width: () => WIDTH,
    now: () => clock,
    initialOpen,
  });
  controller.subscribe((state) => frames.push(state));
  controller.subscribeSettled(() => {
    settledCount += 1;
  });

  const at = (x: number, y: number) => ({ pointerId: POINTER, clientX: x, clientY: y });

  return {
    controller,
    frames,
    get settledCount() {
      return settledCount;
    },
    get fraction() {
      return controller.fractionRef.current;
    },
    get open() {
      return controller.isOpen();
    },
    get dragging() {
      return controller.getState().dragging;
    },
    down: (x: number, y = 400) => controller.pointerDown(at(x, y)),
    move: (x: number, y = 400, ms = 16) => {
      clock += ms;
      controller.pointerMove(at(x, y));
    },
    up: (x: number, y = 400, ms = 16) => {
      clock += ms;
      controller.pointerUp(at(x, y));
    },
    cancel: (x: number, y = 400) => controller.pointerCancel(at(x, y)),
  };
}

describe("where a drag may start", () => {
  it("ignores a drag that starts outside the left edge zone", () => {
    const d = drawer();
    assert.equal(d.down(60), false);
    d.move(260);
    d.up(260);
    assert.equal(d.fraction, 0);
    assert.equal(d.open, false);
    assert.equal(d.frames.length, 0);
  });

  it("opens from inside the edge zone", () => {
    const d = drawer();
    assert.equal(d.down(5), true);
    d.move(105, 400, 200);
    assert.ok(d.fraction > 0, "drawer should follow the finger");
    assert.equal(d.dragging, true);
    d.move(205, 400, 200);
    d.up(205, 400, 200);
    assert.equal(d.open, true);
    assert.equal(d.fraction, 1);
    assert.equal(d.dragging, false);
  });

  it("treats the far side of the edge zone as outside it", () => {
    assert.equal(drawer().down(DRAWER_EDGE_ZONE_PX), false);
    assert.equal(drawer().down(DRAWER_EDGE_ZONE_PX - 1), true);
  });

  it("accepts any start point once the drawer is open", () => {
    const d = drawer(true);
    assert.equal(d.down(240), true);
    d.move(140, 400, 200);
    assert.ok(d.fraction < 1);
  });
});

describe("direction lock", () => {
  it("kills the gesture for good once vertical movement passes the lock", () => {
    const d = drawer();
    d.down(5);
    d.move(7, 380, 16); // 20px up — past the 8px lock
    assert.equal(d.fraction, 0);
    d.move(205, 380, 16); // finger turns sideways: too late, this is a scroll
    d.move(280, 380, 16);
    assert.equal(d.fraction, 0);
    assert.equal(d.dragging, false);
    d.up(280, 380, 16);
    assert.equal(d.open, false);
    assert.equal(d.settledCount, 0);
  });

  it("does not move the drawer until horizontal beats vertical by the dominance ratio", () => {
    const d = drawer();
    d.down(5);
    d.move(13, 406, 16); // dx 8, dy 6 — inside the lock but only 1.33x
    assert.equal(d.fraction, 0);
    assert.equal(d.dragging, false);
    d.move(17, 406, 16); // dx 12 against dy 6 — now 2x
    assert.ok(d.fraction > 0);
  });

  it("does not move the drawer on movement below the horizontal slop", () => {
    const d = drawer();
    d.down(5);
    d.move(9, 400, 16);
    assert.equal(d.fraction, 0);
    assert.equal(d.dragging, false);
  });
});

describe("settling by position", () => {
  it("snaps open past the halfway threshold", () => {
    const d = drawer();
    d.down(5);
    d.move(105, 400, 200);
    d.move(190, 400, 200); // 61% out
    d.up(190, 400, 200);
    assert.equal(d.open, true);
    assert.equal(d.fraction, 1);
    assert.equal(d.settledCount, 1);
  });

  it("snaps closed below it", () => {
    const d = drawer();
    d.down(5);
    d.move(105, 400, 200); // 33% out
    d.up(105, 400, 200);
    assert.equal(d.open, false);
    assert.equal(d.fraction, 0);
    assert.equal(d.settledCount, 0);
  });
});

describe("settling by velocity", () => {
  it("lets a fast flick open the drawer from under the halfway mark", () => {
    const d = drawer();
    d.down(5);
    d.move(35, 400, 300); // crawling
    d.move(75, 400, 10); // 4 px/ms — a flick
    d.up(75, 400, 0);
    assert.equal(d.open, true);
  });

  it("lets a fast flick close the drawer from over the halfway mark", () => {
    const d = drawer(true);
    d.down(240);
    d.move(230, 400, 300);
    d.move(190, 400, 10); // 4 px/ms leftwards
    d.up(190, 400, 0);
    assert.equal(d.open, false);
    assert.equal(d.fraction, 0);
  });

  it("reads a slow drag that ends in a flick as a flick", () => {
    const d = drawer();
    d.down(5);
    // 1.2s of crawling: first-to-last velocity is about 0.05 px/ms, well under
    // the flick threshold, and the drawer is only a third out.
    for (let x = 25; x <= 65; x += 20) d.move(x, 400, 400);
    d.move(105, 400, 20); // 2 px/ms over the last 20ms
    d.up(105, 400, 0);
    assert.ok(d.fraction === 1 && d.open, "the tail of the gesture should decide");
  });

  it("keeps position in charge when the release is slow", () => {
    const d = drawer();
    d.down(5);
    d.move(105, 400, 400);
    d.move(190, 400, 400); // 0.21 px/ms — not a flick
    d.up(190, 400, 400);
    assert.equal(d.open, true);
  });
});

describe("interrupted gestures", () => {
  it("settles on pointercancel instead of sticking mid-drag", () => {
    const d = drawer();
    d.down(5);
    d.move(190, 400, 200);
    d.cancel(190);
    assert.equal(d.open, true);
    assert.equal(d.fraction, 1);
    assert.equal(d.dragging, false);
  });

  it("settles a cancelled short drag back to closed", () => {
    const d = drawer();
    d.down(5);
    d.move(105, 400, 200);
    d.cancel(105);
    assert.equal(d.open, false);
    assert.equal(d.fraction, 0);
  });

  it("ignores a flick when the system takes the gesture away", () => {
    const d = drawer();
    d.down(5);
    d.move(105, 400, 10); // fast, but cancelled rather than released
    d.cancel(105);
    assert.equal(d.open, false);
  });

  it("is ready for the next gesture after a cancel", () => {
    const d = drawer();
    d.down(5);
    d.move(190, 400, 200);
    d.cancel(190);
    assert.equal(d.down(240), true, "the reopened drawer should accept a new pointer");
  });

  it("ignores events from a pointer it is not tracking", () => {
    const d = drawer();
    d.down(5);
    d.controller.pointerMove({ pointerId: POINTER + 1, clientX: 205, clientY: 400 });
    assert.equal(d.fraction, 0);
    d.controller.pointerUp({ pointerId: POINTER + 1, clientX: 205, clientY: 400 });
    assert.equal(d.open, false);
  });
});

describe("the fraction stays inside [0, 1]", () => {
  it("clamps over-drag past fully open", () => {
    const d = drawer();
    d.down(5);
    d.move(405, 400, 200); // 400px of travel across a 300px drawer
    assert.equal(d.fraction, 1);
    for (const frame of d.frames) assert.ok(frame.fraction <= 1);
  });

  it("clamps a drag that pushes past fully closed", () => {
    const d = drawer(true);
    d.down(240);
    d.move(-300, 400, 200);
    assert.equal(d.fraction, 0);
    for (const frame of d.frames) assert.ok(frame.fraction >= 0);
  });
});

describe("what the component subscribes to", () => {
  it("reports every frame without changing the settled state until release", () => {
    const d = drawer();
    d.down(5);
    d.move(105, 400, 200);
    d.move(150, 400, 200);
    d.move(190, 400, 200);
    assert.ok(d.frames.length >= 3);
    assert.equal(d.settledCount, 0);
    assert.ok(d.frames.every((frame) => frame.dragging));
    d.up(190, 400, 200);
    assert.equal(d.settledCount, 1);
    assert.equal(d.frames[d.frames.length - 1].dragging, false);
  });

  it("opens and closes without a pointer for the hamburger, the scrim and Esc", () => {
    const d = drawer();
    d.controller.setOpen(true);
    assert.equal(d.open, true);
    assert.equal(d.fraction, 1);
    assert.equal(d.settledCount, 1);
    d.controller.setOpen(false);
    assert.equal(d.fraction, 0);
    assert.equal(d.settledCount, 2);
  });

  it("keeps the settle duration next to the gesture constants", () => {
    assert.equal(DRAWER_SETTLE_MS, 200);
  });
});

describe("zero-jump lock, stale velocity decay, and mid-flight interruption", () => {
  it("compensates horizontal claim slop so slow drags glide from 0px without an initial jump", () => {
    const d = drawer();
    assert.equal(d.down(5), true);
    // Walk 1px at a time until crossing DRAWER_HORIZONTAL_CLAIM_PX (8px).
    for (let dx = 1; dx < DRAWER_HORIZONTAL_CLAIM_PX; dx += 1) {
      d.move(5 + dx, 400, 8);
      assert.equal(d.dragging, false);
      assert.equal(d.fraction, 0);
    }
    // Exact claim frame: dragging starts at fraction === 0 (zero 8px jump).
    d.move(5 + DRAWER_HORIZONTAL_CLAIM_PX, 400, 8);
    assert.equal(d.dragging, true);
    assert.equal(d.fraction, 0);
    // Next pixel moves smoothly by 1/WIDTH.
    d.move(5 + DRAWER_HORIZONTAL_CLAIM_PX + 1, 400, 8);
    assert.ok(Math.abs(d.fraction - 1 / WIDTH) < 1e-6);
  });

  it("decays release velocity to zero when the finger pauses longer than the stale window before lifting", () => {
    const d = drawer();
    d.down(5);
    d.move(85, 400, 10); // fast initial flick (~8 px/ms), only ~24% open
    // Finger holds still past DRAWER_VELOCITY_STALE_MS (80ms) before releasing.
    d.up(85, 400, DRAWER_VELOCITY_STALE_MS + 15);
    assert.equal(d.open, false, "paused release must settle by position, not stale flick velocity");
    assert.equal(d.frames[d.frames.length - 1].velocity, 0);
  });

  it("ignores sub-pixel touch jitter during a pause so stale velocity still zeroes out", () => {
    const d = drawer();
    d.down(5);
    d.move(85, 400, 10); // fast flick
    d.move(85.2, 400, DRAWER_VELOCITY_STALE_MS + 10); // stationary sensor jitter
    d.up(85.2, 400, 5);
    assert.equal(d.open, false);
    assert.equal(d.frames[d.frames.length - 1].velocity, 0);
  });

  it("exposes release velocity on an active flick so the spring can inherit momentum", () => {
    const d = drawer();
    d.down(5);
    d.move(35, 400, 200);
    d.move(75, 400, 10); // 4 px/ms
    d.up(75, 400, 0);
    assert.equal(d.open, true);
    const settled = d.frames[d.frames.length - 1];
    assert.ok(settled.velocity >= 3.5, `expected flick velocity to be preserved, got ${settled.velocity}`);
  });

  it("catches a mid-flight animation at its live fraction with zero jump and allows either direction", () => {
    const d = drawer(false);
    d.controller.interruptAt(0.45);
    // Mid-flight catch works anywhere on screen, even outside the left edge zone.
    assert.equal(d.down(180), true);
    d.move(180 + DRAWER_HORIZONTAL_CLAIM_PX + 30, 400, 16);
    assert.equal(d.dragging, true);
    assert.ok(Math.abs(d.fraction - (0.45 + 30 / WIDTH)) < 1e-6);
    // Reversing left past the start point smoothly decreases fraction below 0.45.
    d.move(180 + DRAWER_HORIZONTAL_CLAIM_PX - 60, 400, 16);
    assert.ok(Math.abs(d.fraction - (0.45 - 60 / WIDTH)) < 1e-6);
    d.up(180 + DRAWER_HORIZONTAL_CLAIM_PX - 60, 400, 100);
    assert.equal(d.open, false);
  });

  it("settles cleanly if a mid-flight catch is released without dragging", () => {
    const d = drawer(false);
    d.controller.interruptAt(0.62);
    assert.equal(d.down(180), true);
    d.up(180, 400, 20);
    assert.equal(d.open, true);
    assert.equal(d.fraction, 1);
  });

  it("supports full-stage rightward swipe via allowAnywhere while rejecting wrong-way drags at bounds", () => {
    const d = drawer(false);
    // Wrong-way leftward swipe on closed Home is rejected immediately.
    assert.equal(d.controller.pointerDown({ pointerId: POINTER, clientX: 200, clientY: 400 }, { allowAnywhere: true }), true);
    d.move(180, 400, 16);
    assert.equal(d.controller.getPhase(), "rejected");
    assert.equal(d.dragging, false);
    d.up(180, 400, 16);

    // Rightward swipe from middle of Home claims smoothly.
    assert.equal(d.controller.pointerDown({ pointerId: POINTER, clientX: 120, clientY: 400 }, { allowAnywhere: true }), true);
    d.move(120 + DRAWER_HORIZONTAL_CLAIM_PX + 180, 400, 16);
    assert.equal(d.dragging, true);
    assert.ok(d.fraction >= 0.5);
    d.up(120 + DRAWER_HORIZONTAL_CLAIM_PX + 180, 400, 100);
    assert.equal(d.open, true);
  });
});
