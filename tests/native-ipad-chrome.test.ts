import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  buildNativeIpadChromePayload,
  dispatchIpadChromeNavAction,
  dispatchIpadShelfMenuAction,
  getIpadShelfSortViewMenu,
  hideNativeIpadChrome,
  IPAD_ACCESSORY_ACTION_IDS,
  resetNativeIpadChromeStateForTests,
  setIpadShelfSortViewMenu,
  shouldHideNativeTabBarOnNavRailUnmount,
  subscribeIpadShelfSortViewMenu,
  syncNativeIpadChrome,
} from "../src/services/native-ios-chrome/ipad-chrome.ts";
import { buildNativeTabBarPayload } from "../src/services/native-ios-chrome/tab-bar.ts";
import {
  resolvePageHeaderTopInsetClass,
  resolveTopInsetClass,
} from "../src/utils/top-inset.ts";

const rootDir = path.join(import.meta.dirname, "..");
const readRepo = (rel: string) => readFileSync(path.join(rootDir, rel), "utf8");

test("top-inset resolves macOS, iOS/iPadOS (--native-ipad-topbar-clearance), and desktop/Android cleanly", () => {
  assert.equal(
    resolveTopInsetClass({ hasTitleBarInset: true, hasNativeChrome: false }),
    "pt-titlebar",
  );
  assert.equal(
    resolveTopInsetClass({ hasTitleBarInset: false, hasNativeChrome: false }),
    "pt-safe-top",
  );
  assert.equal(
    resolveTopInsetClass({ hasTitleBarInset: false, hasNativeChrome: true }),
    "pt-[max(var(--spacing-safe-top),var(--native-ipad-topbar-clearance,0px))]",
  );

  assert.equal(
    resolvePageHeaderTopInsetClass({ hasTitleBarInset: true, hasNativeChrome: false }),
    "pt-titlebar",
  );
  assert.equal(
    resolvePageHeaderTopInsetClass({ hasTitleBarInset: false, hasNativeChrome: false }),
    "pt-4",
  );
  assert.equal(
    resolvePageHeaderTopInsetClass({ hasTitleBarInset: false, hasNativeChrome: true }),
    "pt-[max(1rem,var(--spacing-safe-top),var(--native-ipad-topbar-clearance,0px))]",
  );

  // Reader's TOP_INSET_SLIM stays isolated from iPad top-bar clearance (zero-glass redline).
  const topInsetSrc = readRepo("src/utils/top-inset.ts");
  assert.match(
    topInsetSrc,
    /export const TOP_INSET_SLIM = platform\.hasTitleBarInset \? "pt-titlebar-slim" : "pt-safe-top";/,
  );
});

test("buildNativeIpadChromePayload trims initials and scopes shelf sort/view UIMenu to shelf workspace", () => {
  const sampleMenu = [
    {
      id: "sort-group",
      title: "排序",
      inline: true,
      children: [
        { id: "sort:recent", title: "最近阅读", checked: true },
        { id: "sort:manual", title: "手动排序", checked: false },
      ],
    },
  ];

  const onShelf = buildNativeIpadChromePayload({
    visible: true,
    syncState: "syncing",
    showSync: true,
    avatarInitials: "  MC  ",
    sortViewMenu: sampleMenu,
    showImport: true,
    isShelfWorkspace: true,
  });

  assert.deepEqual(onShelf, {
    visible: true,
    syncState: "syncing",
    showSync: true,
    avatarInitials: "MC",
    sortViewMenu: sampleMenu,
    showImport: true,
  });

  // Non-shelf workspaces (vocab / notes / qa / stats) omit the shelf-only `…` menu.
  const onVocab = buildNativeIpadChromePayload({
    visible: true,
    syncState: "ok",
    showSync: false,
    avatarInitials: "   ",
    sortViewMenu: sampleMenu,
    showImport: true,
    isShelfWorkspace: false,
  });

  assert.equal(onVocab.avatarInitials, "·");
  assert.equal(onVocab.sortViewMenu, undefined);
  assert.equal(onVocab.showSync, false);
  assert.equal(onVocab.showImport, true);
});

