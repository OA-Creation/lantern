import { useLayoutEffect, useRef } from "react";
import {
  animateCompositor,
  cancelCompositorAnimation,
  COMPOSITOR_CURVES,
  COMPOSITOR_TIMING,
  prefersReducedMotion,
  slidingIndicatorFlipFrames,
  type IndicatorRect,
} from "../motion";

interface SlidingIndicatorProps {
  /** Finds the selected item inside the container, e.g. `[aria-current="page"]`. */
  activeSelector: string;
  /** Changes when the selection does; a change slides, anything else jumps. */
  watch: unknown;
  /** The look of the selection: background, shadow, radius. */
  className?: string;
}

/**
 * The selection background of a nav, tab strip or segmented control, drawn
 * once and moved from item to item rather than repainted on each.
 *
 * Sets final `width`/`height` once and animates purely on the GPU compositor
 * (`transform: translate3d(...)` + `scale3d(...)` FLIP via Web Animations),
 * eliminating per-frame layout reflows. The first placement, a resize, and
 * reduced motion place it immediately without animating. Clicking mid-slide
 * captures the live visual box and smoothly retargets from there.
 *
 * Render it as the first child of the positioned (`relative`) element the
 * items sit in; that element is where it looks for the selected item. The
 * items must be painted above it: give them `position: relative` (the
 * indicator is positioned and comes first, so any positioned sibling after it
 * draws on top).
 */
export default function SlidingIndicator({ activeSelector, watch, className = "" }: SlidingIndicatorProps) {
  const ref = useRef<HTMLDivElement>(null);
  const lastRect = useRef<IndicatorRect | null>(null);
  const slidingUntil = useRef(0);

  useLayoutEffect(() => () => cancelCompositorAnimation(ref.current), []);

  useLayoutEffect(() => {
    // The parent rather than a ref handed in: a child's layout effect runs
    // before the parent's own ref is attached, so a ref would still be null on
    // the first commit.
    const indicator = ref.current;
    const container = indicator?.parentElement;
    if (!container || !indicator) return;

    const readVisualRect = (): IndicatorRect | null => {
      if (!lastRect.current) return null;
      const indBox = indicator.getBoundingClientRect();
      const parentBox = container.getBoundingClientRect();
      if (indBox.width > 0 && indBox.height > 0 && parentBox.width > 0 && parentBox.height > 0) {
        return {
          left: indBox.left - parentBox.left,
          top: indBox.top - parentBox.top,
          width: indBox.width,
          height: indBox.height,
        };
      }
      return lastRect.current;
    };

    const place = (animate: boolean) => {
      const target = container.querySelector<HTMLElement>(activeSelector);
      if (!target) {
        cancelCompositorAnimation(indicator);
        indicator.style.opacity = "0";
        lastRect.current = null;
        return;
      }
      const to: IndicatorRect = {
        left: target.offsetLeft,
        top: target.offsetTop,
        width: target.offsetWidth,
        height: target.offsetHeight,
      };
      const slide = animate && lastRect.current !== null && !prefersReducedMotion();
      const from = slide ? readVisualRect() : null;

      cancelCompositorAnimation(indicator);
      indicator.style.transformOrigin = "0 0";
      indicator.style.width = `${to.width}px`;
      indicator.style.height = `${to.height}px`;
      indicator.style.transform = `translate3d(${to.left}px, ${to.top}px, 0)`;
      indicator.style.opacity = "1";
      lastRect.current = to;

      if (slide && from) {
        const frames = slidingIndicatorFlipFrames(from, to);
        if (frames) {
          animateCompositor(indicator, frames, {
            durationMs: COMPOSITOR_TIMING.indicatorMs,
            easing: COMPOSITOR_CURVES.enter,
            fill: "none",
          });
        }
      }
    };

    slidingUntil.current = performance.now() + COMPOSITOR_TIMING.indicatorMs;
    place(true);

    const observer = new ResizeObserver(() => place(performance.now() < slidingUntil.current));
    observer.observe(container);
    for (const child of container.children) if (child !== indicator) observer.observe(child);
    return () => observer.disconnect();
  }, [activeSelector, watch]);

  return (
    <div
      ref={ref}
      aria-hidden="true"
      className={`pointer-events-none absolute left-0 top-0 opacity-0 ${className}`}
    />
  );
}
