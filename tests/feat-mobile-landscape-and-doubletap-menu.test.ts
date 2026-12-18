import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  CENTER_DOUBLE_TAP_MAX_DISTANCE_PX,
  CENTER_DOUBLE_TAP_WINDOW_MS,
  CENTER_WHITESPACE_DOUBLE_TAP_ABSORB_MS,
  CENTER_WORD_LOOKUP_DELAY_MS,
  EDGE_PAGE_TURN_RATIO,
  classifyEdgePageTurnZone,
  classifyReaderTapInBox,
  createMobileTapGestureController,
  frameClientXToHost,
  frameClientYToHost,
  frameLayoutHeight,
  frameLayoutWidth,
  isMobileTouchReaderNow,
  isMobileTouchReaderViewport,
  type MobileTapTimerHost,
  type TapZone,
} from "../src/pages/reader/tap-zones.ts";
import {
  COARSE_LANDSCAPE_QUERY,
  DESKTOP_WIDTH_QUERY,
  PHONE_SHORT_SIDE_MAX_PX,
} from "../src/hooks/useIsNarrow.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function readRepo(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function createFakeTimers(): MobileTapTimerHost & {
  advanceBy(ms: number): void;
  now(): number;
  pendingCount(): number;
} {
  let clock = 10_000;
  let nextId = 1;
  const tasks = new Map<number, { runAt: number; fn: () => void }>();

  return {
    setTimeout(fn: () => void, ms: number): number {
      const id = nextId++;
      tasks.set(id, { runAt: clock + ms, fn });
      return id;
    },
    clearTimeout(id: number): void {
      tasks.delete(id);
    },
    advanceBy(ms: number): void {
      const target = clock + ms;
      while (true) {
        let nextEntry: [number, { runAt: number; fn: () => void }] | null = null;
        for (const entry of tasks.entries()) {
          if (entry[1].runAt <= target) {
            if (!nextEntry || entry[1].runAt < nextEntry[1].runAt) {
              nextEntry = entry;
            }
          }
        }
        if (!nextEntry) break;
        const [id, task] = nextEntry;
        tasks.delete(id);
        clock = task.runAt;
        task.fn();
      }
      clock = target;
    },
    now: () => clock,
    pendingCount: () => tasks.size,
  };
}

function withMockHostViewport(
  opts: {
    width: number;
    height: number;
    coarsePointer: boolean;
    userAgent?: string;
  },
  fn: () => void,
) {
  const prevWindow = globalThis.window;
  const prevNavigator = globalThis.navigator;

  const matchMedia = (query: string): MediaQueryList => {
    let matches = false;
    if (query === DESKTOP_WIDTH_QUERY) {
      matches = opts.width >= 768;
    } else if (query === COARSE_LANDSCAPE_QUERY) {
      matches = opts.height <= 500 && opts.coarsePointer;
    } else if (query === "(pointer: coarse)") {
      matches = opts.coarsePointer;
    } else if (query.includes("max-height")) {
      matches = opts.height < PHONE_SHORT_SIDE_MAX_PX;
    }
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    } as MediaQueryList;
  };

  Object.defineProperty(globalThis, "window", {
    value: {
      innerWidth: opts.width,
      innerHeight: opts.height,
      matchMedia,
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: opts.userAgent ?? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
    configurable: true,
    writable: true,
  });

  try {
    fn();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: Window }).window;
    } else {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
        writable: true,
      });
    }
    Object.defineProperty(globalThis, "navigator", {
      value: prevNavigator,
      configurable: true,
      writable: true,
    });
  }
}

