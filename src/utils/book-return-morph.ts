import { animateCompositor, cancelCompositorAnimation, COMPOSITOR_CURVES } from "../components/motion.ts";
import {
  findCloseCoverElement,
  getBookCoverSnapshot,
  isRectInViewport,
  type BookCoverSnapshot,
} from "./book-transition.ts";

export interface MorphRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface BookReturnFlightPlan {
  /** Fixed CSS layout width of the flying GPU card (never animated). */
  baseWidth: number;
  /** Fixed CSS layout height of the flying GPU card (never animated). */
  baseHeight: number;
  /** Ratio `baseWidth / target.width` used to pre-scale static border-radius. */
  textureScale: number;
  /** Pure GPU compositor keyframes (`transform` + optional `opacity` ONLY). */
  cardKeyframes: [Keyframe, Keyframe];
  /** Pure GPU `opacity` keyframes for the reader-page tint layer on the card. */
  pageFaceKeyframes: [Keyframe, Keyframe];
  /** Pure GPU `opacity` keyframes for the full-screen reader backdrop veil. */
  veilKeyframes: [Keyframe, Keyframe];
  /** Pure GPU `transform` keyframes for the shelf subtle depth settle. */
  shelfKeyframes: [Keyframe, Keyframe];
  /** Exact landing viewport rect produced by `cardKeyframes[1]` with `transform-origin: 0 0`. */
  landingRect: MorphRect;
  /** Whether the card lands on a visible shelf cover or falls back to centered shrink-fade. */
  mode: "cover" | "fallback";
}

const DEFAULT_BOOK_CLOSE_MS = 340;
const FALLBACK_SETTLE_GRACE_MS = 140;
const PAGE_FACE_FADE_RATIO = 0.32;
const VEIL_FADE_RATIO = 0.45;
const FALLBACK_ASPECT = 3 / 4;
const MAX_SCALED_RADIUS_PX = 44;

// ── Reference-counted morph backdrop-filter isolation ─────────────────────

let bookMorphIsolationCount = 0;

/**
 * Sets `:root[data-book-morph="true"]` while a book open/close morph is active
 * so CSS freezes underlying `.glass-bar` and `.edge-fade-*` `backdrop-filter`
 * resampling. Returns an idempotent release function.
 */
export function acquireBookMorphIsolation(): () => void {
  let released = false;
  bookMorphIsolationCount += 1;
  if (bookMorphIsolationCount === 1 && typeof document !== "undefined" && document.documentElement) {
    document.documentElement.dataset.bookMorph = "true";
  }
  return () => {
    if (released) return;
    released = true;
    bookMorphIsolationCount = Math.max(0, bookMorphIsolationCount - 1);
    if (bookMorphIsolationCount === 0 && typeof document !== "undefined" && document.documentElement) {
      delete document.documentElement.dataset.bookMorph;
    }
  };
}

/** Diagnostic reader for unit tests verifying reference-counted isolation. */
export function activeBookMorphIsolationCount(): number {
  return bookMorphIsolationCount;
}

// ── Settle gate for staggering heavy shelf refreshes until after landing ──

let morphGeneration = 0;
let morphActive = false;
let morphFallbackTimer: ReturnType<typeof setTimeout> | null = null;
const settleListeners = new Set<() => void>();

/**
 * Marks a book-cover return morph as active and arms a hard fallback timer so
 * deferred shelf/stats refreshes always run even if an animation is aborted or
 * runs in a throttled/headless tab.
 */
export function beginBookReturnMorph(fallbackTimeoutMs = DEFAULT_BOOK_CLOSE_MS + FALLBACK_SETTLE_GRACE_MS): number {
  morphGeneration += 1;
  const generation = morphGeneration;
  morphActive = true;
  if (morphFallbackTimer !== null) {
    clearTimeout(morphFallbackTimer);
    morphFallbackTimer = null;
  }
  const safeTimeout = Math.max(50, fallbackTimeoutMs);
  morphFallbackTimer = setTimeout(() => {
    settleBookReturnMorph(generation);
  }, safeTimeout);
  return generation;
}

