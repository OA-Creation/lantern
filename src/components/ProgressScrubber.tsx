import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  chapterAtFraction,
  chapterTickIndexAtFraction,
  clampFraction,
  fractionFromPointerX,
  type ScrubberTick,
} from "../pages/reader/progress-scrubber-math";
import { triggerHaptic } from "../services/haptics";
import { isCoarsePointer } from "../hooks/useCoarsePointer";
import {
  paintScrubberFrame,
  scrubberOffsetTransform,
  scrubberPercent,
} from "./progress-scrubber-paint";

interface ProgressScrubberProps {
  /** Whole-book progress, 0-100 — used whenever the pointer isn't actively dragging. */
  progress: number;
  ticks: ScrubberTick[];
  /** Fires once, on release (pointer up) or on a discrete keyboard step — never while dragging. */
  onCommit: (fraction: number) => void;
  /** Draw the track at its full thickness, knob showing, from the start — for a scrubber the reader has already asked for (the desktop footer's floating card). */
  raised?: boolean;
}

const KEYBOARD_STEP = 0.01;
const KEYBOARD_PAGE_STEP = 0.1;

/**
 * Interactive scrubber (P1.6) replacing the old static 1px progress line for
 * paginated EPUBs. Thickens on hover/focus/drag (always-on under `touch:`,
 * since a finger has no hover state), shows chapter tick marks derived from
 * TOC data, and a tooltip with the chapter name + percentage under the
 * cursor (pushed further above the track under `touch:` so a finger doesn't
 * cover it). Dragging only moves a local indicator — navigation happens
 * once, in `onCommit`, on pointer release (or immediately for a discrete
 * keyboard step, since there is nothing to preview there). The hit area
 * grows under `touch:` via transparent padding on the outer element, not by
 * thickening the visible track — see `touch:py-5` below.
 *
 * Fill, knob and tooltip move by `transform` only (`progress-scrubber-paint.ts`),
 * and the track's rect is read once per press. On a coarse pointer the drag
 * renders React once on press and once on release; every move in between
 * writes the transforms straight onto the nodes (audit A-12). A mouse drag
 * still renders per move, as before.
 */
