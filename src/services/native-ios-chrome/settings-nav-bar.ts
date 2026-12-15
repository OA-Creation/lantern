/**
 * Native iOS Settings navigation bar bridge (M2 N8):
 * - Pure payload derivation across the 4-level narrow settings stack
 *   (root / home list / pane / sub-page) with `fromDrawer` first-level handling.
 * - Deduplicated `sync_settings_nav_bar` control-channel sender.
 * - `settingsNavAction` event multiplexer (`back` / `closeToHome`).
 * - 120 Hz `DrawerGestureBridge("settingsSwipe")` driver (0 per-frame IPC for
 *   real touches; `progress` fallback for synthetic PointerEvents; single
 *   `settle` spring handoff aligned with `compositor-spring.ts`).
 *
 * Completely inert outside iOS (`isNativeChromeActive() === false`).
 */

import {
  addNativeChromeListener,
  invokeNativeChrome,
  isNativeChromeActive,
  sendDrawerGestureMessage,
  type DrawerGestureMessage,
  type NativeChromeEventMap,
  type SyncSettingsNavBarPayload,
} from "./core.ts";

export interface SettingsNavBarStateInput {
  readonly open: boolean;
  readonly isNarrow: boolean;
  readonly fromDrawer: boolean;
  readonly currentTitle: string;
  readonly previousTitle: string | null;
  /** Number of ancestor levels above the active screen (`0 = root`, `1 = list / 1-pane home`, `>= 2 = deep`). */
  readonly ancestorCount: number;
  readonly hasSubPage: boolean;
  /** True when a Web modal/alert overlays SettingsModal (e.g. UnsavedForms fallback dialog). */
  readonly obscuredByDialog?: boolean;
}

export const HIDDEN_SETTINGS_NAV_BAR_PAYLOAD: SyncSettingsNavBarPayload = {
  visible: false,
  currentTitle: "",
  previousTitle: null,
  showBack: false,
  showCloseToHome: false,
  previousShowCloseToHome: false,
  isFromDrawerFirstLevel: false,
};

/**
 * Derives the exact `SyncSettingsNavBarPayload` from the phone settings stack's
 * current state, keeping deep-level `×` visibility (`ancestorCount >= 2`) and
 * `fromDrawer` first-level whole-bar fade rules in lockstep with `SettingsModal`.
 */
export function deriveSettingsNavBarPayload(
  input: SettingsNavBarStateInput,
): SyncSettingsNavBarPayload {
  if (!input.open || !input.isNarrow || input.obscuredByDialog) {
    return { ...HIDDEN_SETTINGS_NAV_BAR_PAYLOAD };
  }

  const isFromDrawerFirstLevel =
    input.fromDrawer && input.ancestorCount === 1 && !input.hasSubPage;
  const showCloseToHome = input.ancestorCount >= 2;
  const previousShowCloseToHome = input.ancestorCount >= 3;
  const previousTitle = isFromDrawerFirstLevel ? null : (input.previousTitle ?? null);

  return {
    visible: true,
    currentTitle: input.currentTitle,
    previousTitle,
    showBack: true,
    showCloseToHome,
    previousShowCloseToHome,
    isFromDrawerFirstLevel,
  };
}

// ── Deduplicated `sync_settings_nav_bar` Transport ───────────────────────

type SettingsNavBarTransport = (payload: SyncSettingsNavBarPayload) => Promise<void> | void;
type SettingsNavActionHandler = (event: NativeChromeEventMap["settingsNavAction"]) => void;

let lastSentKey: string | null = null;
let customTransport: SettingsNavBarTransport | null = null;

function normalizePayload(payload: SyncSettingsNavBarPayload): SyncSettingsNavBarPayload {
  return {
    visible: Boolean(payload.visible),
    currentTitle: payload.currentTitle ?? "",
    previousTitle: payload.previousTitle ?? null,
    showBack: Boolean(payload.showBack),
    showCloseToHome: Boolean(payload.showCloseToHome),
    previousShowCloseToHome: Boolean(payload.previousShowCloseToHome),
    isFromDrawerFirstLevel: Boolean(payload.isFromDrawerFirstLevel),
  };
}