/** Ends the active morph window and flushes all deferred post-settle tasks. */
export function settleBookReturnMorph(generation?: number): void {
  if (generation !== undefined && generation !== morphGeneration) return;
  if (morphFallbackTimer !== null) {
    clearTimeout(morphFallbackTimer);
    morphFallbackTimer = null;
  }
  const wasActive = morphActive;
  morphActive = false;
  if (!wasActive && settleListeners.size === 0) return;
  const callbacks = Array.from(settleListeners);
  settleListeners.clear();
  for (const callback of callbacks) {
    try {
      callback();
    } catch {
      // Never let one deferred refresh listener block others.
    }
  }
}

/** Whether a book-cover return flight is currently active. */
export function isBookReturnMorphActive(): boolean {
  return morphActive;
}

/**
 * Registers `listener` to run once the current book-return morph settles.
 * If no morph is active, runs in a microtask immediately and returns a no-op
 * unsubscribe.
 */
export function afterBookReturnMorph(listener: () => void): () => void {
  if (!morphActive) {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) listener();
    });
    return () => {
      cancelled = true;
    };
  }
  settleListeners.add(listener);
  return () => {
    settleListeners.delete(listener);
  };
}

// ── Pure GPU geometry & keyframe planner ──────────────────────────────────

/** Reads `--book-close-duration` from `:root`, falling back to 340ms. */
export function readBookCloseDurationMs(): number {
  if (typeof window === "undefined" || typeof document === "undefined" || !document.documentElement) {
    return DEFAULT_BOOK_CLOSE_MS;
  }
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--book-close-duration").trim();
  const parsed = raw.endsWith("ms")
    ? Number.parseFloat(raw)
    : raw.endsWith("s")
      ? Number.parseFloat(raw) * 1000
      : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_BOOK_CLOSE_MS;
}

/**
 * Scales every pixel component of a CSS `border-radius` string by `scale` so a
 * GPU card shrunk by `1 / scale` lands with the exact visual corner radii of
 * the target shelf cover without animating `border-radius`.
 */
export function scaleBorderRadius(raw: string | null | undefined, scale: number, maxPx = MAX_SCALED_RADIUS_PX): string {
  if (!raw || !Number.isFinite(scale) || scale <= 0) return "";
  return raw.replace(/(\d+(?:\.\d+)?)px/g, (_match, value: string) => {
    const scaled = Math.min(maxPx, Math.max(0, Number.parseFloat(value) * scale));
    return `${Number(scaled.toFixed(2))}px`;
  });
}

/**
 * Computes pure GPU-compositor FLIP keyframes (`translate3d` + `scale3d` +
 * `opacity` ONLY) for flying a cached book cover from the viewport back into
 * its shelf cover slot.
 */
