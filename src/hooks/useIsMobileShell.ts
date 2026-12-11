import { useSyncExternalStore } from "react";
import { isPhoneFormFactor, platform } from "../services/platform.ts";

/**
 * Mobile / touch handheld detection matching Lantern's phone-shell criteria:
 *   - Narrow viewport (`width < 768px`, i.e. below Tailwind `md:`)
 *   - Coarse-pointer handheld in landscape (`coarsePointer && min(width, height) < 600px`)
 *   - Native mobile platform (`platform.isMobile`, i.e. iOS or Android)
 *   - Phone form-factor UA with a short side under 600px (e.g. phone landscape
 *     even when paired with an external pointing device)
 *
 * Desktop windows (wide, split-screen, or short mouse-driven windows) stay
 * `false`, keeping desktop keyboard shortcuts intact there.
 */
export const MOBILE_WIDTH_BREAKPOINT_PX = 768;
export const HANDHELD_SHORT_SIDE_MAX_PX = 600;
export const MOBILE_DESKTOP_WIDTH_QUERY = "(min-width: 48rem)";
export const MOBILE_COARSE_POINTER_QUERY = "(pointer: coarse)";
export const MOBILE_COARSE_HANDHELD_QUERY = `(max-height: ${HANDHELD_SHORT_SIDE_MAX_PX - 0.02}px) and (pointer: coarse)`;

export interface MobileTouchSnapshot {
  width: number;
  height: number;
  coarsePointer: boolean;
  isMobilePlatform: boolean;
  isPhone?: boolean;
  desktopWidthMatches?: boolean;
  coarseHandheldMatches?: boolean;
}

/**
 * Pure decision helper shared by `isMobileTouchDeviceNow()`, `useIsMobileShell()`,
 * and unit tests.
 */
export function isMobileTouchDevice({
  width,
  height,
  coarsePointer,
  isMobilePlatform,
  isPhone = false,
  desktopWidthMatches,
  coarseHandheldMatches = false,
}: MobileTouchSnapshot): boolean {
  if (isMobilePlatform) return true;
  if (width > 0) {
    if (width < MOBILE_WIDTH_BREAKPOINT_PX) return true;
  } else if (desktopWidthMatches === false) {
    return true;
  }
  const shortSide = width > 0 && height > 0 ? Math.min(width, height) : 0;
  if (coarsePointer) {
    if (shortSide > 0 && shortSide < HANDHELD_SHORT_SIDE_MAX_PX) return true;
    if (shortSide === 0 && coarseHandheldMatches) return true;
  }
  if (isPhone && shortSide > 0 && shortSide < HANDHELD_SHORT_SIDE_MAX_PX) return true;
  return false;
}

interface MobileShellQueries {
  matchMediaRef: typeof window.matchMedia;
  desktop: MediaQueryList;
  coarsePointer: MediaQueryList;
  coarseHandheld: MediaQueryList;
}

let cachedQueries: MobileShellQueries | null = null;
function getMobileShellQueries(): MobileShellQueries | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  if (!cachedQueries || cachedQueries.matchMediaRef !== window.matchMedia) {
    cachedQueries = {
      matchMediaRef: window.matchMedia,
      desktop: window.matchMedia(MOBILE_DESKTOP_WIDTH_QUERY),
      coarsePointer: window.matchMedia(MOBILE_COARSE_POINTER_QUERY),
      coarseHandheld: window.matchMedia(MOBILE_COARSE_HANDHELD_QUERY),
    };
  }
  return cachedQueries;
}

const subscribeToMobileShell = (onChange: () => void) => {
  const queries = getMobileShellQueries();
  if (!queries) return () => {};
  queries.desktop.addEventListener("change", onChange);
  queries.coarsePointer.addEventListener("change", onChange);
  queries.coarseHandheld.addEventListener("change", onChange);
  const canListenResize = typeof window !== "undefined" && typeof window.addEventListener === "function";
  if (canListenResize) window.addEventListener("resize", onChange);
  return () => {
    queries.desktop.removeEventListener("change", onChange);
    queries.coarsePointer.removeEventListener("change", onChange);
    queries.coarseHandheld.removeEventListener("change", onChange);
    if (canListenResize) window.removeEventListener("resize", onChange);
  };
};

/**
 * One-shot synchronous check for whether this device/viewport is a mobile touch
 * handheld shell. Safe outside a browser (falls back to `platform.isMobile`).
 */
export function isMobileTouchDeviceNow(): boolean {
  if (platform.isMobile) return true;
  const queries = getMobileShellQueries();
  if (!queries) return false;
  return isMobileTouchDevice({
    width: typeof window.innerWidth === "number" ? window.innerWidth : 0,
    height: typeof window.innerHeight === "number" ? window.innerHeight : 0,
    coarsePointer: queries.coarsePointer.matches,
    isMobilePlatform: platform.isMobile,
    isPhone: isPhoneFormFactor(),
    desktopWidthMatches: queries.desktop.matches,
    coarseHandheldMatches: queries.coarseHandheld.matches,
  });
}

/**
 * Reactive hook answering whether the current shell is a mobile touch handheld
 * (phone portrait, phone landscape, or native iOS/Android).
 */
export function useIsMobileShell(): boolean {
  return useSyncExternalStore(
    subscribeToMobileShell,
    isMobileTouchDeviceNow,
    () => platform.isMobile,
  );
}
