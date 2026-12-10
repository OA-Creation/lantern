import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  COARSE_LANDSCAPE_QUERY,
  DESKTOP_WIDTH_QUERY,
  PHONE_SHORT_SIDE_MAX_PX,
  isNarrowNow,
  isNarrowViewport,
} from "../src/hooks/useIsNarrow.ts";

const repoFile = (path: string) => new URL(`../${path}`, import.meta.url);
const readRepo = (path: string) => readFile(repoFile(path), "utf8");

function withMockViewport(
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
    if (query === DESKTOP_WIDTH_QUERY) {
      matches = opts.width >= 768;
    } else if (query === COARSE_LANDSCAPE_QUERY) {
      matches = opts.height <= 500 && opts.coarsePointer;
    } else if (query.includes("max-height")) {
      matches = opts.height < PHONE_SHORT_SIDE_MAX_PX;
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

describe("[B-P1-1] phone landscape detection & form-factor boundaries", () => {
  it("keeps desktop wide/split/short mouse viewports and iPad wide, while classifying phone landscape as narrow", () => {
    // iPhone landscape 852x393 with coarse pointer (even under generic headless UA)
    assert.equal(
      isNarrowViewport({
        desktopWidth: true,
        coarseLandscape: true,
        isPhone: false,
        viewportWidth: 852,
        viewportHeight: 393,
      }),
      true,
    );

    // iPhone landscape 852x393 with phone UA even when pointer is fine (external mouse)
    assert.equal(
      isNarrowViewport({
        desktopWidth: true,
        coarseLandscape: false,
        isPhone: true,
        viewportWidth: 852,
        viewportHeight: 393,
      }),
      true,
    );

    // Large Android phone landscape 915x412
    assert.equal(
      isNarrowViewport({
        desktopWidth: true,
        coarseLandscape: true,
        isPhone: true,
        viewportWidth: 915,
        viewportHeight: 412,
      }),
      true,
    );

    // Desktop 1280x800 -> wide
    assert.equal(
      isNarrowViewport({
        desktopWidth: true,
        coarseLandscape: false,
        isPhone: false,
        viewportWidth: 1280,
        viewportHeight: 800,
      }),
      false,
    );

    // Desktop narrow split 820x620 -> wide
    assert.equal(
      isNarrowViewport({
        desktopWidth: true,
        coarseLandscape: false,
        isPhone: false,
        viewportWidth: 820,
        viewportHeight: 620,
      }),
      false,
    );

    // Short mouse-driven desktop window 1000x450 -> still wide
    assert.equal(
      isNarrowViewport({
        desktopWidth: true,
        coarseLandscape: false,
        isPhone: false,
        viewportWidth: 1000,
        viewportHeight: 450,
      }),
      false,
    );

    // Desktop window dragged below 768px -> narrow
    assert.equal(
      isNarrowViewport({
        desktopWidth: false,
        coarseLandscape: false,
        isPhone: false,
        viewportWidth: 600,
        viewportHeight: 800,
      }),
      true,
    );

    // iPad 1024x768 (coarse pointer, tall enough, non-phone UA) -> wide
    assert.equal(
      isNarrowViewport({
        desktopWidth: true,
        coarseLandscape: false,
        isPhone: false,
        viewportWidth: 1024,
        viewportHeight: 768,
      }),
      false,
    );
  });

  it("evaluates isNarrowNow() live against mocked window.matchMedia & navigator.userAgent", () => {
    withMockViewport(
      {
        width: 852,
        height: 393,
        coarsePointer: true,
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      },
      () => assert.equal(isNarrowNow(), true, "iPhone 852x393 landscape must stay narrow"),
    );

    withMockViewport(
      {
        width: 852,
        height: 393,
        coarsePointer: true,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      },
      () => assert.equal(isNarrowNow(), true, "coarse-pointer 852x393 headless mobile simulation must stay narrow"),
    );

    withMockViewport(
      {
        width: 852,
        height: 393,
        coarsePointer: false,
        userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36",
      },
      () => assert.equal(isNarrowNow(), true, "Android phone landscape must stay narrow even with fine pointer"),
    );

    withMockViewport(
      {
        width: 1280,
        height: 800,
        coarsePointer: false,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      },
      () => assert.equal(isNarrowNow(), false, "desktop 1280x800 must stay wide"),
    );

    withMockViewport(
      {
        width: 820,
        height: 620,
        coarsePointer: false,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      },
      () => assert.equal(isNarrowNow(), false, "desktop split 820x620 must stay wide"),
    );

    withMockViewport(
      {
        width: 1024,
        height: 768,
        coarsePointer: true,
        userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)",
      },
      () => assert.equal(isNarrowNow(), false, "iPad 1024x768 must stay wide"),
    );
  });

  it("hides desktop keyboard shortcut badge on iOS and Android in NavRail", async () => {
    const navRail = await readRepo("src/components/NavRail.tsx");
    assert.match(
      navRail,
      /platform\.id === "ios"\s*\|\|\s*platform\.id === "android"/,
      "NavRail must explicitly guard against iOS and Android showing Ctrl K",
    );
    assert.match(navRail, /searchShortcut && <span>\{searchShortcut\}<\/span>/);
  });

  it("aligns phone-landscape CSS rules and horizontal safe areas in src/index.css", async () => {
    const css = await readRepo("src/index.css");
    const landscapeBlock = /@media \(max-height: 500px\) and \(pointer: coarse\) \{([\s\S]*?)\n\}/.exec(css);
    assert.ok(landscapeBlock, "src/index.css must define a phone-landscape coarse-pointer block");
    assert.match(landscapeBlock[1], /--spacing-page:\s*16px/);
    assert.match(landscapeBlock[1], /\.phone-drawer-root button\.toolbar-search\.hidden/);
    assert.match(landscapeBlock[1], /padding-left:\s*var\(--spacing-safe-left\)/);
    assert.match(landscapeBlock[1], /padding-right:\s*var\(--spacing-safe-right\)/);
  });
});

describe("[B-P2-1] coarse-pointer touch target contracts", () => {
  it("expands Toggle touch hit target via ::after without bloating the h-6 w-11 visual track", async () => {
    const toggle = await readRepo("src/components/ui/Toggle.tsx");
    assert.match(toggle, /track:\s*"h-6 w-11"/);
    assert.match(toggle, /touch:after:content-\[''\]/);
    assert.match(toggle, /touch:after:absolute/);
    assert.match(toggle, /touch:after:-inset-2/);
  });

  it("gives SpeechSettings preset buttons and coarse-pointer range sliders >= 36px touch targets", async () => {
    const speech = await readRepo("src/components/settings/SpeechSettings.tsx");
    assert.match(speech, /touch:h-9/);
    assert.match(speech, /touch:min-w-9/);

    const css = await readRepo("src/index.css");
    assert.match(
      css,
      /input\[type="range"\]\s*\{[\s\S]*?height:\s*36px;[\s\S]*?background-clip:\s*content-box;/,
      "coarse-pointer range inputs must provide a 36px touch band while keeping a slim painted track",
    );
    assert.match(
      css,
      /\.segmented\s*\{\s*height:\s*42px;\s*\}\s*\.segmented > button\s*\{\s*height:\s*36px;\s*\}/,
      "coarse-pointer segmented controls must give buttons a 36px touch height",
    );
  });

  it("keeps ReaderSettings controls >= 36px on coarse pointers and applies horizontal safe insets", async () => {
    const readerSettings = await readRepo("src/components/ReaderSettings.tsx");
    assert.match(readerSettings, /pl-safe-left pr-safe-right/);
    assert.match(readerSettings, /touch:h-9/);
    // Both A- and A+ font-size buttons reach 44px on coarse pointers.
    const fontStepperHits = readerSettings.match(/h-(?:7|9) touch:h-11/g) ?? [];
    assert.equal(fontStepperHits.length, 2, "both A- and A+ buttons must expand to h-11 under touch:");
    assert.match(readerSettings, /touch:min-h-11 touch:min-w-10/);
  });

  it("anchors useSyncActivity startup quiet window after first mount with CI headroom", async () => {
    const syncActivity = await readRepo("src/hooks/useSyncActivity.ts");
    const match = /STARTUP_QUIET_MS\s*=\s*([\d_]+)/.exec(syncActivity);
    assert.ok(match, "useSyncActivity.ts must define STARTUP_QUIET_MS");
    const quietMs = Number(match[1].replaceAll("_", ""));
    assert.ok(quietMs >= 5_000, `STARTUP_QUIET_MS (${quietMs}) must stay >= 5000ms for CI cold-start headroom`);
    assert.match(
      syncActivity,
      /if\s*\(quietUntil === null\)\s*quietUntil = now \+ STARTUP_QUIET_MS/,
      "quiet window must anchor on first mount rather than module load",
    );
  });
});
