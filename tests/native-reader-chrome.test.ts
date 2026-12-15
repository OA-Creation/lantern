import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildNativeReaderChromePayload,
  hideNativeReaderChromeImmediate,
  READER_ACTION_SF_SYMBOLS,
  resetNativeReaderChromeStateForTests,
  setNativeReaderChromeTransportForTests,
  sfSymbolForReaderAction,
  syncNativeReaderChrome,
} from "../src/services/native-ios-chrome/reader-chrome.ts";
import type { SyncReaderChromePayload } from "../src/services/native-ios-chrome/core.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("native-reader-chrome payload builder & transport", () => {
  afterEach(() => {
    resetNativeReaderChromeStateForTests();
  });

  it("maps reader actions to SF Symbols, clamps progress and ticks, and preserves PDF zoom", () => {
    assert.equal(sfSymbolForReaderAction("contents"), READER_ACTION_SF_SYMBOLS.contents);
    assert.equal(sfSymbolForReaderAction("search"), "magnifyingglass");
    assert.equal(sfSymbolForReaderAction("traces"), "square.stack");
    assert.equal(sfSymbolForReaderAction("readAloud"), "speaker.wave.2");
    assert.equal(sfSymbolForReaderAction("typography"), "textformat.size");
    assert.equal(sfSymbolForReaderAction("unknown"), "circle");

    const epubPayload = buildNativeReaderChromePayload({
      visible: true,
      bookTitle: "Pride and Prejudice",
      locationLabel: "Chapter I",
      backLabel: "返回书架",
      aiLabel: "AI 助手",
      aiActive: true,
      supportsScrubber: true,
      progress: 142.345,
      readoutText: "本章剩余 3 页 · 100%",
      readoutInteractive: true,
      readoutAccessibilityLabel: "切换进度显示",
      scrubberTicks: [
        { fraction: -0.2, label: "Front" },
        { fraction: 0.45, label: "Chapter 5" },
        { fraction: 1.5, label: "End" },
      ],
      actions: [
        { id: "contents", label: "目录", active: false, disabled: false },
        { id: "typography", label: "排版", active: true, disabled: false },
      ],
    });

    assert.equal(epubPayload.visible, true);
    assert.equal(epubPayload.animated, true);
    assert.equal(epubPayload.progress, 100);
    assert.equal(epubPayload.aiActive, true);
    assert.deepEqual(epubPayload.scrubberTicks, [
      { fraction: 0, label: "Front" },
      { fraction: 0.45, label: "Chapter 5" },
      { fraction: 1, label: "End" },
    ]);
    assert.equal(epubPayload.pdfZoom, null);
    assert.deepEqual(epubPayload.actions, [
      { id: "contents", label: "目录", sfSymbol: "list.bullet", active: false, disabled: false },
      { id: "typography", label: "排版", sfSymbol: "textformat.size", active: true, disabled: false },
    ]);

    const pdfPayload = buildNativeReaderChromePayload({
      visible: true,
      animated: false,
      bookTitle: "Paper.pdf",
      locationLabel: "第 3 / 12 页",
      backLabel: "Back",
      aiLabel: "AI",
      aiActive: false,
      supportsScrubber: false,
      progress: Number.NaN,
      readoutText: "第 3 / 12 页",
      readoutInteractive: false,
      readoutAccessibilityLabel: "Progress",
      scrubberTicks: [{ fraction: 0.5, label: "Ignored" }],
      pdfZoom: { label: "120%", isFit: false },
      actions: [],
    });

    assert.equal(pdfPayload.progress, 0);
    assert.deepEqual(pdfPayload.scrubberTicks, []);
    assert.deepEqual(pdfPayload.pdfZoom, { label: "120%", isFit: false });
  });

  it("deduplicates identical sync payloads while always forwarding immediate hides", async () => {
    const sent: SyncReaderChromePayload[] = [];
    setNativeReaderChromeTransportForTests((payload) => {
      sent.push(payload);
    });

    const base = buildNativeReaderChromePayload({
      visible: true,
      bookTitle: "Book",
      locationLabel: "Ch 1",
      backLabel: "Back",
      aiLabel: "AI",
      aiActive: false,
      supportsScrubber: true,
      progress: 20,
      readoutText: "20%",
      readoutInteractive: true,
      readoutAccessibilityLabel: "Progress",
      scrubberTicks: [],
      actions: [],
    });

    await syncNativeReaderChrome(base);
    await syncNativeReaderChrome({ ...base });
    assert.equal(sent.length, 1);

    await syncNativeReaderChrome({ ...base, visible: false, animated: true });
    assert.equal(sent.length, 2);

    // Immediate hides always bypass dedup so book-close zero-glass is guaranteed.
    hideNativeReaderChromeImmediate();
    hideNativeReaderChromeImmediate();
    assert.equal(sent.length, 4);
    assert.equal(sent[2].visible, false);
    assert.equal(sent[2].animated, false);
    assert.equal(sent[3].visible, false);
    assert.equal(sent[3].animated, false);
  });
});