export function computeBookReturnPlan(input: {
  viewport: ViewportSize;
  targetRect: MorphRect | null;
}): BookReturnFlightPlan {
  const vw = Math.max(1, input.viewport.width);
  const vh = Math.max(1, input.viewport.height);
  const target = input.targetRect;
  const targetVisible = target !== null && isRectInViewport(
    {
      width: target.width,
      height: target.height,
      top: target.top,
      bottom: target.top + target.height,
      left: target.left,
      right: target.left + target.width,
    },
    vw,
    vh,
  );

  const pageFaceKeyframes: [Keyframe, Keyframe] = [{ opacity: 0.85 }, { opacity: 0 }];
  const veilKeyframes: [Keyframe, Keyframe] = [{ opacity: 1 }, { opacity: 0 }];
  const shelfKeyframes: [Keyframe, Keyframe] = [
    { transform: "scale3d(0.96, 0.96, 1)" },
    { transform: "scale3d(1, 1, 1)" },
  ];

  if (targetVisible && target) {
    const aspect = target.width / target.height;
    const maxStartW = vw * 0.96;
    const maxStartH = vh * 0.88;
    let baseWidth = Math.min(maxStartW, maxStartH * aspect);
    let baseHeight = baseWidth / aspect;
    if (baseWidth < target.width) {
      baseWidth = target.width;
      baseHeight = target.height;
    }

    const startLeft = (vw - baseWidth) / 2;
    const startTop = (vh - baseHeight) / 2;
    const endScaleX = target.width / baseWidth;
    const endScaleY = target.height / baseHeight;
    const textureScale = baseWidth / target.width;

    return {
      baseWidth,
      baseHeight,
      textureScale,
      cardKeyframes: [
        { transform: `translate3d(${startLeft}px, ${startTop}px, 0) scale3d(1, 1, 1)` },
        { transform: `translate3d(${target.left}px, ${target.top}px, 0) scale3d(${endScaleX}, ${endScaleY}, 1)` },
      ],
      pageFaceKeyframes,
      veilKeyframes,
      shelfKeyframes,
      landingRect: {
        left: target.left,
        top: target.top,
        width: baseWidth * endScaleX,
        height: baseHeight * endScaleY,
      },
      mode: "cover",
    };
  }

  // Fallback: target cover is off-screen or not mounted on this route.
  // Shrink-fade centered in place on pure GPU transform + opacity.
  const baseWidth = Math.min(vw * 0.86, vh * 0.78 * FALLBACK_ASPECT);
  const baseHeight = baseWidth / FALLBACK_ASPECT;
  const startLeft = (vw - baseWidth) / 2;
  const startTop = (vh - baseHeight) / 2;
  const endScale = 0.92;
  const endLeft = (vw - baseWidth * endScale) / 2;
  const endTop = (vh - baseHeight * endScale) / 2;

  return {
    baseWidth,
    baseHeight,
    textureScale: 1,
    cardKeyframes: [
      { opacity: 1, transform: `translate3d(${startLeft}px, ${startTop}px, 0) scale3d(1, 1, 1)` },
      { opacity: 0, transform: `translate3d(${endLeft}px, ${endTop}px, 0) scale3d(${endScale}, ${endScale}, 1)` },
    ],
    pageFaceKeyframes,
    veilKeyframes,
    shelfKeyframes,
    landingRect: {
      left: endLeft,
      top: endTop,
      width: baseWidth * endScale,
      height: baseHeight * endScale,
    },
    mode: "fallback",
  };
}

// ── DOM GPU flight runner ─────────────────────────────────────────────────

interface ActiveFlight {
  cancel: () => void;
}

let activeFlight: ActiveFlight | null = null;

/** Cancels any in-flight book-return morph overlay and restores hidden state immediately. */
export function cancelBookReturnMorph(): void {
  activeFlight?.cancel();
  activeFlight = null;
}

function isVisibleBackground(bg: string): boolean {
  if (!bg || bg === "transparent") return false;
  // Computed transparent backgrounds serialize as 4-channel functional colors ending with `, 0)`.
  if (bg.endsWith(", 0)") || bg.endsWith("/ 0)")) return false;
  return true;
}

/** The reader's paper colour if it is on screen, else the page colour (shared with `book-open-morph.ts`). */
export function readReaderBackground(): string {
  const candidates: Array<HTMLElement | null> = [
    document.querySelector<HTMLElement>("[data-reader-shell]"),
    document.querySelector<HTMLElement>("[data-reader-transition-target]"),
    document.body,
  ];
  for (const el of candidates) {
    if (!el) continue;
    const bg = getComputedStyle(el).backgroundColor;
    if (isVisibleBackground(bg)) return bg;
  }
  return "var(--color-bg-page)";
}