test("syncNativeIpadChrome is inert outside iOS, deduplicates payloads, and hideNativeIpadChrome clears visibility", async () => {
  resetNativeIpadChromeStateForTests();
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const fakeInvoke = async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
  };

  const payload = buildNativeIpadChromePayload({
    visible: true,
    syncState: "idle",
    showSync: true,
    avatarInitials: "读",
    showImport: true,
  });

  // Inert when native chrome is inactive (macOS / Windows / Linux / Android).
  assert.equal(await syncNativeIpadChrome(payload, fakeInvoke, () => false), false);
  assert.equal(await hideNativeIpadChrome(fakeInvoke, () => false), false);
  assert.equal(calls.length, 0);

  // Active iOS Tauri WebView sends once and deduplicates identical updates.
  assert.equal(await syncNativeIpadChrome(payload, fakeInvoke, () => true), true);
  assert.equal(await syncNativeIpadChrome(payload, fakeInvoke, () => true), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "sync_ipad_chrome");
  assert.deepEqual(calls[0].args, {
    visible: true,
    syncState: "idle",
    showSync: true,
    avatarInitials: "读",
    sortViewMenu: null,
    showImport: true,
  });

  // Changing syncState sends a fresh update.
  assert.equal(
    await syncNativeIpadChrome({ ...payload, syncState: "failed" }, fakeInvoke, () => true),
    true,
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args?.syncState, "failed");

  // Hiding clears visibility and deduplicates repeated hide calls.
  assert.equal(await hideNativeIpadChrome(fakeInvoke, () => true), true);
  assert.equal(await hideNativeIpadChrome(fakeInvoke, () => true), false);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].args?.visible, false);
  assert.equal(calls[2].args?.showSync, false);
  assert.equal(calls[2].args?.showImport, false);
});

test("iPad shelf sort/view menu store notifies subscribers and dispatches menu actions", () => {
  resetNativeIpadChromeStateForTests();
  let notifications = 0;
  const unsub = subscribeIpadShelfSortViewMenu(() => {
    notifications += 1;
  });

  const menu = [{ id: "sort:manual", title: "手动排序" }];
  const picked: string[] = [];

  setIpadShelfSortViewMenu(menu, (id) => picked.push(id));
  assert.equal(notifications, 1);
  assert.deepEqual(getIpadShelfSortViewMenu(), menu);

  // Identical menu payload does not re-notify subscribers.
  setIpadShelfSortViewMenu([{ id: "sort:manual", title: "手动排序" }], (id) => picked.push(id));
  assert.equal(notifications, 1);

  assert.equal(dispatchIpadShelfMenuAction("sort:manual"), true);
  assert.deepEqual(picked, ["sort:manual"]);

  setIpadShelfSortViewMenu(null);
  assert.equal(notifications, 2);
  assert.equal(getIpadShelfSortViewMenu(), undefined);
  assert.equal(dispatchIpadShelfMenuAction("sort:manual"), false);
  unsub();
});

test("dispatchIpadChromeNavAction routes sync / import / avatar / shelfMore and ignores sub-route actions", () => {
  resetNativeIpadChromeStateForTests();
  const events: string[] = [];
  const handlers = {
    onOpenSync: () => events.push("sync"),
    onImport: () => events.push("import"),
    onOpenSettings: () => events.push("settings"),
  };

  setIpadShelfSortViewMenu([{ id: "view:list", title: "列表" }], (id) => events.push(`menu:${id}`));

  assert.equal(dispatchIpadChromeNavAction({ actionId: IPAD_ACCESSORY_ACTION_IDS.sync }, handlers), true);
  assert.equal(dispatchIpadChromeNavAction({ actionId: IPAD_ACCESSORY_ACTION_IDS.import }, handlers), true);
  assert.equal(dispatchIpadChromeNavAction({ actionId: IPAD_ACCESSORY_ACTION_IDS.avatar }, handlers), true);
  assert.equal(
    dispatchIpadChromeNavAction(
      { actionId: IPAD_ACCESSORY_ACTION_IDS.shelfMore, menuItemId: "view:list" },
      handlers,
    ),
    true,
  );

  // Sub-route actions (BookDetails / FlashcardReview) are untouched.
  assert.equal(dispatchIpadChromeNavAction({ actionId: "back" }, handlers), false);
  assert.equal(dispatchIpadChromeNavAction({ actionId: "more", menuItemId: "delete" }, handlers), false);

  assert.deepEqual(events, ["sync", "import", "settings", "menu:view:list"]);
});

