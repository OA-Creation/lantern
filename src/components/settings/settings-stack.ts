import { createContext } from "react";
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
