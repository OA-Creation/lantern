import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import {
  HANDHELD_SHORT_SIDE_MAX_PX,
  MOBILE_COARSE_HANDHELD_QUERY,
  MOBILE_COARSE_POINTER_QUERY,
  MOBILE_DESKTOP_WIDTH_QUERY,
  MOBILE_WIDTH_BREAKPOINT_PX,
  isMobileTouchDevice,
  isMobileTouchDeviceNow,
} from "../src/hooks/useIsMobileShell.ts";
import { scanFile } from "../scripts/check-design.mjs";

const TOUCH_GESTURES_PATH = "src/components/settings/TouchGesturesSettings.tsx";
const TOOLS_SETTINGS_PATH = "src/components/settings/ToolsSettings.tsx";
const READER_BINDINGS_PATH = "src/components/settings/ReaderBindingsSettings.tsx";
const MOBILE_SHELL_HOOK_PATH = "src/hooks/useIsMobileShell.ts";

interface GestureItem {
  id: string;
  title: string;
  hint: string;
  actionLabel?: string;
}

interface LocaleCopy {
  groupLabel: string;
  footnote: string;
  items: GestureItem[];
}

function extractConstFromTsx<T>(filePath: string, constName: string): T {
  const source = readFileSync(filePath, "utf8");
  const tree = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let declaration: ts.VariableDeclaration | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === constName) {
      declaration = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.ok(declaration?.initializer, `Expected const ${constName} in ${filePath}`);
  const js = ts.transpile(`(${declaration.initializer.getText(tree)})`, { target: ts.ScriptTarget.ES2022 });
  return JSON.parse(JSON.stringify(runInNewContext(js))) as T;
}

function withMockBrowser(
  opts: {
    width: number;
    height: number;
    coarsePointer: boolean;
    userAgent: string;
  },
  fn: () => void,
) {
  const prevWindow = globalThis.window;
  const prevNavigator = globalThis.navigator;

  const matchMedia = (query: string): MediaQueryList => {
    let matches = false;
    if (query === MOBILE_DESKTOP_WIDTH_QUERY) {
      matches = opts.width >= MOBILE_WIDTH_BREAKPOINT_PX;
    } else if (query === MOBILE_COARSE_POINTER_QUERY) {
      matches = opts.coarsePointer;
    } else if (query === MOBILE_COARSE_HANDHELD_QUERY) {
      matches = opts.coarsePointer && opts.height < HANDHELD_SHORT_SIDE_MAX_PX;
    }
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    } as MediaQueryList;
  };

  Object.defineProperty(globalThis, "window", {
    value: {
      innerWidth: opts.width,
      innerHeight: opts.height,
      matchMedia,
      addEventListener() {},
      removeEventListener() {},
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: opts.userAgent },
    configurable: true,
    writable: true,
  });

  try {
    fn();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: Window }).window;
    } else {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
        writable: true,
      });
    }
    Object.defineProperty(globalThis, "navigator", {
      value: prevNavigator,
      configurable: true,
      writable: true,
    });
  }
}

describe("[3A] Mobile / touch handheld detection (isMobileTouchDevice)", () => {
  it("detects phone portrait, phone landscape, narrow viewports, and native iOS/Android platforms", () => {
    // Phone portrait 393x852
    assert.equal(
      isMobileTouchDevice({ width: 393, height: 852, coarsePointer: true, isMobilePlatform: false }),
      true,
    );
    // Phone landscape 852x393 with coarse pointer (width >= 768, min < 600)
    assert.equal(
      isMobileTouchDevice({ width: 852, height: 393, coarsePointer: true, isMobilePlatform: false }),
      true,
    );
    // Large Android phone landscape 932x430 with coarse pointer
    assert.equal(
      isMobileTouchDevice({ width: 932, height: 430, coarsePointer: true, isMobilePlatform: false }),
      true,
    );
    // Phone landscape with external fine pointer (phone UA)
    assert.equal(
      isMobileTouchDevice({ width: 852, height: 393, coarsePointer: false, isMobilePlatform: false, isPhone: true }),
      true,
    );
    // Native iOS / Android platform regardless of viewport
    assert.equal(
      isMobileTouchDevice({ width: 1024, height: 768, coarsePointer: true, isMobilePlatform: true }),
      true,
    );
    // Narrow viewport below 768px
    assert.equal(
      isMobileTouchDevice({ width: 640, height: 900, coarsePointer: false, isMobilePlatform: false }),
      true,
    );
  });

  it("keeps desktop wide, split-screen, and short mouse-driven windows on desktop mode", () => {
    // Standard desktop 1280x800
    assert.equal(
      isMobileTouchDevice({ width: 1280, height: 800, coarsePointer: false, isMobilePlatform: false }),
      false,
    );
    // Desktop split-screen 820x620
    assert.equal(
      isMobileTouchDevice({ width: 820, height: 620, coarsePointer: false, isMobilePlatform: false }),
      false,
    );
    // Short mouse-driven desktop window 1000x450
    assert.equal(
      isMobileTouchDevice({ width: 1000, height: 450, coarsePointer: false, isMobilePlatform: false }),
      false,
    );
    // Desktop-class browser tablet 1024x768 (not native mobile platform, min >= 600)
    assert.equal(
      isMobileTouchDevice({ width: 1024, height: 768, coarsePointer: true, isMobilePlatform: false }),
      false,
    );
  });

  it("evaluates isMobileTouchDeviceNow() live against mocked browser viewports", () => {
    withMockBrowser(
      {
        width: 393,
        height: 852,
        coarsePointer: true,
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      },
      () => assert.equal(isMobileTouchDeviceNow(), true),
    );

    withMockBrowser(
      {
        width: 852,
        height: 393,
        coarsePointer: true,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      },
      () => assert.equal(isMobileTouchDeviceNow(), true, "landscape coarse-pointer handheld must be mobile"),
    );

    withMockBrowser(
      {
        width: 915,
        height: 412,
        coarsePointer: false,
        userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36",
      },
      () => assert.equal(isMobileTouchDeviceNow(), true, "Android phone landscape must be mobile"),
    );

    withMockBrowser(
      {
        width: 1280,
        height: 800,
        coarsePointer: false,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      },
      () => assert.equal(isMobileTouchDeviceNow(), false, "desktop 1280x800 must stay desktop"),
    );

    withMockBrowser(
      {
        width: 1000,
        height: 450,
        coarsePointer: false,
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      },
      () => assert.equal(isMobileTouchDeviceNow(), false, "short mouse desktop window must stay desktop"),
    );
  });
});

