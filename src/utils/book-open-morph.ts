/**
 * Opening a book under a finger: the reverse of `book-return-morph.ts`.
 *
 * The cover lifts off its shelf slot and grows to the middle of the screen
 * while the reader's paper fades in behind it, then the whole layer fades away
 * over the reader. Everything moves on the compositor (WAAPI `transform` and
 * `opacity` only), so the flight keeps its frame rate while React mounts the
 * reader underneath.
 *
 * Replaces the `book-open` view transition on touch devices: no full-page
 * snapshot, nothing frozen while the router commits, and it runs on WebKit
 * builds without view transitions too. Desktop keeps the view transition.
 *
 * Order of events:
 * 1. The cover's rect is measured once, the slot is hidden, the card starts
 *    there and the veil (page colour) starts fading in.
 * 2. Once the veil is opaque — the shelf is fully covered — the route changes,
 *    so the shelf unmounting is never seen.
 * 3. When the card has landed and the route has committed, the layer fades out.
 */
import { COMPOSITOR_CURVES, COMPOSITOR_TIMING } from "../components/motion.ts";
import {
  acquireBookMorphIsolation,
  buildFlyingCard,
  computeBookReturnPlan,
  readBookCloseDurationMs,
  readReaderBackground,
  resolveCoverFromDom,
  type BookReturnFlightPlan,
  type MorphRect,
  type ViewportSize,
} from "./book-return-morph.ts";
import { findCloseCoverElement, getBookCoverSnapshot, type BookCoverSnapshot } from "./book-transition.ts";

/** Share of the flight the veil takes to cover the shelf; the route changes once it has. */
export const OPEN_VEIL_RATIO = 0.45;
/** Share of the flight, at its end, over which the page tint settles onto the card. */
const OPEN_PAGE_FACE_RATIO = 0.32;
/** Slack on top of every timed step before the flight is torn down regardless. */
const OPEN_GRACE_MS = 140;
/** The longest the layer waits for the reader route to commit (matches `waitForRouteCommit`). */
const OPEN_COMMIT_CAP_MS = 400;

export interface BookOpenFlightPlan extends BookReturnFlightPlan {
  /** Fade of the whole layer once the reader is underneath. */
  layerKeyframes: [Keyframe, Keyframe];
}

/**
 * The open flight is the close flight played backwards: same geometry (the
 * card keeps the cover's aspect, so the uniform scale never stretches it), every
 * keyframe pair reversed. When the cover is not on screen (opened from the
 * details page or the command palette) the card rises and fades in from the
 * middle instead.
 */
export function computeBookOpenPlan(input: { viewport: ViewportSize; sourceRect: MorphRect | null }): BookOpenFlightPlan {
  const close = computeBookReturnPlan({ viewport: input.viewport, targetRect: input.sourceRect });
  const reverse = (pair: [Keyframe, Keyframe]): [Keyframe, Keyframe] => [pair[1], pair[0]];
  return {
    ...close,
    cardKeyframes: reverse(close.cardKeyframes),
    pageFaceKeyframes: reverse(close.pageFaceKeyframes),
    veilKeyframes: reverse(close.veilKeyframes),
    shelfKeyframes: reverse(close.shelfKeyframes),
    layerKeyframes: [{ opacity: 1 }, { opacity: 0 }],
  };
}

interface ActiveOpenFlight {
  cancel: () => void;
}

let activeOpenFlight: ActiveOpenFlight | null = null;

/** Whether a book-open flight is on screen. */
export function isBookOpenMorphActive(): boolean {
  return activeOpenFlight !== null;
}

/**
 * Tears down the flight now. A route change it was still holding back is
 * applied first, so a newer navigation that cancels it always lands after it.
 */
