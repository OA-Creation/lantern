import { isNarrowNow } from "../../hooks/useIsNarrow.ts";

/**
 * Where a tap on the page lands, on a phone.
 *
 * A phone has no margins to click and no keyboard to page with, so the page
 * itself has to carry the three things a reader does most: back a page, forward
 * a page, and "show me the controls". Splitting the width in three is the
 * arrangement every touch reader converged on — the two outer thirds page, the
 * middle one raises the chrome — and it is the one a reader already knows
 * before they open this app.
 *
 * A pure function, deliberately: this is the only place the split is decided,
 * so the one-handed mode is a parameter here and nowhere else. The caller
 * passes the *iframe's* client width and the event's `clientX`, which share a
 * coordinate system — the listeners live inside foliate's chapter document, so
 * no host offset is involved and none should be added.
 */
export type TapZone = "previous" | "menu" | "next";

export const MOBILE_WIDTH_BREAKPOINT_PX = 768;
export const MOBILE_LANDSCAPE_SHORT_SIDE_MAX_PX = 600;
/**
 * Outer left/right strips (`0..18%` and `82..100%`) used for edge page-turn
 * classification on mobile touch: tapping blank space (margins, line gaps,
 * post-paragraph whitespace) turns pages immediately, while tapping a word
 * always looks up that word instead of turning the page.
 */
export const EDGE_PAGE_TURN_RATIO = 0.18;
/** Max interval between two taps in the center zone to toggle the reader menu. */
export const CENTER_DOUBLE_TAP_WINDOW_MS = 260;
/**
 * Hold duration for a single-tap word lookup inside the center `"menu"` zone.
 * Matched to `CENTER_DOUBLE_TAP_WINDOW_MS` so any second tap within the
 * double-tap window cancels the pending lookup with zero word-card flash.
 */
export const CENTER_WORD_LOOKUP_DELAY_MS = 260;
/**
 * After a center-whitespace single tap immediately opens the reader chrome,
 * a second tap at the same spot within this window is absorbed as part of a
 * double-tap-to-open gesture rather than immediately closing the chrome.
 */
export const CENTER_WHITESPACE_DOUBLE_TAP_ABSORB_MS = 280;
/** Max travel distance (px) between the two taps of a center double-tap. */
export const CENTER_DOUBLE_TAP_MAX_DISTANCE_PX = 28;

export interface MobileTouchReaderSnapshot {
  hostWidth: number;
  hostHeight: number;
  isCoarsePointer: boolean;
  isNarrowShell: boolean;
}

/**
 * Pure decision helper for whether the reader should use mobile touch tap
 * zones, center double-tap menu summoning, and touch-first overlay dismissal.
 *
 * Reads the top-level host window dimensions (never a chapter iframe) so
 * phones in landscape (`844×390`, `852×393`, `932×430`, etc.) stay on mobile
 * touch rules while desktop windows and iPads (`>= 768px` wide and `>= 600px`
 * short side) keep desktop mouse/tablet interactions.
 */
export function isMobileTouchReaderViewport({
  hostWidth,
  hostHeight,
  isCoarsePointer,
  isNarrowShell,
}: MobileTouchReaderSnapshot): boolean {
  if (isNarrowShell) return true;
  if (hostWidth > 0 && hostWidth < MOBILE_WIDTH_BREAKPOINT_PX) return true;
  if (isCoarsePointer && hostWidth > 0 && hostHeight > 0) {
    return Math.min(hostWidth, hostHeight) < MOBILE_LANDSCAPE_SHORT_SIDE_MAX_PX;
  }
  return false;
}

/**
 * Live top-level host-window check shared by EPUB (`useReaderInteractions.ts`),
 * TXT/Markdown (`TextBookReader.tsx`), and outer-margin clicks (`Reader.tsx`).
 */
