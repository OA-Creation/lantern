/**
 * Native iOS Liquid Glass `UITabBar` + `UISearchTab` bridge (M2 N2).
 *
 * Syncs Lantern's workspaces, the vocab due-review dot, and `UISearchTab` copy
 * to `NativeTabBarModule.swift` with payload deduplication, and forwards native
 * `tabSelect` / `searchStateChange` events back to React.
 *
 * On iPhone / iPad compact width, UIKit's `UITabBarController` caps visible
 * bottom slots at 5 including `UISearchTab`. To avoid UIKit's automatic `More`
 * overflow, compact native `UITabBar` displays 4 workspaces + `UISearchTab`,
 * relocating `COMPACT_NATIVE_TAB_BAR_OMITTED_WORKSPACE` into `PhoneDrawer`.
 * iPad regular width still shows all 5 + `UISearchTab`, and Android / desktop
 * Web `<TabBar>` / `<NavRail>` stay unchanged.
 */

import { isShelfFilter } from "../../components/library-actions.ts";
import { memoRowBadgeCount } from "../../components/sidebar-badges.ts";
import {
  addNativeChromeListener,
  invokeNativeChrome,
  isNativeChromeActive,
  type SyncTabBarPayload,
  type TabBarItemPayload,
} from "./core.ts";

export interface NativeTabWorkspaceDescriptor {
  readonly filter: string;
  readonly labelKey: string;
  readonly owns: (filter: string) => boolean;
}

/**
 * Single configurable constant choosing which workspace moves out of the
 * compact iPhone native `UITabBar` into `PhoneDrawer` (leaving 4 workspace tabs
 * + 1 `UISearchTab` = 5 slots, zero `More`). Change this value alone to swap
 * which workspace relocates.
 */
export const COMPACT_NATIVE_TAB_BAR_OMITTED_WORKSPACE = "stats" as const;

/** SF Symbols for Lantern's 5 workspaces (all available since iOS 14.0+). */
export const WORKSPACE_SF_SYMBOLS: Readonly<Record<string, string>> = Object.freeze({
  all: "house",
  vocab: "graduationcap",
  notes: "note.text",
  qa: "questionmark.bubble",
  stats: "chart.bar",
});

/** Default 5-workspace descriptor mirroring `src/components/workspaces.ts`. */
export const DEFAULT_NATIVE_WORKSPACES: readonly NativeTabWorkspaceDescriptor[] = Object.freeze([
  { filter: "all", labelKey: "nav.library", owns: isShelfFilter },
  { filter: "vocab", labelKey: "nav.learn", owns: (f: string) => f === "vocab" },
  { filter: "notes", labelKey: "sidebar.notes", owns: (f: string) => f === "notes" },
  { filter: "qa", labelKey: "sidebar.qa", owns: (f: string) => f === "qa" },
  { filter: "stats", labelKey: "nav.stats", owns: (f: string) => f === "stats" },
]);

/** Returns the 4 workspaces displayed in iPhone compact native `UITabBar`. */
export function compactNativeTabBarWorkspaces<T extends { readonly filter: string }>(
  workspaces: readonly T[],
  omittedFilter: string = COMPACT_NATIVE_TAB_BAR_OMITTED_WORKSPACE,
): T[] {
  return workspaces.filter((workspace) => workspace.filter !== omittedFilter);
}

/** Returns the workspace relocated from compact native `UITabBar` into `PhoneDrawer`. */
export function drawerRelocatedWorkspace<T extends { readonly filter: string }>(
  workspaces: readonly T[],
  omittedFilter: string = COMPACT_NATIVE_TAB_BAR_OMITTED_WORKSPACE,
): T | null {
  return workspaces.find((workspace) => workspace.filter === omittedFilter) ?? null;
}

export interface BuildNativeTabBarOptions {
  visible: boolean;
  activeFilter: string;
  dueForReviewCount: number;
  translate: (key: string) => string;
  workspaces?: readonly NativeTabWorkspaceDescriptor[];
  /**
   * True for iPhone / compact narrow `TabBar` (omits
   * `COMPACT_NATIVE_TAB_BAR_OMITTED_WORKSPACE` so 4 tabs + `UISearchTab` = 5
   * slots with no `More`); false for iPad regular width (all 5 + `UISearchTab`).
   */
  compact?: boolean;
  omittedCompactWorkspace?: string;
  minimizeOnScroll?: boolean;
}

/**
 * Resolves any shelf/workspace filter (including collection or status filters
 * like `"reading"` or `"collection:123"`) to its owning top-level workspace tab ID.
 */
export function resolveActiveWorkspaceTabId(
  activeFilter: string,
  workspaces: readonly NativeTabWorkspaceDescriptor[] = DEFAULT_NATIVE_WORKSPACES,
): string {
  return workspaces.find((workspace) => workspace.owns(activeFilter))?.filter ?? workspaces[0]?.filter ?? "all";
}

/**
 * Builds the `sync_tab_bar` wire payload for native `UITabBar` + `UISearchTab`.
 * Uses the `memoRowBadgeCount("vocab", dueForReviewCount)` allowlist so only
 * the Vocabulary tab ever carries a due-review indicator.
 */
