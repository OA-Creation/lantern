import { useSyncExternalStore } from "react";
import { isPhoneFormFactor } from "../services/platform.ts";

/**
 * Tailwind's `md:` is `min-width: 48rem` (768px). Phones in landscape (e.g.
 * iPhone 852×393) clear that width while remaining a phone, so a coarse-pointer
 * short viewport or a phone form-factor with a short side under 520px also
 * stays on the narrow phone layout (PhoneDrawer + TabBar + phone reader chrome).
 */
export const DESKTOP_WIDTH_QUERY = "(min-width: 48rem)";
export const COARSE_LANDSCAPE_QUERY = "(max-height: 500px) and (pointer: coarse)";
export const PHONE_SHORT_SIDE_MAX_PX = 520;
const PHONE_SHORT_HEIGHT_QUERY = `(max-height: ${PHONE_SHORT_SIDE_MAX_PX - 0.02}px)`;

export interface NarrowViewportSnapshot {
  desktopWidth: boolean;
  coarseLandscape: boolean;
  isPhone: boolean;
  viewportWidth: number;
  viewportHeight: number;
  phoneShortHeight?: boolean;
}

/**
 * Pure decision helper shared by `isNarrowNow()` and unit tests.
 * Desktop windows (including wide/narrow split screens and short mouse-driven
 * windows) and iPads (`>= 768px` wide and `> 500px` tall) stay wide (`false`).
 */
export function isNarrowViewport({
  desktopWidth,
  coarseLandscape,
  isPhone,
  viewportWidth,
  viewportHeight,
  phoneShortHeight = false,
}: NarrowViewportSnapshot): boolean {
  if (!desktopWidth) return true;
  if (coarseLandscape) return true;
  if (isPhone) {
    if (viewportWidth > 0 && viewportHeight > 0) {
      return Math.min(viewportWidth, viewportHeight) < PHONE_SHORT_SIDE_MAX_PX;
    }
    return phoneShortHeight;
  }
  return false;
}

interface NarrowQueries {
  matchMediaRef: typeof window.matchMedia;
  desktop: MediaQueryList;
  coarseLandscape: MediaQueryList;
  phoneShortHeight: MediaQueryList;
}

let cachedQueries: NarrowQueries | null = null;
function getNarrowQueries(): NarrowQueries | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  if (!cachedQueries || cachedQueries.matchMediaRef !== window.matchMedia) {
    cachedQueries = {
      matchMediaRef: window.matchMedia,
      desktop: window.matchMedia(DESKTOP_WIDTH_QUERY),
      coarseLandscape: window.matchMedia(COARSE_LANDSCAPE_QUERY),
      phoneShortHeight: window.matchMedia(PHONE_SHORT_HEIGHT_QUERY),
    };
  }
  return cachedQueries;
}

const subscribeToWidth = (onChange: () => void) => {
  const queries = getNarrowQueries();
  if (!queries) return () => {};
  queries.desktop.addEventListener("change", onChange);
  queries.coarseLandscape.addEventListener("change", onChange);
  queries.phoneShortHeight.addEventListener("change", onChange);
  return () => {
    queries.desktop.removeEventListener("change", onChange);
    queries.coarseLandscape.removeEventListener("change", onChange);
    queries.phoneShortHeight.removeEventListener("change", onChange);
  };
};

/**
 * The same answer without subscribing, for the one-shot reads: an initial
 * `useState`, or an effect that must not re-run when the window is dragged
 * across the breakpoint.
 */
export const isNarrowNow = (): boolean => {
  const queries = getNarrowQueries();
  if (!queries) return false;
  return isNarrowViewport({
    desktopWidth: queries.desktop.matches,
    coarseLandscape: queries.coarseLandscape.matches,
    isPhone: isPhoneFormFactor(),
    viewportWidth: typeof window.innerWidth === "number" ? window.innerWidth : 0,
    viewportHeight: typeof window.innerHeight === "number" ? window.innerHeight : 0,
    phoneShortHeight: queries.phoneShortHeight.matches,
  });
};

/**
 * Its first consumer, and the reason this is a hook rather than a `hidden md:`
 * pair: which container the sidebar lives in is a JavaScript decision, because
 * the two containers hold the *same* component and only one of them may be
 * mounted: two copies would mean two copies of its rename/create/drag state,
 * and a right-click menu that opens in the invisible one. It also makes the
 * desktop guarantee literal — above `md:` none of the drawer's nodes exist at
 * all, rather than existing and being hidden.
 */
export function useIsNarrow(): boolean {
  return useSyncExternalStore(subscribeToWidth, isNarrowNow, () => false);
}
