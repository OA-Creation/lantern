import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { isRectInViewport, pickCloseCoverTarget } from "../src/utils/book-transition.ts";
import { shouldSkipRouteTransition } from "../src/components/route-motion.ts";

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

interface PageTurnProfile {
  threshold: number;
  flickVelocity: number;
  durationMs: number;
  minDurationMs: number;
  maxDurationMs: number;
  easing: string;
  shadow: boolean;
  parallax: boolean;
}

const {
  PAGE_TURN_PROFILES,
  getPageTurnProfile,
  computeSettleDuration,
  computeCoverUnderlayClip,
  resolveSnapPage,
} = await import("../public/foliate-js/paginator.js") as {
  PAGE_TURN_PROFILES: Record<"cover" | "slide" | "light", PageTurnProfile>;
  getPageTurnProfile: (turnStyle?: string) => PageTurnProfile;
  computeSettleDuration: (input: {
    turnStyle?: string;
    remainFraction?: number;
    velocity?: number;
  }) => number;
  computeCoverUnderlayClip: (input: {
    curScroll: number;
    size: number;
    viewSize: number;
    dir: number;
  }) => string;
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
    turnStyle?: string;
  }) => number;
};

test("PAGE_TURN_PROFILES match the confirmed P2 cover / P1 slide / P3 light budgets", () => {
  assert.equal(PAGE_TURN_PROFILES.cover.durationMs, 280);
  assert.equal(PAGE_TURN_PROFILES.cover.threshold, 0.32);
  assert.equal(PAGE_TURN_PROFILES.cover.shadow, true);
  assert.equal(PAGE_TURN_PROFILES.cover.parallax, true);

  assert.equal(PAGE_TURN_PROFILES.slide.durationMs, 300);
  assert.equal(PAGE_TURN_PROFILES.slide.minDurationMs, 240);
  assert.equal(PAGE_TURN_PROFILES.slide.maxDurationMs, 340);
  assert.equal(PAGE_TURN_PROFILES.slide.threshold, 0.35);
  assert.equal(PAGE_TURN_PROFILES.slide.shadow, true);
  assert.equal(PAGE_TURN_PROFILES.slide.parallax, false);

  assert.equal(PAGE_TURN_PROFILES.light.durationMs, 180);
  assert.equal(PAGE_TURN_PROFILES.light.threshold, 0.22);
  assert.equal(PAGE_TURN_PROFILES.light.flickVelocity, 0.25);
  assert.equal(PAGE_TURN_PROFILES.light.shadow, false);
  assert.equal(PAGE_TURN_PROFILES.light.parallax, false);

  // Unknown style safely falls back to P2 cover.
  assert.deepEqual(getPageTurnProfile("unknown"), PAGE_TURN_PROFILES.cover);
});

test("computeSettleDuration keeps programmatic P1/P2/P3 turns single-segment and matches P1 drag velocity", () => {
  // Tap / keyboard turns (remainFraction = 1, velocity = 0): single continuous deceleration.
  assert.equal(computeSettleDuration({ turnStyle: "slide", remainFraction: 1, velocity: 0 }), 300);
  assert.equal(computeSettleDuration({ turnStyle: "cover", remainFraction: 1, velocity: 0 }), 280);
  assert.equal(computeSettleDuration({ turnStyle: "light", remainFraction: 1, velocity: 0 }), 180);

  // P1 drag release stays in [240, 340]ms and faster flick settles quicker than a slow drag.
  const slowSlide = computeSettleDuration({ turnStyle: "slide", remainFraction: 0.65, velocity: 0.1 });
  const fastSlide = computeSettleDuration({ turnStyle: "slide", remainFraction: 0.65, velocity: 1.2 });
  assert.ok(slowSlide >= 240 && slowSlide <= 340, `slowSlide=${slowSlide}`);
  assert.ok(fastSlide >= 240 && fastSlide <= 340, `fastSlide=${fastSlide}`);
  assert.ok(fastSlide < slowSlide, `expected fastSlide (${fastSlide}) < slowSlide (${slowSlide})`);

  // P2 cover and P3 light stay within their upper duration bounds.
  const midCover = computeSettleDuration({ turnStyle: "cover", remainFraction: 0.6, velocity: 0.4 });
  const midLight = computeSettleDuration({ turnStyle: "light", remainFraction: 0.6, velocity: 0.4 });
  assert.ok(midCover >= 160 && midCover <= 280, `midCover=${midCover}`);
  assert.ok(midLight >= 120 && midLight <= 180, `midLight=${midLight}`);
});

