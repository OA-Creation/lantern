import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSpreadTransitionKeyframes,
  classifySpreadTransition,
  computeOldPageBox,
  createSpreadReflowController,
  shouldRunSpreadReflowTransition,
} from "../src/pages/reader/spread-reflow-transition.ts";
import {
  cfiStart,
  movedDuringReflow,
  reflowAnchor,
  type ReflowHold,
} from "../src/pages/reader/reader-reflow-anchor.ts";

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

const { collectLiveDocumentCss } = await import(
  "../public/foliate-js/paginator.js"
) as {
  collectLiveDocumentCss: (liveDoc: unknown) => {
    cssText: string;
    fallbackLinks: Array<{ href: string; media: string }>;
  };
};

function makeFakeElement() {
  const anims: Array<{
    keyframes: Keyframe[];
    options: KeyframeAnimationOptions;
    cancelled: boolean;
    finish: () => void;
  }> = [];
  const dataset: Record<string, string> = {};
  const style: Record<string, string> = { opacity: "", backfaceVisibility: "" };
  const el = {
    dataset,
    style,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1044, height: 800 }),
    animate(keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      let resolveFinished!: () => void;
      const finished = new Promise<void>((resolve) => {
        resolveFinished = resolve;
      });
      const rec = {
        keyframes,
        options,
        cancelled: false,
        finish: () => resolveFinished(),
      };
      anims.push(rec);
      return {
        finished,
        cancel() {
          rec.cancelled = true;
          resolveFinished();
        },
      };
    },
  };
  return { el: el as unknown as HTMLElement, anims };
}

test("shouldRunSpreadReflowTransition enables desktop wide slot changes only", () => {
  assert.equal(
    shouldRunSpreadReflowTransition({
      isNarrow: false,
      hasWindow: true,
      previousSlot: 0,
      nextSlot: 396,
      draggedByUser: false,
    }),
    true,
  );
  // iPhone / iPad (`hasWindow === false`) stay completely untouched.
  assert.equal(
    shouldRunSpreadReflowTransition({
      isNarrow: false,
      hasWindow: false,
      previousSlot: 0,
      nextSlot: 396,
      draggedByUser: false,
    }),
    false,
  );
  // Narrow viewport, drag-resize, and unchanged slot are excluded.
  assert.equal(
    shouldRunSpreadReflowTransition({
      isNarrow: true,
      hasWindow: true,
      previousSlot: 0,
      nextSlot: 396,
      draggedByUser: false,
    }),
    false,
  );
  assert.equal(
    shouldRunSpreadReflowTransition({
      isNarrow: false,
      hasWindow: true,
      previousSlot: 396,
      nextSlot: 440,
      draggedByUser: true,
    }),
    false,
  );
  assert.equal(
    shouldRunSpreadReflowTransition({
      isNarrow: false,
      hasWindow: true,
      previousSlot: 396,
      nextSlot: 396,
      draggedByUser: false,
    }),
    false,
  );
});

test("classifySpreadTransition picks 250-350ms full motion and <=150ms reduced motion", () => {
  const open = classifySpreadTransition({
    previousSlot: 0,
    nextSlot: 396,
    beforeColumns: 2,
    afterColumns: 1,
    reducedMotion: false,
  });
  assert.equal(open.direction, "opening");
  assert.equal(open.kind, "2-to-1");
  assert.equal(open.mode, "full");
  assert.ok(open.durationMs >= 250 && open.durationMs <= 350);

  const close = classifySpreadTransition({
    previousSlot: 396,
    nextSlot: 0,
    beforeColumns: 1,
    afterColumns: 2,
    reducedMotion: false,
  });
  assert.equal(close.direction, "closing");
  assert.equal(close.kind, "1-to-2");
  assert.equal(close.mode, "full");
  assert.ok(close.durationMs >= 250 && close.durationMs <= 350);

  const reduced = classifySpreadTransition({
    previousSlot: 0,
    nextSlot: 396,
    beforeColumns: 2,
    afterColumns: 1,
    reducedMotion: true,
  });
  assert.equal(reduced.mode, "reduced");
  assert.ok(reduced.durationMs <= 150);
  assert.equal(reduced.easing, "linear");
});

