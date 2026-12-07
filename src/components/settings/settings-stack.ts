import { createContext } from "react";
import { motionDuration, motionEasing, prefersReducedMotion } from "../motion";
import type { ScreenSnapshot } from "./settings-stack-history.ts";

export type { ScreenSnapshot, StackDirection, StackEntry } from "./settings-stack-history.ts";
export { nextHistory } from "./settings-stack-history.ts";

/**
 * The phone's settings are a stack of pages pushed one over another
 * (docs/impls/settings-push-layers.md): 设置 › a home's list › a page › a page
 * inside it (a service, a model, 生词辅助). The modal owns the first three
 * levels; the last is a pane's own state, and it tells the modal about itself
 * through `SettingsSubPageHeader`, which on a phone hands its title to the nav
 * bar instead of drawing it.
 */
export interface SettingsSubPageEntry {
  /** Which page, for the stack's history; the title can change under it. */
  readonly id: string;
  readonly title: string;
  readonly onBack: () => void;
}

export interface SettingsStackApi {
  /** A sub-page is on screen (or `null`: it has gone). */
  readonly setSubPage: (entry: SettingsSubPageEntry | null) => void;
}

/** Present only on the phone layout; the desktop dialog draws its sub-page headers itself. */
export const SettingsStackContext = createContext<SettingsStackApi | null>(null);

/** Marks the scroller inside the screen, so a snapshot can be put back at the same scroll. */
export const STACK_SCROLLER_ATTR = "data-settings-scroller";

/**
 * A still picture of the screen as it was, to slide away while the next page
 * comes in, or to show under the page a finger is dragging back. A deep clone
 * of the DOM, not a bitmap: cheap, sharp at any scale, and it carries no
 * listeners. It is shown `inert` and `aria-hidden`, after the live screen in
 * document order, so nothing — a reader, a test, a query — ever finds it first.
 */
export function takeSnapshot(screen: HTMLElement): ScreenSnapshot {
  const scroller = screen.querySelector<HTMLElement>(`[${STACK_SCROLLER_ATTR}]`);
  const node = screen.cloneNode(true) as HTMLElement;
  node.removeAttribute("id");
  for (const withId of node.querySelectorAll("[id]")) withId.removeAttribute("id");
  node.style.transform = "";
  node.style.transition = "";
  node.style.boxShadow = "";
  return { node, scrollTop: scroller?.scrollTop ?? 0 };
}

/** Put a snapshot into the (empty) layer and scroll it to where it was. */
export function showSnapshot(layer: HTMLElement, snapshot: ScreenSnapshot): HTMLElement {
  // The same picture is shown more than once (slid away on a push, then under
  // a drag back): start each showing from rest.
  for (const animation of snapshot.node.getAnimations()) animation.cancel();
  snapshot.node.style.transform = "";
  snapshot.node.style.filter = "";
  snapshot.node.style.transition = "";
  layer.replaceChildren(snapshot.node);
  const scroller = snapshot.node.querySelector<HTMLElement>(`[${STACK_SCROLLER_ATTR}]`);
  if (scroller) scroller.scrollTop = snapshot.scrollTop;
  return snapshot.node;
}

/** How far the page underneath moves left as a new one covers it, and how much it dims. */
export const UNDER_SHIFT = 0.28;
export const UNDER_DIM = 0.92;

/**
 * Push: the new page comes in from the right over the old one, which moves a
 * little left and dims. Pop: the top page goes off to the right and the one
 * under it comes back. Both on the smooth spring (a page change, no overshoot);
 * the pop is shorter, as every exit is (docs/design/motion.md).
 *
 * `screen` is the live page, already showing the new level; `layer` holds the
 * old one's snapshot and sits under the screen for a push, over it for a pop.
 * The layer is emptied when the move ends.
 */
export function runStackTransition(
  direction: "push" | "pop",
  screen: HTMLElement,
  layer: HTMLElement,
  snapshot: ScreenSnapshot,
  onDone: () => void,
): void {
  if (prefersReducedMotion()) {
    onDone();
    return;
  }
  const old = showSnapshot(layer, snapshot);
  const finish = () => {
    for (const animation of old.getAnimations()) animation.cancel();
    if (old.parentNode === layer) layer.replaceChildren();
    onDone();
  };
  const under = `translate3d(${-UNDER_SHIFT * 100}%, 0, 0)`;
  const dim = `brightness(${UNDER_DIM})`;
  if (direction === "push") {
    layer.dataset.place = "under";
    const options = { duration: motionDuration("travel"), easing: motionEasing("spring-smooth") };
    screen.animate(
      [{ transform: "translate3d(100%, 0, 0)" }, { transform: "none" }],
      { ...options, fill: "backwards" },
    );
    old.animate(
      [{ transform: "none", filter: "none" }, { transform: under, filter: dim }],
      { ...options, fill: "forwards" },
    ).finished.then(finish, finish);
  } else {
    layer.dataset.place = "over";
    const options = { duration: motionDuration("base"), easing: motionEasing("spring-smooth") };
    screen.animate(
      [{ transform: under, filter: dim }, { transform: "none", filter: "none" }],
      { ...options, fill: "backwards" },
    );
    old.animate(
      [{ transform: "none" }, { transform: "translate3d(100%, 0, 0)" }],
      { ...options, fill: "forwards" },
    ).finished.then(finish, finish);
  }
}

/**
 * Where the page underneath sits while a finger drags the top one back:
 * `fraction` 0 is at rest under the top page, 1 is fully uncovered.
 */
export function underlayFrame(fraction: number): { transform: string; filter: string } {
  const shift = -UNDER_SHIFT * (1 - fraction) * 100;
  const dim = UNDER_DIM + (1 - UNDER_DIM) * fraction;
  return { transform: `translate3d(${shift}%, 0, 0)`, filter: `brightness(${dim})` };
}