describe("1. Phone landscape detection & tap-zone coordinate mapping", () => {
  it("detects phone portrait and landscape via top-level host window while keeping desktop & iPad wide", () => {
    // Portrait iPhone
    assert.equal(
      isMobileTouchReaderViewport({ hostWidth: 390, hostHeight: 844, isCoarsePointer: true, isNarrowShell: true }),
      true,
    );
    // Landscape iPhone 13/14 (844x390), iPhone 15 Pro (852x393), iPhone 15 Pro Max (932x430)
    for (const [w, h] of [[844, 390], [852, 393], [932, 430], [960, 540]] as const) {
      assert.equal(
        isMobileTouchReaderViewport({ hostWidth: w, hostHeight: h, isCoarsePointer: true, isNarrowShell: false }),
        true,
        `coarse landscape ${w}x${h} must use mobile touch reader`,
      );
    }
    // Narrow desktop window (<768)
    assert.equal(
      isMobileTouchReaderViewport({ hostWidth: 640, hostHeight: 800, isCoarsePointer: false, isNarrowShell: false }),
      true,
    );
    // Desktop wide, split, and short mouse window stay desktop
    for (const [w, h] of [[1280, 800], [820, 620], [1000, 450]] as const) {
      assert.equal(
        isMobileTouchReaderViewport({ hostWidth: w, hostHeight: h, isCoarsePointer: false, isNarrowShell: false }),
        false,
        `desktop ${w}x${h} must stay desktop`,
      );
    }
    // iPad 1024x768 (coarse pointer, short side >= 600) stays desktop/tablet
    assert.equal(
      isMobileTouchReaderViewport({ hostWidth: 1024, hostHeight: 768, isCoarsePointer: true, isNarrowShell: false }),
      false,
    );

    // Live check via isMobileTouchReaderNow() against mocked host window
    withMockHostViewport({ width: 844, height: 390, coarsePointer: true }, () => {
      assert.equal(isMobileTouchReaderNow(), true);
    });
    withMockHostViewport({ width: 932, height: 430, coarsePointer: true }, () => {
      assert.equal(isMobileTouchReaderNow(), true);
    });
    withMockHostViewport({ width: 960, height: 540, coarsePointer: true }, () => {
      assert.equal(isMobileTouchReaderNow(), true, "coarse landscape 501..599px still enters mobile touch reader");
    });
    withMockHostViewport({ width: 1024, height: 768, coarsePointer: true }, () => {
      assert.equal(isMobileTouchReaderNow(), false);
    });
    withMockHostViewport({ width: 1280, height: 800, coarsePointer: false }, () => {
      assert.equal(isMobileTouchReaderNow(), false);
    });
  });

  it("maps Foliate multi-page paginated iframe clientX accurately in phone landscape without 10x clientWidth distortion", () => {
    // Regression test: in foliate-js paginator.js, iframe width = pageCount * pageSize (e.g. 10 * 852 = 8520px),
    // while documentElement.style.width = pageSize (852px). Using doc.documentElement.clientWidth produced
    // scale = 8520 / 852 = 10x, breaking left/right tap zones on multi-page chapters!
    const pageWidth = 852;
    const pageCount = 10;
    const expandedWidth = pageWidth * pageCount;

    const fakeIframe = { offsetWidth: expandedWidth, offsetHeight: 393 } as unknown as Element;
    const fakeDoc = {
      defaultView: { innerWidth: expandedWidth, innerHeight: 393 },
      documentElement: { clientWidth: pageWidth, clientHeight: 393 },
    } as unknown as Document;

    assert.equal(frameLayoutWidth(fakeDoc, fakeIframe), expandedWidth);
    assert.equal(frameLayoutHeight(fakeDoc, fakeIframe), 393);

    const viewBox = { left: 0, width: pageWidth };
    // Page 2 (scrolled by 1 page): frameRect.left = -852
    const page2Frame = { left: -pageWidth, top: 0, width: expandedWidth, height: 393 };
    const layoutW = frameLayoutWidth(fakeDoc, fakeIframe);

    // Tapping 60px from the left edge of page 2 -> clientX = 852 + 60 = 912
    const leftHostX = frameClientXToHost(pageWidth + 60, page2Frame, layoutW);
    assert.equal(leftHostX, 60);
    assert.equal(classifyReaderTapInBox(leftHostX, viewBox), "previous");
    assert.equal(classifyEdgePageTurnZone(leftHostX, viewBox), "previous");

    // Tapping center of page 2 -> clientX = 852 + 426 = 1278
    const centerHostX = frameClientXToHost(pageWidth + 426, page2Frame, layoutW);
    assert.equal(centerHostX, 426);
    assert.equal(classifyReaderTapInBox(centerHostX, viewBox), "menu");
    assert.equal(classifyEdgePageTurnZone(centerHostX, viewBox), null);

    // Tapping 60px from the right edge of page 2 -> clientX = 852 + 792 = 1644
    const rightHostX = frameClientXToHost(pageWidth + 792, page2Frame, layoutW);
    assert.equal(rightHostX, 792);
    assert.equal(classifyReaderTapInBox(rightHostX, viewBox), "next");
    assert.equal(classifyEdgePageTurnZone(rightHostX, viewBox), "next");

    // Fixed-layout scaled iframe (unscaled 800x1200 drawn at 400x600 -> scale 0.5)
    const fixedDoc = {
      defaultView: { innerWidth: 800, innerHeight: 1200 },
      documentElement: { clientWidth: 800, clientHeight: 1200 },
    } as unknown as Document;
    assert.equal(frameClientXToHost(600, { left: 20, width: 400 }, frameLayoutWidth(fixedDoc)), 320);
    assert.equal(frameClientYToHost(400, { top: 10, height: 600 }, frameLayoutHeight(fixedDoc)), 210);
  });

  it("handles landscape safe-area horizontal insets and outer 18% edge page-turn strips", () => {
    // Notched iPhone landscape 852x393 with 44px horizontal safe-area insets: reader box = [44, 808] (width 764)
    const safeBox = { left: 44, width: 764 };
    const edgePx = safeBox.width * EDGE_PAGE_TURN_RATIO;

    // Left safe-area and left 18% strip -> previous (or next in one-hand mode)
    assert.equal(classifyEdgePageTurnZone(12, safeBox, false), "previous");
    assert.equal(classifyEdgePageTurnZone(44 + edgePx - 1, safeBox, false), "previous");
    assert.equal(classifyEdgePageTurnZone(44 + edgePx - 1, safeBox, true), "next");

    // Inner middle area (18%..82%) -> null (words can be tapped directly)
    assert.equal(classifyEdgePageTurnZone(44 + edgePx + 2, safeBox, false), null);
    assert.equal(classifyEdgePageTurnZone(426, safeBox, false), null);
    assert.equal(classifyEdgePageTurnZone(44 + safeBox.width - edgePx - 2, safeBox, false), null);

    // Right 18% strip and right safe-area -> next
    assert.equal(classifyEdgePageTurnZone(44 + safeBox.width - edgePx + 1, safeBox, false), "next");
    assert.equal(classifyEdgePageTurnZone(840, safeBox, false), "next");
  });
});

