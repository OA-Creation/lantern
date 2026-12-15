import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import i18n from "i18next";
import { schemeScopeOf } from "./color-scheme-scope";
import { Minus, Moon, Plus, RotateCcw, Sun, X } from "./icons";
import { pushKeyLayer } from "./layer-stack";
import { DARK_MEDIA_ATTR, type DarkMediaKind } from "../pages/reader/dark-media-guard";

export const LIGHTBOX_MIN_SCALE = 1;
export const LIGHTBOX_MAX_SCALE = 5;
export const LIGHTBOX_DOUBLE_TAP_SCALE = 2.5;
export const MIN_LIGHTBOX_MEDIA_PX = 48;
export const LIGHTBOX_DOUBLE_TAP_WINDOW_MS = 280;
export const LIGHTBOX_DOUBLE_TAP_MAX_DIST_PX = 24;

export interface ImageLightboxOptions {
  src: string;
  alt?: string;
  caption?: string;
  isDarkTheme?: boolean;
  darkMediaKind?: DarkMediaKind;
  sourceElement?: Element | null;
}

export interface LightboxMediaTarget {
  element: Element;
  src: string;
  alt?: string;
  caption?: string;
  darkMediaKind?: DarkMediaKind;
}

const XLINK_NS = "http://www.w3.org/1999/xlink";
const FILENAME_LIKE_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|tiff?|avif|ico)$/i;
const GENERIC_ALT_RE = /^(?:img|image|pic|picture|photo|fig|figure|cover|illustration|graphic|untitled|dsc|pxl|screenshot)?[\s_#-]*\d*$/i;

export interface LightboxTransform {
  scale: number;
  x: number;
  y: number;
}

export interface LightboxPinchInput {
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
}

export function clampLightboxScale(scale: number): number {
  if (!Number.isFinite(scale)) return LIGHTBOX_MIN_SCALE;
  return Math.min(LIGHTBOX_MAX_SCALE, Math.max(LIGHTBOX_MIN_SCALE, scale));
}

export function formatLightboxTransform({ scale, x, y }: LightboxTransform): string {
  const safeScale = clampLightboxScale(scale);
  const safeX = Number.isFinite(x) ? x : 0;
  const safeY = Number.isFinite(y) ? y : 0;
  return `translate3d(${safeX}px, ${safeY}px, 0) scale3d(${safeScale}, ${safeScale}, 1)`;
}

/**
 * Focal-point-anchored two-finger pinch transform for the lightbox image.
 * Keeps the image point under the starting midpoint pinned under the current
 * midpoint as scale changes, and resets pan to (0, 0) when clamped back to 1×.
 */
export function computeLightboxPinchTransform(input: LightboxPinchInput): LightboxTransform {
  const safeStartDist = Number.isFinite(input.startDistance) && input.startDistance > 0
    ? input.startDistance
    : 1;
  const safeCurrentDist = Number.isFinite(input.currentDistance) && input.currentDistance > 0
    ? input.currentDistance
    : safeStartDist;
  const safeStartScale = clampLightboxScale(input.startScale);
  const nextScale = clampLightboxScale(safeStartScale * (safeCurrentDist / safeStartDist));
  if (nextScale <= LIGHTBOX_MIN_SCALE + 0.01) {
    return { scale: LIGHTBOX_MIN_SCALE, x: 0, y: 0 };
  }
  const ratio = nextScale / safeStartScale;
  const x = input.startOffsetX * ratio
    + (input.currentMidX - input.centerX)
    - (input.startMidX - input.centerX) * ratio;
  const y = input.startOffsetY * ratio
    + (input.currentMidY - input.centerY)
    - (input.startMidY - input.centerY) * ratio;
  return {
    scale: nextScale,
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
  };
}

/**
 * Normalizes a live gesture preview transform into the single committed state
 * applied on finger lift so WebKit drops the preview bitmap and re-rasterizes
 * crisply at the final scale.
 */
export function settleLightboxTransform(transform: LightboxTransform): LightboxTransform {
  const scale = clampLightboxScale(transform.scale);
  if (scale <= LIGHTBOX_MIN_SCALE + 0.01) {
    return { scale: LIGHTBOX_MIN_SCALE, x: 0, y: 0 };
  }
  return {
    scale: Math.round(scale * 1000) / 1000,
    x: Number.isFinite(transform.x) ? Math.round(transform.x * 100) / 100 : 0,
    y: Number.isFinite(transform.y) ? Math.round(transform.y * 100) / 100 : 0,
  };
}

export function computeDoubleTapScale(currentScale: number): number {
  return currentScale > LIGHTBOX_MIN_SCALE + 0.05
    ? LIGHTBOX_MIN_SCALE
    : LIGHTBOX_DOUBLE_TAP_SCALE;
}

function normalizeCaptionText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function basenameStem(src: string | undefined): string {
  if (!src) return "";
  try {
    const clean = src.split(/[?#]/)[0];
    const last = clean.slice(clean.lastIndexOf("/") + 1);
    const decoded = decodeURIComponent(last);
    return decoded.replace(/\.[^.]+$/, "").trim().toLowerCase();
  } catch {
    return "";
  }
}

export function isMeaningfulAltText(alt: string | null | undefined, src?: string): boolean {
  const cleaned = normalizeCaptionText(alt);
  if (cleaned.length < 2) return false;
  if (FILENAME_LIKE_RE.test(cleaned)) return false;
  if (GENERIC_ALT_RE.test(cleaned)) return false;
  const stem = basenameStem(src);
  if (stem && cleaned.toLowerCase() === stem) return false;
  return true;
}

/**
 * Extracts an illustration caption from a parent `<figure>`'s `<figcaption>`,
 * falling back to a meaningful, non-filename `alt` (or SVG `<title>` / `aria-label`).
 */
export function extractLightboxCaption(element: Element, src?: string): string | undefined {
  const figure = typeof element.closest === "function" ? element.closest("figure") : null;
  if (figure) {
    const figcaption = figure.querySelector("figcaption");
    const figText = normalizeCaptionText(figcaption?.textContent);
    if (figText) return figText;
  }

  const rawAlt = element.getAttribute("alt")
    ?? element.getAttribute("aria-label")
    ?? element.querySelector?.("title")?.textContent
    ?? "";
  if (isMeaningfulAltText(rawAlt, src)) {
    return normalizeCaptionText(rawAlt);
  }
  return undefined;
}

function measureMediaElement(element: Element, fallbackElement?: Element | null): { width: number; height: number } {
  const rect = typeof element.getBoundingClientRect === "function"
    ? element.getBoundingClientRect()
    : null;
  let width = rect && rect.width > 0 ? rect.width : 0;
  let height = rect && rect.height > 0 ? rect.height : 0;

  if ((width <= 0 || height <= 0) && fallbackElement && typeof fallbackElement.getBoundingClientRect === "function") {
    const fb = fallbackElement.getBoundingClientRect();
    if (width <= 0 && fb.width > 0) width = fb.width;
    if (height <= 0 && fb.height > 0) height = fb.height;
  }

  if (width <= 0) {
    const img = element as HTMLImageElement;
    width = Number(img.naturalWidth || element.getAttribute("width") || fallbackElement?.getAttribute("width")) || 0;
  }
  if (height <= 0) {
    const img = element as HTMLImageElement;
    height = Number(img.naturalHeight || element.getAttribute("height") || fallbackElement?.getAttribute("height")) || 0;
  }
  return { width, height };
}

function readSvgImageHref(imageEl: Element): string {
  return (
    imageEl.getAttribute("href")
    || imageEl.getAttributeNS?.(XLINK_NS, "href")
    || imageEl.getAttribute("xlink:href")
    || ""
  ).trim();
}

function serializeSvgToDataUrl(svg: Element): string | null {
  try {
    let raw = "";
    if (typeof XMLSerializer !== "undefined") {
      raw = new XMLSerializer().serializeToString(svg);
    } else if ("outerHTML" in svg && typeof svg.outerHTML === "string") {
      raw = svg.outerHTML;
    }
    if (!raw) return null;
    if (!/\bxmlns=/.test(raw)) {
      raw = raw.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    }
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(raw)}`;
  } catch {
    return null;
  }
}

function readDarkMediaKind(element: Element): DarkMediaKind | undefined {
  const attr = element.getAttribute(DARK_MEDIA_ATTR);
  if (attr === "invert-ink" || attr === "soft-paper" || attr === "photo") {
    return attr;
  }
  return undefined;
}

/**
 * Resolves a substantive EPUB illustration (`<img>`, SVG `<image>`, or inline `<svg>`)
 * from an event target, ignoring tiny `< 48px` decorative inline icons/bullets.
 */
export function resolveLightboxMediaTarget(
  target: EventTarget | null,
): LightboxMediaTarget | null {
  const node = target as Node | null;
  if (!node) return null;
  const startEl = node.nodeType === 1 ? node as Element : node.parentElement;
  if (!startEl) return null;

  const tag = (startEl.localName || startEl.tagName || "").toLowerCase();

  // Direct <img>
  if (tag === "img") {
    const img = startEl as HTMLImageElement;
    const src = (img.currentSrc || img.src || img.getAttribute("src") || "").trim();
    if (!src) return null;
    const { width, height } = measureMediaElement(img);
    if (width < MIN_LIGHTBOX_MEDIA_PX || height < MIN_LIGHTBOX_MEDIA_PX) return null;
    const alt = normalizeCaptionText(img.getAttribute("alt")) || undefined;
    return {
      element: img,
      src,
      alt,
      caption: extractLightboxCaption(img, src),
      darkMediaKind: readDarkMediaKind(img),
    };
  }

  // SVG <image>
  if (tag === "image") {
    const href = readSvgImageHref(startEl);
    if (!href) return null;
    const ownerSvg = typeof startEl.closest === "function" ? startEl.closest("svg") : null;
    const { width, height } = measureMediaElement(startEl, ownerSvg);
    if (width < MIN_LIGHTBOX_MEDIA_PX || height < MIN_LIGHTBOX_MEDIA_PX) return null;
    const alt = normalizeCaptionText(startEl.getAttribute("aria-label") ?? ownerSvg?.getAttribute("aria-label")) || undefined;
    return {
      element: startEl,
      src: href,
      alt,
      caption: extractLightboxCaption(ownerSvg ?? startEl, href),
      darkMediaKind: readDarkMediaKind(ownerSvg ?? startEl),
    };
  }

  // Inline <svg> or a graphical child inside <svg> (ignore selectable <text>/<tspan>)
  if (tag === "text" || tag === "tspan") return null;
  const svg = tag === "svg"
    ? startEl
    : (typeof startEl.closest === "function" ? startEl.closest("svg") : null);
  if (svg) {
    const nestedImages = Array.from(svg.querySelectorAll("image"));
    if (nestedImages.length === 1) {
      const href = readSvgImageHref(nestedImages[0]);
      if (href) {
        const { width, height } = measureMediaElement(nestedImages[0], svg);
        if (width < MIN_LIGHTBOX_MEDIA_PX || height < MIN_LIGHTBOX_MEDIA_PX) return null;
        return {
          element: svg,
          src: href,
          alt: normalizeCaptionText(svg.getAttribute("aria-label")) || undefined,
          caption: extractLightboxCaption(svg, href),
          darkMediaKind: readDarkMediaKind(svg),
        };
      }
    }
    const { width, height } = measureMediaElement(svg);
    if (width < MIN_LIGHTBOX_MEDIA_PX || height < MIN_LIGHTBOX_MEDIA_PX) return null;
    const src = serializeSvgToDataUrl(svg);
    if (!src) return null;
    return {
      element: svg,
      src,
      alt: normalizeCaptionText(svg.getAttribute("aria-label") ?? svg.querySelector("title")?.textContent) || undefined,
      caption: extractLightboxCaption(svg),
      darkMediaKind: readDarkMediaKind(svg),
    };
  }

  return null;
}

export interface MediaDoubleTapTracker {
  tap(target: Element, x: number, y: number, now: number): boolean;
  reset(): void;
}

/**
 * Detects a touch double-tap on the same media element within `maxIntervalMs`
 * (280 ms) and `maxDistancePx` (24 px).
 */
export function createMediaDoubleTapTracker(options?: {
  maxIntervalMs?: number;
  maxDistancePx?: number;
}): MediaDoubleTapTracker {
  const maxIntervalMs = options?.maxIntervalMs ?? LIGHTBOX_DOUBLE_TAP_WINDOW_MS;
  const maxDistancePx = options?.maxDistancePx ?? LIGHTBOX_DOUBLE_TAP_MAX_DIST_PX;
  let last: { target: Element; x: number; y: number; now: number } | null = null;

  return {
    tap(target, x, y, now) {
      if (
        last
        && last.target === target
        && now - last.now >= 0
        && now - last.now <= maxIntervalMs
        && Math.hypot(x - last.x, y - last.y) <= maxDistancePx
      ) {
        last = null;
        return true;
      }
      last = { target, x, y, now };
      return false;
    },
    reset() {
      last = null;
    },
  };
}

export function resolveLightboxImageFilter(
  isDarkTheme: boolean,
  dimmed: boolean,
  darkMediaKind?: DarkMediaKind,
): string | undefined {
  if (!isDarkTheme || !dimmed) return undefined;
  if (darkMediaKind === "invert-ink") return "invert(0.92) hue-rotate(180deg)";
  if (darkMediaKind === "soft-paper") return "brightness(0.88) contrast(1.04)";
  return "brightness(0.92)";
}

interface LightboxLabels {
  close: string;
  zoomIn: string;
  zoomOut: string;
  resetZoom: string;
  dimmed: string;
  original: string;
  toggleDimTooltip: string;
}

function getLightboxLabels(): LightboxLabels {
  const isZh = (i18n.language || "").toLowerCase().startsWith("zh");
  const closeTranslated = i18n.exists?.("reader.diagnostics.close")
    ? i18n.t("reader.diagnostics.close")
    : (isZh ? "关闭" : "Close");
  return isZh
    ? {
      close: closeTranslated,
      zoomIn: "放大",
      zoomOut: "缩小",
      resetZoom: "重置缩放",
      dimmed: "护眼压暗",
      original: "原色",
      toggleDimTooltip: "切换原色与护眼压暗",
    }
    : {
      close: closeTranslated,
      zoomIn: "Zoom in",
      zoomOut: "Zoom out",
      resetZoom: "Reset zoom",
      dimmed: "Dimmed",
      original: "Original",
      toggleDimTooltip: "Toggle Original / Dimmed",
    };
}

export interface ImageLightboxProps extends ImageLightboxOptions {
  onClose: () => void;
}

export function ImageLightbox({
  src,
  alt,
  caption,
  isDarkTheme = false,
  darkMediaKind,
  onClose,
}: ImageLightboxProps) {
  const [scale, setScale] = useState(LIGHTBOX_MIN_SCALE);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dimmed, setDimmed] = useState(isDarkTheme);
  const [dragging, setDragging] = useState(false);

  const scaleRef = useRef(scale);
  const offsetRef = useRef(offset);
  const liveTransformRef = useRef<LightboxTransform>({ scale, x: offset.x, y: offset.y });
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const previewRafRef = useRef(0);

  useLayoutEffect(() => {
    scaleRef.current = scale;
    offsetRef.current = offset;
    liveTransformRef.current = { scale, x: offset.x, y: offset.y };
  }, [scale, offset]);

  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragStartRef = useRef<{
    pointerId: number;
    pointerType: string;
    x: number;
    y: number;
    offsetX: number;
    offsetY: number;
    captured: boolean;
  } | null>(null);
  const pinchStartRef = useRef<{
    distance: number;
    scale: number;
    midX: number;
    midY: number;
    offsetX: number;
    offsetY: number;
    centerX: number;
    centerY: number;
  } | null>(null);
  const movedDuringGestureRef = useRef(false);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);

  const labels = getLightboxLabels();

  const cancelPreviewFrame = useCallback(() => {
    if (previewRafRef.current) {
      cancelAnimationFrame(previewRafRef.current);
      previewRafRef.current = 0;
    }
  }, []);

  const flushPreviewTransform = useCallback(() => {
    previewRafRef.current = 0;
    const img = imgRef.current;
    if (!img) return;
    img.style.transition = "none";
    img.style.willChange = "transform";
    img.style.transform = formatLightboxTransform(liveTransformRef.current);
  }, []);

  const schedulePreviewTransform = useCallback((next: LightboxTransform) => {
    liveTransformRef.current = next;
    if (!previewRafRef.current) {
      previewRafRef.current = requestAnimationFrame(flushPreviewTransform);
    }
  }, [flushPreviewTransform]);

  const commitLiveTransform = useCallback(() => {
    cancelPreviewFrame();
    const settled = settleLightboxTransform(liveTransformRef.current);
    liveTransformRef.current = settled;
    scaleRef.current = settled.scale;
    offsetRef.current = { x: settled.x, y: settled.y };
    const img = imgRef.current;
    if (img) {
      // Remove `will-change: transform` on release so WebKit drops the 1×
      // preview texture and re-rasterizes the illustration crisply.
      img.style.transition = "";
      img.style.willChange = "";
      img.style.transform = formatLightboxTransform(settled);
    }
    setScale(settled.scale);
    setOffset({ x: settled.x, y: settled.y });
  }, [cancelPreviewFrame]);

  useEffect(() => cancelPreviewFrame, [cancelPreviewFrame]);

  // Prevent Safari/WKWebView native page pinch inside the lightbox on touch
  // devices while leaving desktop trackpad `wheel` zooming untouched.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || typeof window === "undefined") return;
    if (window.matchMedia?.("(pointer: coarse)").matches !== true) return;
    const blockGesture = (event: Event) => {
      if (event.cancelable) event.preventDefault();
    };
    dialog.addEventListener("gesturestart", blockGesture, { passive: false });
    dialog.addEventListener("gesturechange", blockGesture, { passive: false });
    return () => {
      dialog.removeEventListener("gesturestart", blockGesture);
      dialog.removeEventListener("gesturechange", blockGesture);
    };
  }, []);

  // Reset transform when image source changes.
  useEffect(() => {
    cancelPreviewFrame();
    liveTransformRef.current = { scale: LIGHTBOX_MIN_SCALE, x: 0, y: 0 };
    setScale(LIGHTBOX_MIN_SCALE);
    setOffset({ x: 0, y: 0 });
    setDimmed(isDarkTheme);
  }, [cancelPreviewFrame, src, isDarkTheme]);

  // Escape dismissal integrated with Lantern's key layer stack.
  useEffect(() => pushKeyLayer({ onEscape: onClose }), [onClose]);

  const applyScale = useCallback((nextRaw: number, focalOffset?: { dx: number; dy: number }) => {
    const next = clampLightboxScale(nextRaw);
    if (next <= LIGHTBOX_MIN_SCALE + 0.01) {
      setScale(LIGHTBOX_MIN_SCALE);
      setOffset({ x: 0, y: 0 });
      return;
    }
    setScale(next);
    if (focalOffset) {
      setOffset((prev) => ({
        x: prev.x + focalOffset.dx,
        y: prev.y + focalOffset.dy,
      }));
    }
  }, []);

  // Keyboard zoom shortcuts while open (+ / - / 0).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        applyScale(scaleRef.current * 1.25);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        applyScale(scaleRef.current / 1.25);
      } else if (event.key === "0") {
        event.preventDefault();
        applyScale(LIGHTBOX_MIN_SCALE);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [applyScale]);

  const toggleDoubleZoom = useCallback((clientX?: number, clientY?: number) => {
    const next = computeDoubleTapScale(scaleRef.current);
    if (next <= LIGHTBOX_MIN_SCALE) {
      setScale(LIGHTBOX_MIN_SCALE);
      setOffset({ x: 0, y: 0 });
      return;
    }
    if (clientX !== undefined && clientY !== undefined && typeof window !== "undefined") {
      const cx = window.innerWidth / 2;
      const cy = window.innerHeight / 2;
      const factor = next - 1;
      setOffset({
        x: Math.round((cx - clientX) * factor * 0.5),
        y: Math.round((cy - clientY) * factor * 0.5),
      });
    }
    setScale(next);
  }, []);

  const handleWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const sensitivity = event.ctrlKey ? 0.01 : 0.0022;
    const factor = Math.exp(-event.deltaY * sensitivity);
    applyScale(scaleRef.current * factor);
  }, [applyScale]);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const targetEl = event.target as Element | null;
    if (targetEl?.closest?.("[data-lantern-lightbox-controls='1'], [data-lantern-lightbox-caption='1']")) {
      return;
    }
    if (event.pointerType === "mouse") {
      if (event.button !== 0) return;
      if (event.target !== imgRef.current) {
        movedDuringGestureRef.current = false;
        return;
      }
    }
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointersRef.current.size === 1) {
      movedDuringGestureRef.current = false;
    }

    if (pointersRef.current.size === 2) {
      const entries = Array.from(pointersRef.current.entries());
      for (const [id] of entries) {
        try {
          event.currentTarget.setPointerCapture?.(id);
        } catch {
          // Ignore synthetic or already-released pointers.
        }
      }
      const pts = entries.map(([, pt]) => pt);
      const distance = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
      const current = liveTransformRef.current;
      // Measure the image's layout center once at pinch start — never during move.
      const imgRect = imgRef.current?.getBoundingClientRect();
      const centerX = imgRect && imgRect.width > 0
        ? imgRect.left + imgRect.width / 2 - current.x
        : (typeof window !== "undefined" ? window.innerWidth / 2 : 0);
      const centerY = imgRect && imgRect.height > 0
        ? imgRect.top + imgRect.height / 2 - current.y
        : (typeof window !== "undefined" ? window.innerHeight / 2 : 0);

      pinchStartRef.current = {
        distance,
        scale: current.scale,
        midX: (pts[0].x + pts[1].x) / 2,
        midY: (pts[0].y + pts[1].y) / 2,
        offsetX: current.x,
        offsetY: current.y,
        centerX,
        centerY,
      };
      dragStartRef.current = null;
      movedDuringGestureRef.current = true;
      const img = imgRef.current;
      if (img) {
        img.style.transition = "none";
        img.style.willChange = "transform";
      }
      return;
    }

    if (liveTransformRef.current.scale > LIGHTBOX_MIN_SCALE + 0.01) {
      dragStartRef.current = {
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        x: event.clientX,
        y: event.clientY,
        offsetX: liveTransformRef.current.x,
        offsetY: liveTransformRef.current.y,
        captured: false,
      };
      if (event.pointerType === "mouse") {
        setDragging(true);
      }
    }
  }, []);

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size === 2 && pinchStartRef.current) {
      const pts = Array.from(pointersRef.current.values());
      const currentDistance = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
      const currentMidX = (pts[0].x + pts[1].x) / 2;
      const currentMidY = (pts[0].y + pts[1].y) / 2;
      const start = pinchStartRef.current;
      movedDuringGestureRef.current = true;
      schedulePreviewTransform(computeLightboxPinchTransform({
        startScale: start.scale,
        startOffsetX: start.offsetX,
        startOffsetY: start.offsetY,
        startDistance: start.distance,
        currentDistance,
        startMidX: start.midX,
        startMidY: start.midY,
        currentMidX,
        currentMidY,
        centerX: start.centerX,
        centerY: start.centerY,
      }));
      return;
    }

    const drag = dragStartRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (Math.hypot(dx, dy) > 3) {
        movedDuringGestureRef.current = true;
        if (!drag.captured) {
          drag.captured = true;
          try {
            event.currentTarget.setPointerCapture?.(event.pointerId);
          } catch {
            // Ignore synthetic pointers.
          }
        }
      }
      schedulePreviewTransform({
        scale: liveTransformRef.current.scale,
        x: drag.offsetX + dx,
        y: drag.offsetY + dy,
      });
    }
  }, [schedulePreviewTransform]);

  const handlePointerUpOrCancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.delete(event.pointerId);

    const wasPinching = pinchStartRef.current !== null;
    if (wasPinching && pointersRef.current.size < 2) {
      pinchStartRef.current = null;
      commitLiveTransform();
      if (pointersRef.current.size === 1 && liveTransformRef.current.scale > LIGHTBOX_MIN_SCALE + 0.01) {
        const [[remainingId, remainingPt]] = Array.from(pointersRef.current.entries());
        dragStartRef.current = {
          pointerId: remainingId,
          pointerType: event.pointerType,
          x: remainingPt.x,
          y: remainingPt.y,
          offsetX: liveTransformRef.current.x,
          offsetY: liveTransformRef.current.y,
          captured: false,
        };
      }
      if (dragging) setDragging(false);
      return;
    }

    if (dragStartRef.current?.pointerId === event.pointerId) {
      const wasMouse = dragStartRef.current.pointerType === "mouse";
      dragStartRef.current = null;
      if (movedDuringGestureRef.current) {
        commitLiveTransform();
      }
      if (wasMouse) setDragging(false);
    }

    if (
      event.type === "pointerup"
      && event.pointerType === "touch"
      && event.target === imgRef.current
      && !movedDuringGestureRef.current
      && pointersRef.current.size === 0
    ) {
      const now = performance.now();
      const prev = lastTapRef.current;
      if (
        prev
        && now - prev.time <= LIGHTBOX_DOUBLE_TAP_WINDOW_MS
        && Math.hypot(event.clientX - prev.x, event.clientY - prev.y) <= LIGHTBOX_DOUBLE_TAP_MAX_DIST_PX
      ) {
        lastTapRef.current = null;
        toggleDoubleZoom(event.clientX, event.clientY);
      } else {
        lastTapRef.current = { time: now, x: event.clientX, y: event.clientY };
      }
    }
  }, [commitLiveTransform, dragging, toggleDoubleZoom]);

  const handleImageDoubleClick = useCallback((event: ReactMouseEvent<HTMLImageElement>) => {
    event.stopPropagation();
    toggleDoubleZoom(event.clientX, event.clientY);
  }, [toggleDoubleZoom]);

  const handleBackdropClick = useCallback(() => {
    if (movedDuringGestureRef.current) {
      movedDuringGestureRef.current = false;
      return;
    }
    onClose();
  }, [onClose]);

  const imageFilter = resolveLightboxImageFilter(isDarkTheme, dimmed, darkMediaKind);
  const imageStyle: CSSProperties = {
    transform: formatLightboxTransform({ scale, x: offset.x, y: offset.y }),
    transformOrigin: "center center",
    filter: imageFilter,
    touchAction: "none",
  };
  const showSoftBackdrop = isDarkTheme && !dimmed && darkMediaKind === "invert-ink";
  const zoomPercent = `${Math.round(scale * 100)}%`;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={caption || alt || labels.close}
      data-lantern-lightbox="1"
      className="fixed inset-0 z-(--layer-dialog) flex flex-col items-center justify-center select-none touch-none"
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUpOrCancel}
      onPointerCancel={handlePointerUpOrCancel}
    >
      {/* Separate scrim so backdrop clicks dismiss cleanly without swallowing toolbar clicks */}
      <div
        data-lantern-lightbox-backdrop="1"
        className="absolute inset-0 bg-overlay backdrop-blur-sm"
        onClick={handleBackdropClick}
      />

      {/* Top-right floating controls */}
      <div
        data-lantern-lightbox-controls="1"
        className="fixed top-4 right-4 z-20 flex items-center gap-1.5"
        onClick={(e) => e.stopPropagation()}
      >
        {isDarkTheme && (
          <button
            type="button"
            data-lantern-lightbox-dim-toggle="1"
            aria-pressed={dimmed}
            aria-label={labels.toggleDimTooltip}
            title={labels.toggleDimTooltip}
            onClick={() => setDimmed((prev) => !prev)}
            className="flex items-center gap-1.5 rounded-full border border-border bg-bg-surface/90 px-3 py-1.5 text-caption font-medium text-text-primary shadow-[var(--toolbar-shadow)] transition-colors duration-[var(--motion-fast)] ease-[var(--ease-out-soft)] hover:bg-bg-input cursor-pointer"
          >
            {dimmed ? <Moon size={14} /> : <Sun size={14} />}
            <span>{dimmed ? labels.dimmed : labels.original}</span>
          </button>
        )}

        <div className="flex items-center gap-0.5 rounded-full border border-border bg-bg-surface/90 p-1 text-text-primary shadow-[var(--toolbar-shadow)]">
          <button
            type="button"
            aria-label={labels.zoomOut}
            title={labels.zoomOut}
            disabled={scale <= LIGHTBOX_MIN_SCALE + 0.01}
            onClick={() => applyScale(scale / 1.25)}
            className="flex h-7 w-7 items-center justify-center rounded-full text-text-secondary transition-colors duration-[var(--motion-fast)] hover:bg-bg-input hover:text-text-primary disabled:opacity-40 cursor-pointer"
          >
            <Minus size={16} />
          </button>
          <span className="min-w-11 text-center text-caption font-medium tabular-nums text-text-secondary">
            {zoomPercent}
          </span>
          <button
            type="button"
            aria-label={labels.zoomIn}
            title={labels.zoomIn}
            disabled={scale >= LIGHTBOX_MAX_SCALE - 0.01}
            onClick={() => applyScale(scale * 1.25)}
            className="flex h-7 w-7 items-center justify-center rounded-full text-text-secondary transition-colors duration-[var(--motion-fast)] hover:bg-bg-input hover:text-text-primary disabled:opacity-40 cursor-pointer"
          >
            <Plus size={16} />
          </button>
          {scale > LIGHTBOX_MIN_SCALE + 0.05 && (
            <button
              type="button"
              aria-label={labels.resetZoom}
              title={labels.resetZoom}
              onClick={() => applyScale(LIGHTBOX_MIN_SCALE)}
              className="flex h-7 w-7 items-center justify-center rounded-full text-text-secondary transition-colors duration-[var(--motion-fast)] hover:bg-bg-input hover:text-text-primary cursor-pointer"
            >
              <RotateCcw size={16} />
            </button>
          )}
        </div>

        <button
          type="button"
          data-lantern-lightbox-close="1"
          aria-label={labels.close}
          title={labels.close}
          onClick={onClose}
          className="flex h-9 w-9 items-center justify-center rounded-full border border-border bg-bg-surface/90 text-text-primary shadow-[var(--toolbar-shadow)] transition-colors duration-[var(--motion-fast)] ease-[var(--ease-out-soft)] hover:bg-bg-input cursor-pointer"
        >
          <X size={16} />
        </button>
      </div>

      {/* Main zoomable stage */}
      <div
        className="relative z-10 flex max-h-[82vh] max-w-[92vw] items-center justify-center"
        onClick={handleBackdropClick}
      >
        <img
          ref={imgRef}
          src={src}
          alt={alt ?? caption ?? ""}
          draggable={false}
          style={imageStyle}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={handleImageDoubleClick}
          className={[
            "max-h-[80vh] max-w-[90vw] object-contain rounded-item shadow-context",
            dragging ? "cursor-grabbing" : scale > LIGHTBOX_MIN_SCALE + 0.05 ? "cursor-grab" : "cursor-zoom-in",
            dragging ? "" : "transition-transform duration-[var(--motion-fast)] ease-[var(--ease-out-soft)]",
            showSoftBackdrop ? "bg-reader-original-bg p-3" : "",
          ].filter(Boolean).join(" ")}
        />
      </div>

      {/* Optional figure caption */}
      {caption && (
        <div
          data-lantern-lightbox-caption="1"
          className="relative z-10 mt-4 max-w-2xl rounded-card border border-border bg-bg-surface/90 px-4 py-2 text-center font-serif text-body text-text-primary shadow-popover"
          onClick={(e) => e.stopPropagation()}
        >
          {caption}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Self-contained singleton portal host (zero edits required in Reader.tsx)
// ---------------------------------------------------------------------------

interface LightboxHostState {
  container: HTMLDivElement;
  root: Root;
}

let activeHost: LightboxHostState | null = null;

export function isImageLightboxOpen(): boolean {
  return activeHost !== null;
}

export function closeImageLightbox(): void {
  if (!activeHost) return;
  const { root, container } = activeHost;
  activeHost = null;
  try {
    root.unmount();
  } catch {
    // Ignore teardown errors if the root is already unmounted.
  }
  container.remove();
}

export function openImageLightbox(options: ImageLightboxOptions): void {
  if (typeof document === "undefined" || !document.body || !options.src) return;

  if (!activeHost) {
    const container = document.createElement("div");
    container.setAttribute("data-lantern-lightbox-host", "1");
    document.body.appendChild(container);
    const root = createRoot(container);
    activeHost = { container, root };
  }

  const scope = schemeScopeOf(options.sourceElement ?? document.documentElement);
  activeHost.container.className = scope.className || (options.isDarkTheme ? "scheme-dark" : "scheme-light");
  for (const [key, value] of Object.entries(scope.style)) {
    if (typeof value === "string") {
      activeHost.container.style.setProperty(key, value);
    }
  }

  activeHost.root.render(
    <ImageLightbox
      src={options.src}
      alt={options.alt}
      caption={options.caption}
      isDarkTheme={options.isDarkTheme}
      darkMediaKind={options.darkMediaKind}
      onClose={closeImageLightbox}
    />,
  );
}

export default ImageLightbox;