/** Sends `sync_settings_nav_bar` only when the serialized payload changed. */
export async function syncSettingsNavBar(
  payload: SyncSettingsNavBarPayload,
): Promise<boolean> {
  if (!customTransport && !isNativeChromeActive()) return false;
  const normalized = normalizePayload(payload);
  const key = JSON.stringify(normalized);
  if (key === lastSentKey) return false;
  lastSentKey = key;

  if (customTransport) {
    await customTransport(normalized);
    return true;
  }
  await invokeNativeChrome("sync_settings_nav_bar", {
    visible: normalized.visible,
    currentTitle: normalized.currentTitle,
    previousTitle: normalized.previousTitle,
    showBack: normalized.showBack,
    showCloseToHome: normalized.showCloseToHome,
    previousShowCloseToHome: normalized.previousShowCloseToHome,
    isFromDrawerFirstLevel: normalized.isFromDrawerFirstLevel,
  }).catch(() => {});
  return true;
}

// ── Shared `settingsNavAction` Native Event Multiplexer ──────────────────

const actionHandlers = new Set<SettingsNavActionHandler>();
let unlistenNativeAction: (() => void) | null = null;
let listenerRequested = false;

function ensureActionListener(): void {
  if (listenerRequested || !isNativeChromeActive()) return;
  listenerRequested = true;
  void addNativeChromeListener("settingsNavAction", (event) => {
    for (const handler of [...actionHandlers]) {
      handler(event);
    }
  }).then((stop) => {
    if (actionHandlers.size === 0) {
      listenerRequested = false;
      stop();
    } else {
      unlistenNativeAction = stop;
    }
  });
}

export function subscribeNativeSettingsNavAction(
  handler: SettingsNavActionHandler,
): () => void {
  actionHandlers.add(handler);
  ensureActionListener();
  return () => {
    actionHandlers.delete(handler);
    if (actionHandlers.size === 0) {
      unlistenNativeAction?.();
      unlistenNativeAction = null;
      listenerRequested = false;
    }
  };
}

// ── 120 Hz `settingsSwipe` Gesture Bridge ────────────────────────────────

export const SETTINGS_SWIPE_SPRING_OMEGA = 28;

export interface SettingsSwipeGestureBridgeOptions {
  send?: (message: DrawerGestureMessage) => boolean;
}

export interface SettingsSwipeGestureBridge {
  /** Arms `DrawerGestureBridge("settingsSwipe")` once when horizontal drag locks. */
  lock(base: number, originX: number, travel: number, isTrusted: boolean): void;
  /** Emits a `progress` frame ONLY for synthetic (non-trusted) pointers; 0 IPC for real touches. */
  progress(fraction: number): void;
  /** Submits a single Render-Server critically-damped spring matching `compositor-spring.ts`. */
  settle(from: number, to: number, velocity: number, reducedMotion: boolean): void;
  /** Immediately cancels any running spring and resets the native bar to `to` (default `0`). */
  cancel(to?: number): void;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

export function createSettingsSwipeGestureBridge(
  options: SettingsSwipeGestureBridgeOptions = {},
): SettingsSwipeGestureBridge {
  const send = options.send ?? ((msg) => sendDrawerGestureMessage(msg));
  let isTrustedGesture = true;
  let active = false;

  return {
    lock(base: number, originX: number, travel: number, isTrusted: boolean) {
      isTrustedGesture = isTrusted;
      active = true;
      send({
        channel: "settingsSwipe",
        t: "lock",
        base: clampUnit(base),
        originX: Number.isFinite(originX) ? originX : 0,
        travel: Math.max(1, Number.isFinite(travel) ? travel : 390),
      });
    },

    progress(fraction: number) {
      if (!active || isTrustedGesture) return;
      send({
        channel: "settingsSwipe",
        t: "progress",
        value: clampUnit(fraction),
      });
    },

    settle(from: number, to: number, velocity: number, reducedMotion: boolean) {
      active = false;
      send({
        channel: "settingsSwipe",
        t: "settle",
        from: clampUnit(from),
        to: clampUnit(to),
        velocity: Number.isFinite(velocity) ? velocity : 0,
        omega: SETTINGS_SWIPE_SPRING_OMEGA,
        reducedMotion: Boolean(reducedMotion),
      });
    },

    cancel(to = 0) {
      active = false;
      send({
        channel: "settingsSwipe",
        t: "cancel",
        to: clampUnit(to),
      });
    },
  };
}

// ── Test Hooks ───────────────────────────────────────────────────────────

export function setSettingsNavBarTransportForTests(
  transport: SettingsNavBarTransport | null,
): void {
  customTransport = transport;
}

export function resetNativeSettingsNavBarStateForTests(): void {
  lastSentKey = null;
  customTransport = null;
  actionHandlers.clear();
  unlistenNativeAction?.();
  unlistenNativeAction = null;
  listenerRequested = false;
}
