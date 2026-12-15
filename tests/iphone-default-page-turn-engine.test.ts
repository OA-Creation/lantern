import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function loadUseFoliateViewModule() {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/pages/reader/useFoliateView.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    jsx: "automatic",
    plugins: [{
      name: "stub-runtime",
      setup(b) {
        b.onResolve({ filter: /^(?:@tauri-apps\/(?:api|plugin-os)(?:\/.*)?|react-i18next|@floating-ui\/react-dom|.*\/icons\.ts)$/ }, (args) => ({
          path: args.path,
          namespace: "stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            const noop = () => null;
            export default noop;
            export const useTranslation = () => ({ t: (k) => k });
            export const convertFileSrc = (p) => p;
            export const invoke = async () => null;
            export const emit = async () => {};
            export const listen = async () => () => {};
            export const getCurrentWebviewWindow = () => ({ label: "main" });
            export const arch = () => "aarch64";
            export const platform = () => "macos";
            export const ArrowRight = noop;
            export const autoUpdate = noop;
            export const offset = () => ({});
            export const flip = () => ({});
            export const shift = () => ({});
            export const useFloating = () => ({ refs: { setFloating: noop }, elements: {}, floatingStyles: {}, isPositioned: false, x: 0, y: 0 });
          `,
          loader: "js",
        }));
      },
    }],
  });
  const code = result.outputFiles[0].text;
  const encoded = Buffer.from(code, "utf8").toString("base64");
  return import(`data:text/javascript;base64,${encoded}`) as Promise<{
    READER_PAGE_TURN_ENGINE_STORAGE_KEY: string;
    READER_SCROLL_SNAP_STORAGE_KEY: string;
    getDefaultReaderPageTurnEngine: (
      isMobile?: boolean,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => "default" | "scroll-snap" | "native-overlay";
    getReaderPageTurnEngine: (
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem"> | null,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => "default" | "scroll-snap" | "native-overlay";
    setReaderPageTurnEngine: (
      engine: "default" | "scroll-snap" | "native-overlay",
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => "default" | "scroll-snap" | "native-overlay";
    resetReaderPageTurnEngine: (
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => "default" | "scroll-snap" | "native-overlay";
    isReaderScrollSnapEnabled: (
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem"> | null,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => boolean;
    isReaderNativeOverlayEnabled: (
      isMobile?: boolean,
      isIOS?: boolean,
      isPhone?: boolean,
      storage?: Pick<Storage, "getItem"> | null,
    ) => boolean;
    setReaderScrollSnapEnabled: (
      enabled: boolean,
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => boolean;
  }>;
}

const useFoliateViewMod = await loadUseFoliateViewModule();

function makeMemoryStorage() {
  const backing = new Map<string, string>();
  const store: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => { backing.set(key, value); },
    removeItem: (key) => { backing.delete(key); },
  };
  return { backing, store };
}

test("iPhone defaults to scroll-snap while iPad, Android, and desktop stay on default", () => {
  const { store } = makeMemoryStorage();

  // Platform defaults with no localStorage overrides.
  assert.equal(useFoliateViewMod.getDefaultReaderPageTurnEngine(true, true, true), "scroll-snap");
  assert.equal(useFoliateViewMod.getDefaultReaderPageTurnEngine(true, true, false), "default");
  assert.equal(useFoliateViewMod.getDefaultReaderPageTurnEngine(true, false, true), "default");
  assert.equal(useFoliateViewMod.getDefaultReaderPageTurnEngine(false, false, false), "default");

  // iPhone: scroll-snap active by default, native-overlay stays off.
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, true), "scroll-snap");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, true, true), true);
  assert.equal(useFoliateViewMod.isReaderNativeOverlayEnabled(true, true, true, store), false);

  // iPad: unchanged default.
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, false), "default");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, true, false), false);

  // Android: unchanged default.
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, false, true), "default");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, false, true), false);

  // Desktop: unchanged default.
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(false, store, false, false), "default");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(false, store, false, false), false);
});

test("iPhone hidden internal fallback switch persists explicit default and restores platform default on reset", () => {
  const { backing, store } = makeMemoryStorage();

  // Falling back to legacy compositor engine on iPhone MUST persist `"default"`
  // explicitly rather than deleting the key (which would bounce back to scroll-snap).
  assert.equal(useFoliateViewMod.setReaderPageTurnEngine("default", true, store, true, true), "default");
  assert.equal(backing.get(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY), "default");
  assert.equal(backing.has(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY), false);
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, true), "default");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, true, true), false);

  // Resetting clears both keys and restores iPhone's default `"scroll-snap"`.
  assert.equal(useFoliateViewMod.resetReaderPageTurnEngine(true, store, true, true), "scroll-snap");
  assert.equal(backing.has(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY), false);
  assert.equal(backing.has(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY), false);
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, true, true), true);

  // Legacy scroll-snap debug helper disabling on iPhone also persists explicit `"default"`.
  assert.equal(useFoliateViewMod.setReaderScrollSnapEnabled(false, true, store, true, true), false);
  assert.equal(backing.get(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY), "default");
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, true), "default");

  // Direct legacy key falsy values (`"0"`, `"false"`, `"off"`) also act as fallback on iPhone.
  backing.delete(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY);
  for (const falsy of ["0", "false", "off"]) {
    backing.set(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY, falsy);
    assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, true), "default");
  }

  // Internal `"native-overlay"` path remains opt-in only on iPhone.
  assert.equal(useFoliateViewMod.setReaderPageTurnEngine("native-overlay", true, store, true, true), "native-overlay");
  assert.equal(useFoliateViewMod.isReaderNativeOverlayEnabled(true, true, true, store), true);
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, true, true), false);
  // Ignored on iPad, Android, desktop even if set.
  assert.equal(useFoliateViewMod.isReaderNativeOverlayEnabled(true, true, false, store), false);
  assert.equal(useFoliateViewMod.isReaderNativeOverlayEnabled(true, false, true, store), false);
  assert.equal(useFoliateViewMod.isReaderNativeOverlayEnabled(false, true, true, store), false);

  // Restricted storage gracefully falls back to platform default without throwing.
  const brokenStorage = {
    getItem() {
      throw new Error("SecurityError");
    },
  };
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, brokenStorage, true, true), "scroll-snap");
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, brokenStorage, true, false), "default");
});

test("iOS frame rate configuration enables adaptive ProMotion without hardcoding 120 Hz", () => {
  const infoPlist = readFileSync(
    path.join(REPO_ROOT, "src-tauri/gen/apple/lantern_iOS/Info.plist"),
    "utf8",
  );
  const projectYml = readFileSync(
    path.join(REPO_ROOT, "src-tauri/gen/apple/project.yml"),
    "utf8",
  );
  const swiftSrc = readFileSync(
    path.join(REPO_ROOT, "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/PageTurnOverlay.swift"),
    "utf8",
  );
  const lanternDoc = readFileSync(
    path.join(REPO_ROOT, "public/foliate-js/LANTERN.md"),
    "utf8",
  );

  // ProMotion unlock key present in both Info.plist and project.yml.
  assert.match(infoPlist, /<key>CADisableMinimumFrameDurationOnPhone<\/key>\s*<true\/>/);
  assert.match(projectYml, /CADisableMinimumFrameDurationOnPhone:\s*true/);

  // PageTurnOverlay.swift derives frame rate range from screen hardware cap and
  // uses adaptive UIViewPropertyAnimator (never hardcoding CAFrameRateRange to 120).
  assert.match(swiftSrc, /maximumFramesPerSecond/);
  assert.match(swiftSrc, /CAFrameRateRange\(minimum:\s*60,\s*maximum:\s*maxFps,\s*preferred:\s*maxFps\)/);
  assert.equal(/CAFrameRateRange\([^)]*120/.test(swiftSrc), false);

  // LANTERN.md documents the iPhone default and hidden internal fallback switch.
  assert.match(lanternDoc, /iPhone default ON/);
  assert.match(lanternDoc, /__lanternReaderPageTurnEngine\("default"\)/);

  // snapToAlignedPage preserves data-scroll-snap-selecting while a live
  // non-collapsed Range selection exists (e.g., when the selection menu opens).
  const paginatorSrc = readFileSync(
    path.join(REPO_ROOT, "public/foliate-js/paginator.js"),
    "utf8",
  );
  assert.match(
    paginatorSrc,
    /snapToAlignedPage\([\s\S]*?const hasActiveSelection = Boolean\(activeSel && !activeSel\.isCollapsed && activeSel\.type === 'Range'\)\s*\n\s*if \(!hasActiveSelection\) this\.removeAttribute\('data-scroll-snap-selecting'\)/,
  );
});
