/**
 * Geometry for `ProgressScrubber`, as `transform` only (audit A-12).
 *
 * The fill, the knob and the tooltip are each a full-track-width layer moved
 * along the track by `translateX`, so a position change never touches layout
 * (`width` / `left`). Each layer is shifted left of its rest place, never
 * right, so it cannot widen any scrollable ancestor: the fill is clipped by
 * the track, and the knob and tooltip hang off the layer's right edge.
 *
 * On a coarse pointer the drag writes these values straight onto the nodes
 * through `paintScrubberFrame`, with no React render per move; React renders
 * the same strings when it does render, so the two never disagree.
 */
import { clampFraction } from "../pages/reader/progress-scrubber-math.ts";

/** The transform that puts a full-width layer's right edge at `fraction` of the track. */
export function scrubberOffsetTransform(fraction: number): string {
  return `translateX(${(clampFraction(fraction) - 1) * 100}%)`;
}

export function scrubberPercent(fraction: number): number {
  return Math.round(clampFraction(fraction) * 100);
}

interface StyledNode {
  style: { transform: string };
}

/** The nodes one drag frame writes to; any may be missing (not mounted yet). */
export interface ScrubberPaintTargets {
  slider?: { setAttribute(name: string, value: string): void } | null;
  fill?: StyledNode | null;
  knob?: StyledNode | null;
  tooltip?: StyledNode | null;
  tooltipLabel?: { textContent: string | null } | null;
}

/**
 * Paints one drag frame: moves the fill, knob and tooltip to `fraction`,
 * keeps the slider's ARIA value current, and swaps the tooltip text. Writes
 * only what changed in text, and never reads layout.
 */
export function paintScrubberFrame(
  targets: ScrubberPaintTargets,
  fraction: number,
  tooltipLabel: string,
): void {
  const transform = scrubberOffsetTransform(fraction);
  const percent = scrubberPercent(fraction);
  if (targets.fill) targets.fill.style.transform = transform;
  if (targets.knob) targets.knob.style.transform = transform;
  if (targets.tooltip) targets.tooltip.style.transform = transform;
  if (targets.tooltipLabel && targets.tooltipLabel.textContent !== tooltipLabel) {
    targets.tooltipLabel.textContent = tooltipLabel;
  }
  if (targets.slider) {
    targets.slider.setAttribute("aria-valuenow", String(percent));
    targets.slider.setAttribute("aria-valuetext", `${percent}%`);
  }
}
