import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  animateCompositor,
  cancelCompositorAnimation,
  COMPOSITOR_CURVES,
  COMPOSITOR_TIMING,
  dialogEnterKeyframes,
  dialogExitKeyframes,
  motionDuration,
  motionEasing,
  popoverEnterKeyframes,
  popoverExitKeyframes,
  scrimEnterKeyframes,
  scrimExitKeyframes,
  slidingIndicatorFlipFrames,
  toastEnterKeyframes,
  toastExitKeyframes,
} from "../src/components/motion.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

const COMPOSITOR_ONLY_KEYS = new Set(["opacity", "transform"]);

function assertCompositorOnlyKeyframes(frames: Keyframe[], label: string) {
  assert.ok(frames.length >= 2, `${label}: expected at least 2 keyframes`);
  for (const frame of frames) {
    const keys = Object.keys(frame);
    assert.ok(keys.length > 0, `${label}: keyframe must not be empty`);
    for (const key of keys) {
      assert.ok(
        COMPOSITOR_ONLY_KEYS.has(key),
        `${label}: forbidden non-compositor property "${key}" in keyframe`,
      );
    }
  }
}

test("motion.ts preserves existing CSS token fallbacks while exposing Apple-native compositor curves and timings", () => {
  assert.equal(motionDuration("instant"), 100);
  assert.equal(motionDuration("exit"), 150);
  assert.equal(motionDuration("fast"), 280);
  assert.equal(motionDuration("base"), 360);
  assert.equal(motionDuration("travel"), 440);
  assert.equal(motionEasing("spring-smooth"), "cubic-bezier(0.16, 1, 0.3, 1)");

  assert.equal(COMPOSITOR_CURVES.enter, "cubic-bezier(0.22, 1, 0.36, 1)");
  assert.equal(COMPOSITOR_CURVES.exit, "cubic-bezier(0.32, 0, 0.67, 0)");
  assert.equal(COMPOSITOR_CURVES.linear, "linear");

  for (const enterKey of ["dialogEnterMs", "scrimEnterMs", "popoverEnterMs", "toastEnterMs", "sheetEnterMs"] as const) {
    const ms = COMPOSITOR_TIMING[enterKey];
    assert.ok(ms >= 180 && ms <= 210, `${enterKey}=${ms} must stay in crisp 180–210ms window`);
  }
  for (const exitKey of ["dialogExitMs", "scrimExitMs", "popoverExitMs", "toastExitMs", "sheetExitMs"] as const) {
    const ms = COMPOSITOR_TIMING[exitKey];
    assert.ok(ms >= 125 && ms <= 145, `${exitKey}=${ms} must stay in decisive 125–145ms window`);
  }
  assert.ok(COMPOSITOR_TIMING.dialogExitMs < COMPOSITOR_TIMING.dialogEnterMs);
  assert.ok(COMPOSITOR_TIMING.scrimExitMs < COMPOSITOR_TIMING.scrimEnterMs);
  assert.ok(COMPOSITOR_TIMING.popoverExitMs < COMPOSITOR_TIMING.popoverEnterMs);
  assert.ok(COMPOSITOR_TIMING.toastExitMs < COMPOSITOR_TIMING.toastEnterMs);
  assert.ok(COMPOSITOR_TIMING.sheetExitMs < COMPOSITOR_TIMING.sheetEnterMs);
});

test("overlay, dialog, scrim, popover, and toast keyframes animate GPU compositor properties only", () => {
  assertCompositorOnlyKeyframes(dialogEnterKeyframes(false), "dialogEnter");
  assertCompositorOnlyKeyframes(dialogExitKeyframes(), "dialogExit");
  assertCompositorOnlyKeyframes(scrimEnterKeyframes(), "scrimEnter");
  assertCompositorOnlyKeyframes(scrimExitKeyframes(), "scrimExit");
  assertCompositorOnlyKeyframes(popoverEnterKeyframes(false), "popoverEnter");
  assertCompositorOnlyKeyframes(popoverExitKeyframes(), "popoverExit");
  assertCompositorOnlyKeyframes(toastEnterKeyframes("up", false), "toastEnter(up)");
  assertCompositorOnlyKeyframes(toastEnterKeyframes("down", false), "toastEnter(down)");
  assertCompositorOnlyKeyframes(toastExitKeyframes("up"), "toastExit(up)");
  assertCompositorOnlyKeyframes(toastExitKeyframes("down"), "toastExit(down)");

  const dialogIn = dialogEnterKeyframes(false);
  assert.equal(dialogIn[0].transform, "translate3d(0, 4px, 0) scale(0.975)");
  assert.equal(dialogIn[1].transform, "translate3d(0, 0, 0) scale(1)");

  // Scrim animates opacity only — never backdrop-filter or filter.
  for (const frame of [...scrimEnterKeyframes(), ...scrimExitKeyframes()]) {
    assert.deepEqual(Object.keys(frame), ["opacity"]);
  }

  // Reduced-motion entrances strip transform completely and keep opacity-only fade.
  for (const frames of [
    dialogEnterKeyframes(true),
    popoverEnterKeyframes(true),
    toastEnterKeyframes("up", true),
    toastEnterKeyframes("down", true),
  ]) {
    assertCompositorOnlyKeyframes(frames, "reducedMotionEnter");
    for (const frame of frames) {
      assert.deepEqual(Object.keys(frame), ["opacity"]);
    }
  }
});

