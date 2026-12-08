/**
 * The fixed-layout renderer (PDF pages, comics) when its page is bigger than
 * the window, which happens whenever a PDF is shown at its default fit-width
 * zoom in a landscape window. `null` for reflowed books and when nothing
 * overflows.
 */
export function overflowingFixedLayout(viewport: HTMLElement | null): HTMLElement | null {
  const view = viewport?.querySelector("foliate-view") as (HTMLElement & { renderer?: HTMLElement }) | null;
  const renderer = view?.renderer;
  if (!renderer || renderer.tagName !== "FOLIATE-FXL") return null;
  return renderer;
}

const EDGE_SLACK_PX = 2;
export const LINE_SCROLL_PX = 60;
export const VERTICAL_SCROLL_KEYS: Record<string, "line" | "screen"> = {
  ArrowUp: "line",
  ArrowDown: "line",
  PageUp: "screen",
  PageDown: "screen",
  " ": "screen",
};

export function canScrollFixedLayout(
  renderer: Pick<HTMLElement, "scrollTop" | "scrollLeft" | "scrollHeight" | "scrollWidth" | "clientHeight" | "clientWidth"> | null,
  axis: "x" | "y",
  sign: 1 | -1,
): boolean {
  if (!renderer) return false;
  const position = axis === "y" ? renderer.scrollTop : Math.abs(renderer.scrollLeft);
  const max = axis === "y"
    ? renderer.scrollHeight - renderer.clientHeight
    : renderer.scrollWidth - renderer.clientWidth;
  if (max <= EDGE_SLACK_PX) return false;
  return sign > 0 ? position < max - EDGE_SLACK_PX : position > EDGE_SLACK_PX;
}
