import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";

import type {
  DrawerGestureMessage,
  SyncSettingsNavBarPayload,
} from "../src/services/native-ios-chrome/core.ts";
import {
  createSettingsSwipeGestureBridge,
  deriveSettingsNavBarPayload,
  HIDDEN_SETTINGS_NAV_BAR_PAYLOAD,
  resetNativeSettingsNavBarStateForTests,
  setSettingsNavBarTransportForTests,
  SETTINGS_SWIPE_SPRING_OMEGA,
  syncSettingsNavBar,
} from "../src/services/native-ios-chrome/settings-nav-bar.ts";
import {
  standbySubPageRoute,
  subPageExtraAncestors,
  subPageFrameKey,
  subPageLevelKey,
  type SettingsSubPageRoute,
} from "../src/components/settings/settings-stack.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("native-settings-nav-bar 4-level stack derivation", () => {
  it("hides the native bar when closed, on wide desktop/iPad dialog, or obscured by a Web modal", () => {
    assert.deepEqual(
      deriveSettingsNavBarPayload({
        open: false,
        isNarrow: true,
        fromDrawer: true,
        currentTitle: "阅读",
        previousTitle: null,
        ancestorCount: 1,
        hasSubPage: false,
      }),
      HIDDEN_SETTINGS_NAV_BAR_PAYLOAD,
    );

    assert.deepEqual(
      deriveSettingsNavBarPayload({
        open: true,
        isNarrow: false,
        fromDrawer: false,
        currentTitle: "通用",
        previousTitle: null,
        ancestorCount: 1,
        hasSubPage: false,
      }),
      HIDDEN_SETTINGS_NAV_BAR_PAYLOAD,
    );

    assert.deepEqual(
      deriveSettingsNavBarPayload({
        open: true,
        isNarrow: true,
        fromDrawer: false,
        currentTitle: "模型",
        previousTitle: "AI",
        ancestorCount: 2,
        hasSubPage: false,
        obscuredByDialog: true,
      }),
      HIDDEN_SETTINGS_NAV_BAR_PAYLOAD,
    );
  });

  it("derives Level 0 (root), Level 1 (list / 1-pane), Level 2 (pane), and Level 3–4 (sub-page) flags accurately", () => {
    // Level 0: root ("设置")
    const root = deriveSettingsNavBarPayload({
      open: true,
      isNarrow: true,
      fromDrawer: false,
      currentTitle: "设置",
      previousTitle: null,
      ancestorCount: 0,
      hasSubPage: false,
    });
    assert.deepEqual(root, {
      visible: true,
      currentTitle: "设置",
      previousTitle: null,
      showBack: true,
      showCloseToHome: false,
      previousShowCloseToHome: false,
      isFromDrawerFirstLevel: false,
    });

    // Level 1 (non-drawer): home list ("阅读") -> back crossfades to "设置"
    const listNonDrawer = deriveSettingsNavBarPayload({
      open: true,
      isNarrow: true,
      fromDrawer: false,
      currentTitle: "阅读",
      previousTitle: "设置",
      ancestorCount: 1,
      hasSubPage: false,
    });
    assert.equal(listNonDrawer.previousTitle, "设置");
    assert.equal(listNonDrawer.showCloseToHome, false);
    assert.equal(listNonDrawer.previousShowCloseToHome, false);
    assert.equal(listNonDrawer.isFromDrawerFirstLevel, false);

    // Level 1 (fromDrawer): first level pushed from Settings Desk -> whole bar fades out
    const listFromDrawer = deriveSettingsNavBarPayload({
      open: true,
      isNarrow: true,
      fromDrawer: true,
      currentTitle: "阅读",
      previousTitle: "设置",
      ancestorCount: 1,
      hasSubPage: false,
    });
    assert.equal(listFromDrawer.isFromDrawerFirstLevel, true);
    assert.equal(listFromDrawer.previousTitle, null);
    assert.equal(listFromDrawer.showCloseToHome, false);

    // Level 2: pane ("阅读辅助") under list ("阅读") -> shows ×, parent does NOT show ×
    const pane = deriveSettingsNavBarPayload({
      open: true,
      isNarrow: true,
      fromDrawer: true,
      currentTitle: "阅读辅助",
      previousTitle: "阅读",
      ancestorCount: 2,
      hasSubPage: false,
    });
    assert.equal(pane.previousTitle, "阅读");
    assert.equal(pane.showCloseToHome, true);
    assert.equal(pane.previousShowCloseToHome, false);
    assert.equal(pane.isFromDrawerFirstLevel, false);

    // Level 3: SettingsSubPageHeader sub-page ("生词辅助") under pane ("阅读辅助") -> both show ×
    const subPage = deriveSettingsNavBarPayload({
      open: true,
      isNarrow: true,
      fromDrawer: true,
      currentTitle: "生词辅助",
      previousTitle: "阅读辅助",
      ancestorCount: 3,
      hasSubPage: true,
    });
    assert.equal(subPage.previousTitle, "阅读辅助");
    assert.equal(subPage.showCloseToHome, true);
    assert.equal(subPage.previousShowCloseToHome, true);
    assert.equal(subPage.isFromDrawerFirstLevel, false);

    // Level 4: AI model sub-page ("gpt-5") under AI service ("OpenAI") -> both show ×
    const aiModel = deriveSettingsNavBarPayload({
      open: true,
      isNarrow: true,
      fromDrawer: true,
      currentTitle: "gpt-5",
      previousTitle: "OpenAI",
      ancestorCount: 4,
      hasSubPage: true,
    });
    assert.equal(aiModel.previousTitle, "OpenAI");
    assert.equal(aiModel.showCloseToHome, true);
    assert.equal(aiModel.previousShowCloseToHome, true);
  });
});

