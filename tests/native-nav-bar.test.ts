import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, beforeEach } from "node:test";

import type { DrawerGestureMessage, SyncNavBarPayload } from "../src/services/native-ios-chrome/core.ts";
import {
  buildSyncNavItem,
  composeNavBarPayload,
  createEdgeBackGestureBridge,
  estimateTrailingButtonsWidth,
  getNativeHomeTrailingWidth,
  mergeHomeTrailingItems,
  resetNativeNavBarStateForTests,
  setHomeDashboardTrailingItems,
  setHomeExtraTrailingItems,
  setLargeTitleNavState,
  setNavBarTransportForTests,
  setRouteNavBarOverride,
  syncStateSfSymbol,
} from "../src/services/native-ios-chrome/nav-bar.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("native-nav-bar sync 4-state SF Symbol mapping", () => {
  it("maps idle, syncing, ok, and failed onto 4 distinct SF Symbols with failure badgeDot", () => {
    const idle = buildSyncNavItem("idle", "同步 · 空闲");
    const syncing = buildSyncNavItem("syncing", "同步 · 正在同步");
    const ok = buildSyncNavItem("ok", "同步 · 已同步");
    const failed = buildSyncNavItem("failed", "同步 · 同步失败");

    assert.equal(syncStateSfSymbol("idle"), "arrow.triangle.2.circlepath");
    assert.equal(syncStateSfSymbol("syncing"), "arrow.clockwise");
    assert.equal(syncStateSfSymbol("ok"), "checkmark");
    assert.equal(syncStateSfSymbol("failed"), "exclamationmark.circle");

    const symbols = new Set([idle.sfSymbol, syncing.sfSymbol, ok.sfSymbol, failed.sfSymbol]);
    assert.equal(symbols.size, 4, "all 4 sync states must map to distinct SF Symbols");

    assert.equal(idle.badgeDot, false);
    assert.equal(syncing.badgeDot, false);
    assert.equal(ok.badgeDot, false);
    assert.equal(failed.badgeDot, true);
    assert.equal(failed.id, "sync");
    assert.equal(failed.accessibilityLabel, "同步 · 同步失败");
  });
});

