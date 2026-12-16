import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { claimZoomShortcuts } from "../../services/app-zoom";
import { isNativeChromeActive, setPinchEnabled } from "../../services/native-ios-chrome/core";
import { platform } from "../../services/platform";
import type { FoliateView } from "./foliate-types";

export const PDF_MIN_ZOOM = 50;
export const PDF_MAX_ZOOM = 300;
const VIEWPORT_MAX_SCALE_DIRECTIVE = "maximum-scale=1";
const VIEWPORT_USER_SCALABLE_DIRECTIVE = "user-scalable=no";
const LIGHTBOX_HOST_SELECTOR = "[data-lantern-lightbox='1']";
const LIGHTBOX_MOUNT_SELECTOR = "[data-lantern-lightbox-host='1'], [data-lantern-lightbox='1']";

interface ReaderZoomOptions {
  bookId: string | undefined;
  bookFormat: string | undefined;
  viewRef: RefObject<FoliateView | null>;
  /** Guards the persist write until this book's stored settings have loaded. */
  settingsLoadedBookRef: RefObject<string | null>;
}

export interface PdfPinchPreviewInput {
  basePct: number;
  startDistance: number;
  currentDistance: number;
  startMidX: number;
  startMidY: number;
  currentMidX: number;
  currentMidY: number;
  wasMoved?: boolean;
}

export interface PdfPinchPreview {
  previewRatio: number;
  targetPct: number;
  panX: number;
  panY: number;
  moved: boolean;
}

export function clampPdfZoom(value: number): number {
  if (!Number.isFinite(value)) return 100;
  return Math.min(PDF_MAX_ZOOM, Math.max(PDF_MIN_ZOOM, value));
}

export function isReflowableBookFormat(bookFormat: string | undefined): boolean {
  return Boolean(bookFormat) && bookFormat !== "pdf";
}

export function shouldDisableWholePagePinch(
  bookFormat: string | undefined,
  isTouchDevice: boolean,
): boolean {
  return isTouchDevice && Boolean(bookFormat);
}

export function shouldAllowNativeIosPinch(input: {
  bookFormat: string | undefined;
  lightboxOpen: boolean;
}): boolean {
  if (input.lightboxOpen) return true;
  return !isReflowableBookFormat(input.bookFormat);
}

export interface NativeIosPinchPolicyOptions {
  bookFormat: string | undefined;
  active?: boolean;
  doc?: Document | null;
  setPinch?: (enabled: boolean) => void;
}

/**
 * Disables native `WKWebView.scrollView.pinchGestureRecognizer` on iOS while
 * reading a reflowable book (EPUB/TXT), restoring it for PDFs, the image
 * lightbox, or on reader exit. Completely inert on Android and desktop.
 */
export function bindNativeIosPinchPolicy({
  bookFormat,
  active = isNativeChromeActive(),
  doc = typeof document !== "undefined" ? document : null,
  setPinch = (enabled: boolean) => {
    void setPinchEnabled(enabled);
  },
}: NativeIosPinchPolicyOptions): () => void {
  if (!active || !bookFormat) return () => {};

  let lastApplied: boolean | null = null;
  const emit = (enabled: boolean) => {
    if (lastApplied === enabled) return;
    lastApplied = enabled;
    setPinch(enabled);
  };

  if (!isReflowableBookFormat(bookFormat)) {
    emit(true);
    return () => {};
  }

  const sync = () => {
    const lightboxOpen = Boolean(doc?.querySelector?.(LIGHTBOX_MOUNT_SELECTOR));
    emit(shouldAllowNativeIosPinch({ bookFormat, lightboxOpen }));
  };

  sync();

  let observer: MutationObserver | null = null;
  if (doc?.body && typeof MutationObserver === "function") {
    observer = new MutationObserver(sync);
    observer.observe(doc.body, { childList: true, subtree: false });
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    observer?.disconnect();
    observer = null;
    emit(true);
  };
}

/**
 * Strips any pinch-lock directives (`maximum-scale`, `user-scalable`) so the
 * original base viewport content from `index.html` can be restored cleanly.
 */
