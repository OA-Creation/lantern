// The page behind a work sheet steps back while the sheet is up.
//
// A detented `BottomSheet` (the reader's discussion, contents, search and
// layout sheets on a phone) reports how far it has risen, 0 to 1; the element
// marked `.motion-recede` scales down a little and rounds its corners by that
// much (index.css, Motion). The value is written as `--sheet-recede` on the
// receding element itself, not on the document root, so a drag frame restyles
// that element's subtree and not the whole document; the sheet still never
// needs a reference to the page and the page never needs to know which sheet
// is up.
//
// The receding element must not contain the sheet: a transform on an ancestor
// would scale the sheet with it and pin its `position: fixed` to the scaled
// box. Inline sheets therefore render into a host beside the receding element
// (`SheetHostContext`) instead of where they are declared.

import { createContext } from "react";

interface RecedeState {
  /** How far the sheet has risen: 0 closed, 1 at its tall stop. */
  progress: number;
  /** A finger is on the grabber: follow it frame by frame, no transition. */
  dragging: boolean;
}

const sheets = new Map<object, RecedeState>();
/** The receding elements, found once per run of sheets rather than per drag frame. */
let targets: HTMLElement[] | null = null;

function apply() {
  if (sheets.size === 0) {
    for (const el of targets ?? []) {
      el.removeAttribute("data-sheet-receding");
      el.removeAttribute("data-sheet-dragging");
      el.style.removeProperty("--sheet-recede");
    }
    targets = null;
    return;
  }
  targets ??= Array.from(document.querySelectorAll<HTMLElement>(".motion-recede"));
  let progress = 0;
  let dragging = false;
  for (const state of sheets.values()) {
    progress = Math.max(progress, state.progress);
    dragging ||= state.dragging;
  }
  const value = progress.toFixed(4);
  for (const el of targets) {
    el.setAttribute("data-sheet-receding", "");
    el.toggleAttribute("data-sheet-dragging", dragging);
    el.style.setProperty("--sheet-recede", value);
  }
}

/**
 * Report one sheet's state, or `null` once it has left the screen. Several
 * sheets may be up at once; the page follows the one risen furthest.
 */
export function setSheetRecede(owner: object, state: RecedeState | null): void {
  if (typeof document === "undefined") return;
  if (state) {
    // A sheet newly up looks for the receding page again (it may have remounted).
    if (!sheets.has(owner)) targets = null;
    sheets.set(owner, state);
  } else {
    sheets.delete(owner);
  }
  apply();
}

/**
 * Where an `inline` sheet renders when a screen provides one: a box inside the
 * screen's colour scope (so the sheet wears the reader theme) but outside the
 * element that recedes. Without a provider an inline sheet renders in place.
 */
export const SheetHostContext = createContext<HTMLElement | null>(null);
