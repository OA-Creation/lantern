import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

import {
  applyNativeInsetsToRoot,
  resetNativeChromeCoreStateForTests,
  sendDrawerGestureMessage,
  type ChromeMetrics,
} from "../src/services/native-ios-chrome/core.ts";
import {
  chromeModeForPath,
  cssColorToHex,
  detectBlockingWebOverlay,
  resolveEffectiveChromeMode,
  resolveThemePayload,
} from "../src/services/native-ios-chrome/route-chrome.ts";

interface FakeElement {
  attrs: Record<string, string>;
  classes: Set<string>;
  style: { visibility?: string; display?: string; setProperty?: (k: string, v: string) => void };
  children: FakeElement[];
  parent: FakeElement | null;
  matchesSelector?: (sel: string) => boolean;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  classList: { contains(cls: string): boolean };
  querySelector(sel: string): FakeElement | null;
  closest(sel: string): FakeElement | null;
}

function makeEl(options: {
  attrs?: Record<string, string>;
  classes?: string[];
  style?: { visibility?: string; display?: string };
  children?: FakeElement[];
} = {}): FakeElement {
  const el: FakeElement = {
    attrs: { ...(options.attrs ?? {}) },
    classes: new Set(options.classes ?? []),
    style: { ...(options.style ?? {}) },
    children: options.children ?? [],
    parent: null,
    hasAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name);
    },
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    classList: {
      contains(cls: string) {
        return el.classes.has(cls);
      },
    },
    querySelector(sel: string): FakeElement | null {
      const parts = sel.split(",").map((s) => s.trim());
      const matchesOne = (node: FakeElement, part: string): boolean => {
        if (part.startsWith(".")) return node.classes.has(part.slice(1));
        const attrMatch = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (attrMatch) {
          const [, attr, expected] = attrMatch;
          return expected === undefined ? node.hasAttribute(attr) : node.getAttribute(attr) === expected;
        }
        return false;
      };
      const walk = (nodes: FakeElement[]): FakeElement | null => {
        for (const child of nodes) {
          if (parts.some((p) => matchesOne(child, p))) return child;
          const nested = walk(child.children);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this.children);
    },
    closest(sel: string): FakeElement | null {
      const parts = sel.split(",").map((s) => s.trim());
      let cur: FakeElement | null = this;
      while (cur) {
        for (const part of parts) {
          if (part === '[data-presence="closing"]' && cur.getAttribute("data-presence") === "closing") return cur;
          if (part === "[inert]" && cur.hasAttribute("inert")) return cur;
        }
        cur = cur.parent;
      }
      return null;
    },
  };
  for (const child of el.children) child.parent = el;
  return el;
}

function makeDoc(elements: FakeElement[]): Document {
  return {
    querySelectorAll: () => elements,
  } as unknown as Document;
}

test("chromeModeForPath maps all routes and enforces reader zero-glass hard switch", () => {
  assert.equal(chromeModeForPath("/"), "home");
  assert.equal(chromeModeForPath("/book/book-123"), "details");
  assert.equal(chromeModeForPath("/flashcards"), "flashcards");
  assert.equal(chromeModeForPath("/reader/book-123"), "reader");
  assert.equal(chromeModeForPath("/reader/book-123/chapter"), "reader");

  // Reader route overrides even narrow SettingsModal detection.
  assert.equal(resolveEffectiveChromeMode("/reader/abc", { isNarrowSettingsOpen: true }), "reader");
  assert.equal(resolveEffectiveChromeMode("/", { isNarrowSettingsOpen: true }), "settings");
  assert.equal(resolveEffectiveChromeMode("/book/1", { isNarrowSettingsOpen: false }), "details");
});