describe("2. Strict Overlay-Dismiss Shield — ends infinite word-lookup loop", () => {
  it("dismisses any open transient overlay on tap anywhere without triggering word lookup or page turn", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    const zoneCalls: TapZone[] = [];
    const recordZone = (z: TapZone) => { zoneCalls.push(z); };
    let wordLookups = 0;
    let overlayOpen = true;
    let dismissCount = 0;

    const shieldOutcome = controller.handleActiveShield({
      x: 420,
      y: 200,
      now: timers.now(),
      chromeOpen: false,
      transientOverlayOpen: overlayOpen,
      onTapZone: recordZone,
      onDismissOverlay: () => {
        if (!overlayOpen) return false;
        overlayOpen = false;
        dismissCount += 1;
        return true;
      },
    });

    assert.equal(shieldOutcome, "dismissed-overlay");
    assert.equal(dismissCount, 1);
    assert.equal(overlayOpen, false);
    assert.equal(zoneCalls.length, 0);
    assert.equal(wordLookups, 0);

    // Next tap after overlay is closed proceeds normally (e.g., side word lookup fires immediately)
    const nextShield = controller.handleActiveShield({
      x: 200,
      y: 200,
      now: timers.now() + 100,
      chromeOpen: false,
      transientOverlayOpen: overlayOpen,
      onTapZone: recordZone,
      onDismissOverlay: () => false,
    });
    assert.equal(nextShield, null);
    const tapOutcome = controller.handleContentTap({
      x: 200,
      y: 200,
      now: timers.now() + 100,
      zone: "previous",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: recordZone,
      onWordLookup: () => { wordLookups += 1; },
    });
    assert.equal(tapOutcome, "word-lookup-immediate");
    assert.equal(wordLookups, 1);
  });

  it("shields a click whose overlay was already closed by outside-pointerdown (TXT ReaderContextMenu race)", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    const zoneCalls: TapZone[] = [];
    let dismissedOnPointerDownLatch = true;

    const outcome = controller.handleActiveShield({
      x: 300,
      y: 200,
      now: timers.now(),
      chromeOpen: false,
      transientOverlayOpen: true,
      onTapZone: (z) => zoneCalls.push(z),
      onDismissOverlay: () => {
        if (!dismissedOnPointerDownLatch) return false;
        dismissedOnPointerDownLatch = false;
        return true;
      },
    });

    assert.equal(outcome, "dismissed-overlay");
    assert.equal(dismissedOnPointerDownLatch, false);
    assert.equal(zoneCalls.length, 0);

    // Subsequent tap is not swallowed
    const secondOutcome = controller.handleActiveShield({
      x: 300,
      y: 200,
      now: timers.now() + 50,
      chromeOpen: false,
      transientOverlayOpen: true,
      onTapZone: (z) => zoneCalls.push(z),
      onDismissOverlay: () => dismissedOnPointerDownLatch,
    });
    assert.equal(secondOutcome, null);
  });

  it("prioritizes dismissing a higher-layer transient overlay before toggling open chrome", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    const zoneCalls: TapZone[] = [];
    let overlayDismissed = false;

    const outcome = controller.handleActiveShield({
      x: 420,
      y: 200,
      now: timers.now(),
      chromeOpen: true,
      transientOverlayOpen: true,
      onTapZone: (z) => zoneCalls.push(z),
      onDismissOverlay: () => {
        overlayDismissed = true;
        return true;
      },
    });

    assert.equal(outcome, "dismissed-overlay");
    assert.equal(overlayDismissed, true);
    assert.deepEqual(zoneCalls, [], "chrome must stay untouched while dismissing a higher-layer overlay");
  });
});

