import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import { findLargeTitle, isTitleCollapsed } from "./large-title";

/** Marks a Home workspace box (`WorkspacePane` in `pages/Home.tsx`), the
 *  element React <Activity> hides and shows on a workspace switch. */
const WORKSPACE_PANE_ATTR = "data-workspace-pane";

/**
 * The compact bar half of large-title collapse (see `large-title.ts`). Touch
 * only: a desktop window has no large-title convention and its header stays put.
 *
 * No bar of its own: an edge fade (`.edge-fade-top`, page colour + a blur on
 * its upper half, the gradient alone on iOS; ~118px with the status bar) that
 * rises as soon as the page holding the large title scrolls, so text never runs
 * hard into the status bar; the compact title joins it once the heading has gone off the top.
 */
export default function LargeTitleBar() {
  const coarse = useCoarsePointer();
  const { pathname } = useLocation();
  const [title, setTitle] = useState<string | null>(null);
  const [displayTitle, setDisplayTitle] = useState<string | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const scrolledRef = useRef(false);

  if (title !== null && title !== displayTitle) setDisplayTitle(title);

  useEffect(() => {
    setTitle(null);
    setDisplayTitle(null);
    scrolledRef.current = false;
    setScrolled(false);
    if (!coarse || typeof IntersectionObserver === "undefined") return;
    let target: Element | null = null;
    let observer: IntersectionObserver | null = null;

    const attach = () => {
      const next = findLargeTitle(document);
      if (next === target) return;
      observer?.disconnect();
      target = next;
      if (!next) { setTitle(null); return; }
      observer = new IntersectionObserver(([entry]) => {
        if (!entry) return;
        const rect = entry.boundingClientRect;
        setTitle(isTitleCollapsed({ isIntersecting: entry.isIntersecting, top: rect.top, bottom: rect.bottom })
          ? (next.textContent ?? "").trim() || null
          : null);
      });
      observer.observe(next);
    };

    attach();
    // Structure anywhere (a lazily loaded page brings its heading in late),
    // but attributes only on the workspace boxes themselves: switching back to
    // a workspace already visited only flips its box's display (React
    // <Activity> writes `display: none` into its style), no node is added.
    // Nothing below a box is watched for attributes, so a 60/120Hz transform
    // drag on the drawer stage or a sheet produces no MutationRecord at all.
    const hasDisplayNone = (style: string | null) => style !== null && /display\s*:\s*none/i.test(style);
    const watchedPanes = new WeakSet<Element>();
    const panes = new MutationObserver((records) => {
      for (const record of records) {
        if (record.attributeName === "hidden") {
          attach();
          return;
        }
        if (record.attributeName === "style" && record.target instanceof Element) {
          if (hasDisplayNone(record.oldValue) !== hasDisplayNone(record.target.getAttribute("style"))) {
            attach();
            return;
          }
        }
      }
    });
    const watchPanes = () => {
      for (const pane of document.querySelectorAll(`[${WORKSPACE_PANE_ATTR}]`)) {
        if (watchedPanes.has(pane)) continue;
        watchedPanes.add(pane);
        panes.observe(pane, { attributes: true, attributeOldValue: true, attributeFilter: ["style", "hidden"] });
      }
    };
    watchPanes();
    const structure = new MutationObserver(() => {
      watchPanes();
      attach();
    });
    structure.observe(document.body, { childList: true, subtree: true });
    // Any scroller can move, but only the one carrying the large title runs
    // under the status bar; a page whose title sits in a fixed header (notes,
    // discussions) scrolls a list below it and must not get the fade.
    const onScroll = (event: Event) => {
      const scroller = event.target;
      if (!(scroller instanceof Element) || !target || !scroller.contains(target)) return;
      const next = scroller.scrollTop > 0;
      if (next !== scrolledRef.current) {
        scrolledRef.current = next;
        setScrolled(next);
      }
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      structure.disconnect();
      panes.disconnect();
      observer?.disconnect();
      document.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [coarse, pathname]);

  if (!coarse) return null;
  const shown = scrolled || title !== null;
  return (
    <div
      aria-hidden="true"
      className={`edge-fade-top pointer-events-none fixed inset-x-0 top-0 z-40 flex h-[calc(var(--spacing-safe-top)+71px)] items-start justify-center px-16 pt-[calc(var(--spacing-safe-top)+10px)] transition-opacity duration-[var(--motion-fast)] ease-[var(--ease-in-out-soft)] motion-reduce:transition-none [--edge-fade-solid:calc(var(--spacing-safe-top)+22px)] ${
        shown ? "opacity-100" : "opacity-0"
      }`}
    >
      <span
        style={{ backfaceVisibility: "hidden" }}
        className={`truncate text-subhead font-semibold text-text-primary transition-[opacity,transform] duration-[var(--motion-fast)] ease-[var(--ease-in-out-soft)] motion-reduce:transition-none ${
          title ? "translate-y-0 opacity-100" : "-translate-y-1 opacity-0"
        }`}
      >
        {displayTitle}
      </span>
    </div>
  );
}
