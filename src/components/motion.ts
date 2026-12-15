/**
 * Single source of truth for Lantern's motion timings, curves, and spring physics.
 *
 * All four motion timing layers — core CSS tokens (`--motion-*` / `--ease-*` /
 * `--spring-*`), GPU-compositor overlay primitives (`COMPOSITOR_TIMING` /
 * `COMPOSITOR_CURVES`), critically-damped phone/sheet springs (`SPRING_TOKENS`),
 * and reader/route CSS durations — are declared once in `MOTION_TOKENS` and
 * mirrored 1:1 in `src/index.css`'s `:root` block (verified by
 * `tests/motion-tokens.test.ts`).
 *
 * Notice on CSS `linear()`: iOS 18 WebKit does not compositor-accelerate CSS
 * `linear()` easings (WebKit bug 281429). JS fallbacks and compositor curves
 * stay on `cubic-bezier(...)` / `linear`, and interactive springs run through
 * sampled WAAPI keyframes (`compositor-spring.ts`) rather than CSS `linear()`.
 */

export const MOTION_TOKENS = {
  /** Core CSS `--motion-*` duration ladder (ms), mirrored 1:1 in `src/index.css`. */
  duration: {
    instant: 100,
    exit: 150,
    fast: 280,
    base: 360,
    travel: 440,
  },
  /**
   * Core CSS `--ease-*` and `--spring-*` fallback curves, mirrored 1:1 in
   * `src/index.css` (`:root`). Using cubic-bezier stand-ins for springs keeps
   * fallbacks valid and compositor-accelerated on every engine.
   */
  easing: {
    "out-soft": "cubic-bezier(0.16, 1, 0.3, 1)",
    "in-out-soft": "cubic-bezier(0.4, 0, 0.2, 1)",
    exit: "cubic-bezier(0.4, 0, 1, 1)",
    "spring-smooth": "cubic-bezier(0.16, 1, 0.3, 1)",
    "spring-bouncy": "cubic-bezier(0.32, 1.3, 0.6, 1)",
    "spring-strong": "cubic-bezier(0.34, 1.56, 0.64, 1)",
  },
  /**
   * Apple-native compositor curves and snappy GPU-composited durations (ms)
   * for overlays, popovers, dialogs, toasts, sheets, and tab indicators.
   *
   * - `enter`: high initial velocity, crisp settle without floaty overshoot.
   * - `exit`: fast, decisive acceleration so closing layers clear immediately.
   * - `linear`: pure opacity fades on backdrops and scrims.
   */
  compositor: {
    curves: {
      enter: "cubic-bezier(0.22, 1, 0.36, 1)",
      exit: "cubic-bezier(0.32, 0, 0.67, 0)",
      linear: "linear",
    },
    duration: {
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
    },
  },
  /**
   * Critically-damped spring (`zeta = 1.0`) physics parameters (rad/s) and
   * numerical integration guardrails shared across `phone-swipe-engine.ts`,
   * `compositor-spring.ts`, `phone-drawer-motion.ts`, and `bottom-sheet-drag.ts`.
   */
  spring: {
    /** Snappy critically-damped angular frequency (rad/s) for 120Hz phone & sheet settles. */
    snappyOmega: 28,
    /** Faster critically-damped frequency (rad/s) for sheet exits (shorter than entrance, zero overshoot). */
    sheetExitOmega: 36,
    /** Legacy analytical drawer spring open/close frequencies (rad/s). */
    drawerOpenOmega: 18,
    drawerCloseOmega: 22,
    /** Maximum integration step per frame (s) so a GC stall never teleports a layer. */
    maxDtSec: 0.032,
    positionEps: 0.0008,
    velocityEps: 0.01,
    maxVelocity: 24,
    drawerPositionEps: 0.001,
    drawerMaxSec: 0.85,
  },
  /** Reader page-turn, book-close, and reader panel durations (ms), mirrored in `src/index.css`. */
  reader: {
    pageTurnMs: 300,
    pageTurnCoverMs: 280,
    pageTurnLightMs: 180,
    bookCloseMs: 340,
    panelEnterMs: 380,
    panelExitMs: 240,
  },
  /** Surface and route CSS durations (ms), mirrored 1:1 in `src/index.css`'s `:root`. */
  css: {
    pressColorMs: 150,
    pressScaleMs: 260,
    staggerEnterMs: 260,
    staggerStepMs: 30,
    scrimEnterMs: 200,
    scrimExitMs: 180,
    paletteEnterMs: 300,
    popExitMs: 140,
    dialogExitMs: 180,
    toastExitMs: 200,
    routePeerOutMs: 110,
    routePeerInMs: 260,
    routeStackOutMs: 300,
  },
} as const;