test("resolveSnapPage applies per-style thresholds (P3 22%, P2 32%, P1 35%) and clamps to ±1 page", () => {
  const size = 400;
  const base = { start: size * 2, end: size * 3, size, min: size, max: size * 5, startPage: 2 };

  // 25% drag (100px): P3 light turns, P2 cover and P1 slide snap back.
  assert.equal(resolveSnapPage({ ...base, dragOffset: 100, velocity: 0, turnStyle: "light" }), 3);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 100, velocity: 0, turnStyle: "cover" }), 2);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 100, velocity: 0, turnStyle: "slide" }), 2);

  // 33% drag (132px): P3 light and P2 cover turn, P1 slide snaps back.
  assert.equal(resolveSnapPage({ ...base, dragOffset: 132, velocity: 0, turnStyle: "light" }), 3);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 132, velocity: 0, turnStyle: "cover" }), 3);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 132, velocity: 0, turnStyle: "slide" }), 2);

  // 36% drag (144px): all three styles turn by exactly one page.
  assert.equal(resolveSnapPage({ ...base, dragOffset: 144, velocity: 0, turnStyle: "slide" }), 3);

  // Velocity flick thresholds: 0.28 px/ms triggers light, 0.4 px/ms triggers cover and slide.
  assert.equal(resolveSnapPage({ ...base, dragOffset: 30, velocity: 0.28, turnStyle: "light" }), 3);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 30, velocity: 0.28, turnStyle: "cover" }), 2);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 30, velocity: 0.4, turnStyle: "cover" }), 3);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 30, velocity: 0.4, turnStyle: "slide" }), 3);
});

