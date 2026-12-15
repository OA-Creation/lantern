/**
 * Native iPadOS 26 regular-width top floating chrome bridge (M2 N9).
 *
 * Coordinates the right-side `UIGlassContainerEffect` accessory capsule
 * (`sync`, `+` import, optional shelf `…` UIMenu, and avatar -> Settings) with
 * `NativeIPadChromeModule.swift`, while `NavRail.tsx` runs headlessly in iOS
 * regular width and feeds all 5 workspaces + `UISearchTab` into
 * `NativeTabBarModule.swift`.
 *
 * Completely inert outside iOS (`isNativeChromeActive() === false`).
 */

import {
  invokeNativeChrome,
  isNativeChromeActive,
  type MenuNodePayload,
  type NativeChromeEventMap,
  type SyncIpadChromePayload,
} from "./core.ts";

export type IpadSyncVisualState = SyncIpadChromePayload["syncState"];

export const IPAD_ACCESSORY_ACTION_IDS = Object.freeze({
  sync: "sync",
  import: "import",
  shelfMore: "shelfMore",
  avatar: "avatar",
} as const);

export interface BuildNativeIpadChromeOptions {
  visible: boolean;
  syncState: IpadSyncVisualState;
  showSync: boolean;
  avatarInitials: string;
  sortViewMenu?: MenuNodePayload[];
  showImport: boolean;
  /** When false (non-shelf workspaces), omits the shelf-only `…` sort/view menu. */
  isShelfWorkspace?: boolean;
}

/**
 * Builds the frozen N1 `SyncIpadChromePayload` for `NativeIPadChromeModule.swift`.
 */
export function buildNativeIpadChromePayload(
  options: BuildNativeIpadChromeOptions,
): SyncIpadChromePayload {
  const trimmedInitials = options.avatarInitials.trim() || "·";
  const includeSortViewMenu =
    options.isShelfWorkspace !== false
    && Array.isArray(options.sortViewMenu)
    && options.sortViewMenu.length > 0;

  const payload: SyncIpadChromePayload = {
    visible: Boolean(options.visible),
    syncState: options.syncState,
    showSync: Boolean(options.showSync),
    avatarInitials: trimmedInitials,
    showImport: Boolean(options.showImport),
  };

  if (includeSortViewMenu && options.sortViewMenu) {
    payload.sortViewMenu = options.sortViewMenu;
  }

  return payload;
}

// ── Optional Shelf `…` UIMenu Extension Slot ─────────────────────────────
// Lets `Home.tsx` (or any shelf coordinator) supply iPad regular-width shelf
// sort/view menu items and handle callbacks without coupling `NavRail`'s props.

let shelfSortViewMenu: MenuNodePayload[] | undefined;
let shelfSortViewMenuHandler: ((menuItemId: string) => void) | null = null;
const shelfMenuListeners = new Set<() => void>();

export function setIpadShelfSortViewMenu(
  menu: MenuNodePayload[] | null,
  onSelect?: ((menuItemId: string) => void) | null,
): void {
  const nextMenu = menu && menu.length > 0 ? menu : undefined;
  const nextHandler = nextMenu && onSelect ? onSelect : null;
  const prevKey = JSON.stringify(shelfSortViewMenu ?? null);
  const nextKey = JSON.stringify(nextMenu ?? null);

  shelfSortViewMenuHandler = nextHandler;
  if (prevKey === nextKey) return;
  shelfSortViewMenu = nextMenu;
  for (const listener of [...shelfMenuListeners]) {
    listener();
  }
}

export function getIpadShelfSortViewMenu(): MenuNodePayload[] | undefined {
  return shelfSortViewMenu;
}

export function subscribeIpadShelfSortViewMenu(listener: () => void): () => void {
  shelfMenuListeners.add(listener);
  return () => {
    shelfMenuListeners.delete(listener);
  };
}

export function dispatchIpadShelfMenuAction(menuItemId: string): boolean {
  if (!shelfSortViewMenuHandler || !menuItemId) return false;
  shelfSortViewMenuHandler(menuItemId);
  return true;
}

// ── Native `navAction` Dispatcher for iPad Accessory Controls ────────────