/** A cover snapshot read off a mounted shelf cover (shared with `book-open-morph.ts`). */
export function resolveCoverFromDom(targetEl: HTMLElement | null): BookCoverSnapshot | null {
  if (!targetEl) return null;
  const img = targetEl.querySelector<HTMLImageElement>("img");
  const coverSrc = img?.currentSrc || img?.getAttribute("src") || null;
  const title = img?.alt || targetEl.textContent?.trim() || "";
  const borderRadius = getComputedStyle(targetEl).borderRadius;
  return { coverSrc, title, borderRadius };
}

/** Builds the flying cover card for a flight plan (shared with `book-open-morph.ts`). */
export function buildFlyingCard(
  plan: BookReturnFlightPlan,
  snapshot: BookCoverSnapshot,
  readerBg: string,
): { card: HTMLDivElement; pageFace: HTMLDivElement } {
  const card = document.createElement("div");
  card.dataset.bookReturnCard = plan.mode;
  card.className = "book-return-morph-card";
  card.style.width = `${plan.baseWidth}px`;
  card.style.height = `${plan.baseHeight}px`;
  const scaledRadius = scaleBorderRadius(snapshot.borderRadius, plan.textureScale);
  if (scaledRadius) card.style.borderRadius = scaledRadius;
  if (typeof plan.cardKeyframes[0].transform === "string") {
    card.style.transform = plan.cardKeyframes[0].transform;
  }

  if (snapshot.coverSrc) {
    const img = document.createElement("img");
    img.src = snapshot.coverSrc;
    img.alt = "";
    img.decoding = "sync";
    img.draggable = false;
    img.className = "book-return-morph-img";
    card.appendChild(img);

    const spine = document.createElement("div");
    spine.setAttribute("aria-hidden", "true");
    spine.className = "book-return-morph-spine";
    card.appendChild(spine);
  } else {
    const placeholder = document.createElement("div");
    placeholder.className = "book-return-morph-placeholder";
    if (snapshot.title) {
      const label = document.createElement("span");
      label.className = "book-return-morph-title";
      label.textContent = snapshot.title;
      placeholder.appendChild(label);
    }
    card.appendChild(placeholder);
  }

  const pageFace = document.createElement("div");
  pageFace.dataset.bookReturnPage = "true";
  pageFace.className = "book-return-morph-page";
  pageFace.style.backgroundColor = readerBg;
  card.appendChild(pageFace);

  return { card, pageFace };
}

export interface RunBookReturnMorphOptions {
  bookId: string;
  fallbackCover?: BookCoverSnapshot | null;
  updateRoute: () => Promise<void>;
  onFinish?: () => void;
}

/**
 * Runs a pure GPU-compositor cover return flight from `/reader/:bookId` back
 * to the shelf:
 * 1. Immediately freezes background `backdrop-filter` and mounts a lightweight
 *    Frame-0 reader veil before React unmounts `<Reader>`.
 * 2. Defers heavy Home shelf/stats IPC revalidation until the cover settles.
 * 3. Measures the destination cover rect ONCE after commit, hides the resting
 *    slot to avoid ghosting, and animates a cached high-res book cover solely
 *    on `transform: translate3d(...) scale3d(...)` + `opacity`.
 */
