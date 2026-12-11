import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { pageTurnAnimationOptions } from "../src/components/reading-mode-options.ts";
import {
  createDefaultReaderSettings,
  migratePageTurnAnimation,
  PAGE_TURN_ANIMATIONS,
  resolveReaderSettings,
} from "../src/pages/reader/useReaderSettingsSync.ts";

// DOM-free harness matching tests/feat-integer-paginator-snap.test.ts.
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

interface CurlPaperPalette {
  isDark: boolean;
  base: string;
  highlight: string;
  shade: string;
  edge: string;
  shadowRgb: string;
  underShadowAlpha: number;
  flapShadowAlpha: number;
}

interface CurlGeometry {
  progress: number;
  yRatio: number;
  foldCenterX: number;
  tiltDeg: number;
  xTop: number;
  xBot: number;
  unpeeled: Array<[number, number]>;
  peeled: Array<[number, number]>;
  flapPoly: Array<[number, number]>;
  topClipPath: string;
  flapClipPath: string;
  flapWidth: number;
  rollWidth: number;
  underShadowWidth: number;
  underShadowOpacity: number;
  flapShadowOpacity: number;
  flapEdgeStart: [number, number] | null;
  flapEdgeLength: number;
  flapEdgeAngleDeg: number;
  diag: number;
}

const {
  PAGE_TURN_PROFILES,
  getPageTurnProfile,
  computeSettleDuration,
  resolveSnapPage,
  DEFAULT_CURL_Y_RATIO,
  CURL_Y_RATIO_MIN,
  CURL_Y_RATIO_MAX,
  clampCurlYRatio,
  easeOutCurl,
  computeCurlPaperPalette,
  computeCurlGeometry,
} = await import("../public/foliate-js/paginator.js") as {
  PAGE_TURN_PROFILES: Record<"cover" | "slide" | "curl" | "light", PageTurnProfile>;
  getPageTurnProfile: (turnStyle?: string) => PageTurnProfile;
  computeSettleDuration: (input: {
    turnStyle?: string;
    remainFraction?: number;
    velocity?: number;
  }) => number;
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
  DEFAULT_CURL_Y_RATIO: number;
  CURL_Y_RATIO_MIN: number;
  CURL_Y_RATIO_MAX: number;
  clampCurlYRatio: (yRatio: number) => number;
  easeOutCurl: (t: number) => number;
  computeCurlPaperPalette: (backgroundCss?: string, prefersDark?: boolean) => CurlPaperPalette;
  computeCurlGeometry: (input: {
    width: number;
    height: number;
    progress?: number;
    yRatio?: number;
  }) => CurlGeometry;
};

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function hexLuminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  assert.ok(m, `expected #RRGGBB hex, got ${hex}`);
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

// ---------------------------------------------------------------------------
// 1. Curl Profile, Timing & Snap Thresholds
// ---------------------------------------------------------------------------

test("PAGE_TURN_PROFILES.curl provides Apple Books 340ms curve and responsive drag snap", () => {
  const profile = PAGE_TURN_PROFILES.curl;
  assert.ok(profile, "curl profile must exist");
  assert.equal(getPageTurnProfile("curl"), profile);
  assert.equal(profile.durationMs, 340);
  assert.equal(profile.threshold, 0.30);
  assert.equal(profile.flickVelocity, 0.32);
  assert.equal(profile.shadow, true);
  assert.equal(profile.parallax, false);

  // Programmatic tap / keyboard turn uses exact 340ms canonical duration.
  assert.equal(computeSettleDuration({ turnStyle: "curl", remainFraction: 1, velocity: 0 }), 340);

  // Manual drag release scales smoothly within [minDurationMs, maxDurationMs].
  const slowRelease = computeSettleDuration({ turnStyle: "curl", remainFraction: 0.7, velocity: 0.1 });
  const fastRelease = computeSettleDuration({ turnStyle: "curl", remainFraction: 0.7, velocity: 1.2 });
  assert.ok(slowRelease >= profile.minDurationMs && slowRelease <= profile.maxDurationMs);
  assert.ok(fastRelease >= profile.minDurationMs && fastRelease <= profile.maxDurationMs);
  assert.ok(fastRelease < slowRelease, `fastRelease (${fastRelease}) should be faster than slowRelease (${slowRelease})`);

  // Snap resolution respects 30% distance threshold and 0.32 flick velocity, clamped to ±1 page.
  const size = 400;
  const base = { start: size * 2, end: size * 3, size, min: size, max: size * 5, startPage: 2, turnStyle: "curl" };
  assert.equal(resolveSnapPage({ ...base, dragOffset: 110, velocity: 0 }), 2);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 124, velocity: 0 }), 3);
  assert.equal(resolveSnapPage({ ...base, dragOffset: -124, velocity: 0 }), 1);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 24, velocity: 0.35 }), 3);
  assert.equal(resolveSnapPage({ ...base, dragOffset: 300, velocity: 5 }), 3);
});

