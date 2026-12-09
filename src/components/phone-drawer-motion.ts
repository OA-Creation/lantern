/**
 * Layout and frame math for the phone's push-page settings drawer
 * (Scheme 1「推页桌面 · 满屏接力」): the Home stage slides right, scales to 0.92
 * with 24px corners, and uncovers the `.settings-scope` desk underneath; opening
 * a sub-page relays the stage off the right edge and shifts the desk 28% left.
 *
 * Pure module, no DOM, so every frame and reduced-motion rule is unit-tested.
 */

/** How much of the pushed Home card stays peeking on the right edge (393 - 312 = 81px). */
export const DRAWER_PEEK_PX = 81;
/** Minimum and maximum drawer travel widths across narrow viewports (< 768px). */
export const DRAWER_MIN_TRAVEL_PX = 240;
export const DRAWER_MAX_TRAVEL_PX = 360;
/** Horizontal gap between settings desk blocks and the pushed Home card's left edge. */
export const DRAWER_DESK_GAP_PX = 12;
/** Scale of the pushed Home card when the drawer is fully open. */
export const DRAWER_STAGE_SCALE = 0.92;
/** Corner radius of the pushed Home card when open (`--radius-dialog`). */
export const DRAWER_STAGE_RADIUS_PX = 24;
/** Extra travel past the right edge so the card's left shadow clears the viewport. */
export const DRAWER_OFFSCREEN_MARGIN_PX = 24;

/** Matches `UNDER_SHIFT` and `UNDER_DIM` in `settings/settings-stack.ts`. */
export const DRAWER_UNDER_SHIFT_PCT = 28;
export const DRAWER_UNDER_DIM = 0.92;

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * How far the Home stage travels right when the Settings Desk is open.
 * At 393px (iPhone logical width) this lands on 312px, leaving 81px peeking.
 */
export function drawerTravelWidth(viewportWidth: number): number {
  const available = Math.max(1, viewportWidth - DRAWER_PEEK_PX);
  if (available <= DRAWER_MIN_TRAVEL_PX) return available;
  return Math.min(available, DRAWER_MAX_TRAVEL_PX);
}

/** Right padding for the Settings Desk so blocks clear the peeking Home card. */
export function drawerDeskRightPadding(viewportWidth: number): number {
  const travel = drawerTravelWidth(viewportWidth);
  return Math.max(16, viewportWidth - travel + DRAWER_DESK_GAP_PX);
}

export interface DrawerStageFrame {
  /** True while the drawer is open or mid-drag (raises the Home stacking context). */
  readonly active: boolean;
  /** Inline `transform` for the Home stage; empty at rest or under reduced motion. */
  readonly transform: string;
  /** Inline `borderRadius` for the Home stage; empty at rest or under reduced motion. */
  readonly borderRadius: string;
  /** True when the Home card floats over the Settings Desk with rounded shadow. */
  readonly elevated: boolean;
}

/**
 * Home stage geometry for a given drawer open fraction (0 = closed, 1 = open)
 * and sub-page relay progress (0 = on Settings Desk, 1 = sub-page full screen).
 *
 * Under reduced motion the stage never scales or translates — the Settings Desk
 * fades in instead (docs/design/motion.md).
 */
export function drawerStageFrame(
  openFraction: number,
  relayProgress: number,
  viewportWidth: number,
  reducedMotion: boolean,
): DrawerStageFrame {
  const open = clamp01(openFraction);
  const relay = clamp01(relayProgress);
  if (open <= 0) {
    return { active: false, transform: "", borderRadius: "", elevated: false };
  }
  if (reducedMotion) {
    return { active: true, transform: "", borderRadius: "", elevated: false };
  }
  const travel = drawerTravelWidth(viewportWidth);
  const offscreenX = viewportWidth + DRAWER_OFFSCREEN_MARGIN_PX;
  const x = open * travel + relay * Math.max(0, offscreenX - travel);
  const scale = 1 - (1 - DRAWER_STAGE_SCALE) * open;
  const radius = DRAWER_STAGE_RADIUS_PX * open;
  return {
    active: true,
    transform: `translate3d(${Math.round(x * 100) / 100}px, 0, 0) scale(${Math.round(scale * 10000) / 10000})`,
    borderRadius: `${Math.round(radius * 100) / 100}px`,
    elevated: true,
  };
}

export interface DrawerDeskFrame {
  readonly visible: boolean;
  readonly opacity: number;
  readonly transform: string;
  readonly filter: string;
}

/**
 * Settings Desk geometry underneath the pushed Home card (normal motion) or
 * fading in over Home (reduced motion).
 */
export function drawerDeskFrame(
  openFraction: number,
  relayProgress: number,
  reducedMotion: boolean,
): DrawerDeskFrame {
  const open = clamp01(openFraction);
  const relay = clamp01(relayProgress);
  if (open <= 0) {
    return { visible: false, opacity: 0, transform: "", filter: "" };
  }
  if (reducedMotion) {
    return { visible: true, opacity: open, transform: "", filter: "" };
  }
  if (relay <= 0) {
    return { visible: true, opacity: 1, transform: "", filter: "" };
  }
  const shift = -DRAWER_UNDER_SHIFT_PCT * relay;
  const dim = 1 - (1 - DRAWER_UNDER_DIM) * relay;
  return {
    visible: true,
    opacity: 1,
    transform: `translate3d(${Math.round(shift * 100) / 100}%, 0, 0)`,
    filter: `brightness(${Math.round(dim * 10000) / 10000})`,
  };
}

/**
 * Second pushed layer and deeper in phone settings: Depth 0 is the Settings
 * Desk (`[]`), Depth 1 is the first pushed page (`["root"]`), and Depth 2+
 * (`ancestors.length >= 2`, e.g. `["root", "list:ai"]` or deeper) shows a
 * right-hand `×` button to return directly to Home in one tap.
 */
export function isDeepNarrowSettingsLevel(ancestors: readonly string[]): boolean {
  return ancestors.length >= 2;
}
