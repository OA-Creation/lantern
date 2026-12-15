/**
 * Native iOS top navigation bar state coordinator, deduplicated `sync_nav_bar`
 * bridge, Home trailing-button layout merger (N4 + N5 `…` UIMenu slot), and
 * 120 Hz `edgeBack` gesture bridge for `/flashcards` and `/book/:id`.
 *
 * Completely inert outside iOS (`isNativeChromeActive() === false`).
 */

import { useSyncExternalStore } from "react";
import {
  addNativeChromeListener,
  invokeNativeChrome,
  isNativeChromeActive,
  sendDrawerGestureMessage,
  type DrawerGestureMessage,
  type NativeChromeEventMap,
  type NavItemPayload,
  type SyncNavBarPayload,
} from "./core.ts";

export interface NativeNavBarConfig {
  visible: boolean;
  /** When omitted, inherits `LargeTitleBar`'s collapsed threshold state. */
  collapsed?: boolean;
  title: string;
  subtitle?: string;
  leading?: NavItemPayload[];
  trailing?: NavItemPayload[];
}

export interface LargeTitleNavState {
  active: boolean;
  collapsed: boolean;
  title: string;
}

export interface NavBarStoreSnapshot {
  largeTitle: LargeTitleNavState;
  homeDashboardItems: NavItemPayload[];
  homeExtraItems: NavItemPayload[];
  routeOverride: { ownerId: string; config: NativeNavBarConfig } | null;
}

type NavActionHandler = (event: NativeChromeEventMap["navAction"]) => void;
type NavBarTransport = (payload: SyncNavBarPayload) => Promise<void> | void;

const NAV_BUTTON_DIAMETER_PX = 44;
const NAV_BUTTON_GAP_PX = 8;
const NAV_TITLE_BREATHING_GAP_PX = 8;

const defaultState = (): NavBarStoreSnapshot => ({
  largeTitle: { active: false, collapsed: false, title: "" },
  homeDashboardItems: [],
  homeExtraItems: [],
  routeOverride: null,
});

let state: NavBarStoreSnapshot = defaultState();
let lastSentKey: string | null = null;
let customTransport: NavBarTransport | null = null;
const trailingWidthListeners = new Set<() => void>();
let cachedTrailingWidth = 0;

export type SyncButtonVisualState = "idle" | "syncing" | "ok" | "failed";

/** Maps the 4 backend sync states onto universal iOS 15+ SF Symbols. */
export function syncStateSfSymbol(state: SyncButtonVisualState): string {
  switch (state) {
    case "syncing":
      return "arrow.clockwise";
    case "ok":
      return "checkmark";
    case "failed":
      return "exclamationmark.circle";
    default:
      return "arrow.triangle.2.circlepath";
  }
}

/** Builds the native top-bar sync glass circle button descriptor. */
export function buildSyncNavItem(
  state: SyncButtonVisualState,
  accessibilityLabel: string,
): NavItemPayload {
  return {
    id: "sync",
    sfSymbol: syncStateSfSymbol(state),
    badgeDot: state === "failed",
    accessibilityLabel,
  };
}

/**
 * Merges Home's base trailing buttons (`sync`, `import`, `avatar`) with any
 * extra workspace buttons (e.g. N5 shelf `…` UIMenu), keeping `avatar` pinned
 * on the far right in Apple HIG order: `[sync, import, ...extra, avatar]`.
 */
export function mergeHomeTrailingItems(
  dashboardItems: readonly NavItemPayload[],
  extraItems: readonly NavItemPayload[],
): NavItemPayload[] {
  if (extraItems.length === 0) return [...dashboardItems];
  const avatarIndex = dashboardItems.findIndex((item) => item.id === "avatar");
  if (avatarIndex === -1) {
    return [...dashboardItems, ...extraItems];
  }
  return [
    ...dashboardItems.slice(0, avatarIndex),
    ...extraItems,
    ...dashboardItems.slice(avatarIndex),
  ];
}