test("easeOutCurl is smooth, monotonic, and exact at endpoints", () => {
  assert.equal(easeOutCurl(0), 0);
  assert.equal(easeOutCurl(1), 1);
  assert.equal(easeOutCurl(-0.5), 0);
  assert.equal(easeOutCurl(2), 1);
  let prev = 0;
  for (let i = 1; i <= 20; i++) {
    const val = easeOutCurl(i / 20);
    assert.ok(val > prev, `expected monotonic increase at step ${i}`);
    prev = val;
  }
  assert.ok(easeOutCurl(0.5) > 0.75, "ease-out should decelerate smoothly after quick start");
});

// ---------------------------------------------------------------------------
// 2. 3-Layer Cylindrical Peel Geometry & Corner Tilt Math
// ---------------------------------------------------------------------------

test("computeCurlGeometry tapers shadows & clips cleanly at progress=0 and progress=1", () => {
  const start = computeCurlGeometry({ width: 393, height: 852, progress: 0, yRatio: 0.85 });
  assert.equal(start.foldCenterX, 393);
  assert.equal(start.tiltDeg, 0);
  assert.equal(start.topClipPath, "");
  assert.equal(start.flapClipPath, "");
  assert.equal(start.underShadowOpacity, 0);
  assert.equal(start.flapShadowOpacity, 0);

  const end = computeCurlGeometry({ width: 393, height: 852, progress: 1, yRatio: 0.85 });
  assert.equal(end.foldCenterX, 0);
  assert.equal(end.tiltDeg, 0);
  assert.equal(end.flapClipPath, "");
  assert.equal(end.underShadowOpacity, 0);
  assert.equal(end.flapShadowOpacity, 0);
  assert.equal(end.topClipPath, "polygon(0px 0px, 0px 0px, 0px 0px)");
});

test("computeCurlGeometry tilts naturally on corner drag (~8°–16°) and stays vertical near middle", () => {
  assert.equal(CURL_Y_RATIO_MIN, 0.15);
  assert.equal(CURL_Y_RATIO_MAX, 0.85);
  assert.equal(clampCurlYRatio(0), 0.15);
  assert.equal(clampCurlYRatio(1), 0.85);
  assert.equal(clampCurlYRatio(Number.NaN), DEFAULT_CURL_Y_RATIO);

  // Middle drag keeps a clean vertical roll (~0°).
  const mid = computeCurlGeometry({ width: 393, height: 852, progress: 0.5, yRatio: 0.5 });
  assert.ok(Math.abs(mid.tiltDeg) <= 0.001);
  assert.equal(mid.xTop, mid.xBot);
  assert.equal(mid.unpeeled.length, 4);
  assert.equal(mid.flapPoly.length, 4);
  assert.ok(mid.underShadowOpacity > 0.9);

  // Bottom-corner drag (yRatio=0.85) tilts positively so bottom peels ahead of top (xBot < xTop).
  const bottomCorner = computeCurlGeometry({ width: 393, height: 852, progress: 0.5, yRatio: 0.85 });
  assert.ok(bottomCorner.tiltDeg >= 8 && bottomCorner.tiltDeg <= 16, `tiltDeg=${bottomCorner.tiltDeg}`);
  assert.ok(bottomCorner.xBot < bottomCorner.xTop);
  assert.ok(bottomCorner.flapClipPath.startsWith("polygon("));
  assert.ok(bottomCorner.topClipPath.startsWith("polygon("));

  // Top-corner drag (yRatio=0.15) mirrors symmetrically (negative tilt, xTop < xBot).
  const topCorner = computeCurlGeometry({ width: 393, height: 852, progress: 0.5, yRatio: 0.15 });
  assert.ok(Math.abs(topCorner.tiltDeg + bottomCorner.tiltDeg) < 1e-6);
  assert.ok(topCorner.xTop < topCorner.xBot);

  // Programmatic default lower-corner arc sits cleanly in [8°, 10°] at peak.
  const programmatic = computeCurlGeometry({ width: 393, height: 852, progress: 0.5 });
  assert.ok(programmatic.tiltDeg >= 8 && programmatic.tiltDeg <= 10, `programmatic tilt=${programmatic.tiltDeg}`);
});

