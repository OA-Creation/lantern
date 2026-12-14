/**
 * Where a bottom sheet settles when the finger lets go of its grabber.
 *
 * Pure so the thresholds have tests; `BottomSheet` feeds it what the pointer
 * events measured and applies the answer.
 */

export type SheetDetent = "half" | "full";

export interface SheetReleaseInput {
  /** Whether the sheet has two stops, or only "open" and "closed". */
  detents: boolean;
  /** The stop the drag started from. */
  detent: SheetDetent;
  /** The sheet's height (px) when the drag started. */
  startHeight: number;
  /** How far the finger travelled, px, down positive. */
  dy: number;
  /** Finger speed at release, px/ms, down positive. */
  velocity: number;
  /** Height of the box the sheet rises into (the viewport above the keyboard). */
  containerHeight: number;
}

/** A flick this fast decides on its own, however short the drag. */
export const FLICK_VELOCITY = 0.5;
/** A plain drag has to travel this far down past the lowest stop to close. */
export const CLOSE_DISTANCE = 80;
/** Mirrors the sheet's `h-[55%]`. */
export const HALF_FRACTION = 0.55;

export function resolveSheetRelease(input: SheetReleaseInput): SheetDetent | "close" {
  const { detents, detent, startHeight, dy, velocity, containerHeight } = input;
  const flickDown = velocity > FLICK_VELOCITY;
  const flickUp = velocity < -FLICK_VELOCITY;

  if (!detents) {
    return flickDown || dy > CLOSE_DISTANCE ? "close" : detent;
  }

  const half = containerHeight * HALF_FRACTION;
  const end = startHeight - dy;

  if (flickUp) return "full";
  if (flickDown) {
    // A flick down from the tall stop lands on half, not straight off-screen:
    // one gesture, one step, the same as the drag that brought it up.
    return detent === "full" && end > half * 0.6 ? "half" : "close";
  }
  if (end < half - CLOSE_DISTANCE) return "close";
  const full = containerHeight;
  return end > (half + full) / 2 ? "full" : "half";
}

/**
 * How far a detented sheet has risen, 0 to 1, for the page behind it
 * (`sheet-recede.ts`): the tall stop is 1, the half stop `HALF_FRACTION`.
 * While dragging it follows the visible height from where the drag started,
 * so the page moves with the finger from the first frame and settles to the
 * stop's value when the finger lets go.
 */
export function sheetRecedeProgress(
  detent: SheetDetent,
  drag?: { startHeight: number; visibleHeight: number },
): number {
  const rest = detent === "full" ? 1 : HALF_FRACTION;
  if (!drag || drag.startHeight <= 0) return rest;
  return Math.min(1, Math.max(0, (rest * drag.visibleHeight) / drag.startHeight));
}

/** Which detent stop a live drag height currently sits in (half vs full), for越档 haptic tick. */
export function sheetDetentZone(visibleHeight: number, containerHeight: number): SheetDetent {
  const half = containerHeight * HALF_FRACTION;
  return visibleHeight > (half + containerHeight) / 2 ? "full" : "half";
}

export interface SheetScrimDismissInput {
  readonly phase: "pointerdown" | "click";
  readonly coarsePointer: boolean;
  readonly open: boolean;
  readonly onScrim: boolean;
  /** True when the press began inside the sheet panel rather than on the scrim. */
  readonly startedInsideSheet: boolean;
}

/**
 * Decides whether a scrim event should dismiss `BottomSheet`.
 *
 * On desktop (`coarsePointer: false`), pressing the scrim dismisses immediately
 * on `pointerdown` as before. On touch (`coarsePointer: true`), dismissing on
 * `pointerdown` lets the closing scrim go `pointer-events-none` before finger
 * lift, so WebKit delivers the trailing `click` straight to the book text
 * underneath; waiting for `click` consumes the tap on the scrim itself.
 */
export function shouldDismissSheetOnScrimEvent({
  phase,
  coarsePointer,
  open,
  onScrim,
  startedInsideSheet,
}: SheetScrimDismissInput): boolean {
  if (!open || !onScrim) return false;
  if (!coarsePointer) return phase === "pointerdown";
  return phase === "click" && !startedInsideSheet;
}

export interface SheetCloseShieldInput {
  readonly coarsePointer: boolean;
  readonly closing: boolean;
  /** True while a touch that began during `closing` has not finished its `click`. */
  readonly shieldHolding: boolean;
}

/**
 * On coarse pointers, keeps a transparent tap shield over the viewport while
 * the sheet animates out (and until any press started mid-exit finishes) so no
 * tap during dismissal falls through to the reader underneath. Fine pointers
 * keep non-blocking exits unchanged.
 */
export function shouldShowSheetCloseShield({
  coarsePointer,
  closing,
  shieldHolding,
}: SheetCloseShieldInput): boolean {
  return coarsePointer && (closing || shieldHolding);
}
