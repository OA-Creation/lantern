/**
 * The motion tokens, for the animations JavaScript has to run itself.
 *
 * Most motion in the app is CSS and reads `--motion-*` and `--ease-*-soft`
 * directly (see the Motion block in `index.css`). A few animations cannot be:
 * anything whose start and end heights are both `auto` has to be measured
 * across a commit and handed to the Web Animations API, and that API wants
 * numbers and strings, not custom properties.
 *
 * Those call sites read the tokens back out of the stylesheet rather than
 * repeating their values, so the durations stay defined in exactly one place.
 * A hardcoded `220` here would silently stop matching the CSS the first time
 * someone retunes `--motion-base`, and the whole reason for a token layer is
 * that retuning is meant to be one edit.
 */

/** Durations, keyed by the half of the custom property name that varies. */
export type MotionDuration = "instant" | "exit" | "fast" | "base" | "travel";

/**
 * Curves. The `--ease-*` ones are keyed by the half of the name that varies;
 * the two springs live under `--spring-*` and are keyed by their full name.
 */
export type MotionEasing = "out-soft" | "in-out-soft" | "exit" | "spring-smooth" | "spring-bouncy";

/**
 * What the tokens are worth if the stylesheet cannot be consulted.
 *
 * Not dead code: `getComputedStyle` returns an empty string for a custom
 * property on an element that is not in a rendered document, which is the
 * state every one of these components is in under a unit test or during the
 * first tick of a hot reload. Falling back to 0 there would turn a graceful
 * animation into a jump; falling back to the real numbers keeps the behaviour
 * identical and merely un-retunable, which is the harmless failure.
 */
const FALLBACK_DURATION: Record<MotionDuration, number> = {
  instant: 100,
  exit: 150,
  fast: 280,
  base: 360,
  travel: 440,
};

// The springs fall back to the cubic-bezier stand-ins the stylesheet uses on an
// engine without `linear()`, so a fallback can never be a curve the engine
// rejects.
const FALLBACK_EASING: Record<MotionEasing, string> = {
  "out-soft": "cubic-bezier(0.16, 1, 0.3, 1)",
  "in-out-soft": "cubic-bezier(0.4, 0, 0.2, 1)",
  exit: "cubic-bezier(0.4, 0, 1, 1)",
  "spring-smooth": "cubic-bezier(0.16, 1, 0.3, 1)",
  "spring-bouncy": "cubic-bezier(0.32, 1.3, 0.6, 1)",
};