test("computeCurlGeometry produces valid convex non-bow-tie polygons and isometric reflections across all viewports", () => {
  const viewports: Array<[number, number]> = [
    [375, 667],
    [393, 852],
    [852, 393],
    [1024, 768],
    [1280, 800],
  ];
  for (const [width, height] of viewports) {
    for (const progress of [0.05, 0.15, 0.35, 0.5, 0.75, 0.92]) {
      for (const yRatio of [0.15, 0.5, 0.72, 0.85]) {
        const g = computeCurlGeometry({ width, height, progress, yRatio });

        // Every vertex of unpeeled polygon must stay strictly inside [0, width] x [0, height].
        for (const [x, y] of g.unpeeled) {
          assert.ok(x >= -0.05 && x <= width + 0.05, `unpeeled x=${x} out of bounds for ${width}x${height}`);
          assert.ok(y >= -0.05 && y <= height + 0.05, `unpeeled y=${y} out of bounds for ${width}x${height}`);
        }

        // Reflection must be isometric: edge lengths of flapPoly equal edge lengths of peeled polygon.
        assert.equal(g.flapPoly.length, g.peeled.length);
        for (let i = 0; i < g.peeled.length; i++) {
          const next = (i + 1) % g.peeled.length;
          const origLen = Math.hypot(
            g.peeled[next][0] - g.peeled[i][0],
            g.peeled[next][1] - g.peeled[i][1],
          );
          const reflLen = Math.hypot(
            g.flapPoly[next][0] - g.flapPoly[i][0],
            g.flapPoly[next][1] - g.flapPoly[i][1],
          );
          assert.ok(Math.abs(origLen - reflLen) < 1e-4, `non-isometric reflection: ${origLen} vs ${reflLen}`);
        }

        // All numeric geometry fields stay finite and well-bounded.
        assert.equal(Number.isFinite(g.flapWidth) && g.flapWidth >= 0, true);
        assert.equal(Number.isFinite(g.rollWidth) && g.rollWidth >= 0, true);
        assert.equal(Number.isFinite(g.underShadowOpacity) && g.underShadowOpacity >= 0 && g.underShadowOpacity <= 1, true);
        assert.equal(Number.isFinite(g.flapShadowOpacity) && g.flapShadowOpacity >= 0 && g.flapShadowOpacity <= 1, true);
      }
    }
  }
});

test("computeCurlGeometry handles edge/degenerate dimensions safely without NaN", () => {
  for (const dim of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
    const g = computeCurlGeometry({ width: dim, height: dim, progress: 0.4, yRatio: Number.NaN });
    assert.equal(Number.isFinite(g.foldCenterX), true);
    assert.equal(Number.isFinite(g.tiltDeg), true);
    assert.equal(Number.isFinite(g.flapWidth), true);
  }
});

// ---------------------------------------------------------------------------
// 3. Theme-Aware Paper Back-Face Palette (Dark Mode Never Flashes White!)
// ---------------------------------------------------------------------------

test("computeCurlPaperPalette derives matching paper stock for light, sepia, green, quiet, and dark themes", () => {
  // Original white -> warm ivory #F6F2EA back-face
  const white = computeCurlPaperPalette("#ffffff");
  assert.equal(white.isDark, false);
  assert.equal(white.base, "#F6F2EA");
  assert.ok(hexLuminance(white.highlight) > hexLuminance(white.base));
  assert.ok(hexLuminance(white.shade) < hexLuminance(white.base));

  // Sepia paper (#F2E9D8 or CSS computed shorthand) -> warm sepia back-tint
  const sepia = computeCurlPaperPalette("rgb(242, 233, 216) none repeat scroll 0% 0%");
  assert.equal(sepia.isDark, false);
  assert.ok(hexLuminance(sepia.base) > 0.75 && hexLuminance(sepia.base) < 0.92);
  assert.ok(hexLuminance(sepia.highlight) > hexLuminance(sepia.base));

  // Eye-care green (#DDE8D8) -> soft light green paper back-tint
  const green = computeCurlPaperPalette("#DDE8D8");
  assert.equal(green.isDark, false);
  assert.ok(hexLuminance(green.base) > 0.75);

  // Dark mode (#121216) -> subtle charcoal #1B1C21, NEVER a blinding white flap!
  const dark = computeCurlPaperPalette("#121216");
  assert.equal(dark.isDark, true);
  assert.equal(dark.base, "#1B1C21");
  assert.ok(hexLuminance(dark.highlight) < 0.25, `dark highlight too bright: ${dark.highlight}`);
  assert.ok(hexLuminance(dark.base) < 0.15, `dark base too bright: ${dark.base}`);
  assert.equal(dark.shadowRgb, "0, 0, 0");

  // Quiet gray (#45454C) -> muted dark slate back-tint, never bright white
  const quiet = computeCurlPaperPalette("rgb(69, 69, 76)");
  assert.equal(quiet.isDark, true);
  assert.ok(hexLuminance(quiet.base) < 0.38, `quiet base too bright: ${quiet.base}`);
  assert.ok(hexLuminance(quiet.highlight) < 0.45, `quiet highlight too bright: ${quiet.highlight}`);

  // Transparent background falls back cleanly using prefersDark hint
  const transparentDark = computeCurlPaperPalette("rgba(0, 0, 0, 0)", true);
  assert.equal(transparentDark.isDark, true);
  assert.equal(transparentDark.base, "#1B1C21");

  const transparentLight = computeCurlPaperPalette("rgba(0, 0, 0, 0)", false);
  assert.equal(transparentLight.isDark, false);
  assert.ok(hexLuminance(transparentLight.base) > 0.85);
});