describe("3. Option 1A — Center double-tap menu (zero word-card flash) + single-tap lookup + whitespace absorb", () => {
  it("double-tapping words in the center zone summons the menu with ZERO word-card flash", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    const zoneCalls: TapZone[] = [];
    let wordLookups = 0;

    // Tap 1 on a word inside the center "menu" zone -> deferred, zero lookup yet
    const tap1 = controller.handleContentTap({
      x: 426,
      y: 196,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => { wordLookups += 1; },
    });
    assert.equal(tap1, "word-lookup-deferred");
    assert.equal(wordLookups, 0);
    assert.equal(zoneCalls.length, 0);
    assert.equal(controller.hasPendingCenterWordLookup(), true);

    // Advance 180ms (within 260ms window) and tap again within 28px (directly on a word)
    timers.advanceBy(180);
    const tap2 = controller.handleContentTap({
      x: 434,
      y: 204,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => { wordLookups += 1; },
    });
    assert.equal(tap2, "center-double-tap-menu");
    assert.deepEqual(zoneCalls, ["menu"]);
    assert.equal(controller.hasPendingCenterWordLookup(), false);

    // Advance well past the lookup delay -> pending timer was cancelled, ZERO word-card flash!
    timers.advanceBy(1_000);
    assert.equal(wordLookups, 0);
  });

  it("single-tapping a word in the center zone opens the word lookup card after the double-tap hold", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    const zoneCalls: TapZone[] = [];
    let wordLookups = 0;

    const outcome = controller.handleContentTap({
      x: 426,
      y: 196,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => { wordLookups += 1; },
    });
    assert.equal(outcome, "word-lookup-deferred");
    timers.advanceBy(CENTER_WORD_LOOKUP_DELAY_MS - 1);
    assert.equal(wordLookups, 0);

    timers.advanceBy(1);
    assert.equal(wordLookups, 1);
    assert.deepEqual(zoneCalls, []);
  });

  it("single-tapping whitespace in the center zone summons the menu at 0ms and absorbs a 2nd tap within 280ms & 28px", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    let chromeOpen = false;
    const toggleChrome = (zone: TapZone) => {
      if (zone === "menu") chromeOpen = !chromeOpen;
    };

    // Tap 1 on center whitespace -> immediately opens chrome (0ms delay)
    const tap1 = controller.handleContentTap({
      x: 426,
      y: 196,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: false,
      onTapZone: toggleChrome,
      onWordLookup: () => assert.fail("whitespace tap must not look up a word"),
    });
    assert.equal(tap1, "center-whitespace-menu");
    assert.equal(chromeOpen, true);

    // Tap 2 at the same spot 170ms later (user intended double-tap to open menu) -> ABSORBED, chrome stays open!
    timers.advanceBy(170);
    const tap2 = controller.handleActiveShield({
      x: 430,
      y: 200,
      now: timers.now(),
      chromeOpen,
      transientOverlayOpen: false,
      onTapZone: toggleChrome,
      onDismissOverlay: () => false,
    });
    assert.equal(tap2, "absorbed-whitespace-double-tap");
    assert.equal(chromeOpen, true, "second tap of whitespace double-tap must NOT immediately close the menu");

    // Tap 3 now dismisses the menu cleanly
    timers.advanceBy(120);
    const tap3 = controller.handleActiveShield({
      x: 430,
      y: 200,
      now: timers.now(),
      chromeOpen,
      transientOverlayOpen: false,
      onTapZone: toggleChrome,
      onDismissOverlay: () => false,
    });
    assert.equal(tap3, "dismissed-chrome");
    assert.equal(chromeOpen, false);
  });

  it("does not absorb a chrome-dismiss tap past 280ms or > 28px away after whitespace menu open", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    let chromeOpen = false;
    const toggleChrome = (zone: TapZone) => {
      if (zone === "menu") chromeOpen = !chromeOpen;
    };

    // Case A: > 280ms later -> dismisses chrome
    controller.handleContentTap({
      x: 426,
      y: 196,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: false,
      onTapZone: toggleChrome,
      onWordLookup: () => {},
    });
    assert.equal(chromeOpen, true);
    timers.advanceBy(CENTER_WHITESPACE_DOUBLE_TAP_ABSORB_MS + 10);
    assert.equal(
      controller.handleActiveShield({
        x: 426,
        y: 196,
        now: timers.now(),
        chromeOpen,
        transientOverlayOpen: false,
        onTapZone: toggleChrome,
        onDismissOverlay: () => false,
      }),
      "dismissed-chrome",
    );
    assert.equal(chromeOpen, false);

    // Case B: > 28px away within 280ms -> dismisses chrome
    controller.handleContentTap({
      x: 426,
      y: 196,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: false,
      onTapZone: toggleChrome,
      onWordLookup: () => {},
    });
    assert.equal(chromeOpen, true);
    timers.advanceBy(120);
    assert.equal(
      controller.handleActiveShield({
        x: 426 + CENTER_DOUBLE_TAP_MAX_DISTANCE_PX + 20,
        y: 196,
        now: timers.now(),
        chromeOpen,
        transientOverlayOpen: false,
        onTapZone: toggleChrome,
        onDismissOverlay: () => false,
      }),
      "dismissed-chrome",
    );
    assert.equal(chromeOpen, false);
  });

  it("looks up words in outer 18% strips and turns pages only on blank space, cancelling stale center lookups in both cases", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    const zoneCalls: TapZone[] = [];
    let centerLookups = 0;
    let edgeWordLookups = 0;

    // Case 1: Tap word in center, then immediately tap a word in the right edge strip ->
    // looks up the edge word immediately, does NOT turn page, and cancels the stale center lookup.
    controller.handleContentTap({
      x: 426,
      y: 196,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => { centerLookups += 1; },
    });
    timers.advanceBy(80);
    const edgeWordOutcome = controller.handleContentTap({
      x: 810,
      y: 196,
      now: timers.now(),
      zone: "next",
      edgeZone: "next",
      hasWordTarget: true,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => { edgeWordLookups += 1; },
    });

    assert.equal(edgeWordOutcome, "word-lookup-immediate");
    assert.equal(zoneCalls.length, 0);
    assert.equal(edgeWordLookups, 1);
    timers.advanceBy(500);
    assert.equal(centerLookups, 0, "tapping a word in the edge strip must cancel pending center word lookup");
    assert.equal(edgeWordLookups, 1);

    // Case 2: Tap word in center, then immediately tap blank space in the right edge strip ->
    // turns page immediately, fires zero word lookups, and cancels the stale center lookup.
    let blankWordLookups = 0;
    controller.handleContentTap({
      x: 426,
      y: 196,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => { centerLookups += 1; },
    });
    timers.advanceBy(80);
    const edgeBlankOutcome = controller.handleContentTap({
      x: 810,
      y: 196,
      now: timers.now(),
      zone: "next",
      edgeZone: "next",
      hasWordTarget: false,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => { blankWordLookups += 1; },
    });

    assert.equal(edgeBlankOutcome, "edge-turn");
    assert.deepEqual(zoneCalls, ["next"]);
    assert.equal(blankWordLookups, 0);
    timers.advanceBy(500);
    assert.equal(centerLookups, 0, "turning page on edge blank space must cancel pending center word lookup");
    assert.equal(blankWordLookups, 0);
  });

  it("handles mixed center double-tap (word then whitespace) and rejects taps > 28px apart", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    const zoneCalls: TapZone[] = [];
    const lookedUp: string[] = [];

    // Tap 1 on word, Tap 2 on nearby whitespace within 260ms -> cancels word, opens menu
    controller.handleContentTap({
      x: 420,
      y: 200,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => lookedUp.push("wordA"),
    });
    timers.advanceBy(CENTER_DOUBLE_TAP_WINDOW_MS - 20);
    const mixedTap2 = controller.handleContentTap({
      x: 432,
      y: 205,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: false,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => {},
    });
    assert.equal(mixedTap2, "center-double-tap-menu");
    assert.deepEqual(zoneCalls, ["menu"]);
    timers.advanceBy(500);
    assert.equal(lookedUp.length, 0);

    // Two taps > 28px apart on two different center words -> does NOT toggle menu; opens word B only
    controller.handleContentTap({
      x: 380,
      y: 200,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => lookedUp.push("wordB1"),
    });
    timers.advanceBy(100);
    const farTap = controller.handleContentTap({
      x: 450,
      y: 200,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => lookedUp.push("wordB2"),
    });
    assert.equal(farTap, "word-lookup-deferred");
    assert.deepEqual(zoneCalls, ["menu"]);
    timers.advanceBy(CENTER_WORD_LOOKUP_DELAY_MS + 10);
    assert.deepEqual(lookedUp, ["wordB2"]);
  });

  it("aborts a deferred center word lookup if canFireDeferredLookup() turns false before timer expires", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    let canFire = true;
    let wordLookups = 0;

    controller.handleContentTap({
      x: 420,
      y: 200,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: () => {},
      onWordLookup: () => { wordLookups += 1; },
      canFireDeferredLookup: () => canFire,
    });
    canFire = false;
    timers.advanceBy(CENTER_WORD_LOOKUP_DELAY_MS + 10);
    assert.equal(wordLookups, 0);
  });

  it("absorbs the trailing 2nd tap of a rapid double-tap over a dense word when dismissing open chrome (zero word lookup)", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    let chromeOpen = true;
    let wordLookups = 0;
    const toggleChrome = (zone: TapZone) => {
      if (zone === "menu") chromeOpen = !chromeOpen;
    };

    // Tap 1 at (232, 198) while chrome is open -> dismisses chrome & arms absorb window
    const tap1 = controller.handleActiveShield({
      x: 232,
      y: 198,
      now: timers.now(),
      chromeOpen,
      transientOverlayOpen: false,
      onTapZone: toggleChrome,
      onDismissOverlay: () => false,
    });
    assert.equal(tap1, "dismissed-chrome");
    assert.equal(chromeOpen, false);
    assert.equal(controller.hasPendingShieldAbsorb(), true);

    // Tap 2 on the same word 90ms later (within 280ms & 28px) -> absorbed inside handleActiveShield
    timers.advanceBy(90);
    const tap2 = controller.handleActiveShield({
      x: 234,
      y: 200,
      now: timers.now(),
      chromeOpen,
      transientOverlayOpen: false,
      onTapZone: toggleChrome,
      onDismissOverlay: () => false,
    });
    assert.equal(tap2, "absorbed-chrome-dismiss-double-tap");
    assert.equal(chromeOpen, false, "chrome must stay closed");
    assert.equal(controller.hasPendingShieldAbsorb(), false, "absorb window clears after consuming tap 2");

    // Even after waiting > 1s, zero word lookups fired
    timers.advanceBy(1_000);
    assert.equal(wordLookups, 0);

    // A fresh single-tap 350ms later on a word works normally (not swallowed)
    timers.advanceBy(350);
    const freshShield = controller.handleActiveShield({
      x: 232,
      y: 198,
      now: timers.now(),
      chromeOpen,
      transientOverlayOpen: false,
      onTapZone: toggleChrome,
      onDismissOverlay: () => false,
    });
    assert.equal(freshShield, null);
    const freshTap = controller.handleContentTap({
      x: 232,
      y: 198,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: toggleChrome,
      onWordLookup: () => { wordLookups += 1; },
    });
    assert.equal(freshTap, "word-lookup-deferred");
    timers.advanceBy(CENTER_WORD_LOOKUP_DELAY_MS);
    assert.equal(wordLookups, 1);
  });

  it("does not absorb a tap after chrome dismiss when past 280ms or > 28px away, and never traps a triple-tap", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    let chromeOpen = true;
    const toggleChrome = (zone: TapZone) => {
      if (zone === "menu") chromeOpen = !chromeOpen;
    };

    // Case A: > 280ms after chrome dismiss -> not absorbed
    assert.equal(
      controller.handleActiveShield({
        x: 200,
        y: 200,
        now: timers.now(),
        chromeOpen,
        transientOverlayOpen: false,
        onTapZone: toggleChrome,
        onDismissOverlay: () => false,
      }),
      "dismissed-chrome",
    );
    timers.advanceBy(CENTER_WHITESPACE_DOUBLE_TAP_ABSORB_MS + 70);
    assert.equal(
      controller.handleActiveShield({
        x: 200,
        y: 200,
        now: timers.now(),
        chromeOpen,
        transientOverlayOpen: false,
        onTapZone: toggleChrome,
        onDismissOverlay: () => false,
      }),
      null,
    );
    assert.equal(controller.hasPendingShieldAbsorb(), false);

    // Case B: > 28px away within 280ms -> not absorbed
    chromeOpen = true;
    assert.equal(
      controller.handleActiveShield({
        x: 200,
        y: 200,
        now: timers.now(),
        chromeOpen,
        transientOverlayOpen: false,
        onTapZone: toggleChrome,
        onDismissOverlay: () => false,
      }),
      "dismissed-chrome",
    );
    timers.advanceBy(90);
    assert.equal(
      controller.handleActiveShield({
        x: 200 + CENTER_DOUBLE_TAP_MAX_DISTANCE_PX + 20,
        y: 200,
        now: timers.now(),
        chromeOpen,
        transientOverlayOpen: false,
        onTapZone: toggleChrome,
        onDismissOverlay: () => false,
      }),
      null,
    );

    // Case C: rapid triple-tap at same spot -> tap 1 dismisses, tap 2 absorbs, tap 3 is not trapped
    chromeOpen = true;
    assert.equal(
      controller.handleActiveShield({
        x: 200,
        y: 200,
        now: timers.now(),
        chromeOpen,
        transientOverlayOpen: false,
        onTapZone: toggleChrome,
        onDismissOverlay: () => false,
      }),
      "dismissed-chrome",
    );
    timers.advanceBy(80);
    assert.equal(
      controller.handleActiveShield({
        x: 200,
        y: 200,
        now: timers.now(),
        chromeOpen,
        transientOverlayOpen: false,
        onTapZone: toggleChrome,
        onDismissOverlay: () => false,
      }),
      "absorbed-chrome-dismiss-double-tap",
    );
    timers.advanceBy(80);
    assert.equal(
      controller.handleActiveShield({
        x: 200,
        y: 200,
        now: timers.now(),
        chromeOpen,
        transientOverlayOpen: false,
        onTapZone: toggleChrome,
        onDismissOverlay: () => false,
      }),
      null,
    );
  });
});

