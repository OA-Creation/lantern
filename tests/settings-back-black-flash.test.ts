import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("phone settings back black-flash & snap-back guards", () => {
  it("keeps the outgoing screen parked off-screen and unmounts synchronously on drawer-backed return", () => {
    const modal = read("src/components/SettingsModal.tsx");

    assert.ok(
      modal.includes("resetPhoneLayers({ keepScreenParked: true })"),
      "tap/swipe close to drawer must keep screen parked off-screen until unmount",
    );
    assert.ok(
      modal.includes("resetPhoneLayers({ keepScreenParked: swipedBack })"),
      "swipe-back close path must keep screen parked off-screen until unmount",
    );
    assert.ok(
      modal.includes("if (!presence.mounted || (!open && drawerCloseInstant)) return null;"),
      "instant drawer close must unmount immediately without stalling in Presence closing state",
    );
    assert.ok(
      modal.includes("const effectiveFromDrawer = open ? fromDrawer : closingFromDrawer;"),
      "closing render must retain fromDrawer=true so motion-scrim bg-bg-page never flashes over the desk",
    );
    assert.ok(
      modal.includes("if (openSignature !== syncedOpenSignature)"),
      "reopening SettingsModal must synchronize activeSection/drawerCloseInstant before first paint",
    );
    assert.ok(
      modal.includes("settingsSwipeBridge.cancel(effectiveFromDrawer ? 1 : 0);"),
      "hiding a drawer-backed native nav bar must hold progress=1 (opacity 0) instead of snapping to 0",
    );
  });

  it("paints opaque paper root background, cancels transitions on data-exit=none, and drops backface-visibility layer thrash on settings screens", () => {
    const css = read("src/index.css");

    assert.match(
      css,
      /html,\s*body\s*\{\s*background-color:\s*var\(--color-bg-page\);\s*\}/,
      "html and body must declare opaque var(--color-bg-page) background so transparent gaps never expose black backing",
    );
    assert.match(
      css,
      /\[data-presence="closing"\]\s*\[data-exit="none"\][\s\S]*?transition:\s*none\s*!important;/,
      "data-exit=none must cancel CSS transitions alongside animations so waitForExit never stalls on .pressable",
    );
    const settingsBlockMatch = css.match(
      /\.phone-drawer-root\[data-drawer-active="true"\]\s*>\s*\[role="dialog"\],\s*\.phone-drawer-settings-screen,\s*\.phone-drawer-settings-underlay\s*\{([^}]*)\}/,
    );
    assert.ok(settingsBlockMatch, "settings screen/underlay containment rule must exist");
    assert.equal(
      /backface-visibility/.test(settingsBlockMatch[1]),
      false,
      "settings screen/underlay/desk should not set backface-visibility: hidden (triggers WKWebView cold-start tile flash on layer demotion)",
    );
  });

  it("hides NativeSettingsNavBarModule atomically before clearing animations and keeps WKWebView backdrop opaque paper", () => {
    const swift = read(
      "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeSettingsNavBarModule.swift",
    );

    const hideIdx = swift.indexOf("if !args.visible {\n      barHostView?.isHidden = true");
    const clearIdx = swift.indexOf("clearSwipeAnimations()", hideIdx > -1 ? hideIdx : 0);
    assert.ok(
      hideIdx > 0 && clearIdx > hideIdx,
      "NativeSettingsNavBarModule.apply must hide barHostView before clearing swipe animations",
    );
    assert.ok(
      swift.includes("syncWebViewBackdropColor(coordinator: coordinator)"),
      "NativeSettingsNavBarModule.refreshAppearance must sync WKWebView and root view backdrop color",
    );
    assert.ok(
      swift.includes("webview.underPageBackgroundColor = paperColor"),
      "WKWebView underPageBackgroundColor must match theme paper color instead of default transparent/black",
    );
  });
});
