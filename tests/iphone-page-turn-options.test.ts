import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { pageTurnAnimationOptions } from "../src/components/reading-mode-options.ts";
import { buildReadingDefaultSettings } from "../src/components/settings/reading-defaults.ts";
import {
  createDefaultReaderSettings,
  DEFAULT_PAGE_TURN_ANIMATION,
  defaultPageTurnAnimationFor,
  IPHONE_DEFAULT_PAGE_TURN_ANIMATION,
  IPHONE_PAGE_TURN_ANIMATIONS,
  migratePageTurnAnimation,
  normalizePageTurnAnimationForDevice,
  PAGE_TURN_ANIMATIONS,
  pageTurnAnimationsFor,
  resolveReaderSettings,
} from "../src/pages/reader/useReaderSettingsSync.ts";
import { isIosPhoneFormFactor, isIosPhoneUserAgent } from "../src/services/platform.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const IPOD_UA = "Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
const NON_IPHONE_UAS = [
  "Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
  "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
] as const;

function withUserAgent<T>(userAgent: string, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { userAgent }, configurable: true, writable: true });
  try {
    return fn();
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
}

test("isIosPhoneUserAgent and isIosPhoneFormFactor match only iPhone/iPod, never iPad, Android, or desktop", () => {
  assert.equal(isIosPhoneUserAgent(IPHONE_UA), true);
  assert.equal(isIosPhoneUserAgent(IPOD_UA), true);
  withUserAgent(IPHONE_UA, () => assert.equal(isIosPhoneFormFactor(), true));
  for (const ua of NON_IPHONE_UAS) {
    assert.equal(isIosPhoneUserAgent(ua), false, ua);
    withUserAgent(ua, () => assert.equal(isIosPhoneFormFactor(), false, ua));
  }
});

test("iPhone exposes only Slide (default) and Page curl while desktop, iPad, and Android keep all four options", () => {
  const en = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/i18n/en.json"), "utf8")) as Record<string, string>;
  const zh = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/i18n/zh.json"), "utf8")) as Record<string, string>;

  assert.deepEqual([...IPHONE_PAGE_TURN_ANIMATIONS], ["slide", "curl"]);
  assert.equal(IPHONE_DEFAULT_PAGE_TURN_ANIMATION, "slide");
  assert.deepEqual([...PAGE_TURN_ANIMATIONS], ["cover", "slide", "curl", "light"]);
  assert.equal(DEFAULT_PAGE_TURN_ANIMATION, "cover");
  assert.deepEqual([...pageTurnAnimationsFor(true)], ["slide", "curl"]);
  assert.deepEqual([...pageTurnAnimationsFor(false)], ["cover", "slide", "curl", "light"]);
  assert.equal(defaultPageTurnAnimationFor(true), "slide");
  assert.equal(defaultPageTurnAnimationFor(false), "cover");

  withUserAgent(IPHONE_UA, () => {
    assert.deepEqual(pageTurnAnimationOptions((k) => zh[k] ?? k), [
      { value: "slide", label: "滑动" },
      { value: "curl", label: "仿真" },
    ]);
    assert.deepEqual(pageTurnAnimationOptions((k) => en[k] ?? k), [
      { value: "slide", label: "Slide" },
      { value: "curl", label: "Page curl" },
    ]);
    assert.equal(createDefaultReaderSettings().pageTurnAnimation, "slide");
    assert.equal(buildReadingDefaultSettings(createDefaultReaderSettings()).page_turn_animation, "slide");
  });

  for (const ua of NON_IPHONE_UAS) {
    withUserAgent(ua, () => {
      assert.deepEqual(pageTurnAnimationOptions((k) => zh[k] ?? k), [
        { value: "cover", label: "覆盖" },
        { value: "slide", label: "滑动" },
        { value: "curl", label: "仿真" },
        { value: "light", label: "轻滑" },
      ]);
      assert.equal(createDefaultReaderSettings().pageTurnAnimation, "cover");
      assert.equal(buildReadingDefaultSettings(createDefaultReaderSettings()).page_turn_animation, "cover");
    });
  }
});