test("paginator uses zero-Range cover mirror, deferred relocate, passive scroll, and zero View Transition on turns", () => {
  const paginator = readFileSync("public/foliate-js/paginator.js", "utf8");
  const transition = readFileSync("src/components/page-turn-transition.ts", "utf8");
  const readerTheme = readFileSync("src/pages/reader/reader-theme.ts", "utf8");

  // P2 cover mirror & deferred relocate
  assert.match(paginator, /id="cover-layer"/);
  assert.match(paginator, /id="cover-shadow"/);
  assert.match(paginator, /id="seam-shadow"/);
  assert.match(paginator, /#scheduleAfterScroll\(/);
  assert.match(paginator, /#flushPendingAfterScroll\(/);

  // Scrolled-mode bottleneck fixes: wrapper carries mask, touchstart is passive, #pullAtEdge avoids getBoundingClientRect
  assert.match(paginator, /id="container-wrap"/);
  assert.match(paginator, /addEventListener\('touchstart',\s*onTouchStart,\s*\{\s*passive:\s*true\s*\}\)/);
  const pullAtEdgeMatch = paginator.match(/\n    #pullAtEdge\(delta, source\) \{[\s\S]*?\n    \}/);
  assert.ok(pullAtEdgeMatch, "#pullAtEdge not found");
  assert.doesNotMatch(pullAtEdgeMatch[0], /getBoundingClientRect|this\.end/);

  // Zero document.startViewTransition calls during page turns
  assert.doesNotMatch(transition, /startViewTransition\(/);
  assert.match(readerTheme, /setAttribute\("turn-style",\s*settings\.pageTurnAnimation\)/);
});

test("pickCloseCoverTarget follows Q3 (fly back to exact origin, fallback when origin is off-screen)", () => {
  const bothVisible = [
    { id: "continue-card", source: "continue", visible: true },
    { id: "grid-card", source: "grid", visible: true },
  ];
  assert.equal(pickCloseCoverTarget(bothVisible, "continue")?.id, "continue-card");
  assert.equal(pickCloseCoverTarget(bothVisible, "grid")?.id, "grid-card");

  // Origin scrolled off-screen: return null (in-place shrink-fade) instead of flying to another card.
  const continueHidden = [
    { id: "continue-card", source: "continue", visible: false },
    { id: "grid-card", source: "grid", visible: true },
  ];
  assert.equal(pickCloseCoverTarget(continueHidden, "continue"), null);
  assert.equal(pickCloseCoverTarget(continueHidden, "grid")?.id, "grid-card");

  // Opened from list row
  const listVisible = [{ id: "list-row", source: "list", visible: true }];
  assert.equal(pickCloseCoverTarget(listVisible, "list")?.id, "list-row");

  // No recorded origin (e.g. command palette / BookDetails): pick first visible cover.
  assert.equal(pickCloseCoverTarget(continueHidden, null)?.id, "grid-card");
  assert.equal(pickCloseCoverTarget([{ id: "off", source: "grid", visible: false }], null), null);
});

test("isRectInViewport rejects zero-size and completely off-screen boxes", () => {
  assert.equal(isRectInViewport({ width: 100, height: 150, top: 80, bottom: 230, left: 20, right: 120 }, 393, 812), true);
  assert.equal(isRectInViewport({ width: 100, height: 150, top: -50, bottom: 100, left: 20, right: 120 }, 393, 812), true);
  assert.equal(isRectInViewport({ width: 100, height: 150, top: -200, bottom: -50, left: 20, right: 120 }, 393, 812), false);
  assert.equal(isRectInViewport({ width: 100, height: 150, top: 820, bottom: 970, left: 20, right: 120 }, 393, 812), false);
  assert.equal(isRectInViewport({ width: 0, height: 0, top: 100, bottom: 100, left: 100, right: 100 }, 393, 812), false);
});

test("O3 book-open and C1 book-close CSS & shell wiring match confirmed specs", () => {
  const css = readFileSync("src/index.css", "utf8");
  const tabBar = readFileSync("src/components/TabBar.tsx", "utf8");
  const home = readFileSync("src/pages/Home.tsx", "utf8");

  // O3 book-open: 280ms --motion-fast, cover lifts in place, reader arrives from scale(0.94)
  assert.match(css, /::view-transition-old\(book-cover-lift\)/);
  assert.match(css, /scale\(1\.05\)/);
  assert.match(css, /scale\(0\.94\)/);

  // C1 book-close: 340ms --book-close-duration, opaque dissolve (mix-blend-mode: normal), shelf 0.95/0.92 restore
  assert.match(css, /--book-close-duration:\s*340ms/);
  assert.match(css, /mix-blend-mode:\s*normal/);
  assert.match(css, /scale\(0\.95\)\s*;\s*filter:\s*brightness\(0\.92\)/);
  assert.match(css, /html\[data-route-motion="book-close-fallback"\]::view-transition-old\(book\)/);

  // TabBar moves with shelf during book open/close (no pop-in) and Home restores scroll synchronously
  assert.match(tabBar, /tab-bar-vt/);
  assert.doesNotMatch(tabBar, /viewTransitionName:\s*"tab-bar"/);
  assert.match(home, /useLayoutEffect/);
});

test("computeCoverUnderlayClip isolates only the target underlying page so page N+2 never bleeds", () => {
  // Forward turn from page 1 (curScroll=370) to page 2 ([740, 1110]) in a 20-page (7400px) chapter.
  assert.equal(
    computeCoverUnderlayClip({ curScroll: 370, size: 370, viewSize: 7400, dir: 1 }),
    "inset(0 6290px 0 740px)",
  );
  // Backward turn from page 2 (curScroll=740) to page 1 keeps page 2 ([740, 1110]) clipped underneath.
  assert.equal(
    computeCoverUnderlayClip({ curScroll: 740, size: 370, viewSize: 7400, dir: -1 }),
    "inset(0 6290px 0 740px)",
  );
  // Boundary clamping never produces negative insets.
  assert.equal(
    computeCoverUnderlayClip({ curScroll: 7030, size: 370, viewSize: 7400, dir: 1 }),
    "inset(0 0px 0 7400px)",
  );
  assert.equal(
    computeCoverUnderlayClip({ curScroll: 0, size: 0, viewSize: 7400, dir: 1 }),
    "",
  );
});

test("reduced motion cuts book-open/close and paginated turns immediately with zero animation", () => {
  assert.equal(shouldSkipRouteTransition("book-open", true), true);
  assert.equal(shouldSkipRouteTransition("book-close", true), true);
  assert.equal(shouldSkipRouteTransition("book-close-fallback", true), true);
  assert.equal(shouldSkipRouteTransition("book-open", false), false);
  assert.equal(shouldSkipRouteTransition("book-close", false), false);
  assert.equal(shouldSkipRouteTransition("push", true), false);
  assert.equal(shouldSkipRouteTransition("pop", true), false);

  const paginator = readFileSync("public/foliate-js/paginator.js", "utf8");
  const routeHistory = readFileSync("src/utils/route-history.ts", "utf8");
  assert.match(paginator, /prefers-reduced-motion:\s*reduce/);
  assert.match(routeHistory, /shouldSkipRouteTransition\(kind\)/);
});