describe("native-settings-nav-bar IPC deduplication", () => {
  let sent: SyncSettingsNavBarPayload[];

  beforeEach(() => {
    resetNativeSettingsNavBarStateForTests();
    sent = [];
    setSettingsNavBarTransportForTests((payload) => {
      sent.push(payload);
    });
  });

  it("suppresses duplicate payloads and emits only when visible/title/flags change", async () => {
    const first = deriveSettingsNavBarPayload({
      open: true,
      isNarrow: true,
      fromDrawer: true,
      currentTitle: "AI",
      previousTitle: null,
      ancestorCount: 1,
      hasSubPage: false,
    });
    assert.equal(await syncSettingsNavBar(first), true);
    assert.equal(await syncSettingsNavBar(first), false);
    assert.equal(sent.length, 1);

    const second = deriveSettingsNavBarPayload({
      open: true,
      isNarrow: true,
      fromDrawer: true,
      currentTitle: "模型",
      previousTitle: "AI",
      ancestorCount: 2,
      hasSubPage: false,
    });
    assert.equal(await syncSettingsNavBar(second), true);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].showCloseToHome, true);
    assert.equal(sent[1].previousTitle, "AI");

    assert.equal(await syncSettingsNavBar(HIDDEN_SETTINGS_NAV_BAR_PAYLOAD), true);
    assert.equal(await syncSettingsNavBar(HIDDEN_SETTINGS_NAV_BAR_PAYLOAD), false);
    assert.equal(sent.length, 3);
    assert.equal(sent[2].visible, false);
  });
});

describe("settingsSwipe 120 Hz gesture bridge", () => {
  it("sends 1 lock, 0 per-frame IPC for real touches, and 1 settle with omega=28", () => {
    const messages: DrawerGestureMessage[] = [];
    const bridge = createSettingsSwipeGestureBridge({
      send: (msg) => {
        messages.push(msg);
        return true;
      },
    });

    bridge.lock(0, 12, 393, true);
    bridge.progress(0.15);
    bridge.progress(0.42);
    bridge.progress(0.68);
    assert.equal(messages.length, 1, "real UIKit touches must send 0 per-frame progress IPC");
    assert.deepEqual(messages[0], {
      channel: "settingsSwipe",
      t: "lock",
      base: 0,
      originX: 12,
      travel: 393,
    });

    bridge.settle(0.68, 1, 1.8, false);
    assert.equal(messages.length, 2);
    assert.deepEqual(messages[1], {
      channel: "settingsSwipe",
      t: "settle",
      from: 0.68,
      to: 1,
      velocity: 1.8,
      omega: SETTINGS_SWIPE_SPRING_OMEGA,
      reducedMotion: false,
    });
  });

  it("emits synthetic progress fallback frames for untrusted PointerEvents and supports cancel", () => {
    const messages: DrawerGestureMessage[] = [];
    const bridge = createSettingsSwipeGestureBridge({
      send: (msg) => {
        messages.push(msg);
        return true;
      },
    });

    bridge.lock(0, 8, 393, false);
    bridge.progress(0.25);
    bridge.progress(0.5);
    bridge.cancel(0);
    bridge.progress(0.75); // ignored after cancel

    assert.deepEqual(messages, [
      { channel: "settingsSwipe", t: "lock", base: 0, originX: 8, travel: 393 },
      { channel: "settingsSwipe", t: "progress", value: 0.25 },
      { channel: "settingsSwipe", t: "progress", value: 0.5 },
      { channel: "settingsSwipe", t: "cancel", to: 0 },
    ]);
  });
});