test("slidingIndicatorFlipFrames uses pure GPU translate3d / scale3d without layout transitions", () => {
  const equalSize = slidingIndicatorFlipFrames(
    { left: 8, top: 64, width: 60, height: 48 },
    { left: 8, top: 116, width: 60, height: 48 },
  );
  assert.ok(equalSize);
  assertCompositorOnlyKeyframes(equalSize, "slidingIndicator(equalSize)");
  assert.equal(equalSize[0].transform, "translate3d(8px, 64px, 0)");
  assert.equal(equalSize[1].transform, "translate3d(8px, 116px, 0)");

  const variedSize = slidingIndicatorFlipFrames(
    { left: 4, top: 4, width: 60, height: 28 },
    { left: 68, top: 4, width: 120, height: 28 },
  );
  assert.ok(variedSize);
  assertCompositorOnlyKeyframes(variedSize, "slidingIndicator(variedSize)");
  assert.equal(variedSize[0].transform, "translate3d(4px, 4px, 0) scale3d(0.5, 1, 1)");
  assert.equal(variedSize[1].transform, "translate3d(68px, 4px, 0) scale3d(1, 1, 1)");

  // Degenerate or no-op geometry returns null so no wasted animation is scheduled.
  assert.equal(
    slidingIndicatorFlipFrames({ left: 0, top: 0, width: 0, height: 48 }, { left: 10, top: 0, width: 60, height: 48 }),
    null,
  );
  assert.equal(
    slidingIndicatorFlipFrames({ left: 8, top: 64, width: 60, height: 48 }, { left: 8.2, top: 64.1, width: 60, height: 48 }),
    null,
  );
});

test("animateCompositor cancels prior runs, sets backface-visibility during motion, and cleans up after backwards fill", async () => {
  interface FakeAnim {
    finished: Promise<void>;
    cancelled: boolean;
    cancel: () => void;
    resolve: () => void;
    options: KeyframeAnimationOptions;
  }

  const runs: FakeAnim[] = [];
  const el = {
    style: { backfaceVisibility: "" },
    animate(_frames: Keyframe[], options: KeyframeAnimationOptions) {
      let resolve!: () => void;
      let reject!: (err?: unknown) => void;
      const finished = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      const anim: FakeAnim = {
        finished,
        cancelled: false,
        options,
        resolve,
        cancel() {
          anim.cancelled = true;
          reject(new Error("cancelled"));
        },
      };
      runs.push(anim);
      return anim;
    },
  } as unknown as HTMLElement;

  const first = animateCompositor(el, dialogEnterKeyframes(false), {
    durationMs: COMPOSITOR_TIMING.dialogEnterMs,
    easing: COMPOSITOR_CURVES.enter,
    fill: "backwards",
  });
  assert.ok(first);
  assert.equal(el.style.backfaceVisibility, "hidden");
  assert.equal(runs[0].options.fill, "backwards");

  // Rapidly closing mid-entrance cancels the first animation before starting the exit.
  const second = animateCompositor(el, dialogExitKeyframes(), {
    durationMs: COMPOSITOR_TIMING.dialogExitMs,
    easing: COMPOSITOR_CURVES.exit,
    fill: "forwards",
  });
  assert.ok(second);
  assert.equal(runs[0].cancelled, true);
  assert.equal(el.style.backfaceVisibility, "hidden");
  assert.equal(runs[1].options.fill, "forwards");

  // Reopening mid-exit cancels the exit and restores backfaceVisibility once settled.
  const third = animateCompositor(el, dialogEnterKeyframes(false), {
    durationMs: COMPOSITOR_TIMING.dialogEnterMs,
    easing: COMPOSITOR_CURVES.enter,
    fill: "backwards",
  });
  assert.ok(third);
  assert.equal(runs[1].cancelled, true);
  runs[2].resolve();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(el.style.backfaceVisibility, "");

  // Explicit cancel restores state safely and null elements are no-ops.
  animateCompositor(el, dialogExitKeyframes(), {
    durationMs: COMPOSITOR_TIMING.dialogExitMs,
    easing: COMPOSITOR_CURVES.exit,
    fill: "forwards",
  });
  cancelCompositorAnimation(el);
  assert.equal(runs[3].cancelled, true);
  assert.equal(el.style.backfaceVisibility, "");
  assert.equal(animateCompositor(null, dialogEnterKeyframes(false), { durationMs: 195, easing: COMPOSITOR_CURVES.enter }), null);
});