export function withoutViewportPinchLock(content: string): string {
  return content
    .split(",")
    .map((part) => part.trim())
    .filter(
      (token) =>
        token.length > 0
        && !/^maximum-scale\s*=/i.test(token)
        && !/^user-scalable\s*=/i.test(token),
    )
    .join(", ");
}

/**
 * Appends `maximum-scale=1, user-scalable=no` idempotently for touch reading
 * sessions without mutating the static `index.html` viewport tag.
 */
export function withViewportPinchLock(baseContent: string): string {
  const clean = withoutViewportPinchLock(baseContent);
  const parts = clean ? [clean] : [];
  parts.push(VIEWPORT_MAX_SCALE_DIRECTIVE, VIEWPORT_USER_SCALABLE_DIRECTIVE);
  return parts.join(", ");
}

/**
 * Computes the compositor-only preview transform for a two-finger PDF pinch.
 * `minPct` allows starting smoothly from a fit-width ratio below 50% without a
 * frame-0 scale pop.
 */
export function computePdfPinchPreview(input: PdfPinchPreviewInput): PdfPinchPreview {
  const safeBase = Number.isFinite(input.basePct) && input.basePct > 0 ? input.basePct : 100;
  const safeStartDist = Number.isFinite(input.startDistance) && input.startDistance > 0
    ? input.startDistance
    : 1;
  const safeCurrentDist = Number.isFinite(input.currentDistance) && input.currentDistance > 0
    ? input.currentDistance
    : safeStartDist;
  const minPct = Math.min(PDF_MIN_ZOOM, safeBase);
  const rawTarget = safeBase * (safeCurrentDist / safeStartDist);
  const targetPct = Math.min(PDF_MAX_ZOOM, Math.max(minPct, rawTarget));
  const previewRatio = targetPct / safeBase;
  const panX = Number.isFinite(input.currentMidX - input.startMidX)
    ? input.currentMidX - input.startMidX
    : 0;
  const panY = Number.isFinite(input.currentMidY - input.startMidY)
    ? input.currentMidY - input.startMidY
    : 0;
  const moved = Boolean(input.wasMoved)
    || Math.abs(previewRatio - 1) > 0.005
    || Math.hypot(panX, panY) > 2;
  return { previewRatio, targetPct, panX, panY, moved };
}

export function formatPdfPinchTransform(
  preview: Pick<PdfPinchPreview, "panX" | "panY" | "previewRatio">,
): string {
  const tx = Number.isFinite(preview.panX) ? preview.panX.toFixed(2) : "0.00";
  const ty = Number.isFinite(preview.panY) ? preview.panY.toFixed(2) : "0.00";
  const ratio = Number.isFinite(preview.previewRatio) && preview.previewRatio > 0
    ? preview.previewRatio.toFixed(4)
    : "1.0000";
  return `translate3d(${tx}px, ${ty}px, 0) scale3d(${ratio}, ${ratio}, 1)`;
}

/**
 * Resolves the single crisp PDF zoom level to commit when fingers lift.
 * Returns `null` when the gesture did not materially change zoom.
 */
export function commitPdfPinchZoom(input: {
  startZoom: number | "fit";
  basePct: number;
  targetPct: number;
  moved: boolean;
}): number | "fit" | null {
  if (!input.moved || !Number.isFinite(input.targetPct)) return null;
  const safeBase = Number.isFinite(input.basePct) && input.basePct > 0 ? input.basePct : 100;
  if (input.startZoom === "fit" && input.targetPct < PDF_MIN_ZOOM && safeBase < PDF_MIN_ZOOM) {
    return null;
  }
  const committed = Math.round(clampPdfZoom(input.targetPct));
  if (input.startZoom === "fit") {
    if (Math.abs(committed - Math.round(safeBase)) < 1) return null;
    return committed;
  }
  if (committed === Math.round(clampPdfZoom(input.startZoom))) return null;
  return committed;
}

// ---------------------------------------------------------------------------
// Ref-counted dynamic viewport pinch lock (mobile / coarse-pointer reader only)
// ---------------------------------------------------------------------------

let viewportPinchLockCount = 0;
let savedViewportBase: string | null = null;
let viewportLockObserver: MutationObserver | null = null;