/**
 * Computes horizontal clearance (px) occupied by the top-right native glass
 * circle buttons so Home's uncollapsed large title reserves matching `pr` and
 * never collides beneath the Dynamic Island.
 */
export function estimateTrailingButtonsWidth(buttonCount: number): number {
  if (buttonCount <= 0) return 0;
  return (
    buttonCount * NAV_BUTTON_DIAMETER_PX
    + (buttonCount - 1) * NAV_BUTTON_GAP_PX
    + NAV_TITLE_BREATHING_GAP_PX
  );
}

/** Pure reducer that turns layered store slots into one `SyncNavBarPayload`. */
export function composeNavBarPayload(snapshot: NavBarStoreSnapshot): SyncNavBarPayload {
  if (snapshot.routeOverride) {
    const { config } = snapshot.routeOverride;
    const payload: SyncNavBarPayload = {
      visible: config.visible,
      collapsed: config.collapsed ?? snapshot.largeTitle.collapsed,
      title: config.title || snapshot.largeTitle.title,
    };
    if (config.subtitle) payload.subtitle = config.subtitle;
    if (config.leading && config.leading.length > 0) payload.leading = config.leading;
    if (config.trailing && config.trailing.length > 0) payload.trailing = config.trailing;
    return payload;
  }

  const trailing = mergeHomeTrailingItems(snapshot.homeDashboardItems, snapshot.homeExtraItems);
  const visible = snapshot.largeTitle.active && (snapshot.largeTitle.collapsed || trailing.length > 0);
  const payload: SyncNavBarPayload = {
    visible,
    collapsed: snapshot.largeTitle.collapsed,
    title: snapshot.largeTitle.title,
  };
  if (trailing.length > 0) {
    payload.trailing = trailing;
  }
  return payload;
}

function normalizeNavPayload(payload: SyncNavBarPayload): SyncNavBarPayload {
  const out: SyncNavBarPayload = {
    visible: Boolean(payload.visible),
    collapsed: Boolean(payload.collapsed),
    title: payload.title ?? "",
  };
  if (payload.subtitle) out.subtitle = payload.subtitle;
  if (payload.leading && payload.leading.length > 0) out.leading = payload.leading;
  if (payload.trailing && payload.trailing.length > 0) out.trailing = payload.trailing;
  return out;
}

/** Sends `sync_nav_bar` only when the serialized payload actually changed. */
export async function syncNavBar(payload: SyncNavBarPayload): Promise<boolean> {
  if (!customTransport && !isNativeChromeActive()) return false;
  const normalized = normalizeNavPayload(payload);
  const key = JSON.stringify(normalized);
  if (key === lastSentKey) return false;
  lastSentKey = key;

  if (customTransport) {
    await customTransport(normalized);
    return true;
  }
  await invokeNativeChrome("sync_nav_bar", {
    visible: normalized.visible,
    collapsed: normalized.collapsed,
    title: normalized.title,
    subtitle: normalized.subtitle ?? null,
    leading: normalized.leading ?? null,
    trailing: normalized.trailing ?? null,
  }).catch(() => {});
  return true;
}

function flushStore(): void {
  const trailingCount = mergeHomeTrailingItems(
    state.homeDashboardItems,
    state.homeExtraItems,
  ).length;
  const nextWidth = estimateTrailingButtonsWidth(trailingCount);
  if (nextWidth !== cachedTrailingWidth) {
    cachedTrailingWidth = nextWidth;
    for (const listener of [...trailingWidthListeners]) {
      listener();
    }
  }
  void syncNavBar(composeNavBarPayload(state));
}

/** Updates the large-title collapse state produced by `LargeTitleBar`. */
export function setLargeTitleNavState(patch: Partial<LargeTitleNavState>): void {
  const next: LargeTitleNavState = {
    active: patch.active ?? state.largeTitle.active,
    collapsed: patch.collapsed ?? state.largeTitle.collapsed,
    title: patch.title ?? state.largeTitle.title,
  };
  if (
    next.active === state.largeTitle.active
    && next.collapsed === state.largeTitle.collapsed
    && next.title === state.largeTitle.title
  ) {
    return;
  }
  state = { ...state, largeTitle: next };
  flushStore();
}