test("iPhone reads legacy cover/light/retired/unknown values as slide without throwing or losing other settings", () => {
  withUserAgent(IPHONE_UA, () => {
    for (const raw of ["cover", "light", "slide", "book", "vertical", "fade", "none", "", undefined, null, "unknown"]) {
      assert.equal(migratePageTurnAnimation(raw), "slide", String(raw));
    }
    assert.equal(migratePageTurnAnimation("curl"), "curl");
    assert.equal(normalizePageTurnAnimationForDevice("cover"), "slide");
    assert.equal(normalizePageTurnAnimationForDevice("light"), "slide");
    assert.equal(normalizePageTurnAnimationForDevice("slide"), "slide");
    assert.equal(normalizePageTurnAnimationForDevice("curl"), "curl");

    const previous = createDefaultReaderSettings();
    const otherGlobals = {
      reader_theme: "dark",
      font_family: "georgia",
      font_size: "20",
      reading_mode: "paginated",
      scroll_chapter_join: "pause",
      show_book_progress: "false",
    };

    for (const stored of ["cover", "light", "book", "fade", "none", "", "corrupt"]) {
      const resolved = resolveReaderSettings(previous, { ...otherGlobals, page_turn_animation: stored });
      assert.equal(resolved.pageTurnAnimation, "slide", stored);
      assert.equal(resolved.theme, "dark");
      assert.equal(resolved.font, "georgia");
      assert.equal(resolved.fontSize, 20);
      assert.equal(resolved.readingMode, "paginated");
      assert.equal(resolved.scrollChapterJoin, "pause");
      assert.equal(resolved.showBookProgress, false);
    }

    assert.equal(resolveReaderSettings(previous, { ...otherGlobals, page_turn_animation: "curl" }).pageTurnAnimation, "curl");
    assert.equal(resolveReaderSettings({ ...previous, pageTurnAnimation: "cover" }, {}).pageTurnAnimation, "slide");
    assert.equal(resolveReaderSettings({ ...previous, pageTurnAnimation: "light" }, {}).pageTurnAnimation, "slide");
    assert.equal(resolveReaderSettings({ ...previous, pageTurnAnimation: "curl" }, {}).pageTurnAnimation, "curl");
  });
});

test("desktop, iPad, and Android preserve all four stored animation values unchanged", () => {
  for (const ua of NON_IPHONE_UAS) {
    withUserAgent(ua, () => {
      const previous = createDefaultReaderSettings();
      for (const style of ["cover", "slide", "curl", "light"] as const) {
        assert.equal(migratePageTurnAnimation(style), style);
        assert.equal(resolveReaderSettings(previous, { page_turn_animation: style }).pageTurnAnimation, style, `${style}@${ua}`);
      }
    });
  }
});

test("page_turn_animation stays device-local so iPhone never overwrites another device's choice via sync", () => {
  const eventsRs = readFileSync(path.join(REPO_ROOT, "src-tauri/src/sync/events.rs"), "utf8");
  const syncFnMatch = eventsRs.match(/pub fn is_syncable_setting\([^)]*\)\s*->\s*bool\s*\{[\s\S]*?\n\}/);
  assert.ok(syncFnMatch, "Expected is_syncable_setting in src-tauri/src/sync/events.rs");
  assert.equal(syncFnMatch[0].includes("page_turn_animation"), false);
});

test("iPhone slide activates native scroll-snap, curl falls back, scrolling stays unchanged, and reduced motion cuts instantly", async () => {
  Object.assign(globalThis, {
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, SHOW_CDATA_SECTION: 8, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    HTMLElement: globalThis.HTMLElement ?? class {},
    customElements: globalThis.customElements ?? { define() {} },
  });
  const { shouldUseNativeScrollSnap } = await import("../public/foliate-js/paginator.js") as {
    shouldUseNativeScrollSnap: (input?: Record<string, unknown>) => boolean;
  };
  const base = { enabled: true, scrolled: false, vertical: false, rtl: false, animated: true, turnStyle: "slide", reducedMotion: false };
  assert.equal(shouldUseNativeScrollSnap(base), true);
  assert.equal(shouldUseNativeScrollSnap({ ...base, turnStyle: "curl" }), false);
  assert.equal(shouldUseNativeScrollSnap({ ...base, scrolled: true }), false);
  assert.equal(shouldUseNativeScrollSnap({ ...base, reducedMotion: true }), false);
  assert.equal(shouldUseNativeScrollSnap({ ...base, animated: false }), false);

  withUserAgent(IPHONE_UA, () => {
    const scrolling = resolveReaderSettings(createDefaultReaderSettings(), { reading_mode: "scrolling", scroll_chapter_join: "pause" });
    assert.equal(scrolling.readingMode, "scrolling");
    assert.equal(scrolling.scrollChapterJoin, "pause");
  });
});
