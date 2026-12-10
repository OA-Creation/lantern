import type { ReaderCustomTheme } from "../../components/reader-settings";
import { readerColorScheme } from "./reader-theme";

export const DARK_MEDIA_ATTR = "data-lantern-dark-media";
export const DARK_MEDIA_ACTIVE_ATTR = "data-lantern-dark-media-active";

export type DarkMediaKind = "invert-ink" | "soft-paper" | "photo";

const DEFAULT_SAMPLE_SIZE = 24;
const pendingLoadImages = new WeakSet<HTMLImageElement>();

/** Whether the reader theme renders on a dark paper surface. */
export function isDarkReaderTheme(
  theme: string,
  customTheme?: ReaderCustomTheme,
): boolean {
  return readerColorScheme(theme, customTheme) === "dark";
}

/**
 * Classifies an RGBA pixel buffer (from a small offscreen canvas sample) so
 * dark-mode CSS can keep transparent dark-ink formulas visible and soften
 * glaring white-background monochrome diagrams without inverting photos.
 */
export function classifyMediaPixels(
  data: Uint8ClampedArray | readonly number[],
): DarkMediaKind | null {
  const totalPixels = Math.floor(data.length / 4);
  if (totalPixels <= 0) return null;

  let transparentCount = 0;
  let visibleCount = 0;
  let visibleAlphaSum = 0;
  let visibleLumWeightedSum = 0;
  let visibleChromaWeightedSum = 0;
  let opaqueWhiteCount = 0;
  let opaqueLowSatCount = 0;
  let opaqueColorfulCount = 0;
  let opaqueCount = 0;

  for (let i = 0; i < totalPixels * 4; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);

    if (a < 180) {
      transparentCount += 1;
    } else {
      opaqueCount += 1;
      if (lum > 240 && chroma <= 28) opaqueWhiteCount += 1;
      if (chroma <= 35) opaqueLowSatCount += 1;
      if (chroma > 45) opaqueColorfulCount += 1;
    }

    if (a >= 24) {
      visibleCount += 1;
      visibleAlphaSum += a;
      visibleLumWeightedSum += lum * a;
      visibleChromaWeightedSum += chroma * a;
    }
  }

  if (visibleCount === 0 || visibleAlphaSum <= 0) return null;

  const transparentRatio = transparentCount / totalPixels;
  const hasTransparency = totalPixels <= 32
    ? transparentCount > 0
    : transparentRatio >= 0.02;
  const avgVisibleLum = visibleLumWeightedSum / visibleAlphaSum;
  const avgVisibleChroma = visibleChromaWeightedSum / visibleAlphaSum;

  if (hasTransparency && avgVisibleLum < 85) {
    return "invert-ink";
  }

  const whiteRatio = opaqueWhiteCount / totalPixels;
  const lowSatRatio = opaqueCount > 0 ? opaqueLowSatCount / opaqueCount : 0;
  const colorfulRatio = opaqueColorfulCount / totalPixels;
  if (
    transparentRatio < 0.05
    && whiteRatio > 0.6
    && lowSatRatio >= 0.85
    && colorfulRatio < 0.08
    && avgVisibleChroma < 32
  ) {
    return "soft-paper";
  }

  return "photo";
}