describe("lifted sub-page frames (item 175 cloneNode removal)", () => {
  it("computes distinct live frame keys, ancestors, and standby siblings for all 3 sub-page panes", () => {
    const passive: SettingsSubPageRoute = { kind: "passiveVocab" };
    assert.equal(subPageFrameKey("pane:reading:aids", passive), "pane:reading:aids/passiveVocab");
    assert.deepEqual(subPageExtraAncestors("pane:reading:aids", passive), ["pane:reading:aids"]);
    assert.equal(standbySubPageRoute(passive), null);

    const speechCustom: SettingsSubPageRoute = { kind: "speechCustom" };
    assert.equal(subPageFrameKey("pane:services:speech", speechCustom), "pane:services:speech/custom");
    assert.deepEqual(subPageExtraAncestors("pane:services:speech", speechCustom), ["pane:services:speech"]);
    assert.equal(standbySubPageRoute(speechCustom), null);

    const aiService: SettingsSubPageRoute = { kind: "aiService", serviceKey: "openai:default", title: "OpenAI" };
    assert.equal(subPageFrameKey("pane:services:models", aiService), "pane:services:models/service:openai:default");
    assert.deepEqual(subPageExtraAncestors("pane:services:models", aiService), ["pane:services:models"]);
    assert.equal(standbySubPageRoute(aiService), null);

    const aiModel: SettingsSubPageRoute = {
      kind: "aiModel",
      serviceKey: "openai:default",
      serviceTitle: "OpenAI",
      profileId: "prof-1",
      title: "gpt-5",
    };
    assert.equal(subPageFrameKey("pane:services:models", aiModel), "pane:services:models/model:prof-1");
    assert.deepEqual(subPageExtraAncestors("pane:services:models", aiModel), [
      "pane:services:models",
      "pane:services:models/service:openai:default",
    ]);
    assert.deepEqual(standbySubPageRoute(aiModel), {
      kind: "aiService",
      serviceKey: "openai:default",
      title: "OpenAI",
    });

    const connectKind: SettingsSubPageRoute = { kind: "aiConnect", nonce: 42, step: "kind" };
    const connectKey: SettingsSubPageRoute = { kind: "aiConnect", nonce: 42, step: "key" };
    const connectModels: SettingsSubPageRoute = { kind: "aiConnect", nonce: 42, step: "models" };
    assert.equal(subPageFrameKey("pane:services:models", connectKind), subPageFrameKey("pane:services:models", connectKey));
    assert.notEqual(subPageLevelKey("pane:services:models", connectKind), subPageLevelKey("pane:services:models", connectKey));
    assert.equal(standbySubPageRoute(connectKind), null);
    assert.deepEqual(standbySubPageRoute(connectKey), { kind: "aiConnect", nonce: 0, step: "kind" });
    assert.equal(standbySubPageRoute(connectModels), "same-frame");
  });

  it("eliminates cloneNode completely from SettingsModal and settings-stack", () => {
    const modalSource = read("src/components/SettingsModal.tsx");
    const stackSource = read("src/components/settings/settings-stack.ts");
    assert.equal(/\.cloneNode\s*\(/.test(modalSource), false, "SettingsModal must not call cloneNode");
    assert.equal(/\.cloneNode\s*\(/.test(stackSource), false, "settings-stack must not call cloneNode");
    assert.equal(modalSource.includes("takeSnapshot"), false, "SettingsModal must not call takeSnapshot");
    assert.equal(stackSource.includes("takeSnapshot"), false, "settings-stack must not export takeSnapshot");
  });
});

describe("N8 source invariants (SettingsModal & NativeSettingsNavBarModule.swift)", () => {
  it("hides Web nav header on iOS, reserves --native-settings-topbar-clearance, and keeps UnsavedForms guard intact", () => {
    const modalSource = read("src/components/SettingsModal.tsx");
    assert.ok(modalSource.includes("useNativeSettingsBar"), "SettingsModal must gate Web header on useNativeSettingsBar");
    assert.ok(
      modalSource.includes("--native-settings-topbar-clearance"),
      "SettingsModal scroller must reserve --native-settings-topbar-clearance",
    );
    assert.ok(
      modalSource.includes("subscribeNativeSettingsNavAction"),
      "SettingsModal must subscribe to native settingsNavAction",
    );
    assert.ok(
      modalSource.includes("UnsavedFormsContext") && modalSource.includes("formGuard"),
      "SettingsModal must preserve UnsavedFormsContext interception",
    );
    assert.ok(
      modalSource.includes("if (useNativeSettingsBar && formGuard)"),
      "SettingsModal must reset native swipe crossfade when formGuard intercepts a swipe-back",
    );
  });

  it("defines NativeSettingsNavBarModule.swift with dynamic discovery, 120 Hz gesture targets, and iOS 26 scroll edge fusion", () => {
    const swift = read(
      "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeSettingsNavBarModule.swift",
    );
    assert.ok(swift.includes("@objc(NativeSettingsNavBarModule)"));
    assert.ok(swift.includes("ChromeOverlayModule"));
    assert.ok(swift.includes("@objc public func syncSettingsNavBar"));
    assert.ok(swift.includes('"settingsNavAction"'));
    assert.ok(swift.includes("coordinator.gestureBridge.settingsTargets"));
    assert.ok(swift.includes("UIScrollEdgeElementContainerInteraction"));
    assert.ok(swift.includes("#if compiler(>=6.2)"));
    assert.ok(swift.includes("#available(iOS 26.0, *)"));
    assert.ok(swift.includes("coordinator.settingsTopBarClearanceProvider"));
    assert.ok(swift.includes("coordinator.settingsNavBarSnapshotProvider"));
    assert.ok(swift.includes("coordinator.suppressedTop"));
    assert.ok(swift.includes("coordinator.isReaderMode"));
  });
});