/** Registers Home's fixed top-right glass buttons (`sync`, `import`, `avatar`). */
export function setHomeDashboardTrailingItems(items: NavItemPayload[]): void {
  state = { ...state, homeDashboardItems: items };
  flushStore();
}

/** Extension slot for N5 `Home.tsx` to attach the shelf `…` UIMenu button. */
export function setHomeExtraTrailingItems(items: NavItemPayload[]): void {
  state = { ...state, homeExtraItems: items };
  flushStore();
}

/**
 * Claims or releases the native top bar for a dedicated sub-route
 * (`/flashcards`, `/book/:id`). Releasing checks `ownerId` so an unmounting
 * route never clears a newly mounted route's override.
 */
export function setRouteNavBarOverride(
  ownerId: string,
  config: NativeNavBarConfig | null,
): void {
  if (config === null) {
    if (state.routeOverride?.ownerId !== ownerId) return;
    state = { ...state, routeOverride: null };
    flushStore();
    return;
  }
  state = { ...state, routeOverride: { ownerId, config } };
  flushStore();
}

export function getNativeHomeTrailingWidth(): number {
  return cachedTrailingWidth;
}

function subscribeTrailingWidth(listener: () => void): () => void {
  trailingWidthListeners.add(listener);
  return () => {
    trailingWidthListeners.delete(listener);
  };
}

/** Reactive width (px) reserved on the right of Home's uncollapsed title row. */
export function useNativeHomeTrailingWidth(): number {
  return useSyncExternalStore(
    subscribeTrailingWidth,
    getNativeHomeTrailingWidth,
    () => 0,
  );
}

// ── Shared `navAction` Native Event Multiplexer ──────────────────────────

const actionHandlers = new Set<NavActionHandler>();
let unlistenNativeNavAction: (() => void) | null = null;
let listenerRequested = false;

function ensureNavActionListener(): void {
  if (listenerRequested || !isNativeChromeActive()) return;
  listenerRequested = true;
  void addNativeChromeListener("navAction", (event) => {
    for (const handler of [...actionHandlers]) {
      handler(event);
    }
  }).then((stop) => {
    if (actionHandlers.size === 0) {
      listenerRequested = false;
      stop();
    } else {
      unlistenNativeNavAction = stop;
    }
  });
}

export function subscribeNativeNavAction(handler: NavActionHandler): () => void {
  actionHandlers.add(handler);
  ensureNavActionListener();
  return () => {
    actionHandlers.delete(handler);
    if (actionHandlers.size === 0) {
      unlistenNativeNavAction?.();
      unlistenNativeNavAction = null;
      listenerRequested = false;
    }
  };
}

// ── 120 Hz `edgeBack` Gesture Bridge (FlashcardReview / BookDetails) ─────

export interface EdgeBackGestureBridgeOptions {
  send?: (message: DrawerGestureMessage) => boolean;
  now?: () => number;
  prefersReducedMotion?: () => boolean;
}

export interface EdgeBackGestureBridge {
  onPointerDown(clientX: number, travelWidth: number, isTrusted: boolean): void;
  onPointerMove(clientX: number): void;
  onFrame(fraction: number, dragging: boolean): void;
  reset(): void;
}

const EDGE_BACK_SPRING_OMEGA = 28;
const EDGE_BACK_VELOCITY_WINDOW_MS = 100;

/**
 * Bridges `useEdgeSwipeBack`'s `onFrame` callback into N1's 120 Hz
 * `DrawerGestureBridge("edgeBack")` channel:
 * - Real touch (`isTrusted === true`): sends exactly 1 `lock` when the
 *   horizontal drag locks, 0 per-frame IPC while dragging (UIKit samples
 *   touch coordinates at 120 Hz natively), and 1 `settle` on release.
 * - Synthetic PointerEvent (`isTrusted === false`): emits `progress` fallback
 *   frames so automated tests without UITouch still drive the fade.
 */