function parseColorRgb(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (
    !value
    || value === "none"
    || value === "transparent"
    || value === "inherit"
    || value === "currentcolor"
    || value.startsWith("url(")
  ) {
    return null;
  }
  if (value === "black") return [0, 0, 0];
  if (value === "white") return [255, 255, 255];
  if (value === "gray" || value === "grey") return [128, 128, 128];

  const hex3 = /^#([0-9a-f]{3})$/i.exec(value);
  if (hex3) {
    const h = hex3[1];
    return [
      parseInt(h[0] + h[0], 16),
      parseInt(h[1] + h[1], 16),
      parseInt(h[2] + h[2], 16),
    ];
  }
  const hex6 = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(value);
  if (hex6) {
    const n = parseInt(hex6[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(value);
  if (rgb) {
    return [
      Math.min(255, Math.max(0, Number(rgb[1]))),
      Math.min(255, Math.max(0, Number(rgb[2]))),
      Math.min(255, Math.max(0, Number(rgb[3]))),
    ];
  }
  return null;
}

function extractInlineStyleColor(styleAttr: string | null, prop: "fill" | "stroke"): string | null {
  if (!styleAttr) return null;
  const match = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, "i").exec(styleAttr);
  return match ? match[1].trim() : null;
}

const SVG_DRAWABLE_SELECTOR = "path, line, polyline, polygon, rect, circle, ellipse, text, g, use";

/**
 * Heuristic classifier for inline `<svg>` elements (e.g., MathJax/KaTeX
 * equations, vector diagrams, and full-page cover `<svg><image/></svg>` wrappers).
 */
export function classifyInlineSvg(svg: Element): DarkMediaKind {
  // Cover/plate SVGs wrapping raster `<image>` must never be inverted.
  if (svg.querySelector("image")) return "photo";

  const nodes: Element[] = [svg, ...Array.from(svg.querySelectorAll(SVG_DRAWABLE_SELECTOR))];
  let hasDrawable = false;
  let usesCurrentColor = false;
  let hasWhiteBackdrop = false;
  let darkInkCount = 0;
  let lightInkCount = 0;
  let colorfulCount = 0;

  for (const node of nodes) {
    const tag = (node.localName || node.tagName || "").toLowerCase();
    if (tag !== "svg" && tag !== "g") hasDrawable = true;

    const styleAttr = node.getAttribute("style");
    const rawFill = node.getAttribute("fill") ?? extractInlineStyleColor(styleAttr, "fill");
    const rawStroke = node.getAttribute("stroke") ?? extractInlineStyleColor(styleAttr, "stroke");

    for (const [kind, raw] of [["fill", rawFill], ["stroke", rawStroke]] as const) {
      if (!raw) continue;
      const trimmed = raw.trim().toLowerCase();
      if (trimmed === "currentcolor") {
        usesCurrentColor = true;
        continue;
      }
      const rgb = parseColorRgb(trimmed);
      if (!rgb) continue;
      const [r, g, b] = rgb;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      if (tag === "rect" && kind === "fill" && lum > 240 && chroma <= 24) {
        hasWhiteBackdrop = true;
      } else if (chroma > 65) {
        colorfulCount += 1;
      } else if (lum < 85) {
        darkInkCount += 1;
      } else if (lum > 160) {
        lightInkCount += 1;
      }
    }
  }

  if (!hasDrawable) return "photo";
  if (usesCurrentColor && darkInkCount === 0 && !hasWhiteBackdrop) return "photo";
  if (colorfulCount > 0) return "photo";
  if (hasWhiteBackdrop) return "soft-paper";
  if (darkInkCount > 0 && lightInkCount === 0) return "invert-ink";
  // Bare `<svg><path d="..."/></svg>` with no explicit fill defaults to black ink in SVG.
  if (darkInkCount === 0 && lightInkCount === 0 && !usesCurrentColor) return "invert-ink";
  return "photo";
}

/**
 * Samples an `<img>` element onto a tiny offscreen canvas and classifies it.
 * Wrapped in `try/catch` so CORS-tainted or undecodable images safely degrade
 * to `"photo"` without throwing.
 */
export function sampleImageElement(
  img: HTMLImageElement,
  sampleSize = DEFAULT_SAMPLE_SIZE,
): DarkMediaKind | null {
  if (!img.complete || !(img.naturalWidth > 0) || !(img.naturalHeight > 0)) {
    return null;
  }
  try {
    const ownerDoc = img.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    const canvas = ownerDoc?.createElement("canvas");
    if (!canvas) return "photo";
    canvas.width = sampleSize;
    canvas.height = sampleSize;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return "photo";
    ctx.clearRect(0, 0, sampleSize, sampleSize);
    ctx.drawImage(img, 0, 0, sampleSize, sampleSize);
    const imageData = ctx.getImageData(0, 0, sampleSize, sampleSize);
    return classifyMediaPixels(imageData.data);
  } catch {
    return "photo";
  }
}

function stampImageElement(img: HTMLImageElement, doc: Document): void {
  const kind = sampleImageElement(img);
  if (kind) {
    img.setAttribute(DARK_MEDIA_ATTR, kind);
    return;
  }
  if (pendingLoadImages.has(img)) return;
  pendingLoadImages.add(img);
  img.addEventListener("load", () => {
    pendingLoadImages.delete(img);
    if (doc.documentElement?.getAttribute(DARK_MEDIA_ACTIVE_ATTR) !== "1") return;
    const resolved = sampleImageElement(img);
    if (resolved) img.setAttribute(DARK_MEDIA_ATTR, resolved);
  }, { once: true });
}

/**
 * Stamps or clears `data-lantern-dark-media` across all `<img>` and top-level
 * `<svg>` elements in a chapter document whenever a section loads or the
 * reader switches themes.
 */
export function applyDarkMediaGuard(doc: Document, isDark: boolean): void {
  if (!doc?.documentElement) return;
  if (!isDark) {
    doc.documentElement.removeAttribute(DARK_MEDIA_ACTIVE_ATTR);
    for (const el of Array.from(doc.querySelectorAll(`[${DARK_MEDIA_ATTR}]`))) {
      el.removeAttribute(DARK_MEDIA_ATTR);
    }
    return;
  }

  doc.documentElement.setAttribute(DARK_MEDIA_ACTIVE_ATTR, "1");

  for (const img of Array.from(doc.querySelectorAll("img"))) {
    stampImageElement(img as HTMLImageElement, doc);
  }

  for (const svg of Array.from(doc.querySelectorAll("svg"))) {
    // Skip nested <svg> elements — the outermost SVG carries the filter.
    if (svg.parentElement?.closest?.("svg")) continue;
    svg.setAttribute(DARK_MEDIA_ATTR, classifyInlineSvg(svg));
  }
}