/** Exact `:root` CSS custom-property map derived from `MOTION_TOKENS`. */
export const MOTION_CSS_VARS: Readonly<Record<string, string>> = {
  "--motion-instant": `${MOTION_TOKENS.duration.instant}ms`,
  "--motion-exit": `${MOTION_TOKENS.duration.exit}ms`,
  "--motion-fast": `${MOTION_TOKENS.duration.fast}ms`,
  "--motion-base": `${MOTION_TOKENS.duration.base}ms`,
  "--motion-travel": `${MOTION_TOKENS.duration.travel}ms`,
  "--ease-out-soft": MOTION_TOKENS.easing["out-soft"],
  "--ease-in-out-soft": MOTION_TOKENS.easing["in-out-soft"],
  "--ease-exit": MOTION_TOKENS.easing.exit,
  "--spring-smooth": MOTION_TOKENS.easing["spring-smooth"],
  "--spring-bouncy": MOTION_TOKENS.easing["spring-bouncy"],
  "--ease-spring": "var(--spring-bouncy)",
  "--ease-spring-strong": MOTION_TOKENS.easing["spring-strong"],
  "--page-turn": `${MOTION_TOKENS.reader.pageTurnMs}ms`,
  "--page-turn-cover": `${MOTION_TOKENS.reader.pageTurnCoverMs}ms`,
  "--page-turn-light": `${MOTION_TOKENS.reader.pageTurnLightMs}ms`,
  "--book-close-duration": `${MOTION_TOKENS.reader.bookCloseMs}ms`,
  "--reader-panel-enter": `${MOTION_TOKENS.reader.panelEnterMs}ms`,
  "--reader-panel-exit": `${MOTION_TOKENS.reader.panelExitMs}ms`,
  "--press-color-duration": `${MOTION_TOKENS.css.pressColorMs}ms`,
  "--press-scale-duration": `${MOTION_TOKENS.css.pressScaleMs}ms`,
  "--stagger-duration": `${MOTION_TOKENS.css.staggerEnterMs}ms`,
  "--stagger-step": `${MOTION_TOKENS.css.staggerStepMs}ms`,
  "--scrim-enter-duration": `${MOTION_TOKENS.css.scrimEnterMs}ms`,
  "--scrim-exit-duration": `${MOTION_TOKENS.css.scrimExitMs}ms`,
  "--palette-enter-duration": `${MOTION_TOKENS.css.paletteEnterMs}ms`,
  "--pop-exit-duration": `${MOTION_TOKENS.css.popExitMs}ms`,
  "--dialog-exit-duration": `${MOTION_TOKENS.css.dialogExitMs}ms`,
  "--toast-exit-duration": `${MOTION_TOKENS.css.toastExitMs}ms`,
  "--route-peer-out-duration": `${MOTION_TOKENS.css.routePeerOutMs}ms`,
  "--route-peer-in-duration": `${MOTION_TOKENS.css.routePeerInMs}ms`,
  "--route-stack-out-duration": `${MOTION_TOKENS.css.routeStackOutMs}ms`,
};

/** Durations, keyed by the half of the custom property name that varies. */
export type MotionDuration = keyof typeof MOTION_TOKENS.duration;

/**
 * Curves. The `--ease-*` ones are keyed by the half of the name that varies;
 * the two springs live under `--spring-*` and are keyed by their full name.
 */
export type MotionEasing = "out-soft" | "in-out-soft" | "exit" | "spring-smooth" | "spring-bouncy";

/** Parses a CSS time value (`ms` or `s`) into milliseconds, or `NaN` when invalid. */
export function parseCssDurationMs(raw: string): number {
  const trimmed = raw.trim();
  // CSS time values are `ms` or `s`, and `s` is a suffix of `ms`, so check `ms` first.
  if (trimmed.endsWith("ms")) return Number.parseFloat(trimmed);
  if (trimmed.endsWith("s")) return Number.parseFloat(trimmed) * 1000;
  return Number.NaN;
}

function readToken(name: string, root?: Element | null): string {
  const doc = root?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  const view = doc?.defaultView ?? (typeof window !== "undefined" ? window : null);
  const target = root ?? doc?.documentElement;
  if (!view || !target || typeof view.getComputedStyle !== "function") return "";
  return view.getComputedStyle(target).getPropertyValue(name).trim();
}

/** Reads a CSS duration custom property in milliseconds, falling back to `fallbackMs`. */
export function readCssDurationMs(
  name: string,
  fallbackMs: number,
  options?: { root?: Element | null; positiveOnly?: boolean },
): number {
  const ms = parseCssDurationMs(readToken(name, options?.root));
  if (!Number.isFinite(ms)) return fallbackMs;
  if (options?.positiveOnly && ms <= 0) return fallbackMs;
  return ms;
}

/** A `--motion-*` token in milliseconds, ready for `Element.animate`. */
export function motionDuration(token: MotionDuration): number {
  return readCssDurationMs(`--motion-${token}`, MOTION_TOKENS.duration[token]);
}

/** An easing token as a timing-function string. */
export function motionEasing(token: MotionEasing): string {
  const name = token.startsWith("spring-") ? `--${token}` : `--ease-${token}`;
  return readToken(name) || MOTION_TOKENS.easing[token];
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

/** Critically-damped spring physics tokens shared by phone swipe, drawer, and sheet settles. */
export const SPRING_TOKENS = MOTION_TOKENS.spring;

/** Apple-native compositor curves for desktop & shared UI primitives. */
export const COMPOSITOR_CURVES = MOTION_TOKENS.compositor.curves;

/** Snappy GPU-composited durations (ms) for overlays, popovers, sheets, and tab indicators. */
export const COMPOSITOR_TIMING = MOTION_TOKENS.compositor.duration;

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
