/**
 * Opening a book under a finger: the reverse of `book-return-morph.ts`.
 *
 * The cover lifts off its shelf slot and grows to the middle of the screen
 * while the reader's paper fades in behind it, holds cleanly until the reader's
 * first page has genuinely rendered and painted (with a timeout cap), then
 * fades away in one continuous handoff. Everything moves on the compositor
 * (WAAPI `transform` and `opacity` only), so the flight keeps its frame rate
 * while React mounts and prepares the reader underneath.
 *
 * Replaces the `book-open` view transition on touch devices: no full-page
 * snapshot, nothing frozen while the router commits, and it runs on WebKit
 * builds without view transitions too. Desktop keeps the view transition.
 *
 * Order of events:
 * 1. The cover's rect is measured once, the slot is hidden, the card starts
 *    there and the veil (reader's paper colour) starts fading in.
 * 2. Once the veil is opaque — the shelf is fully covered — the route changes,
 *    so the shelf unmounting is never seen.
 * 3. Once the card has landed, the route has committed, AND the reader signals
 *    its first page has painted (bounded by `OPEN_READY_CAP_MS`), the layer
 *    fades out smoothly directly into the reading page.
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
import {
  cancelNativeBookOpen,
  isNativeBookOpenActive,
  notifyNativeBookOpenReady,
  syncNativeBookOpenPaperColor,
} from "../services/native-ios-chrome/book-transition.ts";
import { findCloseCoverElement, getBookCoverSnapshot, type BookCoverSnapshot } from "./book-transition.ts";

/** Share of the flight the veil takes to cover the shelf; the route changes once it has. */
export const OPEN_VEIL_RATIO = 0.45;
/** Slack on top of every timed step before the flight is torn down regardless. */
const OPEN_GRACE_MS = 140;
/** The longest the layer waits for the reader route to commit (matches `waitForRouteCommit`). */
const OPEN_COMMIT_CAP_MS = 400;
/** The longest the cover holds after route mount while waiting for the first page to render. */
export const OPEN_READY_CAP_MS = 2500;
const READER_PAPER_BG_STORAGE_KEY = "lantern-reader-paper-bg";
const READER_BOOK_PAPER_BG_STORAGE_KEY = "lantern-reader-book-paper-bg";
const MAX_CACHED_BOOK_PAPER_COLORS = 64;

let cachedReaderPaperBg: string | null = null;
let cachedBookPaperColors: Map<string, string> | null = null;

function isUsableColor(color: string | null | undefined): color is string {
  if (typeof color !== "string") return false;
  const trimmed = color.trim();
  if (!trimmed || trimmed === "transparent") return false;
  if (trimmed.endsWith(", 0)") || trimmed.endsWith("/ 0)")) return false;
  return true;
}

function loadBookPaperColorMap(): Map<string, string> {
  if (cachedBookPaperColors) return cachedBookPaperColors;
  const map = new Map<string, string>();
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(READER_BOOK_PAPER_BG_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === "string" && isUsableColor(value)) {
              map.set(key, value.trim());
            }
          }
        }
      }
    }
  } catch {
    // Ignore restricted or malformed storage.
  }
  cachedBookPaperColors = map;
  return map;
}