export function isMobileTouchReaderNow(): boolean {
  const isNarrowShell = isNarrowNow();
  if (isNarrowShell) return true;
  if (typeof window === "undefined") return false;
  const hostWidth = typeof window.innerWidth === "number" ? window.innerWidth : 0;
  const hostHeight = typeof window.innerHeight === "number" ? window.innerHeight : 0;
  const isCoarsePointer = typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches;
  return isMobileTouchReaderViewport({
    hostWidth,
    hostHeight,
    isCoarsePointer,
    isNarrowShell,
  });
}

/**
 * `x` outside `[0, width]` is clamped rather than rejected: WebKit reports
 * coordinates a fraction of a pixel past the edge on a scaled document, and the
 * honest answer for a tap at -0.4px is "the left zone", not "no zone at all".
 * A width of zero or NaN — a document that has not laid out yet — answers
 * `menu`, the one zone that cannot lose the reader their place.
 *
 * `oneHand` is Apple Books' "Both Margins Advance": the thumb holding the
 * phone reaches one edge only, so both outer zones turn forward and going back
 * is the swipe's job. The middle zone still raises the chrome — a one-handed
 * reader has not lost the menu.
 */
export function classifyReaderTap(x: number, width: number, oneHand = false): TapZone {
  if (!(width > 0)) return "menu";
  const clamped = Math.min(Math.max(x, 0), width);
  if (clamped < width / 3) return oneHand ? "next" : "previous";
  if (clamped >= (width * 2) / 3) return "next";
  return "menu";
}

/**
 * Map a `clientX` from inside foliate's chapter iframe to the host viewport.
 *
 * In paginated flow the iframe is not the page: foliate lays the whole section
 * out in columns and sizes the iframe to all of them (`expand()` in
 * paginator.js), then pages by scrolling the container around it. A tap's
 * `clientX` therefore carries the width of every page before this one, and the
 * document's `clientWidth` is the whole chapter — thirds cut from those numbers
 * land on the chapter, not on the page under the finger (in a 20-page chapter,
 * a tap anywhere on the first six pages read as "previous"). The iframe
 * element's box in the host document already accounts for the scroll, so adding
 * its `left` recovers the on-screen position; the ratio covers a frame drawn at
 * a different size than its document, foliate's fixed-layout scaling.
 *
 * In scrolled flow the frame sits at the page's left edge at scale 1, so the
 * mapping is the identity — one formula serves both flows.
 */
export function frameClientXToHost(
  clientX: number,
  frame: { left: number; width: number },
  frameDocumentWidth: number,
): number {
  const scale = frame.width > 0 && frameDocumentWidth > 0
    ? frame.width / frameDocumentWidth
    : 1;
  return frame.left + clientX * scale;
}

/**
 * The same split, for a reader that renders in the host document.
 *
 * Text books (txt/md/html) do not go through foliate and have no iframe, so
 * their `clientX` is a window coordinate while their page is one box inside
 * that window. Measuring against the window would put the zone boundaries in
 * the wrong place the moment anything sits beside the page — a docked side
 * panel on a wide window, or the left inset of a landscape phone. The box is
 * the page, so the box is what the thirds are cut from.
 *
 * An unmeasured box (zero width, or a rect read before layout) falls through to
 * `menu` exactly as an unmeasured document does.
 */
export function classifyReaderTapInBox(
  clientX: number,
  box: { left: number; width: number },
  oneHand = false,
): TapZone {
  return classifyReaderTap(clientX - box.left, box.width, oneHand);
}

const READER_MEDIA_TAGS = new Set(["IMG", "IMAGE", "SVG", "VIDEO", "PICTURE"]);

/**
 * Whether a reader click/drag landed directly on a non-text media node (an
 * illustration `<img>`, SVG `<image>`, `<svg>`, `<video>`, or `<picture>`).
 * SVG `<text>`/`<tspan>` and `<figcaption>` stay false so selectable captions
 * and diagram labels remain lookable.
 */