export default function ProgressScrubber({
  progress,
  ticks,
  onCommit,
  raised = false,
}: ProgressScrubberProps) {
  const { t } = useTranslation();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const tooltipLabelRef = useRef<HTMLDivElement | null>(null);
  const [dragFraction, setDragFraction] = useState<number | null>(null);
  const [hoverFraction, setHoverFraction] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const lastDragTickIndexRef = useRef<number>(-1);
  // The track's rect, read once when the press lands and reused for every
  // move of that drag (audit A-12) — the track does not move under a finger.
  const dragRectRef = useRef<DOMRect | null>(null);
  // Coarse pointer only: where the finger is now. While set, moves paint the
  // DOM directly (`paintScrubberFrame`) and React renders nothing; React only
  // knows the fraction the press landed on (`pressFraction`).
  const liveDragRef = useRef<number | null>(null);
  const [pressFraction, setPressFraction] = useState<number | null>(null);
  // Set when a coarse drag ends, so the next render puts the painted nodes
  // back in step with what React renders (React only writes what changed
  // since its own last render, not what the drag painted over it).
  const resyncAfterDragRef = useRef(false);

  const currentFraction = dragFraction ?? pressFraction ?? clampFraction(progress / 100);
  const previewFraction = dragFraction ?? pressFraction ?? hoverFraction;

  const tooltipLabelFor = useCallback((fraction: number): string => {
    const chapter = chapterAtFraction(ticks, fraction);
    const percent = scrubberPercent(fraction);
    return chapter
      ? t("reader.scrubber.tooltip", { chapter: chapter.label, progress: percent })
      : `${percent}%`;
  }, [t, ticks]);

  const paintTargets = useCallback(() => ({
    slider: trackRef.current,
    fill: fillRef.current,
    knob: knobRef.current,
    tooltip: tooltipRef.current,
    tooltipLabel: tooltipLabelRef.current,
  }), []);

  // Runs after every render, which during a coarse drag means only the press
  // and the odd parent render — never once per move.
  useLayoutEffect(() => {
    const live = liveDragRef.current;
    if (live !== null) {
      // The press render (or a parent's) drew `pressFraction`; the finger may
      // already be elsewhere, and the tooltip may have just mounted.
      paintScrubberFrame(paintTargets(), live, tooltipLabelFor(live));
      return;
    }
    if (!resyncAfterDragRef.current) return;
    resyncAfterDragRef.current = false;
    const settled = scrubberOffsetTransform(currentFraction);
    if (fillRef.current) fillRef.current.style.transform = settled;
    if (knobRef.current) knobRef.current.style.transform = settled;
    trackRef.current?.setAttribute("aria-valuenow", String(scrubberPercent(currentFraction)));
    trackRef.current?.setAttribute("aria-valuetext", `${scrubberPercent(currentFraction)}%`);
    if (previewFraction !== null) {
      paintScrubberFrame({ tooltip: tooltipRef.current, tooltipLabel: tooltipLabelRef.current }, previewFraction, tooltipLabelFor(previewFraction));
    }
  });

  const fractionAtX = useCallback((clientX: number): number => {
    const rect = dragRectRef.current ?? trackRef.current?.getBoundingClientRect();
    if (!rect) return currentFraction;
    return fractionFromPointerX(clientX, rect);
  }, [currentFraction]);

  const endDrag = useCallback(() => {
    if (liveDragRef.current !== null) resyncAfterDragRef.current = true;
    liveDragRef.current = null;
    dragRectRef.current = null;
    lastDragTickIndexRef.current = -1;
    setIsDragging(false);
    setDragFraction(null);
    setPressFraction(null);
  }, []);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Capture can be rejected (seen on WKWebView); touch already has
      // implicit capture from pointerdown, so the drag must proceed either way.
    }
    dragRectRef.current = trackRef.current?.getBoundingClientRect() ?? null;
    const startFraction = fractionAtX(event.clientX);
    lastDragTickIndexRef.current = chapterTickIndexAtFraction(ticks, startFraction);
    setIsDragging(true);
    if (isCoarsePointer()) {
      // One render for the press (tooltip up); the moves after it paint directly.
      liveDragRef.current = startFraction;
      setPressFraction(startFraction);
    } else {
      setDragFraction(startFraction);
    }
  }, [fractionAtX, ticks]);

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const live = liveDragRef.current !== null;
    if (live || isDragging) {
      const nextFraction = fractionAtX(event.clientX);
      const nextTickIndex = chapterTickIndexAtFraction(ticks, nextFraction);
      if (nextTickIndex >= 0 && lastDragTickIndexRef.current >= 0 && nextTickIndex !== lastDragTickIndexRef.current) {
        triggerHaptic("select");
      }
      lastDragTickIndexRef.current = nextTickIndex;
      if (live) {
        liveDragRef.current = nextFraction;
        paintScrubberFrame(paintTargets(), nextFraction, tooltipLabelFor(nextFraction));
      } else {
        setDragFraction(nextFraction);
      }
    } else {
      setHoverFraction(fractionAtX(event.clientX));
    }
  }, [fractionAtX, isDragging, paintTargets, ticks, tooltipLabelFor]);

  const handlePointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isDragging && liveDragRef.current === null) return;
    const fraction = fractionAtX(event.clientX);
    endDrag();
    onCommit(fraction);
  }, [endDrag, fractionAtX, isDragging, onCommit]);

  const handlePointerCancel = endDrag;

  const handlePointerLeave = useCallback(() => {
    if (!isDragging) setHoverFraction(null);
  }, [isDragging]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        next = currentFraction - KEYBOARD_STEP;
        break;
      case "ArrowRight":
      case "ArrowUp":
        next = currentFraction + KEYBOARD_STEP;
        break;
      case "PageDown":
        next = currentFraction - KEYBOARD_PAGE_STEP;
        break;
      case "PageUp":
        next = currentFraction + KEYBOARD_PAGE_STEP;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    onCommit(Math.min(1, Math.max(0, next)));
  }, [currentFraction, onCommit]);

  const roundedPercent = scrubberPercent(currentFraction);
  const showTooltip = previewFraction !== null;
  const offsetTransform = scrubberOffsetTransform(currentFraction);

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label={t("reader.scrubber.label")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={roundedPercent}
      aria-valuetext={`${roundedPercent}%`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onPointerLeave={handlePointerLeave}
      onKeyDown={handleKeyDown}
      className="group relative w-full cursor-pointer touch-none py-1.5 touch:py-5"
    >
      <div
        className={`relative w-full rounded-full ${
          raised
            ? "h-1.5"
            : `transition-[height] duration-150 motion-reduce:transition-none ${
                isDragging ? "h-1.5" : "h-px touch:h-1.5 group-hover:h-1.5 group-focus-visible:h-1.5"
              }`
        } bg-progress-track`}
      >
        {/* The fill is a full-width bar slid left by `translateX` and clipped
            by the track, not a bar of changing width (audit A-12). */}
        <div aria-hidden="true" className="absolute inset-0 overflow-hidden rounded-full">
          <div
            ref={fillRef}
            className="absolute inset-y-0 left-0 h-full w-full rounded-full bg-progress-fill"
            style={{ transform: offsetTransform }}
          />
        </div>
        {ticks.map((tick, index) => (
          <div
            key={index}
            aria-hidden="true"
            className="absolute top-1/2 h-1 w-px -translate-y-1/2 bg-progress-fill"
            style={{ left: `${clampPercent(tick.fraction * 100)}%` }}
          />
        ))}
        {/* A full-width layer whose right edge is the knob's centre. */}
        <div
          ref={knobRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{ transform: offsetTransform }}
        >
          <div
            className={`absolute right-0 top-1/2 size-2.5 translate-x-1/2 -translate-y-1/2 rounded-full ${
              raised
                ? "opacity-100"
                : `transition-opacity duration-150 motion-reduce:transition-none touch:opacity-100 group-hover:opacity-100 group-focus-visible:opacity-100 ${
                    isDragging ? "opacity-100" : "opacity-0"
                  }`
            }`}
            style={{ backgroundColor: "var(--color-text-muted)" }}
          />
        </div>
      </div>
      {showTooltip && (
        <div
          ref={tooltipRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-full"
          style={{ transform: scrubberOffsetTransform(previewFraction) }}
        >
          <div
            ref={tooltipLabelRef}
            className="absolute bottom-0 right-0 mb-2 touch:mb-10 translate-x-1/2 whitespace-nowrap rounded-md bg-[#18181B]/90 px-2.5 py-1.5 text-center text-caption leading-4 text-white shadow-popover"
          >
            {tooltipLabelFor(previewFraction)}
          </div>
        </div>
      )}
    </div>
  );
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}