function readToken(name: string): string {
  if (typeof window === "undefined") return "";
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** A `--motion-*` token in milliseconds, ready for `Element.animate`. */
export function motionDuration(token: MotionDuration): number {
  const raw = readToken(`--motion-${token}`);
  // CSS time values are `ms` or `s`, and the `s` suffix is a suffix of `ms`,
  // so the millisecond test has to come first.
  const milliseconds = raw.endsWith("ms")
    ? Number.parseFloat(raw)
    : raw.endsWith("s")
      ? Number.parseFloat(raw) * 1000
      : Number.NaN;
  return Number.isFinite(milliseconds) ? milliseconds : FALLBACK_DURATION[token];
}

/** An easing token as a timing-function string. */
export function motionEasing(token: MotionEasing): string {
  const name = token.startsWith("spring-") ? `--${token}` : `--ease-${token}`;
  return readToken(name) || FALLBACK_EASING[token];
}

/** Whether the system asks for reduced motion. */
export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Point a scaling element's growth at the thing that opened it.
 *
 * `.motion-pop` scales from 90%, and a default centre origin makes every
 * popover swell out of its own middle no matter where the click was. Anchoring
 * the origin at the click instead is what turns the animation from decoration
 * into a reply: the menu unfolds from the word, the toolbar from the
 * highlight.
 *
 * The anchor is usually a corner of the element, but not always — a popover
 * shifted away from a viewport edge no longer starts at the point that opened
 * it, so the point is clamped into the box rather than assumed to be on it.
 * An origin outside the box would swing the element in from off to one side.
 *
 * Both arguments are in viewport coordinates, and the element's own size comes
 * from `offsetWidth`/`offsetHeight` rather than `getBoundingClientRect()`:
 * the rect is measured *after* transforms, so calling this while the entry
 * animation is running would size the origin against a box 10% smaller than the
 * one that settles a frame later.
 */
export function anchorTransformOrigin(
  element: HTMLElement,
  anchor: { x: number; y: number },
  box: { left: number; top: number },
): void {
  const originX = Math.min(Math.max(anchor.x, box.left), box.left + element.offsetWidth) - box.left;
  const originY = Math.min(Math.max(anchor.y, box.top), box.top + element.offsetHeight) - box.top;
  element.style.transformOrigin = `${originX}px ${originY}px`;
}

/**
 * Apple-native compositor curves for desktop & shared UI primitives.
 *
 * - `enter`: high initial velocity, crisp settle without floaty overshoot.
 * - `exit`: fast, decisive acceleration so closing layers clear immediately.
 * - `linear`: pure opacity fades on backdrops and scrims.
 */
export const COMPOSITOR_CURVES = {
  enter: "cubic-bezier(0.22, 1, 0.36, 1)",
  exit: "cubic-bezier(0.32, 0, 0.67, 0)",
  linear: "linear",
} as const;

/** Snappy GPU-composited durations (ms) for overlays, popovers, sheets, and tab indicators. */
export const COMPOSITOR_TIMING = {
  dialogEnterMs: 195,
  dialogExitMs: 135,
  scrimEnterMs: 180,
  scrimExitMs: 130,
  popoverEnterMs: 185,
  popoverExitMs: 130,
  toastEnterMs: 195,
  toastExitMs: 135,
  sheetEnterMs: 210,
  sheetExitMs: 140,
  indicatorMs: 200,
} as const;

export interface CompositorMotionOptions {
  durationMs: number;
  easing: string;
  fill?: FillMode;
}

export interface CompositorPresenceSpec {
  enter: {
    keyframes: Keyframe[];
    reducedKeyframes?: Keyframe[];
    durationMs: number;
    easing: string;
  };
  exit: {
    keyframes: Keyframe[];
    durationMs: number;
    easing: string;
  };
}

export interface IndicatorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Pure GPU-compositor entrance keyframes for modal dialog panels (no filter/layout props). */
export function dialogEnterKeyframes(reducedMotion = false): Keyframe[] {
  if (reducedMotion) return [{ opacity: 0 }, { opacity: 1 }];
  return [
    { opacity: 0, transform: "translate3d(0, 4px, 0) scale(0.975)" },
    { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
  ];
}

/** Pure GPU-compositor exit keyframes for modal dialog panels. */
export function dialogExitKeyframes(): Keyframe[] {
  return [
    { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
    { opacity: 0, transform: "translate3d(0, 4px, 0) scale(0.975)" },
  ];
}

/** Pure opacity entrance keyframes for backdrops/scrims (never interpolates backdrop-filter). */
export function scrimEnterKeyframes(): Keyframe[] {
  return [{ opacity: 0 }, { opacity: 1 }];
}

/** Pure opacity exit keyframes for backdrops/scrims. */
export function scrimExitKeyframes(): Keyframe[] {
  return [{ opacity: 1 }, { opacity: 0 }];
}

/**
 * Pure GPU-compositor entrance keyframes for anchored popovers and translucent menus.
 * Keeps `.surface-menu`'s backdrop-filter static while animating only transform + opacity,
 * avoiding per-frame blur radius stalls on macOS Retina WKWebView.
 */
export function popoverEnterKeyframes(reducedMotion = false): Keyframe[] {
  if (reducedMotion) return [{ opacity: 0 }, { opacity: 1 }];
  return [
    { opacity: 0, transform: "translate3d(0, 4px, 0) scale(0.975)" },
    { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
  ];
}

/** Pure GPU-compositor exit keyframes for anchored popovers and menus. */
export function popoverExitKeyframes(): Keyframe[] {
  return [
    { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
    { opacity: 0, transform: "translate3d(0, 2px, 0) scale(0.975)" },
  ];
}

/** Pure GPU-compositor entrance keyframes for bottom-stacked (`up`) or top-dropped (`down`) toasts. */
export function toastEnterKeyframes(direction: "up" | "down", reducedMotion = false): Keyframe[] {
  if (reducedMotion) return [{ opacity: 0 }, { opacity: 1 }];
  const offset = direction === "up" ? "8px" : "-8px";
  return [
    { opacity: 0, transform: `translate3d(0, ${offset}, 0) scale(0.975)` },
    { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
  ];
}

/** Pure GPU-compositor exit keyframes for toasts. */
export function toastExitKeyframes(direction: "up" | "down"): Keyframe[] {
  const offset = direction === "up" ? "6px" : "-6px";
  return [
    { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
    { opacity: 0, transform: `translate3d(0, ${offset}, 0) scale(0.98)` },
  ];
}

/**
 * Pure GPU-compositor FLIP keyframes (`translate3d` + optional `scale3d`) for
 * `SlidingIndicator`, eliminating per-frame `width`/`height` layout reflows.
 * Returns `null` when either box is degenerate or already at the destination.
 */
export function slidingIndicatorFlipFrames(from: IndicatorRect, to: IndicatorRect): Keyframe[] | null {
  if (from.width <= 0 || from.height <= 0 || to.width <= 0 || to.height <= 0) return null;
  const samePos = Math.abs(from.left - to.left) < 0.5 && Math.abs(from.top - to.top) < 0.5;
  const sameSize = Math.abs(from.width - to.width) < 0.5 && Math.abs(from.height - to.height) < 0.5;
  if (samePos && sameSize) return null;
  if (sameSize) {
    return [
      { transform: `translate3d(${from.left}px, ${from.top}px, 0)` },
      { transform: `translate3d(${to.left}px, ${to.top}px, 0)` },
    ];
  }
  const sx = from.width / to.width;
  const sy = from.height / to.height;
  return [
    { transform: `translate3d(${from.left}px, ${from.top}px, 0) scale3d(${sx}, ${sy}, 1)` },
    { transform: `translate3d(${to.left}px, ${to.top}px, 0) scale3d(1, 1, 1)` },
  ];
}

const activeCompositorAnimations = new WeakMap<HTMLElement, { animation: Animation; prevBackface: string }>();

/** Cancel any in-flight compositor animation previously started via `animateCompositor`. */
export function cancelCompositorAnimation(element: HTMLElement | null): void {
  if (!element) return;
  const entry = activeCompositorAnimations.get(element);
  if (!entry) return;
  activeCompositorAnimations.delete(element);
  // Web Animations rejects `finished` with AbortError on cancel; swallow it so
  // cancelling a `fill: "forwards"` exit mid-flight never surfaces as an unhandled rejection.
  void entry.animation.finished.catch(() => undefined);
  entry.animation.cancel();
  element.style.backfaceVisibility = entry.prevBackface;
}

/**
 * Run a GPU-composited Web Animation on `element`.
 *
 * - Cancels any prior animation on the same element so rapid open/close/reopen never fights.
 * - Sets `backface-visibility: hidden` during animation for crisp Retina compositing, and
 *   restores it once non-forwards animations settle so `position: fixed` descendants are never trapped.
 */
export function animateCompositor(
  element: HTMLElement | null,
  keyframes: Keyframe[],
  { durationMs, easing, fill = "backwards" }: CompositorMotionOptions,
): Animation | null {
  if (!element || typeof element.animate !== "function") return null;
  cancelCompositorAnimation(element);
  const prevBackface = element.style.backfaceVisibility;
  element.style.backfaceVisibility = "hidden";
  const animation = element.animate(keyframes, {
    duration: durationMs,
    easing,
    fill,
  });
  const record = { animation, prevBackface };
  activeCompositorAnimations.set(element, record);
  if (fill !== "forwards") {
    void animation.finished
      .catch(() => undefined)
      .then(() => {
        if (activeCompositorAnimations.get(element) === record) {
          activeCompositorAnimations.delete(element);
          element.style.backfaceVisibility = prevBackface;
        }
      });
  }
  return animation;
}