export function isReaderMediaTapTarget(target: EventTarget | null): boolean {
  const node = target as Node | null;
  const element = node?.nodeType === 1 ? node as Element : node?.parentElement;
  const tag = element?.tagName?.toUpperCase();
  return Boolean(tag && READER_MEDIA_TAGS.has(tag));
}

export interface NarrowHostTapOptions {
  narrow: boolean;
  bookReady: boolean;
  chromeOpen: boolean;
  hasActiveSelection: boolean;
  hasOpenOverlay?: boolean;
  button: number;
  hasModifierKey: boolean;
  defaultPrevented: boolean;
  interactiveTarget: boolean;
  clientX: number;
  box: { left: number; width: number } | null | undefined;
  oneHand: boolean;
}

/**
 * Resolves a narrow-viewport tap that landed on the Foliate host outside the
 * chapter iframe (for example `foliate-paginator`'s outer margin tracks or
 * `#background` behind a full-page illustration). Clicks inside the chapter
 * iframe never bubble out to the host, so there is no double-handling.
 */
export function resolveNarrowHostTapZone(options: NarrowHostTapOptions): TapZone | null {
  if (
    !options.narrow
    || !options.bookReady
    || options.hasActiveSelection
    || options.hasOpenOverlay
    || options.defaultPrevented
    || options.interactiveTarget
    || options.button !== 0
    || options.hasModifierKey
  ) {
    return null;
  }
  if (options.chromeOpen) return "menu";
  if (!options.box || !(options.box.width > 0)) return "menu";
  return classifyReaderTapInBox(options.clientX, options.box, options.oneHand);
}

/**
 * The iframe's un-transformed CSS layout width matching `event.clientX`.
 *
 * In `foliate-js`'s paginated flow, `paginator.js` sizes the `<iframe>` to all
 * columns (`expandedSize = pageCount * pageSize`) while setting
 * `documentElement.style.width = pageSize` so CSS multi-column overflows the
 * root element. Reading `doc.documentElement.clientWidth` therefore returns a
 * single page width instead of the iframe's viewport width, making
 * `frameRect.width / documentWidth` equal `pageCount` (e.g. 10×) instead of 1.
 * `doc.defaultView.innerWidth` (and `frameElement.offsetWidth`) is the true
 * un-transformed layout width across paginated, scrolled, and CSS-transformed
 * fixed-layout frames.
 */
export function frameLayoutWidth(doc: Document, frameElement?: Element | null): number {
  const winWidth = doc.defaultView?.innerWidth;
  if (typeof winWidth === "number" && Number.isFinite(winWidth) && winWidth > 0) {
    return winWidth;
  }
  const offsetWidth = (frameElement as HTMLElement | null | undefined)?.offsetWidth;
  if (typeof offsetWidth === "number" && Number.isFinite(offsetWidth) && offsetWidth > 0) {
    return offsetWidth;
  }
  return doc.documentElement?.clientWidth ?? 0;
}

/** Symmetric Y-axis mapping from chapter iframe `clientY` to host viewport. */
export function frameClientYToHost(
  clientY: number,
  frame: { top: number; height: number },
  frameDocumentHeight: number,
): number {
  const scale = frame.height > 0 && frameDocumentHeight > 0
    ? frame.height / frameDocumentHeight
    : 1;
  return frame.top + clientY * scale;
}

/** Symmetric un-transformed CSS layout height matching `event.clientY`. */
export function frameLayoutHeight(doc: Document, frameElement?: Element | null): number {
  const winHeight = doc.defaultView?.innerHeight;
  if (typeof winHeight === "number" && Number.isFinite(winHeight) && winHeight > 0) {
    return winHeight;
  }
  const offsetHeight = (frameElement as HTMLElement | null | undefined)?.offsetHeight;
  if (typeof offsetHeight === "number" && Number.isFinite(offsetHeight) && offsetHeight > 0) {
    return offsetHeight;
  }
  return doc.documentElement?.clientHeight ?? 0;
}