test("zero transition-all or layout-thrashing transition rules remain across desktop and shared UI primitives", () => {
  const files = [
    "src/components/motion.ts",
    "src/components/presence.tsx",
    "src/components/ui/Dialog.tsx",
    "src/components/ui/BottomSheet.tsx",
    "src/components/ui/OptionMenu.tsx",
    "src/components/ui/Toast.tsx",
    "src/components/ui/SlidingIndicator.tsx",
    "src/components/ui/Select.tsx",
    "src/components/ui/ComboField.tsx",
    "src/components/ui/Toggle.tsx",
    "src/components/ui/Disclosure.tsx",
    "src/components/NavRail.tsx",
    "src/components/LargeTitleBar.tsx",
  ];
  for (const file of files) {
    const src = read(file);
    assert.doesNotMatch(src, /\btransition-all\b/, `${file} must not use transition-all`);
    assert.doesNotMatch(src, /transition\s*:\s*all\b/, `${file} must not use CSS transition: all`);
  }
});

test("Presence, Dialog, OptionMenu, Toast, and BottomSheet enforce compositor-only motion and non-blocking exits", () => {
  const presence = read("src/components/presence.tsx");
  assert.match(presence, /pointerEvents:\s*closing \? "none" : undefined/);
  assert.match(presence, /fill:\s*"backwards"/);
  assert.match(presence, /fill:\s*"forwards"/);
  assert.doesNotMatch(presence, /fill:\s*"both"/);

  const dialog = read("src/components/ui/Dialog.tsx");
  assert.match(dialog, /usePresenceMotion\(scrimRef, SCRIM_MOTION\)/);
  assert.match(dialog, /usePresenceMotion\(panelRef, DIALOG_MOTION\)/);
  assert.doesNotMatch(dialog, /\bmotion-dialog\b|\bmotion-scrim\b/);
  assert.match(dialog, /closing \? "pointer-events-none" : ""/);
  assert.match(dialog, /if \(closing\) return;/);

  // OptionMenu keeps static `.surface-menu` backdrop blur without `.motion-pop`'s blur-radius animation.
  const optionMenu = read("src/components/ui/OptionMenu.tsx");
  assert.match(optionMenu, /usePresenceMotion\(menuRef, POPOVER_MOTION, Boolean\(menuStyle\)\)/);
  assert.doesNotMatch(optionMenu, /\bmotion-pop\b/);
  assert.match(optionMenu, /surface-menu/);
  assert.match(optionMenu, /closing \? "pointer-events-none" : ""/);

  const toast = read("src/components/ui/Toast.tsx");
  assert.match(toast, /usePresenceMotion\(surfaceRef, stack \? TOAST_UP_MOTION : TOAST_DOWN_MOTION\)/);
  assert.doesNotMatch(toast, /\bmotion-toast-in\b|\bmotion-drop-in\b/);
  assert.match(toast, /pointer-events-none/);

  // BottomSheet: cancels both rAF handles, respects reduced motion, exits in 140ms with inert + pointer-events-none.
  const sheet = read("src/components/ui/BottomSheet.tsx");
  assert.match(sheet, /cancelAnimationFrame\(outerFrame\)/);
  assert.match(sheet, /cancelAnimationFrame\(innerFrame\)/);
  assert.match(sheet, /prefersReducedMotion\(\)/);
  assert.match(sheet, /COMPOSITOR_TIMING\.sheetExitMs/);
  assert.match(sheet, /inert=\{closing\}/);
  assert.match(sheet, /closing \? "pointer-events-none" : ""/);
  assert.match(sheet, /translate3d\(0,/);
  assert.doesNotMatch(sheet, /transition-\[translate,height\]/);
});

test("SlidingIndicator, NavRail, and LargeTitleBar use compositor-only transforms and full reduced-motion support", () => {
  const indicator = read("src/components/ui/SlidingIndicator.tsx");
  assert.match(indicator, /slidingIndicatorFlipFrames\(/);
  assert.match(indicator, /animateCompositor\(/);
  assert.match(indicator, /translate3d\(/);
  assert.doesNotMatch(indicator, /width \$\{|height \$\{/);

  const navRail = read("src/components/NavRail.tsx");
  assert.match(navRail, /<SlidingIndicator/);
  assert.match(navRail, /motion-reduce:transition-none/);
  assert.match(navRail, /backfaceVisibility:\s*"hidden"/);

  const largeTitleBar = read("src/components/LargeTitleBar.tsx");
  assert.match(largeTitleBar, /pointer-events-none/);
  assert.match(largeTitleBar, /motion-reduce:transition-none/);
  assert.match(largeTitleBar, /backfaceVisibility:\s*"hidden"/);
  assert.match(largeTitleBar, /displayTitle/);
  assert.match(largeTitleBar, /scrolledRef/);
});