describe("4. Wiring contracts across EPUB (useReaderInteractions), TXT (TextBookReader), and Reader.tsx", () => {
  it("wires mobile touch landscape detection, frameLayoutWidth, 1A gesture controller, and capture-phase overlay shield in EPUB", () => {
    const src = readRepo("src/pages/reader/useReaderInteractions.ts");
    assert.match(src, /isMobileTouchReaderNow\(/);
    assert.match(src, /frameLayoutWidth\(/);
    assert.match(src, /classifyEdgePageTurnZone\(/);
    assert.match(src, /createMobileTapGestureController\(/);
    assert.match(src, /transientOverlayOpenRef\?:/);
    assert.match(src, /onDismissOverlay\?\(\): boolean/);
    assert.match(src, /hasPendingShieldAbsorb\(\)/);
    assert.match(src, /handleActiveShield\(/);
    assert.match(src, /handleContentTap\(/);
    // Preserves PR #471 media double-tap lightbox ahead of menu toggling
    assert.match(src, /resolveLightboxMediaTarget\(/);
    assert.match(src, /openLightboxForMedia\(/);
  });

  it("wires identical mobile touch landscape detection, 1A gesture controller, and capture-phase overlay shield in TXT/Markdown", () => {
    const src = readRepo("src/components/TextBookReader.tsx");
    assert.match(src, /isMobileTouchReaderNow\(/);
    assert.match(src, /classifyEdgePageTurnZone\(/);
    assert.match(src, /createMobileTapGestureController\(/);
    assert.match(src, /transientOverlayOpenRef\?:/);
    assert.match(src, /onDismissOverlay\?:/);
    assert.match(src, /onClickCapture=\{handleTextClickCapture\}/);
    assert.match(src, /handleActiveShield\(/);
    assert.match(src, /handleContentTap\(/);
  });

  it("wires authoritative transientOverlayOpenRef, pointerdown latch, and dismissTransientOverlay into both readers in Reader.tsx", () => {
    const src = readRepo("src/pages/Reader.tsx");
    assert.match(src, /isMobileTouchReaderNow\(/);
    assert.match(src, /transientOverlayOpenRef/);
    assert.match(src, /dismissedOverlayOnPointerDownRef/);
    assert.match(src, /window\.addEventListener\("pointerdown", onPointerDownCapture, true\)/);
    assert.match(src, /const dismissTransientOverlay = useCallback/);
    assert.match(src, /onDismissOverlay: dismissTransientOverlay/);
    assert.match(src, /onDismissOverlay=\{dismissTransientOverlay\}/);
  });
});