test("shouldHideNativeTabBarOnNavRailUnmount avoids flicker during Split View .regular -> .compact handoff", () => {
  const makeFakeRoot = (clearance: string) =>
    ({
      style: {
        getPropertyValue: (name: string) => (name === "--tabbar-clearance" ? clearance : ""),
      },
    }) as unknown as HTMLElement;

  // Compact <TabBar> claimed --tabbar-clearance in the same commit -> keep native tab bar alive.
  assert.equal(
    shouldHideNativeTabBarOnNavRailUnmount(makeFakeRoot("var(--native-tabbar-clearance, 86px)")),
    false,
  );

  // Navigating away from Home (/reader/*, /book/:id, /flashcards) -> no --tabbar-clearance -> hide.
  assert.equal(shouldHideNativeTabBarOnNavRailUnmount(makeFakeRoot("")), true);
  assert.equal(shouldHideNativeTabBarOnNavRailUnmount(makeFakeRoot("   ")), true);
});

test("iPad regular width tab bar payload carries all 5 workspaces without scroll-minimize", () => {
  const payload = buildNativeTabBarPayload({
    visible: true,
    activeFilter: "stats",
    dueForReviewCount: 3,
    translate: (key) => key,
    compact: false,
    minimizeOnScroll: false,
  });

  assert.equal(payload.visible, true);
  assert.equal(payload.activeId, "stats");
  assert.equal(payload.minimizeOnScroll, false);
  assert.deepEqual(
    payload.items.map((item) => item.id),
    ["all", "vocab", "notes", "qa", "stats"],
  );
  assert.equal(payload.items.find((item) => item.id === "vocab")?.badgeDot, true);
  assert.equal(payload.items.find((item) => item.id === "stats")?.badgeDot, false);
});

test("NavRail, PageHeader, and NativeIPadChromeModule enforce N9 structural contracts", () => {
  const navRail = readRepo("src/components/NavRail.tsx");
  assert.match(navRail, /if \(isNativeChromeActive\(\)\)/);
  assert.match(navRail, /<NativeIPadChromeSync/);
  assert.match(navRail, /compact:\s*false/);
  assert.match(navRail, /minimizeOnScroll:\s*false/);
  assert.match(navRail, /syncNativeIpadChrome\(/);
  assert.match(navRail, /shouldHideNativeTabBarOnNavRailUnmount\(/);
  // Non-iOS desktop & Android rail stays intact.
  assert.match(navRail, /w-\[76px\]/);
  assert.match(navRail, /<SyncStatusRailButton \/>/);

  const pageHeader = readRepo("src/components/PageHeader.tsx");
  assert.match(pageHeader, /PAGE_HEADER_TOP_INSET/);

  const swiftModule = readRepo(
    "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeIPadChromeModule.swift",
  );
  assert.match(swiftModule, /@objc\(NativeIPadChromeModule\)/);
  assert.match(swiftModule, /@objc public func syncIpadChrome\(_ invoke: Invoke\)/);
  assert.match(swiftModule, /tabBarController\.mode != \.tabBar/);
  assert.match(swiftModule, /GlassSurface\.makeContainerView/);
  assert.match(swiftModule, /UIScrollEdgeElementContainerInteraction/);
  assert.match(swiftModule, /coordinator\.ipadAccessorySnapshotProvider/);
  assert.match(swiftModule, /if mode == "reader"/);
  assert.match(swiftModule, /func sizeClassDidChange\(_ sizeClass: String\)/);
  assert.match(swiftModule, /"channel": "drawer"/);

  // N7's NativeSearchResultsModule automatically selects UISearchTab once all 5
  // workspace tabs + UISearchTab are installed on iPad regular width, keeping
  // Modal Sheet strictly for iOS 15-17 and non-home routes.
  const searchModule = readRepo(
    "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeSearchResultsModule.swift",
  );
  assert.match(searchModule, /tabs\.contains\(where: \{ \$0 is UISearchTab \}\)/);
});