export function cancelBookOpenMorph(): void {
  activeOpenFlight?.cancel();
  activeOpenFlight = null;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface RunBookOpenMorphOptions {
  bookId: string;
  fallbackCover?: BookCoverSnapshot | null;
  /** Swaps the route; resolves once the reader route has committed. */
  updateRoute: () => Promise<void> | void;
  onFinish?: () => void;
}

export function runBookOpenMorph({ bookId, fallbackCover = null, updateRoute, onFinish }: RunBookOpenMorphOptions): void {
  cancelBookOpenMorph();

  if (typeof document === "undefined" || !document.body) {
    void Promise.resolve(updateRoute()).finally(() => onFinish?.());
    return;
  }

  const durationMs = readBookCloseDurationMs();
  const veilMs = Math.max(80, Math.round(durationMs * OPEN_VEIL_RATIO));
  const pageFaceMs = Math.max(60, Math.round(durationMs * OPEN_PAGE_FACE_RATIO));
  const fadeMs = COMPOSITOR_TIMING.scrimExitMs;

  // Measured once, before anything moves.
  const sourceEl = bookId ? findCloseCoverElement(bookId) : null;
  const sourceRect = sourceEl?.getBoundingClientRect() ?? null;
  const cached = getBookCoverSnapshot(bookId);
  const domSnapshot = resolveCoverFromDom(sourceEl);
  const snapshot: BookCoverSnapshot = {
    coverSrc: cached?.coverSrc || domSnapshot?.coverSrc || fallbackCover?.coverSrc || null,
    title: cached?.title || domSnapshot?.title || fallbackCover?.title || "",
    borderRadius: domSnapshot?.borderRadius || cached?.borderRadius || fallbackCover?.borderRadius || "",
  };
  const plan = computeBookOpenPlan({
    viewport: { width: window.innerWidth, height: window.innerHeight },
    sourceRect: sourceRect
      ? { left: sourceRect.left, top: sourceRect.top, width: sourceRect.width, height: sourceRect.height }
      : null,
  });

  const releaseIsolation = acquireBookMorphIsolation();
  const pageColor = readReaderBackground();

  const overlay = document.createElement("div");
  overlay.dataset.bookOpenMorph = "active";
  overlay.setAttribute("aria-hidden", "true");
  overlay.className = "book-return-morph-layer";

  const veil = document.createElement("div");
  veil.className = "book-return-morph-veil";
  veil.style.backgroundColor = pageColor;
  veil.style.opacity = "0";
  overlay.appendChild(veil);

  const { card, pageFace } = buildFlyingCard(plan, snapshot, pageColor);
  card.dataset.bookOpenCard = plan.mode;
  if (plan.mode === "fallback") card.style.opacity = "0";
  pageFace.style.opacity = "0";
  overlay.appendChild(card);
  document.body.appendChild(overlay);

  let hiddenSource: HTMLElement | null = null;
  let prevSourceVisibility = "";
  if (sourceEl && plan.mode === "cover") {
    hiddenSource = sourceEl;
    prevSourceVisibility = sourceEl.style.visibility;
    sourceEl.style.visibility = "hidden";
  }

  let disposed = false;
  let routeUpdated = false;
  let routeCommitted: Promise<void> = Promise.resolve();
  const animations: Animation[] = [];
  const hardStop = setTimeout(
    () => cleanup(),
    durationMs + OPEN_COMMIT_CAP_MS + fadeMs + OPEN_GRACE_MS,
  );

  const applyRoute = () => {
    if (routeUpdated) return;
    routeUpdated = true;
    // Synchronous on purpose: a navigation that cancels this flight must land
    // after the one it was holding back, not before it.
    try {
      routeCommitted = Promise.resolve(updateRoute()).catch(() => undefined);
    } catch {
      routeCommitted = Promise.resolve();
    }
  };

  function cleanup() {
    if (disposed) return;
    disposed = true;
    clearTimeout(hardStop);
    // Never drop the navigation this flight was holding back.
    applyRoute();
    for (const animation of animations) {
      void animation.finished.catch(() => undefined);
      try {
        animation.cancel();
      } catch {
        // Already settled.
      }
    }
    animations.length = 0;
    if (hiddenSource) {
      hiddenSource.style.visibility = prevSourceVisibility;
      hiddenSource = null;
    }
    overlay.remove();
    releaseIsolation();
    if (activeOpenFlight === flight) activeOpenFlight = null;
    onFinish?.();
  }

  const flight: ActiveOpenFlight = { cancel: cleanup };
  activeOpenFlight = flight;

  if (typeof card.animate !== "function") {
    cleanup();
    return;
  }

  const cardAnim = card.animate(plan.cardKeyframes, {
    duration: durationMs,
    easing: COMPOSITOR_CURVES.enter,
    fill: "forwards",
  });
  const veilAnim = veil.animate(plan.veilKeyframes, {
    duration: veilMs,
    easing: COMPOSITOR_CURVES.linear,
    fill: "forwards",
  });
  const pageAnim = pageFace.animate(plan.pageFaceKeyframes, {
    duration: pageFaceMs,
    delay: Math.max(0, durationMs - pageFaceMs),
    easing: COMPOSITOR_CURVES.linear,
    fill: "forwards",
  });
  animations.push(cardAnim, veilAnim, pageAnim);
  // The shelf steps back while it is still visible (the close flight's settle, reversed).
  const shelf = document.querySelector<HTMLElement>(".phone-drawer-root");
  if (shelf && typeof shelf.animate === "function") {
    animations.push(shelf.animate(plan.shelfKeyframes, {
      duration: veilMs,
      easing: COMPOSITOR_CURVES.enter,
      fill: "forwards",
    }));
  }

  void (async () => {
    try {
      // The shelf is covered: swap the route behind the veil. A timer backs up
      // `finished` in case the animation never runs (hidden or headless page).
      await Promise.race([veilAnim.finished.catch(() => undefined), delay(veilMs + OPEN_GRACE_MS)]);
      if (disposed) return;
      applyRoute();
      await Promise.all([
        Promise.race([cardAnim.finished.catch(() => undefined), delay(durationMs + OPEN_GRACE_MS)]),
        routeCommitted,
      ]);
      if (disposed) return;
      const fade = overlay.animate(plan.layerKeyframes, {
        duration: fadeMs,
        easing: COMPOSITOR_CURVES.linear,
        fill: "forwards",
      });
      animations.push(fade);
      await Promise.race([fade.finished.catch(() => undefined), delay(fadeMs + OPEN_GRACE_MS)]);
      cleanup();
    } catch {
      cleanup();
    }
  })();
}