export function createEdgeBackGestureBridge(
  options: EdgeBackGestureBridgeOptions = {},
): EdgeBackGestureBridge {
  const send = options.send ?? ((msg) => sendDrawerGestureMessage(msg));
  const now = options.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const reducedMotion = options.prefersReducedMotion ?? (() => (
    typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ));

  let lastClientX = 0;
  let travel = 390;
  let isTrustedGesture = true;
  let wasDragging = false;
  let lastFraction = 0;
  let fadedOut = false;
  let samples: Array<{ x: number; t: number }> = [];

  const pushSample = (x: number) => {
    const t = now();
    samples.push({ x, t });
    while (samples.length > 2 && samples[1].t < t - EDGE_BACK_VELOCITY_WINDOW_MS) {
      samples.shift();
    }
  };

  const velocityPerSec = (): number => {
    if (samples.length < 2) return 0;
    const last = samples[samples.length - 1];
    const cutoff = last.t - EDGE_BACK_VELOCITY_WINDOW_MS;
    let first = samples[samples.length - 2];
    for (let i = samples.length - 2; i >= 0; i -= 1) {
      if (samples[i].t < cutoff) break;
      first = samples[i];
    }
    const elapsedSec = (last.t - first.t) / 1000;
    if (elapsedSec <= 0 || travel <= 0) return 0;
    return ((last.x - first.x) / travel) / elapsedSec;
  };

  return {
    onPointerDown(clientX: number, travelWidth: number, isTrusted: boolean) {
      lastClientX = clientX;
      travel = Math.max(1, travelWidth || 390);
      isTrustedGesture = isTrusted;
      samples = [{ x: clientX, t: now() }];
    },

    onPointerMove(clientX: number) {
      lastClientX = clientX;
      pushSample(clientX);
    },

    onFrame(fraction: number, dragging: boolean) {
      if (dragging && !wasDragging) {
        wasDragging = true;
        fadedOut = true;
        lastFraction = fraction;
        send({
          channel: "edgeBack",
          t: "lock",
          base: fraction,
          originX: lastClientX,
          travel,
        });
        return;
      }

      if (dragging && wasDragging) {
        lastFraction = fraction;
        if (!isTrustedGesture) {
          send({ channel: "edgeBack", t: "progress", value: fraction });
        }
        return;
      }

      if (!dragging && wasDragging) {
        wasDragging = false;
        const target = fraction >= 0.5 ? 1 : 0;
        fadedOut = target > 0;
        send({
          channel: "edgeBack",
          t: "settle",
          from: lastFraction,
          to: target,
          velocity: velocityPerSec(),
          omega: EDGE_BACK_SPRING_OMEGA,
          reducedMotion: reducedMotion(),
        });
        lastFraction = target;
        return;
      }

      // Post-settle rewind to rest (e.g. `finishSettledBack` calling `onFrame(0, false)`).
      if (!dragging && !wasDragging && fraction === 0 && fadedOut) {
        fadedOut = false;
        lastFraction = 0;
        send({ channel: "edgeBack", t: "cancel", to: 0 });
      }
    },

    reset() {
      if (wasDragging || fadedOut || lastFraction > 0) {
        wasDragging = false;
        fadedOut = false;
        lastFraction = 0;
        send({ channel: "edgeBack", t: "cancel", to: 0 });
      }
      samples = [];
    },
  };
}

// ── Test Hooks ───────────────────────────────────────────────────────────

export function setNavBarTransportForTests(transport: NavBarTransport | null): void {
  customTransport = transport;
}

export function resetNativeNavBarStateForTests(): void {
  state = defaultState();
  lastSentKey = null;
  customTransport = null;
  cachedTrailingWidth = 0;
  actionHandlers.clear();
  unlistenNativeNavAction?.();
  unlistenNativeNavAction = null;
  listenerRequested = false;
}
