import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function loadUseReaderZoomModule() {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/pages/reader/useReaderZoom.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    plugins: [{
      name: "stub-tauri-os",
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\/plugin-os$/ }, (args) => ({
          path: args.path,
          namespace: "stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            export const arch = () => "aarch64";
            export const platform = () => "macos";
          `,
          loader: "js",
        }));
      },
    }],
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return import(dataUrl) as Promise<{
    PDF_MIN_ZOOM: number;
    PDF_MAX_ZOOM: number;
    clampPdfZoom: (value: number) => number;
    isReflowableBookFormat: (bookFormat: string | undefined) => boolean;
    shouldDisableWholePagePinch: (bookFormat: string | undefined, isTouchDevice: boolean) => boolean;
    withViewportPinchLock: (baseContent: string) => string;
    withoutViewportPinchLock: (content: string) => string;
    acquireViewportPinchLock: (doc?: Document) => () => void;
    computePdfPinchPreview: (input: {
      basePct: number;
      startDistance: number;
      currentDistance: number;
      startMidX: number;
      startMidY: number;
      currentMidX: number;
      currentMidY: number;
      wasMoved?: boolean;
    }) => {
      previewRatio: number;
      targetPct: number;
      panX: number;
      panY: number;
      moved: boolean;
    };
    formatPdfPinchTransform: (preview: { panX: number; panY: number; previewRatio: number }) => string;
    commitPdfPinchZoom: (input: {
      startZoom: number | "fit";
      basePct: number;
      targetPct: number;
      moved: boolean;
    }) => number | "fit" | null;
  }>;
}

// DOM-free harness for loading paginator.js exports.
Object.assign(globalThis, {
  NodeFilter: {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    SHOW_CDATA_SECTION: 8,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  },
  HTMLElement: globalThis.HTMLElement ?? class {},
  customElements: globalThis.customElements ?? { define() {} },
});

const zoomMod = await loadUseReaderZoomModule();
const paginatorMod = await import("../public/foliate-js/paginator.js") as {
  isCoarseTouchPointer: (matchMediaFn?: unknown) => boolean;
  shouldBlockReflowPinch: (input?: {
    coarsePointer?: boolean;
    touchCount?: number;
    isGestureEvent?: boolean;
  }) => boolean;
};

test("viewport pinch lock helpers round-trip cleanly and gate only touch reading sessions", () => {
  const base = "width=device-width, initial-scale=1.0, viewport-fit=cover";
  const locked = zoomMod.withViewportPinchLock(base);
  assert.equal(locked, "width=device-width, initial-scale=1.0, viewport-fit=cover, maximum-scale=1, user-scalable=no");
  // Idempotent if called on an already-locked string.
  assert.equal(zoomMod.withViewportPinchLock(locked), locked);
  assert.equal(zoomMod.withoutViewportPinchLock(locked), base);

  // Format routing: EPUB/TXT are reflowable; PDF is fixed-layout.
  assert.equal(zoomMod.isReflowableBookFormat("epub"), true);
  assert.equal(zoomMod.isReflowableBookFormat("txt"), true);
  assert.equal(zoomMod.isReflowableBookFormat("md"), true);
  assert.equal(zoomMod.isReflowableBookFormat("pdf"), false);
  assert.equal(zoomMod.isReflowableBookFormat(undefined), false);

  // Desktop (non-touch) never disables whole-page pinch; touch sessions lock during reading.
  assert.equal(zoomMod.shouldDisableWholePagePinch("epub", false), false);
  assert.equal(zoomMod.shouldDisableWholePagePinch("txt", false), false);
  assert.equal(zoomMod.shouldDisableWholePagePinch("pdf", false), false);
  assert.equal(zoomMod.shouldDisableWholePagePinch("epub", true), true);
  assert.equal(zoomMod.shouldDisableWholePagePinch("txt", true), true);
  assert.equal(zoomMod.shouldDisableWholePagePinch("pdf", true), true);
  assert.equal(zoomMod.shouldDisableWholePagePinch(undefined, true), false);
});

test("acquireViewportPinchLock ref-counts overlapping mounts and survives focus-zoom-guard blur release", () => {
  const base = "width=device-width, initial-scale=1.0, viewport-fit=cover";
  const meta = { content: base };
  const fakeDoc = {
    querySelector: (selector: string) => (selector === 'meta[name="viewport"]' ? meta : null),
  } as unknown as Document;

  const observerState: { cb: (() => void) | null; disconnected: boolean } = {
    cb: null,
    disconnected: false,
  };
  const prevMutationObserver = globalThis.MutationObserver;
  globalThis.MutationObserver = class {
    constructor(cb: () => void) {
      observerState.cb = cb;
    }
    observe() {
      observerState.disconnected = false;
    }
    disconnect() {
      observerState.disconnected = true;
    }
  } as unknown as typeof MutationObserver;

  try {
    const releaseA = zoomMod.acquireViewportPinchLock(fakeDoc);
    assert.match(meta.content, /maximum-scale=1/);
    assert.match(meta.content, /user-scalable=no/);

    // Simulate focus-zoom-guard resetting meta.content on input blur mid-book.
    meta.content = base;
    observerState.cb?.();
    assert.match(meta.content, /maximum-scale=1/, "reader lock must re-assert after input blur");

    // Overlapping second book mount keeps lock alive when first unmounts.
    const releaseB = zoomMod.acquireViewportPinchLock(fakeDoc);
    releaseA();
    releaseA(); // idempotent double-release
    assert.match(meta.content, /maximum-scale=1/);
    assert.equal(observerState.disconnected, false);

    // Final release restores exact base viewport and disconnects observer.
    releaseB();
    assert.equal(meta.content, base);
    assert.equal(observerState.disconnected, true);
  } finally {
    globalThis.MutationObserver = prevMutationObserver;
  }
});

test("PDF pinch preview math clamps to [50, 300], handles low fit-width cleanly, and formats scale3d", () => {
  assert.equal(zoomMod.clampPdfZoom(20), zoomMod.PDF_MIN_ZOOM);
  assert.equal(zoomMod.clampPdfZoom(500), zoomMod.PDF_MAX_ZOOM);
  assert.equal(zoomMod.clampPdfZoom(Number.NaN), 100);

  // Normal 1.5x zoom from 100% with slight midpoint pan.
  const zoomedIn = zoomMod.computePdfPinchPreview({
    basePct: 100,
    startDistance: 100,
    currentDistance: 150,
    startMidX: 200,
    startMidY: 300,
    currentMidX: 212,
    currentMidY: 285,
  });
  assert.equal(zoomedIn.targetPct, 150);
  assert.equal(zoomedIn.previewRatio, 1.5);
  assert.equal(zoomedIn.panX, 12);
  assert.equal(zoomedIn.panY, -15);
  assert.equal(zoomedIn.moved, true);
  assert.equal(
    zoomMod.formatPdfPinchTransform(zoomedIn),
    "translate3d(12.00px, -15.00px, 0) scale3d(1.5000, 1.5000, 1)",
  );

  // Clamping at max 300% caps previewRatio proportionally to basePct.
  const clampedHigh = zoomMod.computePdfPinchPreview({
    basePct: 150,
    startDistance: 100,
    currentDistance: 400,
    startMidX: 200,
    startMidY: 200,
    currentMidX: 200,
    currentMidY: 200,
  });
  assert.equal(clampedHigh.targetPct, 300);
  assert.equal(clampedHigh.previewRatio, 2);

  // Wide PDF at 46% fit-width does not jump up to 50% on frame 0 (distance unchanged).
  const lowFit = zoomMod.computePdfPinchPreview({
    basePct: 46,
    startDistance: 120,
    currentDistance: 120,
    startMidX: 180,
    startMidY: 300,
    currentMidX: 180,
    currentMidY: 300,
  });
  assert.equal(lowFit.previewRatio, 1);
  assert.equal(lowFit.targetPct, 46);
  assert.equal(lowFit.moved, false);
});

test("commitPdfPinchZoom commits once with rounded clamped zoom and skips no-op touches", () => {
  // Unmoved brief two-finger touch skips commit.
  assert.equal(
    zoomMod.commitPdfPinchZoom({ startZoom: "fit", basePct: 85, targetPct: 85, moved: false }),
    null,
  );
  // Zooming out below 50% when already in sub-50% fit-width does not jump up to 50%.
  assert.equal(
    zoomMod.commitPdfPinchZoom({ startZoom: "fit", basePct: 46, targetPct: 46, moved: true }),
    null,
  );
  // Real pinch from fit commits rounded integer percentage.
  assert.equal(
    zoomMod.commitPdfPinchZoom({ startZoom: "fit", basePct: 85, targetPct: 142.4, moved: true }),
    142,
  );
  // Real pinch from numeric zoom clamps to [50, 300].
  assert.equal(
    zoomMod.commitPdfPinchZoom({ startZoom: 120, basePct: 120, targetPct: 380, moved: true }),
    300,
  );
  assert.equal(
    zoomMod.commitPdfPinchZoom({ startZoom: 120, basePct: 120, targetPct: 30, moved: true }),
    50,
  );
  // Returning to the same numeric zoom skips redundant re-render.
  assert.equal(
    zoomMod.commitPdfPinchZoom({ startZoom: 120, basePct: 120, targetPct: 120.2, moved: true }),
    null,
  );
});

test("paginator reflow pinch guard blocks touch pinch on coarse pointers and preserves desktop trackpad", () => {
  assert.equal(paginatorMod.isCoarseTouchPointer(() => ({ matches: true })), true);
  assert.equal(paginatorMod.isCoarseTouchPointer(() => ({ matches: false })), false);
  assert.equal(paginatorMod.isCoarseTouchPointer(undefined), false);

  // Coarse pointer: blocks 2+ finger touch and Safari gesture events, allows 1-finger pan.
  assert.equal(paginatorMod.shouldBlockReflowPinch({ coarsePointer: true, touchCount: 2 }), true);
  assert.equal(paginatorMod.shouldBlockReflowPinch({ coarsePointer: true, isGestureEvent: true }), true);
  assert.equal(paginatorMod.shouldBlockReflowPinch({ coarsePointer: true, touchCount: 1 }), false);

  // Fine pointer (desktop trackpad): never blocks pinch or gesture events.
  assert.equal(paginatorMod.shouldBlockReflowPinch({ coarsePointer: false, touchCount: 2 }), false);
  assert.equal(paginatorMod.shouldBlockReflowPinch({ coarsePointer: false, isGestureEvent: true }), false);

  const paginatorSrc = readFileSync(path.join(REPO_ROOT, "public/foliate-js/paginator.js"), "utf8");
  assert.match(paginatorSrc, /@media \(pointer: coarse\)\s*\{\s*:host,\s*#top,\s*#container\s*\{\s*touch-action:\s*pan-x pan-y;/);
  assert.match(paginatorSrc, /addEventListener\('gesturestart',\s*this\.#onPinchGestureBound,\s*\{\s*passive:\s*false\s*\}\)/);
  assert.match(paginatorSrc, /addEventListener\('gesturechange',\s*this\.#onPinchGestureBound,\s*\{\s*passive:\s*false\s*\}\)/);
});

test("useReaderZoom never binds a non-passive document touchmove and commits PDF zoom only on finger lift", () => {
  const src = readFileSync(path.join(REPO_ROOT, "src/pages/reader/useReaderZoom.ts"), "utf8");

  assert.doesNotMatch(src, /document\.addEventListener\(\s*["']touchmove["']/);
  assert.doesNotMatch(src, /window\.addEventListener\(\s*["']touchmove["']/);

  const moveMatch = /const onTouchMove = \(event: TouchEvent\) => \{([\s\S]*?)\n    \};/.exec(src);
  assert.ok(moveMatch, "PDF onTouchMove handler should exist");
  assert.doesNotMatch(moveMatch[1], /\bapplyZoom\(/, "PDF touchmove must not re-render via applyZoom");
  assert.doesNotMatch(moveMatch[1], /\bsetZoom\(/, "PDF touchmove must not call setZoom");
  assert.match(moveMatch[1], /schedulePreview\(\)/);
});