/**
 * Whether a tap falls inside the dedicated outer left (`0..18%`) or right
 * (`82..100%`) page-turn strip of the visible reader box.
 */
export function classifyEdgePageTurnZone(
  clientX: number,
  box: { left: number; width: number },
  oneHand = false,
): "previous" | "next" | null {
  if (!(box.width > 0) || !Number.isFinite(box.left) || !Number.isFinite(clientX)) {
    return null;
  }
  const relative = Math.min(Math.max(clientX - box.left, 0), box.width);
  const edgeWidth = box.width * EDGE_PAGE_TURN_RATIO;
  if (relative < edgeWidth) return oneHand ? "next" : "previous";
  if (relative >= box.width - edgeWidth) return "next";
  return null;
}

export interface MobileTapTimerHost {
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

export interface ActiveShieldInput {
  x: number;
  y: number;
  now: number;
  chromeOpen: boolean;
  transientOverlayOpen: boolean;
  onTapZone(zone: TapZone): void;
  onDismissOverlay(): boolean;
}

export type ActiveShieldOutcome =
  | "absorbed-whitespace-double-tap"
  | "absorbed-chrome-dismiss-double-tap"
  | "dismissed-chrome"
  | "dismissed-overlay"
  | null;

export interface MobileContentTapInput {
  x: number;
  y: number;
  now: number;
  zone: TapZone;
  edgeZone: "previous" | "next" | null;
  hasWordTarget: boolean;
  onTapZone(zone: TapZone): void;
  onWordLookup(): void;
  canFireDeferredLookup?(): boolean;
}

export type MobileContentTapOutcome =
  | "edge-turn"
  | "zone-turn"
  | "center-double-tap-menu"
  | "center-whitespace-menu"
  | "word-lookup-immediate"
  | "word-lookup-deferred";

export interface MobileTapGestureController {
  handleActiveShield(input: ActiveShieldInput): ActiveShieldOutcome;
  handleContentTap(input: MobileContentTapInput): MobileContentTapOutcome;
  cancelPendingWordLookup(): void;
  reset(): void;
  hasPendingCenterWordLookup(): boolean;
  /** True while a post-chrome-dismiss double-tap absorption window is armed. */
  hasPendingShieldAbsorb(): boolean;
}

const DEFAULT_TIMERS: MobileTapTimerHost = {
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (id) => window.clearTimeout(id),
};

/**
 * Shared `1A` mobile tap state machine used by both EPUB (`useReaderInteractions`)
 * and TXT/Markdown (`TextBookReader`):
 *
 * 1. Strict Overlay-Dismiss Shield: while chrome or any transient overlay
 *    (word card, sentence gloss, footnote, settings, sheet) is open, a tap
 *    anywhere only dismisses it — zero word lookup, zero page turn.
 * 2. Center double-tap menu (`zone === "menu"`, <= 260ms & <= 28px): holds
 *    single-tap word lookup in the center zone behind a pending timer; a
 *    second tap cancels that timer with zero word-card flash and immediately
 *    summons the chrome menu.
 * 3. Center whitespace single-tap summons the menu immediately (0ms) and
 *    absorbs a trailing second tap within 280ms & 28px so double-tapping
 *    whitespace never opens-then-immediately-closes the menu.
 * 4. Outer edge strips (0..18% / 82..100%) and inner left/right thirds both
 *    prioritize word lookup first: tapping a word looks it up immediately
 *    (canceling any pending center lookup), and tapping blank space turns the
 *    page immediately.
 */
export function createMobileTapGestureController(
  timers: MobileTapTimerHost = DEFAULT_TIMERS,
): MobileTapGestureController {
  let pendingTimer: number | null = null;
  let pendingCenterTap: { x: number; y: number; at: number } | null = null;
  let recentWhitespaceMenuOpen: { x: number; y: number; at: number } | null = null;
  let recentChromeDismiss: { x: number; y: number; at: number } | null = null;

  const cancelPendingWordLookup = () => {
    if (pendingTimer !== null) {
      timers.clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    pendingCenterTap = null;
  };

  const reset = () => {
    cancelPendingWordLookup();
    recentWhitespaceMenuOpen = null;
    recentChromeDismiss = null;
  };

  const isWithinDoubleTap = (
    first: { x: number; y: number; at: number },
    x: number,
    y: number,
    now: number,
    windowMs: number,
  ): boolean => (
    now - first.at >= 0
    && now - first.at <= windowMs
    && Math.hypot(x - first.x, y - first.y) <= CENTER_DOUBLE_TAP_MAX_DISTANCE_PX
  );

  return {
    handleActiveShield({
      x,
      y,
      now,
      chromeOpen,
      transientOverlayOpen,
      onTapZone,
      onDismissOverlay,
    }: ActiveShieldInput): ActiveShieldOutcome {
      if (transientOverlayOpen && onDismissOverlay()) {
        reset();
        return "dismissed-overlay";
      }
      if (chromeOpen) {
        if (
          recentWhitespaceMenuOpen
          && isWithinDoubleTap(
            recentWhitespaceMenuOpen,
            x,
            y,
            now,
            CENTER_WHITESPACE_DOUBLE_TAP_ABSORB_MS,
          )
        ) {
          recentWhitespaceMenuOpen = null;
          cancelPendingWordLookup();
          return "absorbed-whitespace-double-tap";
        }
        reset();
        recentChromeDismiss = { x, y, at: now };
        onTapZone("menu");
        return "dismissed-chrome";
      }
      if (recentChromeDismiss) {
        const dismissed = recentChromeDismiss;
        recentChromeDismiss = null;
        if (
          isWithinDoubleTap(
            dismissed,
            x,
            y,
            now,
            CENTER_WHITESPACE_DOUBLE_TAP_ABSORB_MS,
          )
        ) {
          cancelPendingWordLookup();
          return "absorbed-chrome-dismiss-double-tap";
        }
      }
      return null;
    },

    handleContentTap({
      x,
      y,
      now,
      zone,
      edgeZone,
      hasWordTarget,
      onTapZone,
      onWordLookup,
      canFireDeferredLookup,
    }: MobileContentTapInput): MobileContentTapOutcome {
      if (edgeZone !== null) {
        reset();
        if (hasWordTarget) {
          onWordLookup();
          return "word-lookup-immediate";
        }
        onTapZone(edgeZone);
        return "edge-turn";
      }

      if (zone === "menu") {
        if (
          pendingCenterTap
          && isWithinDoubleTap(pendingCenterTap, x, y, now, CENTER_DOUBLE_TAP_WINDOW_MS)
        ) {
          reset();
          onTapZone("menu");
          return "center-double-tap-menu";
        }

        if (hasWordTarget) {
          cancelPendingWordLookup();
          recentWhitespaceMenuOpen = null;
          recentChromeDismiss = null;
          pendingCenterTap = { x, y, at: now };
          pendingTimer = timers.setTimeout(() => {
            pendingTimer = null;
            pendingCenterTap = null;
            if (canFireDeferredLookup && !canFireDeferredLookup()) return;
            onWordLookup();
          }, CENTER_WORD_LOOKUP_DELAY_MS);
          return "word-lookup-deferred";
        }

        cancelPendingWordLookup();
        recentChromeDismiss = null;
        recentWhitespaceMenuOpen = { x, y, at: now };
        onTapZone("menu");
        return "center-whitespace-menu";
      }

      reset();
      if (hasWordTarget) {
        onWordLookup();
        return "word-lookup-immediate";
      }
      onTapZone(zone);
      return "zone-turn";
    },

    cancelPendingWordLookup,
    reset,
    hasPendingCenterWordLookup: () => pendingTimer !== null,
    hasPendingShieldAbsorb: () => recentChromeDismiss !== null,
  };
}