test("buildSpreadTransitionKeyframes only animates compositor props and removes motion under reduced-motion", () => {
  const fullOpen = buildSpreadTransitionKeyframes(
    classifySpreadTransition({
      previousSlot: 0,
      nextSlot: 396,
      beforeColumns: 2,
      afterColumns: 1,
      reducedMotion: false,
    }),
  );
  const fullClose = buildSpreadTransitionKeyframes(
    classifySpreadTransition({
      previousSlot: 396,
      nextSlot: 0,
      beforeColumns: 1,
      afterColumns: 2,
      reducedMotion: false,
    }),
  );

  for (const frame of [...fullOpen.leaving, ...fullOpen.arriving, ...fullClose.leaving, ...fullClose.arriving]) {
    const keys = Object.keys(frame).filter((k) => k !== "offset");
    assert.ok(keys.every((k) => k === "opacity" || k === "transform"), `unexpected prop in ${keys.join(",")}`);
  }
  assert.ok(String(fullOpen.leaving[1].transform).includes("translate3d(-"));
  assert.ok(String(fullClose.leaving[1].transform).includes("translate3d(22px"));

  const reduced = buildSpreadTransitionKeyframes(
    classifySpreadTransition({
      previousSlot: 0,
      nextSlot: 396,
      beforeColumns: 2,
      afterColumns: 1,
      reducedMotion: true,
    }),
  );
  assert.deepEqual(reduced.leaving, []);
  assert.ok(reduced.arriving.every((f) => !("transform" in f)));
  assert.ok(Number(reduced.arriving[0].opacity) > 0, "reduced-motion fade should not blank to 0");
  assert.equal(reduced.arriving[reduced.arriving.length - 1].opacity, 1);
});

test("computeOldPageBox reconstructs pre-slot centered page coordinates for open and close", () => {
  // Opening: main shrunk 1440 -> 1044 (slot 0 -> 396), old 2-col layout width 1382 -> left = (1440 - 1382)/2 = 29
  const openBox = computeOldPageBox({
    rowRect: { left: 0, top: 48 },
    mainRect: { left: 0, width: 1044 },
    containerRect: { top: 100 },
    layout: { width: 1382, height: 712, margin: 48 },
    previousSlot: 0,
    nextSlot: 396,
  });
  assert.deepEqual(openBox, { left: 29, top: 52, width: 1382, height: 712 });

  // Closing: main expanded 1044 -> 1440 (slot 396 -> 0), old 1-col layout width 747 -> left = (1044 - 747)/2 = 149
  const closeBox = computeOldPageBox({
    rowRect: { left: 0, top: 48 },
    mainRect: { left: 0, width: 1440 },
    containerRect: { top: 100 },
    layout: { width: 747, height: 712, margin: 48 },
    previousSlot: 396,
    nextSlot: 0,
  });
  assert.deepEqual(closeBox, { left: 149, top: 52, width: 747, height: 712 });
});

test("spread reflow controller state machine waits for reflow settle, animates, and cleans up", async () => {
  const controller = createSpreadReflowController();
  const { el: viewer, anims } = makeFakeElement();
  const { el: bodyRow } = makeFakeElement();
  const { el: mainEl } = makeFakeElement();

  let resolveReflow!: () => void;
  const reflowPromise = new Promise<void>((r) => {
    resolveReflow = r;
  });

  assert.equal(controller.getState(), "idle");
  controller.start({
    host: null,
    viewer,
    bodyRow,
    mainEl,
    previousSlot: 0,
    nextSlot: 396,
    beforeColumns: 2,
    afterColumns: 1,
    reducedMotion: false,
    flushReflow: () => reflowPromise,
  });

  assert.equal(controller.getState(), "preparing");
  assert.equal(viewer.style.opacity, "0");
  assert.equal(bodyRow.dataset.spreadTransition, "2-to-1");
  assert.equal(anims.length, 0);

  resolveReflow();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(controller.getState(), "animating");
  assert.equal(viewer.style.opacity, "");
  assert.equal(anims.length, 1);
  assert.ok(Number(anims[0].options.duration) >= 250 && Number(anims[0].options.duration) <= 350);

  anims[0].finish();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(controller.getState(), "idle");
  assert.equal(bodyRow.dataset.spreadTransition, undefined);
});