function isTouchPinchDevice(): boolean {
  if (typeof window === "undefined") return false;
  if (platform.isMobile) return true;
  return window.matchMedia?.("(pointer: coarse)").matches === true;
}

/**
 * Dynamically locks `<meta name="viewport">` while a book is open on a touch
 * device so WKWebView/Android WebView never pinch-zooms the whole app chrome.
 * Desktop fine-pointer sessions never call this and keep native trackpad zoom.
 *
 * Ref-counted so back-to-back book switches never drop the lock, and guarded
 * with a targeted `MutationObserver` on the `<meta>` node so `focus-zoom-guard`
 * releasing on input blur cannot strip the reader lock mid-session.
 */
export function acquireViewportPinchLock(doc: Document | undefined = typeof document !== "undefined" ? document : undefined): () => void {
  const meta = doc?.querySelector<HTMLMetaElement>('meta[name="viewport"]') ?? null;
  if (!meta) return () => {};

  viewportPinchLockCount += 1;
  if (viewportPinchLockCount === 1) {
    savedViewportBase = withoutViewportPinchLock(meta.content);
    const lockedContent = withViewportPinchLock(savedViewportBase);
    if (meta.content !== lockedContent) {
      meta.content = lockedContent;
    }
    if (typeof MutationObserver === "function") {
      viewportLockObserver = new MutationObserver(() => {
        if (viewportPinchLockCount <= 0 || savedViewportBase === null) return;
        const expected = withViewportPinchLock(savedViewportBase);
        if (meta.content !== expected) {
          meta.content = expected;
        }
      });
      viewportLockObserver.observe(meta, { attributes: true, attributeFilter: ["content"] });
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    viewportPinchLockCount = Math.max(0, viewportPinchLockCount - 1);
    if (viewportPinchLockCount === 0) {
      viewportLockObserver?.disconnect();
      viewportLockObserver = null;
      if (savedViewportBase !== null) {
        meta.content = savedViewportBase;
        savedViewportBase = null;
      }
    }
  };
}

interface TouchPoint {
  x: number;
  y: number;
}

function readPinchPoints(touches: TouchList): [TouchPoint, TouchPoint] | null {
  if (!touches || touches.length < 2) return null;
  const t0 = touches[0];
  const t1 = touches[1];
  const useScreen =
    (Number.isFinite(t0.screenX) && Number.isFinite(t0.screenY) && (t0.screenX !== 0 || t0.screenY !== 0))
    || (Number.isFinite(t1.screenX) && Number.isFinite(t1.screenY) && (t1.screenX !== 0 || t1.screenY !== 0));
  return [
    { x: useScreen ? t0.screenX : t0.clientX, y: useScreen ? t0.screenY : t0.clientY },
    { x: useScreen ? t1.screenX : t1.clientX, y: useScreen ? t1.screenY : t1.clientY },
  ];
}

function resolveHostMidpoint(
  touches: TouchList,
  ownerDoc: Document | null | undefined,
): TouchPoint {
  const t0 = touches[0];
  const t1 = touches[1];
  const midClientX = (t0.clientX + t1.clientX) / 2;
  const midClientY = (t0.clientY + t1.clientY) / 2;
  if (ownerDoc && ownerDoc !== document) {
    const frameRect = ownerDoc.defaultView?.frameElement?.getBoundingClientRect?.();
    if (frameRect) {
      return {
        x: frameRect.left + midClientX,
        y: frameRect.top + midClientY,
      };
    }
  }
  return { x: midClientX, y: midClientY };
}

function isInsideLightbox(target: EventTarget | null): boolean {
  const node = target as Node | null;
  if (!node) return false;
  const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
  return Boolean(el?.closest?.(LIGHTBOX_HOST_SELECTOR));
}

/**
 * PDF page zoom: the level itself, the ⌘=/⌘-/⌘0 claim, per-book `localStorage`
 * round-trip, mobile reflowable pinch-zoom lock, and GPU `scale3d()` pinch
 * preview with single crisp commit on release for PDFs.
 *
 * Kept as both state and a ref because the two readers want different things —
 * the footer renders the number, while the foliate view's own long-lived
 * listeners read the newest value without wanting to be re-created for it.
 */
export function useReaderZoom({
  bookId,
  bookFormat,
  viewRef,
  settingsLoadedBookRef,
}: ReaderZoomOptions) {
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const zoomRef = useRef<number | "fit">(zoom);
  const fitPctRef = useRef(100);

  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);

  const applyZoom = useCallback((value: number | "fit") => {
    const renderer = viewRef.current?.renderer;
    if (!renderer) return;
    renderer.setAttribute("zoom", value === "fit" ? "fit-width" : String(value / 100));
  }, [viewRef]);

  const handleZoom = useCallback((delta: number) => {
    const base = zoomRef.current === "fit" ? fitPctRef.current : zoomRef.current;
    const next = Math.min(PDF_MAX_ZOOM, Math.max(PDF_MIN_ZOOM, Math.round((base + delta) / 10) * 10));
    applyZoom(next);
    setZoom(next);
  }, [applyZoom]);

  const handleZoomFit = useCallback(() => {
    applyZoom("fit");
    setZoom("fit");
  }, [applyZoom]);

  // ⌘= / ⌘- / ⌘0 scale the whole window everywhere else in the app. On a PDF
  // they mean the page scale instead, which is the more useful answer for a
  // fixed-layout book — so the reader takes the shortcuts for as long as one
  // is open, and `useAppZoom` stands aside.
  useEffect(() => {
    if (bookFormat !== "pdf") return;
    return claimZoomShortcuts();
  }, [bookFormat]);

  // Native iOS WKWebView pinch gate: disable scrollView.pinchGestureRecognizer
  // while reading reflowable books, restoring for PDFs, lightbox, or exit.
  useEffect(() => bindNativeIosPinchPolicy({ bookFormat }), [bookFormat]);

  // Mobile / coarse-pointer whole-page pinch suppression while a book is open.
  // Reflowable books (EPUB/TXT) disable pinch zoom altogether (font size lives
  // in reader settings); PDFs route two-finger pinch to the GPU preview below.
  // Desktop fine-pointer sessions stay completely untouched so trackpad zoom
  // never regresses.
  useEffect(() => {
    const touchDevice = isTouchPinchDevice();
    if (!shouldDisableWholePagePinch(bookFormat, touchDevice)) return;

    const releaseViewportLock = acquireViewportPinchLock();
    if (!isReflowableBookFormat(bookFormat)) {
      return releaseViewportLock;
    }

    const blockReflowGesture = (event: Event) => {
      if (isInsideLightbox(event.target)) return;
      if (event.cancelable) event.preventDefault();
    };

    // Safari/WKWebView gesture events are separate from single-finger touchmove
    // so preventing them never puts a non-passive touchmove on the document.
    document.addEventListener("gesturestart", blockReflowGesture, { passive: false });
    document.addEventListener("gesturechange", blockReflowGesture, { passive: false });

    return () => {
      document.removeEventListener("gesturestart", blockReflowGesture);
      document.removeEventListener("gesturechange", blockReflowGesture);
      releaseViewportLock();
    };
  }, [bookFormat]);

  // PDF two-finger pinch: pure GPU `translate3d(...) scale3d(...)` preview
  // during the gesture (zero React renders, zero PDF.js re-renders), followed
  // by one crisp `renderer.setAttribute("zoom", ...)` commit on finger lift.
  useEffect(() => {
    if (bookFormat !== "pdf" || !isTouchPinchDevice()) return;

    interface ActivePinch {
      renderer: HTMLElement;
      view: FoliateView;
      prevViewOverflow: string;
      startZoom: number | "fit";
      basePct: number;
      startDistance: number;
      startMidX: number;
      startMidY: number;
      preview: PdfPinchPreview;
    }

    let activePinch: ActivePinch | null = null;
    let previewRaf = 0;
    let attachRaf = 0;
    let boundView: FoliateView | null = null;
    let parentObserver: MutationObserver | null = null;
    const boundDocs = new Set<Document>();

    const cancelPreviewFrame = () => {
      if (previewRaf) {
        cancelAnimationFrame(previewRaf);
        previewRaf = 0;
      }
    };

    const flushPreview = () => {
      previewRaf = 0;
      if (!activePinch) return;
      activePinch.renderer.style.transform = formatPdfPinchTransform(activePinch.preview);
    };

    const schedulePreview = () => {
      if (previewRaf) return;
      previewRaf = requestAnimationFrame(flushPreview);
    };

    const clearPreviewStyles = (pinch: ActivePinch) => {
      pinch.renderer.style.transform = "";
      pinch.renderer.style.transformOrigin = "";
      pinch.renderer.style.willChange = "";
      pinch.view.style.overflow = pinch.prevViewOverflow;
    };

    const finishPinch = (shouldCommit: boolean) => {
      cancelPreviewFrame();
      const pinch = activePinch;
      if (!pinch) return;
      activePinch = null;
      clearPreviewStyles(pinch);
      if (!shouldCommit) return;

      const committed = commitPdfPinchZoom({
        startZoom: pinch.startZoom,
        basePct: pinch.basePct,
        targetPct: pinch.preview.targetPct,
        moved: pinch.preview.moved,
      });
      if (committed === null) return;
      applyZoom(committed);
      setZoom(committed);
    };

    const onGestureEvent = (event: Event) => {
      if (event.cancelable) event.preventDefault();
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 2) return;
      const view = viewRef.current;
      const renderer = view?.renderer as HTMLElement | undefined;
      if (!view || !renderer) return;
      const points = readPinchPoints(event.touches);
      if (!points) return;

      const startDistance = Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y);
      if (!(startDistance > 0)) return;

      const startMidX = (points[0].x + points[1].x) / 2;
      const startMidY = (points[0].y + points[1].y) / 2;
      const startZoom = zoomRef.current;
      const basePct = startZoom === "fit" ? Math.max(10, fitPctRef.current) : startZoom;

      // Measure layout geometry once at pinch start — never inside touchmove.
      const rendererRect = renderer.getBoundingClientRect();
      const targetNode = event.target as Node | null;
      const ownerDoc = targetNode
        ? (targetNode.nodeType === 9 ? (targetNode as Document) : targetNode.ownerDocument)
        : document;
      const hostMid = resolveHostMidpoint(event.touches, ownerDoc);
      const originX = rendererRect.width > 0
        ? Math.max(0, Math.min(rendererRect.width, hostMid.x - rendererRect.left))
        : 0;
      const originY = rendererRect.height > 0
        ? Math.max(0, Math.min(rendererRect.height, hostMid.y - rendererRect.top))
        : 0;

      if (activePinch) {
        clearPreviewStyles(activePinch);
      }

      const prevViewOverflow = view.style.overflow;
      view.style.overflow = "hidden";
      renderer.style.willChange = "transform";
      renderer.style.transformOrigin = `${originX.toFixed(1)}px ${originY.toFixed(1)}px`;

      activePinch = {
        renderer,
        view,
        prevViewOverflow,
        startZoom,
        basePct,
        startDistance,
        startMidX,
        startMidY,
        preview: {
          previewRatio: 1,
          targetPct: basePct,
          panX: 0,
          panY: 0,
          moved: false,
        },
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!activePinch || event.touches.length < 2) return;
      if (event.cancelable) event.preventDefault();
      const points = readPinchPoints(event.touches);
      if (!points) return;

      const currentDistance = Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y);
      const currentMidX = (points[0].x + points[1].x) / 2;
      const currentMidY = (points[0].y + points[1].y) / 2;
      activePinch.preview = computePdfPinchPreview({
        basePct: activePinch.basePct,
        startDistance: activePinch.startDistance,
        currentDistance,
        startMidX: activePinch.startMidX,
        startMidY: activePinch.startMidY,
        currentMidX,
        currentMidY,
        wasMoved: activePinch.preview.moved,
      });
      schedulePreview();
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (!activePinch || event.touches.length >= 2) return;
      finishPinch(true);
    };

    const onTouchCancel = () => {
      if (!activePinch) return;
      finishPinch(false);
    };

    const bindTarget = (target: EventTarget) => {
      target.addEventListener("touchstart", onTouchStart as EventListener, { passive: true });
      target.addEventListener("touchmove", onTouchMove as EventListener, { passive: false });
      target.addEventListener("touchend", onTouchEnd as EventListener, { passive: true });
      target.addEventListener("touchcancel", onTouchCancel as EventListener, { passive: true });
      target.addEventListener("gesturestart", onGestureEvent, { passive: false });
      target.addEventListener("gesturechange", onGestureEvent, { passive: false });
    };

    const unbindTarget = (target: EventTarget) => {
      target.removeEventListener("touchstart", onTouchStart as EventListener);
      target.removeEventListener("touchmove", onTouchMove as EventListener);
      target.removeEventListener("touchend", onTouchEnd as EventListener);
      target.removeEventListener("touchcancel", onTouchCancel as EventListener);
      target.removeEventListener("gesturestart", onGestureEvent);
      target.removeEventListener("gesturechange", onGestureEvent);
    };

    const bindDoc = (doc: Document | null | undefined) => {
      if (!doc || boundDocs.has(doc)) return;
      boundDocs.add(doc);
      bindTarget(doc);
    };

    const onSectionLoad = (event: Event) => {
      for (const existing of boundDocs) {
        if (!existing.defaultView) {
          unbindTarget(existing);
          boundDocs.delete(existing);
        }
      }
      const detail = (event as CustomEvent<{ doc?: Document }>).detail;
      bindDoc(detail?.doc);
    };

    const unbindCurrentView = () => {
      finishPinch(false);
      if (boundView) {
        boundView.removeEventListener("load", onSectionLoad);
        unbindTarget(boundView);
        boundView = null;
      }
      for (const doc of boundDocs) {
        unbindTarget(doc);
      }
      boundDocs.clear();
    };

    const bindCurrentView = () => {
      const view = viewRef.current;
      if (!view) return false;
      if (view === boundView) return true;

      unbindCurrentView();
      boundView = view;
      bindTarget(view);
      view.addEventListener("load", onSectionLoad);

      const contents = view.renderer?.getContents?.();
      if (Array.isArray(contents)) {
        for (const item of contents) bindDoc(item?.doc);
      }

      if (!parentObserver && view.parentElement && typeof MutationObserver === "function") {
        parentObserver = new MutationObserver(() => {
          if (viewRef.current !== boundView) bindCurrentView();
        });
        parentObserver.observe(view.parentElement, { childList: true });
      }
      return true;
    };

    // `useReaderZoom` runs before `useFoliateView`'s effect creates `viewRef.current`;
    // retry via rAF until the `<foliate-view>` mounts (usually frame 1).
    let attempts = 0;
    const ensureBound = () => {
      attachRaf = 0;
      if (bindCurrentView()) return;
      if (attempts < 120) {
        attempts += 1;
        attachRaf = requestAnimationFrame(ensureBound);
      }
    };
    ensureBound();

    return () => {
      if (attachRaf) cancelAnimationFrame(attachRaf);
      parentObserver?.disconnect();
      parentObserver = null;
      unbindCurrentView();
    };
  }, [applyZoom, bookFormat, viewRef]);

  /** Called from the book load once its stored settings are in hand. */
  const restoreSavedZoom = useCallback(() => {
    const savedZoom = localStorage.getItem(`reader-zoom-${bookId}`);
    if (savedZoom === "fit") {
      setZoom("fit");
      return;
    }
    const parsedZoom = savedZoom ? parseInt(savedZoom, 10) : NaN;
    if (Number.isFinite(parsedZoom) && parsedZoom >= PDF_MIN_ZOOM && parsedZoom <= PDF_MAX_ZOOM) {
      setZoom(parsedZoom);
    }
  }, [bookId]);

  // Persist per-book PDF zoom after load. Debounce to avoid thrashing during
  // rapid zoom-button clicks; only write once the user settles.
  useEffect(() => {
    if (settingsLoadedBookRef.current !== bookId) return;
    if (bookFormat !== "pdf") return;
    const handle = window.setTimeout(() => {
      localStorage.setItem(`reader-zoom-${bookId}`, zoom === "fit" ? "fit" : String(zoom));
    }, 500);
    return () => window.clearTimeout(handle);
  }, [zoom, bookId, bookFormat, settingsLoadedBookRef]);

  return { zoom, zoomRef, fitPctRef, handleZoom, handleZoomFit, restoreSavedZoom };
}