function persistBookPaperColorMap(map: Map<string, string>): void {
  try {
    if (typeof localStorage !== "undefined") {
      const obj: Record<string, string> = {};
      for (const [k, v] of map.entries()) obj[k] = v;
      localStorage.setItem(READER_BOOK_PAPER_BG_STORAGE_KEY, JSON.stringify(obj));
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

/**
 * Caches the reader's resolved paper colour so `book-open-morph` paints its
 * backdrop veil in the actual reading paper colour from frame 0 rather than
 * falling back to the shelf's background colour.
 */
export function rememberReaderPaperBackground(color: string | null | undefined): void {
  if (!isUsableColor(color)) return;
  const normalized = color.trim();
  cachedReaderPaperBg = normalized;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(READER_PAPER_BG_STORAGE_KEY, normalized);
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

/**
 * Caches a specific book's resolved paper colour (for per-book theme overrides)
 * alongside the global fallback so frame 0 matches that book immediately.
 */
export function rememberBookPaperBackground(bookId: string, color: string | null | undefined): void {
  if (!isUsableColor(color)) return;
  const normalized = color.trim();
  if (!isUsableColor(cachedReaderPaperBg)) {
    rememberReaderPaperBackground(normalized);
  }
  if (!bookId) return;
  const map = loadBookPaperColorMap();
  if (map.has(bookId)) map.delete(bookId);
  map.set(bookId, normalized);
  while (map.size > MAX_CACHED_BOOK_PAPER_COLORS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  persistBookPaperColorMap(map);
}

/**
 * Resolves the paper colour for the opening veil: prefers a mounted reader
 * shell, then the per-book cached paper colour (if `bookId` is provided),
 * then the global cached reader theme colour (memory or `localStorage`), and
 * falls back to `readReaderBackground()` only when no reader theme is known.
 */
export function readBookOpenBackground(bookId?: string): string {
  if (typeof document !== "undefined") {
    const shell = document.querySelector<HTMLElement>("[data-reader-shell]");
    if (shell && typeof getComputedStyle === "function") {
      const bg = getComputedStyle(shell).backgroundColor;
      if (isUsableColor(bg)) return bg;
    }
  }
  if (bookId) {
    const perBook = loadBookPaperColorMap().get(bookId);
    if (isUsableColor(perBook)) return perBook;
  }
  if (isUsableColor(cachedReaderPaperBg)) return cachedReaderPaperBg;
  try {
    if (typeof localStorage !== "undefined") {
      const stored = localStorage.getItem(READER_PAPER_BG_STORAGE_KEY);
      if (isUsableColor(stored)) {
        cachedReaderPaperBg = stored.trim();
        return cachedReaderPaperBg;
      }
    }
  } catch {
    // Ignore restricted storage environments.
  }
  return readReaderBackground();
}

/** Resets cached reader paper colour state (unit tests only). */
export function resetReaderPaperBackgroundForTests(): void {
  cachedReaderPaperBg = null;
  cachedBookPaperColors = null;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(READER_PAPER_BG_STORAGE_KEY);
      localStorage.removeItem(READER_BOOK_PAPER_BG_STORAGE_KEY);
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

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
  bookId: string;
  cancel: () => void;
  markReady: (backgroundColor?: string | null) => void;
  setBackgroundColor: (color: string) => void;
}

let activeOpenFlight: ActiveOpenFlight | null = null;

/** Whether a book-open flight is on screen. */
export function isBookOpenMorphActive(): boolean {
  return activeOpenFlight !== null || isNativeBookOpenActive();
}

/**
 * Updates the active opening veil's paper colour once `<Reader>` settles
 * global and per-book theme settings (and persists it for subsequent opens).
 */
export function syncBookOpenBackground(bookId: string, color: string | null | undefined): void {
  rememberBookPaperBackground(bookId, color);
  if (isUsableColor(color)) {
    const normalized = color.trim();
    if (activeOpenFlight && activeOpenFlight.bookId === bookId) {
      activeOpenFlight.setBackgroundColor(normalized);
    }
    syncNativeBookOpenPaperColor(bookId, normalized);
  }
}

/**
 * Signals that `<Reader>` for `bookId` has finished rendering and painting its
 * first screen (or settled on an interactive error/download state), releasing
 * the holding cover to fade out smoothly onto the page.
 */
export function notifyBookOpenReady(
  bookId: string,
  options?: { backgroundColor?: string | null },
): void {
  if (options?.backgroundColor) {
    rememberBookPaperBackground(bookId, options.backgroundColor);
  }
  if (activeOpenFlight && activeOpenFlight.bookId === bookId) {
    activeOpenFlight.markReady(options?.backgroundColor);
  }
  notifyNativeBookOpenReady(bookId, options?.backgroundColor);
}

/**
 * Tears down the flight now. A route change it was still holding back is
 * applied first, so a newer navigation that cancels it always lands after it.
 */
export function cancelBookOpenMorph(): void {
  activeOpenFlight?.cancel();
  activeOpenFlight = null;
  cancelNativeBookOpen();
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface RunBookOpenMorphOptions {
  bookId: string;
  fallbackCover?: BookCoverSnapshot | null;
  /** Swaps the route; resolves once the reader route has committed. */
  updateRoute: () => Promise<void> | void;
  onFinish?: () => void;
  /** Override for the first-page-ready wait cap (defaults to `OPEN_READY_CAP_MS`). */
  readyTimeoutMs?: number;
}

export function runBookOpenMorph({
  bookId,
  fallbackCover = null,
  updateRoute,
  onFinish,
  readyTimeoutMs = OPEN_READY_CAP_MS,
}: RunBookOpenMorphOptions): void {
  cancelBookOpenMorph();

  if (typeof document === "undefined" || !document.body) {
    void Promise.resolve(updateRoute()).finally(() => onFinish?.());
    return;
  }

  const durationMs = readBookCloseDurationMs();
  const veilMs = Math.max(80, Math.round(durationMs * OPEN_VEIL_RATIO));
  const fadeMs = COMPOSITOR_TIMING.scrimExitMs;
  const readyCapMs = Math.max(0, readyTimeoutMs);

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
  const pageColor = readBookOpenBackground(bookId);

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
  // Keep the flying cover clean and crisp until the reader's first page is
  // actually painted underneath — washing it out to an 0.85 tint during load
  // leaves a static ghost cover card sitting on screen before the handoff.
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
  let readyResolved = false;
  let resolveReady!: () => void;
  const readyPromise = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  let routeCommitted: Promise<void> = Promise.resolve();
  const animations: Animation[] = [];
  const hardStop = setTimeout(
    () => cleanup(),
    durationMs + OPEN_COMMIT_CAP_MS + readyCapMs + fadeMs + OPEN_GRACE_MS,
  );

  const setBackgroundColor = (color: string) => {
    if (disposed || !isUsableColor(color)) return;
    veil.style.backgroundColor = color;
    pageFace.style.backgroundColor = color;
  };

  const markReady = (backgroundColor?: string | null) => {
    if (disposed) return;
    if (isUsableColor(backgroundColor)) {
      setBackgroundColor(backgroundColor);
    }
    if (!readyResolved) {
      readyResolved = true;
      resolveReady();
    }
  };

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
    if (!readyResolved) {
      readyResolved = true;
      resolveReady();
    }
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

  const flight: ActiveOpenFlight = {
    bookId,
    cancel: cleanup,
    markReady,
    setBackgroundColor,
  };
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
  animations.push(cardAnim, veilAnim);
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
      // Hold the enlarged cover steadily until the card flight finishes, the
      // route commits, AND the reader reports its first page has painted.
      const readerReady = Promise.race([readyPromise, delay(readyCapMs)]);
      await Promise.all([
        Promise.race([cardAnim.finished.catch(() => undefined), delay(durationMs + OPEN_GRACE_MS)]),
        routeCommitted,
        readerReady,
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