export function runBookReturnMorph({
  bookId,
  fallbackCover = null,
  updateRoute,
  onFinish,
}: RunBookReturnMorphOptions): void {
  cancelBookReturnMorph();

  if (typeof document === "undefined" || !document.body) {
    void updateRoute().finally(() => onFinish?.());
    return;
  }

  const durationMs = readBookCloseDurationMs();
  const pageFadeMs = Math.max(60, Math.round(durationMs * PAGE_FACE_FADE_RATIO));
  const veilFadeMs = Math.max(80, Math.round(durationMs * VEIL_FADE_RATIO));
  const readerBg = readReaderBackground();
  const releaseIsolation = acquireBookMorphIsolation();
  const generation = beginBookReturnMorph(durationMs + FALLBACK_SETTLE_GRACE_MS);

  const overlay = document.createElement("div");
  overlay.dataset.bookReturnMorph = "active";
  overlay.setAttribute("aria-hidden", "true");
  overlay.className = "book-return-morph-layer";

  const veil = document.createElement("div");
  veil.dataset.bookReturnVeil = "true";
  veil.className = "book-return-morph-veil";
  veil.style.backgroundColor = readerBg;
  overlay.appendChild(veil);
  document.body.appendChild(overlay);

  let disposed = false;
  let hiddenTarget: HTMLElement | null = null;
  let prevTargetVisibility = "";
  let shelfEl: HTMLElement | null = null;
  let finishTimer: ReturnType<typeof setTimeout> | null = null;
  const animations: Animation[] = [];

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    if (finishTimer !== null) {
      clearTimeout(finishTimer);
      finishTimer = null;
    }
    for (const animation of animations) {
      void animation.finished.catch(() => undefined);
      try {
        animation.cancel();
      } catch {
        // Ignore already-settled animations.
      }
    }
    animations.length = 0;
    if (shelfEl) {
      cancelCompositorAnimation(shelfEl);
      shelfEl = null;
    }
    if (hiddenTarget) {
      hiddenTarget.style.visibility = prevTargetVisibility;
      hiddenTarget = null;
    }
    overlay.remove();
    releaseIsolation();
    if (activeFlight === flight) activeFlight = null;
    settleBookReturnMorph(generation);
    onFinish?.();
  };

  const flight: ActiveFlight = { cancel: cleanup };
  activeFlight = flight;

  void (async () => {
    try {
      await updateRoute();
      if (disposed) return;

      const targetEl = bookId ? findCloseCoverElement(bookId) : null;
      const targetRect = targetEl ? targetEl.getBoundingClientRect() : null;
      const cached = getBookCoverSnapshot(bookId);
      const domSnapshot = resolveCoverFromDom(targetEl);
      const snapshot: BookCoverSnapshot = {
        coverSrc: cached?.coverSrc || domSnapshot?.coverSrc || fallbackCover?.coverSrc || null,
        title: cached?.title || domSnapshot?.title || fallbackCover?.title || "",
        borderRadius: domSnapshot?.borderRadius || cached?.borderRadius || fallbackCover?.borderRadius || "",
      };

      const plan = computeBookReturnPlan({
        viewport: { width: window.innerWidth, height: window.innerHeight },
        targetRect: targetRect
          ? { left: targetRect.left, top: targetRect.top, width: targetRect.width, height: targetRect.height }
          : null,
      });

      if (targetEl && plan.mode === "cover") {
        hiddenTarget = targetEl;
        prevTargetVisibility = targetEl.style.visibility;
        targetEl.style.visibility = "hidden";
      }

      const { card, pageFace } = buildFlyingCard(plan, snapshot, readerBg);
      overlay.appendChild(card);

      if (typeof card.animate !== "function") {
        cleanup();
        return;
      }

      const easing = COMPOSITOR_CURVES.enter;
      const cardAnim = card.animate(plan.cardKeyframes, {
        duration: durationMs,
        easing,
        fill: "forwards",
      });
      const pageAnim = pageFace.animate(plan.pageFaceKeyframes, {
        duration: pageFadeMs,
        easing: COMPOSITOR_CURVES.linear,
        fill: "forwards",
      });
      const veilAnim = veil.animate(plan.veilKeyframes, {
        duration: veilFadeMs,
        easing: COMPOSITOR_CURVES.linear,
        fill: "forwards",
      });
      animations.push(cardAnim, pageAnim, veilAnim);

      shelfEl = document.querySelector<HTMLElement>(".phone-drawer-root");
      if (shelfEl) {
        animateCompositor(shelfEl, plan.shelfKeyframes, {
          durationMs,
          easing,
          fill: "backwards",
        });
      }

      finishTimer = setTimeout(cleanup, durationMs + FALLBACK_SETTLE_GRACE_MS);
      await cardAnim.finished.catch(() => undefined);
      cleanup();
    } catch {
      cleanup();
    }
  })();
}
