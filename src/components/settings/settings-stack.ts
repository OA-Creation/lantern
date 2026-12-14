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

/**
 * Stack context given to an inactive live frame (underneath for a push/swipe,
 * or sliding away on a pop): non-null so `SettingsSubPageHeader` stays hidden,
 * no-op so the leaving frame cannot overwrite the active frame's sub-page.
 */
export const INACTIVE_STACK_API: SettingsStackApi = {
  setSubPage: () => {},
};

/**
 * The frame key shared by a pane and any sub-page inside it (`root`,
 * `list:<home>`, or `pane:<section>:<view>`). Transitions between different
 * frame keys keep the previous frame live-mounted; transitions within the same
 * frame key (pane ↔ sub-page) still use a pre-commit snapshot.
 */
export function frameKeyOf(levelKey: string): string {
  const slash = levelKey.indexOf("/");
  return slash >= 0 ? levelKey.slice(0, slash) : levelKey;
}

/** Marks the scroller inside the screen, so a snapshot or live frame can restore scroll. */
export const STACK_SCROLLER_ATTR = "data-settings-scroller";

/**
 * A still picture of the screen used ONLY for sub-page transitions inside a
 * single pane component (service, model, 生词辅助, custom voice), where parent
 * and sub-page share one component instance and cannot both stay live-mounted.
 * The three modal-owned levels (设置 / list / pane) stay mounted directly and
 * never call `takeSnapshot`. Shown `inert` and `aria-hidden`, after the live
 * screen in document order, so nothing — a reader, a test, a query — finds it
 * first.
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
