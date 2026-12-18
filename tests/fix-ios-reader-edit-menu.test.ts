import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("iOS reader WKWebView system edit-menu suppression (ReaderEditMenuGuard)", () => {
  const guardSwift = read(
    "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/ReaderEditMenuGuard.swift",
  );
  const coordinatorSwift = read(
    "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeChromeCoordinator.swift",
  );

  it("wires ReaderEditMenuGuard into NativeChromeCoordinator lifecycle and invalidates context menu on mode/keyboard changes", () => {
    assert.match(coordinatorSwift, /public let editMenuGuard = ReaderEditMenuGuard\(\)/);
    assert.match(coordinatorSwift, /editMenuGuard\.attach\(webview: webview, coordinator: self\)/);
    assert.match(coordinatorSwift, /editMenuGuard\.invalidateContextMenu\(\)/);

    // Invalidated in both setChromeMode and handleKeyboardChange.
    const invalidateCalls = coordinatorSwift.match(/editMenuGuard\.invalidateContextMenu\(\)/g) ?? [];
    assert.equal(invalidateCalls.length, 2);
  });

  it("hooks WKWebView.buildMenu(with:) safely using public UIKit APIs with zero private APIs", () => {
    assert.match(guardSwift, /#selector\(UIResponder\.buildMenu\(with:\)\)/);
    assert.match(guardSwift, /#selector\(WKWebView\.lantern_buildMenu\(with:\)\)/);
    assert.match(guardSwift, /private static var hasSwizzledBuildMenu = false/);
    // Must add onto WKWebView first so UIResponder itself is never mutated.
    assert.match(guardSwift, /class_addMethod\(\s*WKWebView\.self,/);
    assert.match(guardSwift, /class_replaceMethod\(\s*WKWebView\.self,/);
    assert.match(guardSwift, /method_exchangeImplementations\(originalMethod, swizzledMethod\)/);
    // Weak association box avoids retain cycle between WKWebView and coordinator.
    assert.match(guardSwift, /weak var coordinator: NativeChromeCoordinator\?/);
    // Strictly public APIs only: never reference private WebKit classes or selectors.
    assert.doesNotMatch(guardSwift, /WKContentView/);
    assert.doesNotMatch(guardSwift, /_lookup|_translate|_share|_define/);
  });

  it("scopes suppression strictly to UIMenuSystem.context in reader mode while preserving editable inputs and hardware-keyboard shortcuts", () => {
    // Only touches context menu system (never UIMenuSystem.main).
    assert.match(guardSwift, /guard builder\.system == UIMenuSystem\.context else \{ return \}/);
    assert.match(guardSwift, /builder\.replaceChildren\(ofMenu: \.root\) \{ _ in \[\] \}/);

    // Strictly gated to reader mode.
    assert.match(guardSwift, /guard coordinator\.isReaderMode else \{ return false \}/);

    // Preserves system edit menu when editing <input>/<textarea>/[contenteditable]
    // with either software keyboard or iPad hardware keyboard.
    assert.match(guardSwift, /if coordinator\.safeAreaBridge\.isKeyboardVisible \{\s*return false\s*\}/);
    assert.match(guardSwift, /#selector\(UIResponderStandardEditActions\.cut\(_:\)\)/);
    assert.match(guardSwift, /#selector\(UIResponderStandardEditActions\.paste\(_:\)\)/);
    assert.match(guardSwift, /#selector\(UIResponderStandardEditActions\.pasteAndMatchStyle\(_:\)\)/);
    assert.match(guardSwift, /#selector\(UIResponderStandardEditActions\.delete\(_:\)\)/);

    // Rebuilds menu system cleanly when state changes, with iOS 15 fallback.
    assert.match(guardSwift, /UIMenuSystem\.context\.setNeedsRebuild\(\)/);
    assert.match(guardSwift, /if #available\(iOS 16\.0, \*\)/);
    assert.match(guardSwift, /UIMenuController\.willShowMenuNotification/);
  });

  it("leaves reader selection handles and gesture trigger logic untouched", () => {
    const readerInteractions = read("src/pages/reader/useReaderInteractions.ts");
    // Book prose keeps callout CSS rule and does NOT disable -webkit-user-select.
    assert.match(
      readerInteractions,
      /calloutStyle\.textContent = "@media \(pointer: coarse\)\{html\{-webkit-touch-callout:none\}\}"/,
    );
    const guardCodeOnly = guardSwift.replace(/\/\/[^\n]*/g, "");
    assert.doesNotMatch(guardCodeOnly, /user-select|UITextInteraction|removeInteraction/);
  });
});