describe("native-reader-chrome Swift, Rust, and Reader wiring invariants", () => {
  it("enforces zero glass when hidden and native Liquid Glass only when raised in Swift coordinator", () => {
    const coordinator = read(
      "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeChromeCoordinator.swift",
    );
    assert.match(coordinator, /"NativeReaderChromeModule"/);
    assert.match(coordinator, /public let readerChromeContainer = PassthroughOverlayView\(\)/);
    assert.match(coordinator, /readerChromeActiveProvider/);
    assert.match(coordinator, /readerTopBarSnapshotProvider/);
    assert.match(coordinator, /readerBottomBarSnapshotProvider/);
    assert.match(coordinator, /refreshReaderChromeVisibility/);
    assert.match(coordinator, /readerZeroGlassEnforced:\s*readerZeroGlassOk/);
    // Non-reader chrome stays strictly hidden in reader mode.
    assert.match(coordinator, /let hideNavBar = reader \|\| suppressedTop/);
    assert.match(coordinator, /let hideToolbar = reader \|\| suppressedBottom/);
    assert.match(coordinator, /let hideSettingsBar = reader \|\| chromeMode != "settings"/);
    assert.match(coordinator, /let hideIPadAccessory = reader \|\| suppressedTop/);
  });

  it("implements NativeReaderChromeModule with custom AiMark flame, UISlider scrubber, iPad sizing, and PR #573 close guard", () => {
    const swift = read(
      "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeReaderChromeModule.swift",
    );
    assert.match(swift, /@objc\(NativeReaderChromeModule\)/);
    assert.match(swift, /ChromeOverlayModule/);
    assert.match(swift, /@objc public func syncReaderChrome\(_ invoke: Invoke\)/);
    assert.match(swift, /enum LanternGlyphs/);
    assert.match(swift, /aiMarkImage/);
    assert.match(swift, /GlassSurface\.makeEffectView\(/);
    assert.match(swift, /GlassSurface\.makeContainerView\(/);
    assert.match(swift, /GlassSurface\.buttonConfiguration\(/);
    assert.match(swift, /UISlider\(\)/);
    assert.match(swift, /UISelectionFeedbackGenerator\(\)/);
    assert.match(swift, /ipadTitleMaxWidth:\s*CGFloat\s*=\s*420/);
    assert.match(swift, /ipadTrayMaxWidth:\s*CGFloat\s*=\s*540/);
    assert.match(swift, /setChromeVisible\(false, animated: false\)/);
    assert.match(swift, /try plugin\.trigger\("readerChromeAction"/);
    assert.match(swift, /try plugin\.trigger\("readerScrubberCommit"/);
  });

  it("registers sync_reader_chrome across Rust plugin, permissions, and Reader.tsx without affecting non-iOS", () => {
    const buildRs = read("src-tauri/plugins/tauri-plugin-lantern-ios/build.rs");
    const perms = read("src-tauri/plugins/tauri-plugin-lantern-ios/permissions/default.toml");
    const libRs = read("src-tauri/plugins/tauri-plugin-lantern-ios/src/lib.rs");
    const readerTsx = read("src/pages/Reader.tsx");

    assert.match(buildRs, /"sync_reader_chrome"/);
    assert.match(perms, /"allow-sync-reader-chrome"/);
    assert.match(libRs, /commands::sync_reader_chrome/);

    assert.match(readerTsx, /const useNativeReaderChrome = isNativeChromeActive\(\);/);
    assert.match(readerTsx, /hideNativeReaderChromeImmediate\(\);/);
    assert.match(readerTsx, /<NativeReaderChromeBridge/);
    assert.match(readerTsx, /<NarrowRaisedChrome/);
    // Preserves PR #573 Swift native book transition untouched.
    const bookTransition = read(
      "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeBookTransitionOverlay.swift",
    );
    assert.match(bookTransition, /@objc\(NativeBookTransitionOverlay\)/);
    // iPad fullscreen curl sheet hides quiet footer when native reader chrome is raised.
    assert.match(readerTsx, /const chromeOpen = useReaderChromeOpen\(liveStore, isNarrow \|\| useNativeReaderChrome\);/);
    assert.match(readerTsx, /const hideFooter = \(isNarrow \|\| useNativeReaderChrome\) && \(chromeOpen \|\| curlReadAloudBarVisible\);/);
  });

  it("pins 44pt Auto Layout circle buttons and guards keyboard-viewport against 0px landscape collapse", () => {
    const swift = read(
      "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeReaderChromeModule.swift",
    );
    assert.match(swift, /backBtn\.translatesAutoresizingMaskIntoConstraints = false/);
    assert.match(swift, /aiBtn\.translatesAutoresizingMaskIntoConstraints = false/);
    assert.doesNotMatch(swift, /backBtn\.autoresizingMask/);
    assert.doesNotMatch(swift, /aiBtn\.autoresizingMask/);

    const kv = read("src/services/keyboard-viewport.ts");
    assert.match(kv, /if \(!Number\.isFinite\(height\) \|\| height <= 0\)/);
    assert.match(kv, /setVar\("--app-viewport-height", null\)/);
  });
});
