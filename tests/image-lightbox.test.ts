import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function loadImageLightboxModule() {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/components/ImageLightbox.tsx")],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    jsx: "automatic",
    plugins: [{
      name: "stub-runtime-only",
      setup(b) {
        b.onResolve(
          { filter: /^(?:@tauri-apps\/.*|react-i18next|.*\/icons(?:\.ts)?)$/ },
          (args) => ({ path: args.path, namespace: "stub" }),
        );
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            const noop = () => null;
            export default noop;
            export const Minus = noop;
            export const Moon = noop;
            export const Plus = noop;
            export const RotateCcw = noop;
            export const Sun = noop;
            export const X = noop;
          `,
          loader: "js",
        }));
      },
    }],
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return import(dataUrl) as Promise<{
    LIGHTBOX_MIN_SCALE: number;
    LIGHTBOX_MAX_SCALE: number;
    clampLightboxScale: (scale: number) => number;
    formatLightboxTransform: (transform: { scale: number; x: number; y: number }) => string;
    computeLightboxPinchTransform: (input: {
      startScale: number;
      startOffsetX: number;
      startOffsetY: number;
      startDistance: number;
      currentDistance: number;
      startMidX: number;
      startMidY: number;
      currentMidX: number;
      currentMidY: number;
      centerX: number;
      centerY: number;
    }) => { scale: number; x: number; y: number };
    settleLightboxTransform: (transform: { scale: number; x: number; y: number }) => {
      scale: number;
      x: number;
      y: number;
    };
  }>;
}

const lightbox = await loadImageLightboxModule();

test("formatLightboxTransform emits GPU translate3d + scale3d and clamps invalid inputs", () => {
  assert.equal(
    lightbox.formatLightboxTransform({ scale: 2.25, x: -48, y: 30 }),
    "translate3d(-48px, 30px, 0) scale3d(2.25, 2.25, 1)",
  );
  assert.equal(
    lightbox.formatLightboxTransform({ scale: 0.4, x: Number.NaN, y: Number.POSITIVE_INFINITY }),
    "translate3d(0px, 0px, 0) scale3d(1, 1, 1)",
  );
  assert.equal(
    lightbox.formatLightboxTransform({ scale: 9, x: 12, y: -6 }),
    `translate3d(12px, -6px, 0) scale3d(${lightbox.LIGHTBOX_MAX_SCALE}, ${lightbox.LIGHTBOX_MAX_SCALE}, 1)`,
  );
});

test("computeLightboxPinchTransform anchors zoom around pinch midpoint and respects [1, 5] bounds", () => {
  // Centered 2x pinch keeps offset at (0, 0).
  const centered = lightbox.computeLightboxPinchTransform({
    startScale: 1,
    startOffsetX: 0,
    startOffsetY: 0,
    startDistance: 100,
    currentDistance: 200,
    startMidX: 500,
    startMidY: 400,
    currentMidX: 500,
    currentMidY: 400,
    centerX: 500,
    centerY: 400,
  });
  assert.deepEqual(centered, { scale: 2, x: 0, y: 0 });

  // Off-center 2x pinch at (+100, -50) from center shifts offset by (-100, +50)
  // so that local image point stays pinned directly beneath the fingers.
  const offCenter = lightbox.computeLightboxPinchTransform({
    startScale: 1,
    startOffsetX: 0,
    startOffsetY: 0,
    startDistance: 100,
    currentDistance: 200,
    startMidX: 600,
    startMidY: 350,
    currentMidX: 600,
    currentMidY: 350,
    centerX: 500,
    centerY: 400,
  });
  assert.deepEqual(offCenter, { scale: 2, x: -100, y: 50 });

  // Simultaneous scale + midpoint drag translates smoothly.
  const panned = lightbox.computeLightboxPinchTransform({
    startScale: 2,
    startOffsetX: -40,
    startOffsetY: 20,
    startDistance: 100,
    currentDistance: 100,
    startMidX: 500,
    startMidY: 400,
    currentMidX: 530,
    currentMidY: 375,
    centerX: 500,
    centerY: 400,
  });
  assert.deepEqual(panned, { scale: 2, x: -10, y: -5 });

  // Pinching beyond 5x clamps at LIGHTBOX_MAX_SCALE.
  const clampedMax = lightbox.computeLightboxPinchTransform({
    startScale: 3,
    startOffsetX: 0,
    startOffsetY: 0,
    startDistance: 100,
    currentDistance: 300,
    startMidX: 500,
    startMidY: 400,
    currentMidX: 500,
    currentMidY: 400,
    centerX: 500,
    centerY: 400,
  });
  assert.equal(clampedMax.scale, lightbox.LIGHTBOX_MAX_SCALE);

  // Pinching back down near 1x snaps cleanly to scale=1, offset=(0, 0).
  const clampedMin = lightbox.computeLightboxPinchTransform({
    startScale: 2,
    startOffsetX: 85,
    startOffsetY: -60,
    startDistance: 200,
    currentDistance: 90,
    startMidX: 520,
    startMidY: 410,
    currentMidX: 525,
    currentMidY: 415,
    centerX: 500,
    centerY: 400,
  });
  assert.deepEqual(clampedMin, { scale: lightbox.LIGHTBOX_MIN_SCALE, x: 0, y: 0 });
});

test("settleLightboxTransform snaps near-1x back to origin and rounds committed values cleanly", () => {
  assert.deepEqual(
    lightbox.settleLightboxTransform({ scale: 1.008, x: 42, y: -19 }),
    { scale: 1, x: 0, y: 0 },
  );
  assert.deepEqual(
    lightbox.settleLightboxTransform({ scale: 2.34567, x: -18.456, y: 9.124 }),
    { scale: 2.346, x: -18.46, y: 9.12 },
  );
  assert.deepEqual(
    lightbox.settleLightboxTransform({ scale: 8, x: Number.NaN, y: 12 }),
    { scale: lightbox.LIGHTBOX_MAX_SCALE, x: 0, y: 12 },
  );
});

test("ImageLightbox previews pinch via direct GPU scale3d without per-frame setState and keeps desktop wheel zoom", () => {
  const src = readFileSync(path.join(REPO_ROOT, "src/components/ImageLightbox.tsx"), "utf8");

  // Pointer move must route through rAF-coalesced direct DOM preview, never React setState.
  const moveMatch = /const handlePointerMove = useCallback\(([\s\S]*?)\n  \}, \[schedulePreviewTransform\]\);/.exec(src);
  assert.ok(moveMatch, "handlePointerMove callback should exist");
  assert.doesNotMatch(moveMatch[1], /\bsetScale\(/, "handlePointerMove must not call setScale during gesture");
  assert.doesNotMatch(moveMatch[1], /\bsetOffset\(/, "handlePointerMove must not call setOffset during gesture");
  assert.match(moveMatch[1], /schedulePreviewTransform\(/);

  // Release commit clears willChange so WebKit re-rasterizes crisply and commits once.
  const commitMatch = /const commitLiveTransform = useCallback\(([\s\S]*?)\n  \}, \[cancelPreviewFrame\]\);/.exec(src);
  assert.ok(commitMatch, "commitLiveTransform callback should exist");
  assert.match(commitMatch[1], /img\.style\.willChange = ""/);
  assert.match(commitMatch[1], /setScale\(settled\.scale\)/);
  assert.match(commitMatch[1], /setOffset\(\{ x: settled\.x, y: settled\.y \}\)/);

  // Desktop trackpad ctrl+wheel zoom remains intact and gesturestart blocking is coarse-pointer only.
  assert.match(src, /const sensitivity = event\.ctrlKey \? 0\.01 : 0\.0022;/);
  assert.match(src, /window\.matchMedia\?\.\("\(pointer: coarse\)"\)\.matches !== true/);
});
