// The one movement of a card whose parts settle: the settled part takes its
// real height in one frame, and what is below glides from where it was.
import { animateCompositor, cancelCompositorAnimation, motionDuration, motionEasing, prefersReducedMotion } from "../motion";

export type PlacesBefore = Map<HTMLElement, DOMRect>;

const sections = (root: HTMLElement) =>
  [...root.children].filter((el): el is HTMLElement => el instanceof HTMLElement && el.dataset.part !== undefined);

export function measurePlaces(root: HTMLElement): PlacesBefore {
  return new Map(sections(root).map((el) => [el, el.getBoundingClientRect()]));
}

function scrollerOf(root: HTMLElement): HTMLElement | null {
  for (let el: HTMLElement | null = root; el; el = el.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
  }
  return null;
}

/** Call in the commit that changed the parts, with the places measured before it. */
export function settlePlaces(root: HTMLElement, before: PlacesBefore): void {
  const kept = sections(root).filter((el) => before.has(el));
  for (const el of kept) {
    cancelCompositorAnimation(el);
    cancelCompositorAnimation(el.querySelector<HTMLElement>("[data-part-body]"));
  }
  const scroller = scrollerOf(root);
  const viewTop = scroller?.getBoundingClientRect().top ?? 0;
  const selection = window.getSelection();
  const reading = Boolean(scroller && scroller.scrollTop > 0)
    || Boolean(selection && !selection.isCollapsed && root.contains(selection.anchorNode));

  let anchor: HTMLElement | undefined;
  const grown = new Set<HTMLElement>();
  kept.forEach((el, index) => {
    const old = before.get(el)!;
    const delta = el.getBoundingClientRect().height - old.height;
    if (Math.abs(delta) < 0.5) return;
    if (scroller && old.bottom <= viewTop) {
      anchor = kept[index + 1];
    } else if (delta > 0) {
      grown.add(el);
    } else if (reading) {
      // Someone is reading here: leave the gap rather than move the text.
      const body = el.querySelector<HTMLElement>("[data-part-body]");
      if (body) body.style.minHeight = `${body.getBoundingClientRect().height - delta}px`;
    }
  });
  // Measured, not summed: right too where the engine has already kept the text still.
  if (scroller && anchor) scroller.scrollTop += anchor.getBoundingClientRect().top - before.get(anchor)!.top;
  if (prefersReducedMotion()) return;

  const timing = { durationMs: motionDuration("base"), easing: motionEasing("in-out-soft") };
  const moves = kept.map((el) => [el, before.get(el)!.top - el.getBoundingClientRect().top] as const);
  moves.forEach(([el, dy], index) => {
    if (Math.abs(dy) >= 0.5) {
      animateCompositor(el, [{ transform: `translateY(${dy}px)` }, { transform: "none" }], timing);
    }
    // What is below still covers the new room: open it first, then fill it.
    if (grown.has(el) && index < moves.length - 1) {
      animateCompositor(
        el.querySelector<HTMLElement>("[data-part-body]"),
        [{ opacity: 0 }, { opacity: 0, offset: 0.7 }, { opacity: 1 }],
        { ...timing, easing: "linear" },
      );
    }
  });
}