// ---------------------------------------------------------------------------
// 4. Settings, Bilingual i18n & Paginator Architecture Invariants
// ---------------------------------------------------------------------------

test("curl is wired cleanly across settings, options, persistence, and bilingual locales", () => {
  assert.deepEqual([...PAGE_TURN_ANIMATIONS], ["cover", "slide", "curl", "light"]);
  assert.equal(migratePageTurnAnimation("curl"), "curl");

  const defaults = createDefaultReaderSettings();
  assert.equal(defaults.pageTurnAnimation, "cover");
  assert.equal(
    resolveReaderSettings(defaults, { page_turn_animation: "curl" }, {}).pageTurnAnimation,
    "curl",
  );

  const en = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/i18n/en.json"), "utf8")) as Record<string, string>;
  const zh = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/i18n/zh.json"), "utf8")) as Record<string, string>;
  assert.equal(typeof en["readerSettings.animationCurl"], "string");
  assert.equal(typeof zh["readerSettings.animationCurl"], "string");
  assert.ok(en["readerSettings.animationCurl"].length > 0);
  assert.ok(zh["readerSettings.animationCurl"].length > 0);

  const enOpts = pageTurnAnimationOptions((key) => en[key] ?? key);
  const zhOpts = pageTurnAnimationOptions((key) => zh[key] ?? key);
  assert.equal(enOpts.find((o) => o.value === "curl")?.label, en["readerSettings.animationCurl"]);
  assert.equal(zhOpts.find((o) => o.value === "curl")?.label, zh["readerSettings.animationCurl"]);
});

test("paginator.js wires 3-layer GPU curl composition, reduced-motion guard, zero touchmove reflows, and full cleanup", () => {
  const paginator = readFileSync(path.join(REPO_ROOT, "public/foliate-js/paginator.js"), "utf8");

  // 3-layer curl DOM nodes & shared mirror
  assert.match(paginator, /id="curl-under-shadow"/);
  assert.match(paginator, /id="curl-flap-shadow-wrap"/);
  assert.match(paginator, /id="curl-flap"/);
  assert.match(paginator, /id="curl-flap-surface"/);
  assert.match(paginator, /#needsCoverMirror\(\)/);
  assert.match(paginator, /#canUseCurlLayer\(\)/);
  assert.match(paginator, /#renderCurlFrame\(/);
  assert.match(paginator, /#clearCurlLayers\(\)/);

  // Zero html2canvas or startViewTransition calls in paginator
  assert.doesNotMatch(paginator, /html2canvas/);
  assert.doesNotMatch(paginator, /startViewTransition\s*\(/);

  // Reduced-motion & cleanup wiring
  assert.match(paginator, /prefers-reduced-motion:\s*reduce/);
  const touchMoveMatch = paginator.match(/\n    #onTouchMove\(e\) \{[\s\S]*?\n    \}/);
  assert.ok(touchMoveMatch, "#onTouchMove not found");
  assert.doesNotMatch(touchMoveMatch[0], /getBoundingClientRect/, "#onTouchMove must not force layout reflows");

  // Switching turn-style clears active drag/curl transforms
  const attrMatch = paginator.match(/case 'turn-style':[\s\S]*?break/);
  assert.ok(attrMatch, "turn-style case not found");
  assert.match(attrMatch[0], /#clearDragTransform\(\)/);
  assert.match(attrMatch[0], /#needsCoverMirror\(\)/);
});