export function buildNativeTabBarPayload(options: BuildNativeTabBarOptions): SyncTabBarPayload {
  const allWorkspaces = options.workspaces ?? DEFAULT_NATIVE_WORKSPACES;
  const visibleWorkspaces =
    options.compact === false
      ? allWorkspaces
      : compactNativeTabBarWorkspaces(
          allWorkspaces,
          options.omittedCompactWorkspace ?? COMPACT_NATIVE_TAB_BAR_OMITTED_WORKSPACE,
        );
  const vocabBadge = memoRowBadgeCount("vocab", options.dueForReviewCount);
  const items: TabBarItemPayload[] = visibleWorkspaces.map(({ filter, labelKey }) => ({
    id: filter,
    title: options.translate(labelKey),
    sfSymbol: WORKSPACE_SF_SYMBOLS[filter] ?? "circle",
    badgeDot: filter === "vocab" && vocabBadge !== null,
  }));

  return {
    visible: options.visible,
    activeId: resolveActiveWorkspaceTabId(options.activeFilter, allWorkspaces),
    items,
    searchTitle: options.translate("nav.search"),
    searchPlaceholder: options.translate("palette.placeholder"),
    minimizeOnScroll: options.minimizeOnScroll ?? true,
  };
}

// ── Active workspace filter bridge (TabBar -> PhoneDrawer relocated entry) ──

let activeWorkspaceFilter = "all";
const activeWorkspaceListeners = new Set<() => void>();

export function publishActiveWorkspaceFilter(filter: string): void {
  if (activeWorkspaceFilter === filter) return;
  activeWorkspaceFilter = filter;
  for (const listener of [...activeWorkspaceListeners]) {
    listener();
  }
}

export function getActiveWorkspaceFilter(): string {
  return activeWorkspaceFilter;
}

export function subscribeActiveWorkspaceFilter(listener: () => void): () => void {
  activeWorkspaceListeners.add(listener);
  return () => {
    activeWorkspaceListeners.delete(listener);
  };
}

// ── Deduplicated Control Commands & Event Listeners ──────────────────────

let lastTabBarKey = "";
let lastTabBarPayload: SyncTabBarPayload | null = null;

function serializeTabBarPayload(payload: SyncTabBarPayload): string {
  return JSON.stringify(payload);
}

/** Pushes tab bar state to Swift when changed; no-ops outside iOS Tauri WebView. */
export async function syncNativeTabBar(
  payload: SyncTabBarPayload,
  invokeFn: (command: string, args?: Record<string, unknown>) => Promise<unknown> = invokeNativeChrome,
  activeCheck: () => boolean = isNativeChromeActive,
): Promise<boolean> {
  if (!activeCheck()) return false;
  const key = serializeTabBarPayload(payload);
  if (key === lastTabBarKey) return false;
  lastTabBarKey = key;
  lastTabBarPayload = payload;
  await invokeFn("sync_tab_bar", {
    visible: payload.visible,
    activeId: payload.activeId,
    items: payload.items,
    searchTitle: payload.searchTitle ?? null,
    searchPlaceholder: payload.searchPlaceholder ?? null,
    minimizeOnScroll: payload.minimizeOnScroll ?? true,
  }).catch(() => {});
  return true;
}

/** Hides the native `UITabBar` when `<TabBar>` unmounts (e.g. leaving Home). */
export async function hideNativeTabBar(
  invokeFn: (command: string, args?: Record<string, unknown>) => Promise<unknown> = invokeNativeChrome,
  activeCheck: () => boolean = isNativeChromeActive,
): Promise<boolean> {
  if (!activeCheck()) return false;
  const base = lastTabBarPayload;
  const payload: SyncTabBarPayload = {
    visible: false,
    activeId: base?.activeId ?? DEFAULT_NATIVE_WORKSPACES[0].filter,
    items: base?.items ?? [],
    searchTitle: base?.searchTitle,
    searchPlaceholder: base?.searchPlaceholder,
    minimizeOnScroll: base?.minimizeOnScroll ?? true,
  };
  return syncNativeTabBar(payload, invokeFn, activeCheck);
}

/** Subscribes to native `UITab` tap selections (`tabSelect` event from Swift). */
export async function subscribeNativeTabSelect(
  handler: (tabId: string) => void,
): Promise<() => void> {
  return addNativeChromeListener("tabSelect", ({ id }) => {
    if (typeof id === "string" && id.length > 0) {
      handler(id);
    }
  });
}

/** Subscribes to native `UISearchTab` activation and query updates. */
export async function subscribeNativeSearchState(
  handler: (state: { active: boolean; query: string }) => void,
): Promise<() => void> {
  return addNativeChromeListener("searchStateChange", (payload) => {
    handler({
      active: Boolean(payload?.active),
      query: typeof payload?.query === "string" ? payload.query : "",
    });
  });
}

/** Resets cached deduplication & active-filter state (unit tests only). */
export function resetNativeTabBarStateForTests(): void {
  lastTabBarKey = "";
  lastTabBarPayload = null;
  activeWorkspaceFilter = "all";
  activeWorkspaceListeners.clear();
}