test("detectBlockingWebOverlay whitelists PhoneDrawer and narrow SettingsModal, suppresses blocking sheets/dialogs", () => {
  // Empty page: nothing suppressed.
  const empty = detectBlockingWebOverlay(makeDoc([]), 0);
  assert.equal(empty.suppressedTop, false);
  assert.equal(empty.suppressedBottom, false);
  assert.equal(empty.suppressedTabs, false);
  assert.equal(empty.isNarrowSettingsOpen, false);

  // PhoneDrawer desk: whitelisted (uses 120 Hz drawer track).
  const drawer = makeEl({
    attrs: { role: "dialog", "aria-modal": "true" },
    classes: ["settings-scope"],
    children: [makeEl({ attrs: { "data-settings-profile": "" } })],
  });
  const drawerRes = detectBlockingWebOverlay(makeDoc([drawer]), 1);
  assert.equal(drawerRes.suppressedTabs, false);
  assert.equal(drawerRes.suppressedTop, false);
  assert.equal(drawerRes.isNarrowSettingsOpen, false);

  // Narrow SettingsModal: whitelisted and signals `isNarrowSettingsOpen`.
  const narrowSettings = makeEl({
    attrs: { role: "dialog", "aria-modal": "true" },
    classes: ["settings-scope"],
    children: [makeEl({ classes: ["phone-drawer-settings-screen"] })],
  });
  const narrowRes = detectBlockingWebOverlay(makeDoc([narrowSettings]), 1);
  assert.equal(narrowRes.suppressedTabs, false);
  assert.equal(narrowRes.isNarrowSettingsOpen, true);

  // Wide iPad SettingsModal (`motion-dialog`): suppresses background chrome.
  const wideSettings = makeEl({
    attrs: { role: "dialog", "aria-modal": "true" },
    classes: ["settings-scope", "motion-dialog"],
  });
  const wideRes = detectBlockingWebOverlay(makeDoc([wideSettings]), 1);
  assert.equal(wideRes.suppressedTabs, true);
  assert.equal(wideRes.suppressedTop, true);
  assert.equal(wideRes.reason, "settings-dialog");
  assert.equal(wideRes.isNarrowSettingsOpen, false);

  // BottomSheet: suppresses native bars.
  const sheet = makeEl({
    attrs: { role: "dialog", "aria-modal": "true", "data-sheet-detent": "half" },
  });
  const sheetRes = detectBlockingWebOverlay(makeDoc([sheet]), 1);
  assert.equal(sheetRes.suppressedBottom, true);
  assert.equal(sheetRes.suppressedTabs, true);
  assert.equal(sheetRes.reason, "bottom-sheet");

  // Closing / inert overlays are ignored.
  const closingSheet = makeEl({
    attrs: { role: "dialog", "aria-modal": "true", "data-sheet-detent": "half", "data-presence": "closing" },
  });
  const inertDialog = makeEl({
    attrs: { role: "dialog", "aria-modal": "true", inert: "" },
  });
  const ignoredRes = detectBlockingWebOverlay(makeDoc([closingSheet, inertDialog]), 0);
  assert.equal(ignoredRes.suppressedTabs, false);

  // Unmarked key-layer overlay falls back to suppression.
  const keyLayerRes = detectBlockingWebOverlay(makeDoc([]), 1);
  assert.equal(keyLayerRes.suppressedTabs, true);
  assert.equal(keyLayerRes.reason, "key-layer");
});

test("applyNativeInsetsToRoot writes native CSS variables, sets dataset flags, and deduplicates", () => {
  resetNativeChromeCoreStateForTests();
  const styles = new Map<string, string>();
  let setCalls = 0;
  const fakeRoot = {
    dataset: {} as Record<string, string>,
    style: {
      setProperty(name: string, value: string) {
        setCalls += 1;
        styles.set(name, value);
      },
    },
  } as unknown as HTMLElement;

  const metrics: ChromeMetrics = {
    safeTop: 59,
    safeRight: 0,
    safeBottom: 34,
    safeLeft: 0,
    topBarClearance: 103,
    tabBarClearance: 95,
    toolbarClearance: 0,
    ipadTopBarClearance: 0,
    settingsTopBarClearance: 0,
    keyboardHeight: 0,
    sizeClass: "compact",
    liquidGlassActive: true,
    reduceTransparency: false,
    glassTier: "liquidGlass",
  };

  assert.equal(applyNativeInsetsToRoot(metrics, fakeRoot), true);
  assert.equal(fakeRoot.dataset.nativeInsets, "true");
  assert.equal(fakeRoot.dataset.nativeChrome, "true");
  assert.equal(fakeRoot.dataset.sizeClass, "compact");
  assert.equal(fakeRoot.dataset.liquidGlass, "true");
  assert.equal(styles.get("--native-safe-top"), "59px");
  assert.equal(styles.get("--native-safe-bottom"), "34px");
  assert.equal(styles.get("--native-tabbar-clearance"), "95px");
  assert.equal(styles.get("--native-topbar-clearance"), "103px");
  assert.equal(styles.get("--native-ipad-topbar-clearance"), "0px");

  // Repeating identical metrics performs zero CSS writes.
  const callsAfterFirst = setCalls;
  assert.equal(applyNativeInsetsToRoot(metrics, fakeRoot), false);
  assert.equal(setCalls, callsAfterFirst);

  // Switching to iPad regular updates only changed properties.
  assert.equal(
    applyNativeInsetsToRoot(
      { ...metrics, sizeClass: "regular", tabBarClearance: 0, ipadTopBarClearance: 84 },
      fakeRoot,
    ),
    true,
  );
  assert.equal(fakeRoot.dataset.sizeClass, "regular");
  assert.equal(styles.get("--native-tabbar-clearance"), "0px");
  assert.equal(styles.get("--native-ipad-topbar-clearance"), "84px");
  assert.equal(setCalls, callsAfterFirst + 2);
});

