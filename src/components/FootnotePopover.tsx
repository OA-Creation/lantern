import { useEffect, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight } from "./icons.ts";
import { usePopoverPosition } from "./use-popover-position";

// Total bubble width and the staging width used when laying out and measuring
// extracted footnote content before mount. Kept a little narrower than the
// bubble's padded content box as a safety margin against the hairline border,
// so the footnote body never forces a horizontal scrollbar.
export const FOOTNOTE_POPOVER_WIDTH = 340;
export const FOOTNOTE_CONTENT_WIDTH = 300;
export const FOOTNOTE_POPOVER_MIN_HEIGHT = 48;
export const FOOTNOTE_POPOVER_MAX_HEIGHT = 320;

const FOOTNOTE_FORBIDDEN_TAGS = "script, iframe, object, embed, base, meta";
const FOOTNOTE_DANGEROUS_URL = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)/i;
const FOOTNOTE_LANTERN_FONT_STYLE_IDS = new Set([
  "lantern-builtin-font-faces",
  "lantern-cjk-font-faces",
  "lantern-enhanced-font-face",
  "lantern-custom-font-faces",
]);

export function clampFootnoteHeight(measured: number): number {
  if (!Number.isFinite(measured) || measured <= 0) {
    return FOOTNOTE_POPOVER_MIN_HEIGHT;
  }
  return Math.min(
    FOOTNOTE_POPOVER_MAX_HEIGHT,
    Math.max(FOOTNOTE_POPOVER_MIN_HEIGHT, Math.ceil(measured)),
  );
}

function sanitizeFootnoteFragment(root: Element): void {
  for (const forbidden of Array.from(root.querySelectorAll(FOOTNOTE_FORBIDDEN_TAGS))) {
    forbidden.remove();
  }
  const elements: Element[] = [root, ...Array.from(root.querySelectorAll("*"))];
  for (const el of elements) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        (name === "href" || name === "src" || name === "xlink:href")
        && FOOTNOTE_DANGEROUS_URL.test(attr.value)
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }
}

/**
 * Materializes the footnote fragment that Foliate's `FootnoteHandler` extracted
 * into `doc.body` as a self-contained Shadow DOM host.
 *
 * Keeping the popover free of a live `<iframe>` avoids the HTML/WebKit rule
 * where reparenting an `<iframe>` into the visible bubble destroys the
 * in-place extracted `doc.body` and reloads the original full-chapter `blob:`
 * URL (B-P0-1).
 */
export function buildFootnoteContentHost(
  doc: Document | null | undefined,
  cssText: string,
  options: { hidden?: boolean; target?: Element | null; ownerDocument?: Document } = {},
): HTMLDivElement {
  const targetDoc = options.ownerDocument ?? document;
  const host = targetDoc.createElement("div");
  host.setAttribute("data-lantern-footnote-host", "1");
  host.style.display = "block";
  host.style.width = "100%";

  const root = host.attachShadow({ mode: "open" });

  // Preserve safe publisher stylesheets from the chapter <head> (italic,
  // small-caps, bibliography classes) before appending Lantern's theme CSS so
  // readable colors and typography always take precedence.
  if (doc?.head) {
    const trimmedThemeCss = cssText.trim();
    for (const node of Array.from(doc.head.children)) {
      const tag = (node.localName || node.tagName).toLowerCase();
      if (tag === "link") {
        const rel = (node.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
        const href = node.getAttribute("href") ?? "";
        if (rel.includes("stylesheet") && href.startsWith("blob:")) {
          const link = targetDoc.createElement("link");
          link.rel = "stylesheet";
          link.href = href;
          root.appendChild(link);
        }
      } else if (tag === "style") {
        if (FOOTNOTE_LANTERN_FONT_STYLE_IDS.has(node.id)) continue;
        const text = node.textContent?.trim();
        if (!text || text === trimmedThemeCss) continue;
        const style = targetDoc.createElement("style");
        style.textContent = text;
        root.appendChild(style);
      }
    }
  }

  const themeStyle = targetDoc.createElement("style");
  themeStyle.setAttribute("data-lantern-footnote-style", "1");
  themeStyle.textContent = cssText;
  root.appendChild(themeStyle);

  const body = targetDoc.createElement("div");
  body.className = "lantern-footnote-body";
  const lang = doc?.documentElement?.getAttribute("lang") || doc?.body?.getAttribute("lang");
  const dir = doc?.documentElement?.getAttribute("dir") || doc?.body?.getAttribute("dir");
  if (lang) body.setAttribute("lang", lang);
  if (dir) body.setAttribute("dir", dir);

  if (options.hidden) {
    (options.target as HTMLElement | null)?.removeAttribute?.("hidden");
  }
  if (doc?.body) {
    for (const child of Array.from(doc.body.childNodes)) {
      body.appendChild(targetDoc.importNode(child, true));
    }
  }
  for (const child of Array.from(body.children)) {
    if (child.hasAttribute("hidden")) {
      child.removeAttribute("hidden");
    }
  }
  sanitizeFootnoteFragment(body);

  // Prevent backlinks (e.g. `<a href="#ref1">`) inside the extracted note from
  // mutating the host application's URL hash.
  body.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    if (target && typeof target.closest === "function" && target.closest("a[href]")) {
      event.preventDefault();
    }
  });

  root.appendChild(body);
  return host;
}