describe("[3A] TouchGesturesSettings content, hint length budgets, and diagrams", () => {
  const copy = extractConstFromTsx<Record<"zh" | "en", LocaleCopy>>(
    TOUCH_GESTURES_PATH,
    "TOUCH_GESTURES_COPY",
  );
  const expectedIds = [
    "turn-pages",
    "reader-menu",
    "lookup-dismiss",
    "highlight-ask",
    "zoom-illustrations",
    "settings-back",
  ];

  it("covers all 6 mobile touch gestures in both zh and en with zero desktop keyboard symbols", () => {
    assert.equal(copy.zh.groupLabel, "触控与手势");
    assert.equal(copy.en.groupLabel, "Touch & gestures");

    const forbiddenKeyboardBadge = /⌘|⌃|⌥|⇧|\bCtrl\b|\bAlt\b|\bCmd\b|\bSpace\b|←|→|ArrowLeft|ArrowRight|\bF2\b/;

    for (const lang of ["zh", "en"] as const) {
      const locale = copy[lang];
      assert.deepEqual(
        locale.items.map((item) => item.id),
        expectedIds,
        `${lang} must define all 6 gestures in canonical order`,
      );
      assert.equal(
        forbiddenKeyboardBadge.test(locale.groupLabel) || forbiddenKeyboardBadge.test(locale.footnote),
        false,
        `${lang} header/footnote must not show desktop keyboard badges`,
      );
      for (const item of locale.items) {
        assert.ok(item.title.trim().length > 0);
        assert.ok(item.hint.trim().length > 0);
        assert.equal(
          forbiddenKeyboardBadge.test(`${item.title} ${item.hint} ${item.actionLabel ?? ""}`),
          false,
          `${lang} gesture "${item.id}" must not contain desktop keyboard badges`,
        );
      }
    }

    assert.equal(copy.zh.items[0].actionLabel, "单手翻页区");
    assert.equal(copy.en.items[0].actionLabel, "One-hand zones");
  });

  it("keeps every .settings-hint within strict character budgets (<= 18 zh / <= 42 en)", () => {
    for (const item of copy.zh.items) {
      assert.ok(
        item.hint.length <= 18,
        `zh hint for "${item.id}" is ${item.hint.length} chars (max 18): "${item.hint}"`,
      );
    }
    for (const item of copy.en.items) {
      assert.ok(
        item.hint.length <= 42,
        `en hint for "${item.id}" is ${item.hint.length} chars (max 42): "${item.hint}"`,
      );
    }
  });

  it("renders inline SVG diagrams for every gesture and links turn-pages to reading/paging", () => {
    const source = readFileSync(TOUCH_GESTURES_PATH, "utf8");
    for (const id of expectedIds) {
      assert.match(source, new RegExp(`case\\s+"${id}"`), `GestureDiagram must render SVG for "${id}"`);
    }
    assert.match(source, /openSettings\(\{\s*section:\s*"reading",\s*view:\s*"paging"\s*\}\)/);
    assert.match(source, /<SettingsGroup\b/);
    assert.match(source, /className="settings-row\b/);
    assert.match(source, /className="settings-title"/);
    assert.match(source, /className="settings-hint\b/);
    assert.match(source, /data-touch-gestures-settings="true"/);
  });
});

describe("[3A] Separation in ToolsSettings and ReaderBindingsSettings", () => {
  it("switches tools/bindings to TouchGesturesSettings on mobile and keeps ReaderBindingsSettings on desktop", () => {
    const toolsSource = readFileSync(TOOLS_SETTINGS_PATH, "utf8");
    assert.match(toolsSource, /import\s+\{\s*useIsMobileShell\s*\}\s+from\s+"\.\.\/\.\.\/hooks\/useIsMobileShell"/);
    assert.match(toolsSource, /import\s+TouchGesturesSettings\s+from\s+"\.\/TouchGesturesSettings"/);
    assert.match(toolsSource, /const\s+isMobileTouch\s*=\s*useIsMobileShell\(\)/);
    assert.match(
      toolsSource,
      /\{view === "bindings" && \(\s*<div>\s*\{isMobileTouch \? \(\s*<TouchGesturesSettings \/>\s*\) : \(\s*<ReaderBindingsSettings\b/,
      "ToolsSettings view='bindings' must render TouchGesturesSettings on mobile and ReaderBindingsSettings on desktop",
    );
  });

  it("guards ReaderBindingsSettings directly on mobile so keyboard recorder and table never render", () => {
    const bindingsSource = readFileSync(READER_BINDINGS_PATH, "utf8");
    assert.match(bindingsSource, /import\s+\{\s*useIsMobileShell\s*\}\s+from\s+"\.\.\/\.\.\/hooks\/useIsMobileShell"/);
    assert.match(bindingsSource, /import\s+TouchGesturesSettings\s+from\s+"\.\/TouchGesturesSettings"/);
    assert.match(bindingsSource, /if\s*\(\s*isMobileTouch\s*\|\|\s*recording === null\s*\)\s*return;/);
    assert.match(bindingsSource, /if\s*\(\s*isMobileTouch\s*\)\s*\{\s*return\s+<TouchGesturesSettings \/>;\s*\}/);
  });

  it("hides desktop-only menu shortcuts, double-click, and triple-click rows in ToolsSettings interaction view on mobile", () => {
    const toolsSource = readFileSync(TOOLS_SETTINGS_PATH, "utf8");
    assert.match(
      toolsSource,
      /\{!isNarrow && !isMobileTouch && \([\s\S]*?settings\.lookup\.doubleClick/,
      "double-click lookup must be hidden on mobile touch shells",
    );
    assert.match(
      toolsSource,
      /\{!isMobileTouch && \([\s\S]*?settings\.lookup\.tripleClick/,
      "triple-click select must be hidden on mobile touch shells",
    );
    assert.match(
      toolsSource,
      /\{!isMobileTouch && \([\s\S]*?settings\.lookup\.menuShortcuts/,
      "menu keyboard shortcuts toggle must be hidden on mobile touch shells",
    );
    const mobileInteraction = extractConstFromTsx<
      Record<"zh" | "en", { groupLabel: string; tapLookupLabel: string; privacyHint: string }>
    >(TOOLS_SETTINGS_PATH, "MOBILE_INTERACTION_COPY");
    assert.equal(mobileInteraction.zh.tapLookupLabel, "轻点查词");
    assert.equal(mobileInteraction.en.tapLookupLabel, "Tap to look up");
    assert.ok(!/Click|click|鼠标|三击/.test(mobileInteraction.en.privacyHint));
    assert.ok(!/三击|快捷键/.test(mobileInteraction.zh.privacyHint));
  });

  it("renders touch icon and touch subtitle on mobile Advanced bindings row while keeping desktop unchanged", () => {
    const settingsModalSource = readFileSync("src/components/SettingsModal.tsx", "utf8");
    const zh = JSON.parse(readFileSync("src/i18n/zh.json", "utf8")) as Record<string, string>;
    const en = JSON.parse(readFileSync("src/i18n/en.json", "utf8")) as Record<string, string>;
    assert.match(settingsModalSource, /import\s+\{\s*useIsMobileShell\s*\}\s+from\s+"\.\.\/hooks\/useIsMobileShell"/);
    assert.match(settingsModalSource, /Hand\s*\}\s*from\s+"\.\/icons\.ts"/);
    assert.match(settingsModalSource, /settings\.advanced\.touchGesturesSubtitle/);
    assert.match(settingsModalSource, /isMobileTouchBindingsPane\(pane\)\s*\?\s*Hand\s*:\s*pane\.icon/);
    assert.ok(zh["settings.advanced.touchGesturesSubtitle"], "zh touchGesturesSubtitle must exist");
    assert.ok(en["settings.advanced.touchGesturesSubtitle"], "en touchGesturesSubtitle must exist");
    assert.ok(!/按键|键盘|鼠标/.test(zh["settings.advanced.touchGesturesSubtitle"]));
    assert.ok(!/key|click|mouse/i.test(en["settings.advanced.touchGesturesSubtitle"]));
  });

  it("keeps all touched and created source files 100% clean under check-design rules", () => {
    for (const file of [
      TOUCH_GESTURES_PATH,
      TOOLS_SETTINGS_PATH,
      READER_BINDINGS_PATH,
      MOBILE_SHELL_HOOK_PATH,
    ]) {
      const hits = scanFile(file, readFileSync(file, "utf8"));
      assert.deepEqual(hits, {}, `${file} must have zero design-spec violations`);
    }
  });
});