test("sendDrawerGestureMessage forwards to WKScriptMessageHandler when present and no-ops safely otherwise", () => {
  const sent: unknown[] = [];
  const fakeWindow = {
    webkit: {
      messageHandlers: {
        lanternDrawer: {
          postMessage(msg: unknown) {
            sent.push(msg);
          },
        },
      },
    },
  } as unknown as Window;

  const ok = sendDrawerGestureMessage(
    { channel: "drawer", t: "lock", base: 0, originX: 12, travel: 300 },
    fakeWindow,
  );
  assert.equal(ok, true);
  assert.deepEqual(sent, [{ channel: "drawer", t: "lock", base: 0, originX: 12, travel: 300 }]);

  // Absent WebKit bridge returns false without throwing.
  assert.equal(sendDrawerGestureMessage({ channel: "edgeBack", t: "cancel", to: 0 }, {} as Window), false);
});

test("cssColorToHex and resolveThemePayload convert computed RGB tokens cleanly", () => {
  assert.equal(cssColorToHex("rgb(111, 67, 196)", "#000000"), "#6f43c4");
  assert.equal(cssColorToHex("rgba(28, 28, 30, 0.9)", "#000000"), "#1c1c1e");
  assert.equal(cssColorToHex("#abcdef", "#000000"), "#abcdef");
  assert.equal(cssColorToHex("", "#123456"), "#123456");

  const fakeDoc = {
    documentElement: { classList: { contains: (c: string) => c === "dark" } },
    defaultView: {
      getComputedStyle: () => ({
        getPropertyValue: (name: string) => {
          if (name === "--color-accent") return "rgb(148, 112, 221)";
          if (name === "--color-bg-surface") return "rgb(28, 28, 30)";
          if (name === "--color-text-primary") return "rgb(245, 245, 247)";
          return "";
        },
      }),
    },
  } as unknown as Document;

  assert.deepEqual(resolveThemePayload(fakeDoc), {
    scheme: "dark",
    accentHex: "#9470dd",
    surfaceHex: "#1c1c1e",
    textPrimaryHex: "#f5f5f7",
  });
});

test("subscribeKeyLayerDepth reports every push and pop and honors unsubscribe", async () => {
  const bundle = await build({
    entryPoints: ["src/components/layer-stack.ts"],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
  });
  const module = { exports: {} as typeof import("../src/components/layer-stack.ts") };
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    document: {
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const depths: number[] = [];
  const unsub = module.exports.subscribeKeyLayerDepth((d) => depths.push(d));
  const pop1 = module.exports.pushKeyLayer({ onEscape() {} });
  const pop2 = module.exports.pushKeyLayer({ onEscape() {} });
  pop2();
  pop1();
  // Idempotent double pop does not fire again.
  pop1();
  unsub();
  const pop3 = module.exports.pushKeyLayer({ onEscape() {} });
  pop3();

  assert.deepEqual(depths, [1, 2, 1, 0]);
});