export interface FootnotePopoverData {
  x: number;
  y: number;
  /** Visible text of the clicked reference marker (e.g. "1", "*"). */
  marker: string;
  href: string;
  /** Extracted, iframe-free Shadow DOM host ready to mount into the bubble. */
  contentHost: HTMLElement;
  contentHeight: number;
}

interface FootnotePopoverProps extends FootnotePopoverData {
  onClose: () => void;
  onJumpToSource: () => void;
}

export default function FootnotePopover({
  x,
  y,
  marker,
  contentHost,
  onClose,
  onJumpToSource,
}: FootnotePopoverProps) {
  const { t } = useTranslation();
  const { ref: floatingRef, style: floatingStyle, className: motionClass, isOutside } = usePopoverPosition(x, y);
  const bodyHostRef = useRef<HTMLDivElement>(null);

  // Mount the extracted, iframe-free footnote host synchronously before paint
  // so Floating UI measures the real bubble height on its first pass. Moving a
  // Shadow DOM host never triggers an iframe reload.
  useLayoutEffect(() => {
    const host = bodyHostRef.current;
    if (!host) return;
    host.replaceChildren(contentHost);
    return () => {
      if (contentHost.parentNode === host) {
        host.removeChild(contentHost);
      }
    };
  }, [contentHost]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  // Dismiss on click outside — delay registration to avoid catching the
  // click that opened us.
  useEffect(() => {
    const handler = (e: PointerEvent) => {
      if (isOutside(e.target as Node)) {
        onClose();
      }
    };
    const id = requestAnimationFrame(() => {
      document.addEventListener("pointerdown", handler);
    });
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener("pointerdown", handler);
    };
  }, [onClose, isOutside]);

  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div
        ref={floatingRef}
        className={`${motionClass} fixed z-50 rounded-[var(--radius-card)] border border-border/80 bg-bg-surface shadow-context`}
        style={{ ...floatingStyle, width: FOOTNOTE_POPOVER_WIDTH }}
      >
        <div className="px-3.5 pt-3">
          <span className="text-caption font-medium text-text-muted">
            {marker ? t("reader.footnote.label", { marker }) : t("reader.footnote.labelGeneric")}
          </span>
        </div>
        <div
          ref={bodyHostRef}
          className="px-3.5 pt-1.5 pb-3 overflow-auto"
          style={{
            minHeight: FOOTNOTE_POPOVER_MIN_HEIGHT,
            maxHeight: FOOTNOTE_POPOVER_MAX_HEIGHT,
          }}
        />
        <div className="border-t border-border/40 px-3.5 py-2">
          <button
            onClick={onJumpToSource}
            className="flex items-center gap-1.5 text-body font-medium text-accent-text hover:opacity-70 cursor-pointer"
          >
            <ArrowRight size={14} />
            {t("reader.footnote.jumpToSource")}
          </button>
        </div>
      </div>
    </>
  );
}