export interface IpadChromeNavActionHandlers {
  onOpenSync: () => void;
  onImport: () => void;
  onOpenSettings: () => void;
  onShelfMenuSelect?: (menuItemId: string) => void;
}

/**
 * Routes `navAction` events emitted by `NativeIPadChromeModule.swift`.
 * Returns true when the event matched an iPad accessory control, false for
 * unrelated route actions (e.g. `BookDetails` / `FlashcardReview` `back`).
 */
export function dispatchIpadChromeNavAction(
  event: NativeChromeEventMap["navAction"],
  handlers: IpadChromeNavActionHandlers,
): boolean {
  switch (event.actionId) {
    case IPAD_ACCESSORY_ACTION_IDS.sync:
      handlers.onOpenSync();
      return true;
    case IPAD_ACCESSORY_ACTION_IDS.import:
      handlers.onImport();
      return true;
    case IPAD_ACCESSORY_ACTION_IDS.avatar:
      handlers.onOpenSettings();
      return true;
    case IPAD_ACCESSORY_ACTION_IDS.shelfMore:
      if (typeof event.menuItemId === "string" && event.menuItemId.length > 0) {
        if (handlers.onShelfMenuSelect) {
          handlers.onShelfMenuSelect(event.menuItemId);
          return true;
        }
        return dispatchIpadShelfMenuAction(event.menuItemId);
      }
      return false;
    default:
      return false;
  }
}

// ── Split View / Stage Manager Flicker-Free Handoff Guard ────────────────

/**
 * Returns false when compact `<TabBar>` has already claimed `--tabbar-clearance`
 * in the same React commit (iPad Split View `.regular -> .compact`), preventing
 * `NavRail`'s unmount cleanup from briefly flashing `sync_tab_bar(visible: false)`.
 * Returns true when leaving `/` (e.g. navigating to `/reader/*`, `/book/:id`,
 * `/flashcards`) so the native tab bar hides cleanly.
 */
export function shouldHideNativeTabBarOnNavRailUnmount(
  rootElement?: HTMLElement | null,
): boolean {
  const root = rootElement ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (!root) return true;
  return root.style.getPropertyValue("--tabbar-clearance").trim().length === 0;
}

// ── Deduplicated Control-Channel Commands ────────────────────────────────

type IpadChromeInvokeFn = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

let lastIpadChromeKey = "";
let lastIpadChromePayload: SyncIpadChromePayload | null = null;

/** Pushes iPad regular-width accessory chrome state to Swift when changed. */
export async function syncNativeIpadChrome(
  payload: SyncIpadChromePayload,
  invokeFn: IpadChromeInvokeFn = invokeNativeChrome,
  activeCheck: () => boolean = isNativeChromeActive,
): Promise<boolean> {
  if (!activeCheck()) return false;
  const key = JSON.stringify(payload);
  if (key === lastIpadChromeKey) return false;
  lastIpadChromeKey = key;
  lastIpadChromePayload = payload;
  await invokeFn("sync_ipad_chrome", {
    visible: payload.visible,
    syncState: payload.syncState,
    showSync: payload.showSync,
    avatarInitials: payload.avatarInitials,
    sortViewMenu: payload.sortViewMenu ?? null,
    showImport: payload.showImport,
  }).catch(() => {});
  return true;
}

/** Hides the native iPad right-side accessory capsule (compact switch or leaving Home). */
export async function hideNativeIpadChrome(
  invokeFn: IpadChromeInvokeFn = invokeNativeChrome,
  activeCheck: () => boolean = isNativeChromeActive,
): Promise<boolean> {
  if (!activeCheck()) return false;
  const prev = lastIpadChromePayload;
  return syncNativeIpadChrome(
    {
      visible: false,
      syncState: prev?.syncState ?? "idle",
      showSync: false,
      avatarInitials: prev?.avatarInitials ?? "·",
      showImport: false,
    },
    invokeFn,
    activeCheck,
  );
}

/** Resets cached deduplication & extension-slot state (unit tests only). */
export function resetNativeIpadChromeStateForTests(): void {
  lastIpadChromeKey = "";
  lastIpadChromePayload = null;
  shelfSortViewMenu = undefined;
  shelfSortViewMenuHandler = null;
  shelfMenuListeners.clear();
}