test("spread reflow controller reduced-motion branch skips snapshot capture and fades <=150ms", async () => {
  const controller = createSpreadReflowController();
  const { el: viewer, anims } = makeFakeElement();
  const { el: bodyRow } = makeFakeElement();
  const { el: mainEl } = makeFakeElement();
  let snapshotCalls = 0;

  controller.start({
    host: {
      shadowRoot: null,
      renderer: {
        captureReflowSnapshot: () => {
          snapshotCalls += 1;
          return null;
        },
      },
    },
    viewer,
    bodyRow,
    mainEl,
    previousSlot: 0,
    nextSlot: 396,
    beforeColumns: 2,
    afterColumns: 1,
    reducedMotion: true,
    flushReflow: () => Promise.resolve(),
  });

  assert.equal(snapshotCalls, 0);
  assert.equal(controller.getState(), "reduced");
  assert.equal(viewer.style.opacity, "");
  assert.equal(bodyRow.dataset.spreadTransition, "reduced");

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(anims.length, 1);
  assert.ok(Number(anims[0].options.duration) <= 150);
  assert.equal(anims[0].options.easing, "linear");

  anims[0].finish();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.getState(), "idle");
  assert.equal(bodyRow.dataset.spreadTransition, undefined);
});

test("spread reflow controller cleanly cancels in-flight animation on rapid toggle", async () => {
  const controller = createSpreadReflowController();
  const { el: viewer, anims } = makeFakeElement();
  const { el: bodyRow } = makeFakeElement();
  const { el: mainEl } = makeFakeElement();

  controller.start({
    host: null,
    viewer,
    bodyRow,
    mainEl,
    previousSlot: 0,
    nextSlot: 396,
    beforeColumns: 2,
    afterColumns: 1,
    reducedMotion: false,
    flushReflow: () => Promise.resolve(),
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(controller.getState(), "animating");
  assert.equal(anims.length, 1);

  // Immediately close mid-animation.
  controller.start({
    host: null,
    viewer,
    bodyRow,
    mainEl,
    previousSlot: 396,
    nextSlot: 0,
    beforeColumns: 1,
    afterColumns: 2,
    reducedMotion: false,
    flushReflow: () => Promise.resolve(),
  });
  assert.equal(anims[0].cancelled, true);
  assert.equal(bodyRow.dataset.spreadTransition, "1-to-2");

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(anims.length, 2);
  anims[1].finish();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.getState(), "idle");
});

test("reading position anchor survives open (2->1) and close (1->2) round-trip without drifting back a page", async () => {
  const initialTwoColCfi = "epubcfi(/6/10!/4/2[chapter-3],/10/9:184,/14/7:347)";
  const singleColPageContainingAnchor = "epubcfi(/6/10!/4/2[chapter-3],/6,/10/9:343)";
  let currentCfi = initialTwoColCfi;
  let hold: ReflowHold | null = null;

  // Simulate open: 2-col -> 1-col reflow lands on a single-col page starting earlier (/6)
  // that still contains /10/9:184; anchor hold remembers initialTwoColCfi.
  const openAnchor = reflowAnchor(hold, currentCfi);
  assert.equal(openAnchor, initialTwoColCfi);
  currentCfi = singleColPageContainingAnchor;
  assert.equal(movedDuringReflow(openAnchor, currentCfi), true);
  hold = { anchor: openAnchor!, settled: currentCfi };

  // Simulate close: 1-col -> 2-col reflow initially drifts to page 1 (/2),
  // but because singleColPageContainingAnchor matches hold.settled, reflowAnchor
  // returns initialTwoColCfi and restores directly to page 2.
  const closeAnchor = reflowAnchor(hold, currentCfi);
  assert.equal(closeAnchor, initialTwoColCfi);
  const driftedCloseCfi = "epubcfi(/6/10!/4/2[chapter-3],/2,/10/9:184)";
  assert.equal(movedDuringReflow(closeAnchor, driftedCloseCfi), true);
  // Restoring to closeAnchor brings cfiStart back to exact original reading position.
  currentCfi = initialTwoColCfi;
  assert.equal(cfiStart(currentCfi), cfiStart(initialTwoColCfi));
  assert.equal(movedDuringReflow(initialTwoColCfi, currentCfi), false);
});

test("collectLiveDocumentCss serializes inline & adopted stylesheets and collects inaccessible link fallbacks", () => {
  const fakeDoc = {
    styleSheets: [
      {
        disabled: false,
        media: { mediaText: "all" },
        cssRules: [{ cssText: "body { font-size: 22px; }" }],
      },
      {
        disabled: true,
        media: { mediaText: "" },
        cssRules: [{ cssText: "body { color: red; }" }],
      },
      {
        disabled: false,
        media: { mediaText: "screen" },
        cssRules: [{ cssText: "p { line-height: 1.6; }" }],
      },
      {
        disabled: false,
        href: "https://example.invalid/book.css",
        ownerNode: { getAttribute: (name: string) => (name === "href" ? "https://example.invalid/book.css" : "") },
        get cssRules() {
          throw new Error("SecurityError");
        },
      },
    ],
    adoptedStyleSheets: [
      {
        disabled: false,
        media: { mediaText: "" },
        cssRules: [{ cssText: ".mark { background: yellow; }" }],
      },
    ],
  };

  const result = collectLiveDocumentCss(fakeDoc);
  assert.match(result.cssText, /body \{ font-size: 22px; \}/);
  assert.doesNotMatch(result.cssText, /color: red/);
  assert.match(result.cssText, /@media screen \{\np \{ line-height: 1\.6; \}\n\}/);
  assert.match(result.cssText, /\.mark \{ background: yellow; \}/);
  assert.deepEqual(result.fallbackLinks, [{ href: "https://example.invalid/book.css", media: "" }]);
});

test("classifySpreadTransition & keyframes handle wide 2-col narrowed reflow (AI chat) and left sidebars", () => {
  // Wide desktop AI panel open/close: 2 columns remain 2 columns but narrow and reflow.
  const aiOpenReflow = classifySpreadTransition({
    side: "right",
    previousSlot: 0,
    nextSlot: 396,
    beforeColumns: 2,
    afterColumns: 2,
    reducedMotion: false,
  });
  assert.equal(aiOpenReflow.side, "right");
  assert.equal(aiOpenReflow.direction, "opening");
  assert.equal(aiOpenReflow.kind, "reflow");
  assert.equal(aiOpenReflow.mode, "full");
  assert.ok(aiOpenReflow.durationMs >= 250 && aiOpenReflow.durationMs <= 350);

  const aiCloseReflow = classifySpreadTransition({
    side: "right",
    previousSlot: 396,
    nextSlot: 0,
    beforeColumns: 2,
    afterColumns: 2,
    reducedMotion: false,
  });
  assert.equal(aiCloseReflow.direction, "closing");
  assert.equal(aiCloseReflow.kind, "reflow");

  const aiOpenFrames = buildSpreadTransitionKeyframes(aiOpenReflow);
  const aiCloseFrames = buildSpreadTransitionKeyframes(aiCloseReflow);
  assert.ok(String(aiOpenFrames.leaving[1].transform).includes("translate3d(-12px"));
  assert.ok(String(aiCloseFrames.leaving[1].transform).includes("translate3d(12px"));

  // Left sidebar (TOC / Search) flips horizontal drift direction so content moves away from the left card.
  const leftOpen = classifySpreadTransition({
    side: "left",
    previousSlot: 0,
    nextSlot: 288,
    beforeColumns: 2,
    afterColumns: 2,
    reducedMotion: false,
  });
  const leftClose = classifySpreadTransition({
    side: "left",
    previousSlot: 288,
    nextSlot: 0,
    beforeColumns: 2,
    afterColumns: 2,
    reducedMotion: false,
  });
  const leftOpenFrames = buildSpreadTransitionKeyframes(leftOpen);
  const leftCloseFrames = buildSpreadTransitionKeyframes(leftClose);
  assert.ok(String(leftOpenFrames.leaving[1].transform).includes("translate3d(12px"));
  assert.ok(String(leftOpenFrames.arriving[0].transform).includes("translate3d(-9px"));
  assert.ok(String(leftCloseFrames.leaving[1].transform).includes("translate3d(-12px"));
  assert.ok(String(leftCloseFrames.arriving[0].transform).includes("translate3d(9px"));
});

test("computeOldPageBox reconstructs pre-slot coordinates for left sidebar and simultaneous slot changes", () => {
  // Left sidebar opens (0 -> 288): main shifted right to left=288 and shrunk 1680 -> 1392.
  // Old 2-col layout width 1580 sat centered in 1680 at left = (1680 - 1580)/2 = 50.
  const leftOpenBox = computeOldPageBox({
    rowRect: { left: 0, top: 48 },
    mainRect: { left: 288, width: 1392 },
    containerRect: { top: 100 },
    layout: { width: 1580, height: 712, margin: 48 },
    side: "left",
    previousSlot: 0,
    nextSlot: 288,
  });
  assert.deepEqual(leftOpenBox, { left: 50, top: 52, width: 1580, height: 712 });

  // Left sidebar closes (288 -> 0): main shifted back to left=0 and expanded 1392 -> 1680.
  // Old 2-col layout width 1300 sat centered inside [288, 1680] at left = 288 + (1392 - 1300)/2 = 334.
  const leftCloseBox = computeOldPageBox({
    rowRect: { left: 0, top: 48 },
    mainRect: { left: 0, width: 1680 },
    containerRect: { top: 100 },
    layout: { width: 1300, height: 712, margin: 48 },
    side: "left",
    previousSlot: 288,
    nextSlot: 0,
  });
  assert.deepEqual(leftCloseBox, { left: 334, top: 52, width: 1300, height: 712 });

  // Simultaneous left open (+288) and right close (-396): main moved left=288, width=1392 (was left=0, width=1284).
  const bothBox = computeOldPageBox({
    rowRect: { left: 0, top: 48 },
    mainRect: { left: 288, width: 1392 },
    containerRect: { top: 100 },
    layout: { width: 1200, height: 712, margin: 48 },
    previousSlot: 396,
    nextSlot: 0,
    leftDelta: 288,
    rightDelta: -396,
  });
  assert.deepEqual(bothBox, { left: 42, top: 52, width: 1200, height: 712 });
});

test("spread reflow controller marks reflow transitions for 2-col narrowed AI chat and left sidebars", async () => {
  const controller = createSpreadReflowController();
  const { el: viewer, anims } = makeFakeElement();
  const { el: bodyRow } = makeFakeElement();
  const { el: mainEl } = makeFakeElement();

  controller.start({
    host: null,
    viewer,
    bodyRow,
    mainEl,
    side: "right",
    previousSlot: 0,
    nextSlot: 396,
    beforeColumns: 2,
    afterColumns: 2,
    reducedMotion: false,
    flushReflow: () => Promise.resolve(),
  });
  assert.equal(bodyRow.dataset.spreadTransition, "reflow");

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(controller.getState(), "animating");
  assert.equal(anims.length, 1);
  anims[0].finish();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.getState(), "idle");
  assert.equal(bodyRow.dataset.spreadTransition, undefined);
});