describe("native-nav-bar collapse deduplication & workspace title reset", () => {
  let sent: SyncNavBarPayload[];

  beforeEach(() => {
    resetNativeNavBarStateForTests();
    sent = [];
    setNavBarTransportForTests((payload) => {
      sent.push(payload);
    });
  });

  it("emits exactly 1 IPC on scroll-past-threshold and 1 IPC on return-to-top", () => {
    const trailing = [
      { id: "import", sfSymbol: "plus", accessibilityLabel: "导入" },
      { id: "avatar", title: "M", accessibilityLabel: "设置" },
    ];
    setHomeDashboardTrailingItems(trailing);
    setLargeTitleNavState({ active: true, collapsed: false, title: "下午好，Maple" });
    sent.length = 0;

    // Repeated non-threshold ticks while scrolling inside the header: 0 IPCs.
    setLargeTitleNavState({ active: true, collapsed: false, title: "下午好，Maple" });
    setLargeTitleNavState({ active: true, collapsed: false, title: "下午好，Maple" });
    assert.equal(sent.length, 0);

    // Crossing the collapse threshold emits exactly 1 IPC.
    setLargeTitleNavState({ active: true, collapsed: true, title: "下午好，Maple" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].visible, true);
    assert.equal(sent[0].collapsed, true);
    assert.equal(sent[0].title, "下午好，Maple");
    assert.equal(sent[0].trailing?.length, 2);

    // Further scrolling while collapsed emits 0 extra IPCs.
    setLargeTitleNavState({ active: true, collapsed: true, title: "下午好，Maple" });
    setLargeTitleNavState({ active: true, collapsed: true, title: "下午好，Maple" });
    assert.equal(sent.length, 1);

    // Scrolling back to top emits exactly 1 IPC.
    setLargeTitleNavState({ active: true, collapsed: false, title: "下午好，Maple" });
    assert.equal(sent.length, 2);
    assert.equal(sent[1].visible, true);
    assert.equal(sent[1].collapsed, false);
  });

  it("resets collapsed title and clears shelf trailing buttons when switching Home workspaces", () => {
    // Shelf scrolled past its large title with sync + import + avatar.
    setHomeDashboardTrailingItems([
      buildSyncNavItem("ok", "同步 · 已同步"),
      { id: "import", sfSymbol: "plus", accessibilityLabel: "导入" },
      { id: "avatar", title: "M", accessibilityLabel: "设置" },
    ]);
    setLargeTitleNavState({ active: true, collapsed: true, title: "下午好，Maple" });
    sent.length = 0;

    // Switching to Vocab: HomeDashboard enters <Activity mode="hidden"> (clears
    // trailing items) and LargeTitleBar attaches to the Vocab heading.
    setHomeDashboardTrailingItems([]);
    setLargeTitleNavState({ active: true, collapsed: false, title: "生词本" });

    const latest = sent[sent.length - 1];
    assert.equal(latest.visible, false, "uncollapsed non-shelf workspace hides native bar");
    assert.equal(latest.collapsed, false);
    assert.equal(latest.title, "生词本");
    assert.equal(latest.trailing, undefined);

    // Scrolling past Vocab's large title shows compact title without shelf buttons.
    sent.length = 0;
    setLargeTitleNavState({ active: true, collapsed: true, title: "生词本" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].visible, true);
    assert.equal(sent[0].collapsed, true);
    assert.equal(sent[0].title, "生词本");
    assert.equal(sent[0].trailing, undefined);
  });

  it("merges N5 extra trailing items before avatar and updates reserved Home title width", () => {
    const base = [
      buildSyncNavItem("idle", "同步"),
      { id: "import", sfSymbol: "plus" },
      { id: "avatar", title: "M" },
    ];
    const extra = [
      { id: "more", sfSymbol: "ellipsis", menu: [{ id: "sort-recent", title: "最近阅读", checked: true }] },
    ];

    assert.deepEqual(
      mergeHomeTrailingItems(base, extra).map((item) => item.id),
      ["sync", "import", "more", "avatar"],
    );
    assert.equal(estimateTrailingButtonsWidth(0), 0);
    assert.equal(estimateTrailingButtonsWidth(2), 104);
    assert.equal(estimateTrailingButtonsWidth(3), 156);
    assert.equal(estimateTrailingButtonsWidth(4), 208);

    setHomeDashboardTrailingItems(base);
    assert.equal(getNativeHomeTrailingWidth(), 156);
    setHomeExtraTrailingItems(extra);
    assert.equal(getNativeHomeTrailingWidth(), 208);
    setHomeDashboardTrailingItems([]);
    setHomeExtraTrailingItems([]);
    assert.equal(getNativeHomeTrailingWidth(), 0);
  });

  it("isolates route overrides by ownerId (FlashcardReview) and restores Home state on release", () => {
    setHomeDashboardTrailingItems([
      { id: "import", sfSymbol: "plus" },
      { id: "avatar", title: "M" },
    ]);
    setLargeTitleNavState({ active: true, collapsed: false, title: "下午好" });
    sent.length = 0;

    setRouteNavBarOverride("flashcards", {
      visible: true,
      collapsed: true,
      title: "翻卡复习",
      subtitle: "Pride and Prejudice",
      leading: [{ id: "back", sfSymbol: "chevron.left", accessibilityLabel: "返回" }],
      trailing: [{ id: "progress", title: "1 / 20", disabled: true }],
    });

    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, "翻卡复习");
    assert.equal(sent[0].subtitle, "Pride and Prejudice");
    assert.equal(sent[0].collapsed, true);
    assert.equal(sent[0].leading?.[0]?.id, "back");
    assert.equal(sent[0].trailing?.[0]?.title, "1 / 20");

    // Releasing with a mismatched ownerId must not clobber flashcards.
    setRouteNavBarOverride("details", null);
    assert.equal(sent.length, 1);

    // Releasing with the owning id restores Home's composed payload.
    setRouteNavBarOverride("flashcards", null);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].title, "下午好");
    assert.equal(sent[1].collapsed, false);
    assert.equal(sent[1].leading, undefined);
    assert.equal(sent[1].trailing?.length, 2);

    // Sub-route override omitting `collapsed` inherits LargeTitleBar's collapse state (for N5 BookDetails).
    const composed = composeNavBarPayload({
      largeTitle: { active: true, collapsed: true, title: "Book Title" },
      homeDashboardItems: [],
      homeExtraItems: [],
      routeOverride: {
        ownerId: "details",
        config: {
          visible: true,
          title: "Book Title",
          leading: [{ id: "back", sfSymbol: "chevron.left" }],
        },
      },
    });
    assert.equal(composed.collapsed, true);
  });
});

describe("edgeBack 120 Hz gesture bridge", () => {
  it("sends 1 lock, 0 per-frame IPC during real touch drag, 1 settle on release, and cancel on rewind", () => {
    const messages: DrawerGestureMessage[] = [];
    let clock = 100;
    const bridge = createEdgeBackGestureBridge({
      send: (msg) => {
        messages.push(msg);
        return true;
      },
      now: () => clock,
      prefersReducedMotion: () => false,
    });

    bridge.onPointerDown(10, 390, true);
    clock = 116;
    bridge.onPointerMove(26);
    bridge.onFrame(0.04, true);

    // Mid-drag frames with real touch must send zero per-frame messages.
    clock = 132;
    bridge.onPointerMove(120);
    bridge.onFrame(0.28, true);
    clock = 148;
    bridge.onPointerMove(220);
    bridge.onFrame(0.54, true);

    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0], {
      channel: "edgeBack",
      t: "lock",
      base: 0.04,
      originX: 26,
      travel: 390,
    });

    // Release commits back -> 1 settle message with spring omega = 28.
    bridge.onFrame(1, false);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].channel, "edgeBack");
    assert.equal(messages[1].t, "settle");
    if (messages[1].t === "settle") {
      assert.equal(messages[1].from, 0.54);
      assert.equal(messages[1].to, 1);
      assert.equal(messages[1].omega, 28);
      assert.ok(messages[1].velocity > 0);
    }

    // Rewinding to rest after route pop sends 1 cancel(0) to restore navBar opacity.
    bridge.onFrame(0, false);
    assert.equal(messages.length, 3);
    assert.deepEqual(messages[2], { channel: "edgeBack", t: "cancel", to: 0 });
  });

  it("emits progress fallback frames for synthetic (non-trusted) PointerEvents", () => {
    const messages: DrawerGestureMessage[] = [];
    const bridge = createEdgeBackGestureBridge({
      send: (msg) => {
        messages.push(msg);
        return true;
      },
      now: () => 0,
      prefersReducedMotion: () => false,
    });

    bridge.onPointerDown(8, 390, false);
    bridge.onPointerMove(20);
    bridge.onFrame(0.05, true);
    bridge.onPointerMove(150);
    bridge.onFrame(0.36, true);
    bridge.reset();

    assert.deepEqual(
      messages.map((m) => m.t),
      ["lock", "progress", "cancel"],
    );
  });
});

describe("N4 source contracts", () => {
  it("NativeNavBarModule.swift exposes dynamic module, iOS 26 scroll-edge interaction, UIMenu, and reader guard", () => {
    const swift = read("src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeNavBarModule.swift");
    assert.match(swift, /@objc\(NativeNavBarModule\)/);
    assert.match(swift, /class NativeNavBarModule:\s*NSObject,\s*ChromeOverlayModule/);
    assert.match(swift, /UIScrollEdgeElementContainerInteraction/);
    assert.match(swift, /@objc public func syncNavBar\(_ invoke: Invoke\)/);
    assert.match(swift, /plugin\.trigger\(\s*"navAction"/);
    assert.match(swift, /showsMenuAsPrimaryAction\s*=\s*true/);
    assert.match(swift, /if mode == "reader"/);
    assert.match(swift, /coordinator\.navBarContainer/);
  });

  it("SyncStatus exports useSyncButtonState, HomeDashboard reserves native width & hides iOS toolbar-search, and FlashcardReview wires native top bar + edgeBack", () => {
    const syncSrc = read("src/components/SyncStatus.tsx");
    assert.match(syncSrc, /export function useSyncButtonState\(/);

    const homeDash = read("src/pages/home/HomeDashboard.tsx");
    assert.match(homeDash, /useNativeHomeTrailingWidth/);
    assert.match(homeDash, /!nativeChrome[\s\S]*toolbar-search/);
    assert.match(homeDash, /setHomeDashboardTrailingItems/);
    assert.match(homeDash, /nativeChrome && isNarrow[\s\S]*data-native-stats-entry[\s\S]*onOpenFilter\("stats"\)[\s\S]*t\("nav\.stats"\)/);

    const flashcards = read("src/pages/FlashcardReview.tsx");
    assert.match(flashcards, /setRouteNavBarOverride\("flashcards"/);
    assert.match(flashcards, /createEdgeBackGestureBridge/);
    assert.match(flashcards, /--native-topbar-clearance/);
  });
});
