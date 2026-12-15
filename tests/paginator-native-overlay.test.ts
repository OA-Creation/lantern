// @browser-test
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
  buildHeadlessChromeArgs,
  CDP_CALL_TIMEOUT_MS,
  CHROME_STARTUP_TIMEOUT_MS,
  stopHeadlessChrome,
  waitForBrowserWsUrl,
} from "./headless-chrome-helper.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

Object.assign(globalThis, {
  NodeFilter: {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    SHOW_CDATA_SECTION: 8,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  },
  HTMLElement: globalThis.HTMLElement ?? class {},
  customElements: globalThis.customElements ?? { define() {} },
});

const paginatorMod = await import("../public/foliate-js/paginator.js") as {
  shouldUseNativePageTurnOverlay: (input?: {
    enabled?: boolean;
    bridgeAvailable?: boolean;
    scrolled?: boolean;
    vertical?: boolean;
    rtl?: boolean;
    animated?: boolean;
    turnStyle?: string;
    reducedMotion?: boolean;
  }) => boolean;
  resolveNativeOverlayPageKey: (input?: {
    index?: number;
    page?: number;
    pages?: number;
    stride?: number;
  }) => string;
};

async function loadUseFoliateViewHelpers() {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/pages/reader/useFoliateView.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    jsx: "automatic",
    plugins: [{
      name: "stub-runtime-only",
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
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return await import(dataUrl) as {
    READER_PAGE_TURN_ENGINE_STORAGE_KEY: string;
    READER_PAGE_TURN_ENGINE_EVENT: string;
    READER_SCROLL_SNAP_STORAGE_KEY: string;
    getReaderPageTurnEngine: (
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem"> | null,
    ) => "default" | "scroll-snap" | "native-overlay";
    setReaderPageTurnEngine: (
      engine: "default" | "scroll-snap" | "native-overlay",
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
    ) => "default" | "scroll-snap" | "native-overlay";
    isReaderScrollSnapEnabled: (
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem"> | null,
    ) => boolean;
    isReaderNativeOverlayEnabled: (
      isMobile?: boolean,
      isIOS?: boolean,
      isPhone?: boolean,
      storage?: Pick<Storage, "getItem"> | null,
    ) => boolean;
    syncRendererExperimentalPageTurn: (
      renderer: { toggleAttribute?(name: string, force?: boolean): boolean } | null | undefined,
      options?: { scrollSnap?: boolean; nativeOverlay?: boolean },
    ) => "default" | "scroll-snap" | "native-overlay";
  };
}

const useFoliateViewMod = await loadUseFoliateViewHelpers();

test("shouldUseNativePageTurnOverlay is default OFF and automatically falls back for unsupported modes", () => {
  assert.equal(paginatorMod.shouldUseNativePageTurnOverlay(), false);
  assert.equal(
    paginatorMod.shouldUseNativePageTurnOverlay({ enabled: true, bridgeAvailable: false, turnStyle: "cover" }),
    false,
  );
  assert.equal(
    paginatorMod.shouldUseNativePageTurnOverlay({ enabled: false, bridgeAvailable: true, turnStyle: "cover" }),
    false,
  );

  for (const turnStyle of ["cover", "slide", "light"]) {
    assert.equal(
      paginatorMod.shouldUseNativePageTurnOverlay({
        enabled: true,
        bridgeAvailable: true,
        scrolled: false,
        vertical: false,
        rtl: false,
        animated: true,
        turnStyle,
        reducedMotion: false,
      }),
      true,
      `expected native-overlay active for turnStyle=${turnStyle}`,
    );
  }

  assert.equal(
    paginatorMod.shouldUseNativePageTurnOverlay({ enabled: true, bridgeAvailable: true, turnStyle: "curl" }),
    false,
  );
  assert.equal(
    paginatorMod.shouldUseNativePageTurnOverlay({ enabled: true, bridgeAvailable: true, scrolled: true, turnStyle: "slide" }),
    false,
  );
  assert.equal(
    paginatorMod.shouldUseNativePageTurnOverlay({ enabled: true, bridgeAvailable: true, vertical: true, turnStyle: "slide" }),
    false,
  );
  assert.equal(
    paginatorMod.shouldUseNativePageTurnOverlay({ enabled: true, bridgeAvailable: true, rtl: true, turnStyle: "slide" }),
    false,
  );
  assert.equal(
    paginatorMod.shouldUseNativePageTurnOverlay({ enabled: true, bridgeAvailable: true, animated: false, turnStyle: "slide" }),
    false,
  );
  assert.equal(
    paginatorMod.shouldUseNativePageTurnOverlay({ enabled: true, bridgeAvailable: true, reducedMotion: true, turnStyle: "slide" }),
    false,
  );
});

test("resolveNativeOverlayPageKey produces deterministic cache keys and rejects unmeasured layouts", () => {
  assert.equal(paginatorMod.resolveNativeOverlayPageKey({ index: 2, page: 3, pages: 12, stride: 390.6 }), "2:3:12:390");
  assert.equal(paginatorMod.resolveNativeOverlayPageKey({ index: -1, page: 1, pages: 5, stride: 390 }), "");
  assert.equal(paginatorMod.resolveNativeOverlayPageKey({ index: 0, page: 1, pages: 0, stride: 390 }), "");
  assert.equal(paginatorMod.resolveNativeOverlayPageKey({ index: 0, page: 1, pages: 5, stride: 0 }), "");
});

test("unified page-turn engine switch defaults to default, stays mobile/iPhone gated, and stays compatible with Day 5 key", () => {
  const backing = new Map<string, string>();
  const mockStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => { backing.set(key, value); },
    removeItem: (key) => { backing.delete(key); },
  };

  // Default state is OFF everywhere.
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, mockStorage), "default");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, mockStorage), false);
  assert.equal(useFoliateViewMod.isReaderNativeOverlayEnabled(true, true, true, mockStorage), false);

  // Legacy Day 5 key still resolves cleanly to "scroll-snap".
  backing.set(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY, "1");
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, mockStorage), "scroll-snap");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, mockStorage), true);
  assert.equal(useFoliateViewMod.isReaderNativeOverlayEnabled(true, true, true, mockStorage), false);
  // Desktop always ignores it.
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(false, mockStorage), "default");

  // Switching to "native-overlay" clears legacy Day 5 key and only activates on iPhone.
  assert.equal(useFoliateViewMod.setReaderPageTurnEngine("native-overlay", true, mockStorage), "native-overlay");
  assert.equal(backing.get(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY), "native-overlay");
  assert.equal(backing.has(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY), false);
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, mockStorage), false);
  assert.equal(useFoliateViewMod.isReaderNativeOverlayEnabled(true, true, true, mockStorage), true);
  // iPad (isPhone=false), Android (isIOS=false), and desktop (isMobile=false) stay OFF.
  assert.equal(useFoliateViewMod.isReaderNativeOverlayEnabled(true, true, false, mockStorage), false);
  assert.equal(useFoliateViewMod.isReaderNativeOverlayEnabled(true, false, true, mockStorage), false);
  assert.equal(useFoliateViewMod.isReaderNativeOverlayEnabled(false, true, true, mockStorage), false);

  // Switching to "scroll-snap" sets both unified and legacy keys.
  assert.equal(useFoliateViewMod.setReaderPageTurnEngine("scroll-snap", true, mockStorage), "scroll-snap");
  assert.equal(backing.get(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY), "scroll-snap");
  assert.equal(backing.get(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY), "1");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, mockStorage), true);

  // Switching back to "default" clears both keys.
  assert.equal(useFoliateViewMod.setReaderPageTurnEngine("default", true, mockStorage), "default");
  assert.equal(backing.has(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY), false);
  assert.equal(backing.has(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY), false);

  // Mutually exclusive renderer attribute sync.
  const attrs = new Set<string>();
  const fakeRenderer = {
    toggleAttribute(name: string, force?: boolean) {
      if (force) attrs.add(name);
      else attrs.delete(name);
      return attrs.has(name);
    },
  };
  assert.equal(
    useFoliateViewMod.syncRendererExperimentalPageTurn(fakeRenderer, { scrollSnap: false, nativeOverlay: true }),
    "native-overlay",
  );
  assert.equal(attrs.has("native-overlay"), true);
  assert.equal(attrs.has("scroll-snap"), false);

  assert.equal(
    useFoliateViewMod.syncRendererExperimentalPageTurn(fakeRenderer, { scrollSnap: true, nativeOverlay: true }),
    "scroll-snap",
  );
  assert.equal(attrs.has("scroll-snap"), true);
  assert.equal(attrs.has("native-overlay"), false);

  assert.equal(
    useFoliateViewMod.syncRendererExperimentalPageTurn(fakeRenderer, { scrollSnap: false, nativeOverlay: false }),
    "default",
  );
  assert.equal(attrs.size, 0);
});

test("PageTurnOverlay.swift and ReadingSettings enforce iPhone-only, zero-glass, and mobile-only settings contracts", () => {
  const swiftSrc = readFileSync(
    path.join(REPO_ROOT, "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/PageTurnOverlay.swift"),
    "utf8",
  );
  const coordSrc = readFileSync(
    path.join(REPO_ROOT, "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeChromeCoordinator.swift"),
    "utf8",
  );
  const settingsSrc = readFileSync(
    path.join(REPO_ROOT, "src/components/settings/ReadingSettings.tsx"),
    "utf8",
  );
  const zhJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/i18n/zh.json"), "utf8")) as Record<string, string>;
  const enJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/i18n/en.json"), "utf8")) as Record<string, string>;

  // Dynamic registration in NativeChromeCoordinator without adding extra Rust IPC.
  assert.match(coordSrc, /"PageTurnOverlay"/);
  assert.match(swiftSrc, /@objc\(PageTurnOverlay\)/);
  assert.match(swiftSrc, /ChromeOverlayModule/);

  // Strictly iPhone-only, reader-only, and default disabled.
  assert.match(swiftSrc, /UIDevice\.current\.userInterfaceIdiom == \.phone/);
  assert.match(swiftSrc, /coordinator\?\.isReaderMode == true/);
  assert.match(swiftSrc, /private var isConfigEnabled = false/);

  // Core Day 4 primitives: resizableSnapshotView + takeSnapshot + UIViewPropertyAnimator.
  assert.match(swiftSrc, /resizableSnapshotView\(/);
  assert.match(swiftSrc, /takeSnapshot\(with:/);
  assert.match(swiftSrc, /UIViewPropertyAnimator\(/);
  assert.match(swiftSrc, /UISpringTimingParameters\(/);

  // Zero-glass hard invariant: no glass or blur effect types in PageTurnOverlay.swift.
  assert.equal(/\bUIGlassEffect\b|\bUIGlassContainerEffect\b|\bUIBlurEffect\b|\bUIVisualEffectView\b/.test(swiftSrc), false);

  // ReadingSettings gates the experimental selector strictly on `platform.isMobile`.
  assert.match(settingsSrc, /platform\.isMobile && \(\s*<Row[\s\S]*experimentalPageTurnEngine/);

  // Bilingual copy present and non-empty.
  for (const key of [
    "settings.layout.experimentalPageTurnEngine",
    "settings.layout.experimentalPageTurnEngineHint",
    "settings.layout.pageTurnEngine.default",
    "settings.layout.pageTurnEngine.scrollSnap",
    "settings.layout.pageTurnEngine.nativeOverlay",
  ]) {
    assert.ok(typeof zhJson[key] === "string" && zhJson[key].length > 0, `missing zh key: ${key}`);
    assert.ok(typeof enJson[key] === "string" && enJson[key].length > 0, `missing en key: ${key}`);
  }
});

// ── Live Headless Chromium Verification of Paginator Native-Overlay Bridge ──

function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }

  static async connect(url: string): Promise<CdpClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (err) => reject(new Error(String(err))), { once: true });
    });
    return new CdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, CDP_CALL_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    this.ws.close();
  }
}

function startStaticServer(): Promise<{ server: Server; url: string }> {
  const mimeByExt: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
  };
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/harness.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  html, body { margin: 0; padding: 0; width: 390px; height: 844px; overflow: hidden; background: #fbf8f1; }
  foliate-paginator { display: block; width: 390px; height: 760px; margin-top: 42px; }
</style>
</head>
<body>
<script type="module" src="/public/foliate-js/paginator.js"></script>
</body>
</html>`);
        return;
      }
      const rel = urlPath.replace(/^\/+/, "");
      const full = path.join(REPO_ROOT, rel);
      if (!full.startsWith(REPO_ROOT) || !existsSync(full)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(full);
      res.writeHead(200, { "Content-Type": mimeByExt[ext] ?? "application/octet-stream" });
      res.end(readFileSync(full));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("paginator native-overlay bridge handles drag/commit, cancel, cross-chapter, selection lock, Ranges <= 2 budget, and fallbacks in headless Chromium", async (t) => {
  const chromeBin = findChrome();
  if (!chromeBin) {
    t.skip("Chromium binary not found");
    return;
  }

  const { server, url } = await startStaticServer();
  const userDataDir = await mkdtemp(path.join(tmpdir(), "lantern-native-overlay-"));
  const chrome: ChildProcess = spawn(
    chromeBin,
    buildHeadlessChromeArgs(userDataDir, ["--window-size=390,844"]),
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let cdp: CdpClient | null = null;
  try {
    const wsUrl = await waitForBrowserWsUrl(chrome, userDataDir, CHROME_STARTUP_TIMEOUT_MS);
    cdp = await CdpClient.connect(wsUrl);
    const { targetId } = (await cdp.send("Target.createTarget", { url: `${url}/harness.html` })) as { targetId: string };
    const { sessionId } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    }, sessionId);

    const evalInPage = async <T>(expression: string): Promise<T> => {
      const res = (await cdp!.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId)) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation failed");
      }
      return res.result?.value as T;
    };

    const result = await evalInPage<{
      offHasActiveAttr: boolean;
      offBridgeInstalled: boolean;
      offMessageCount: number;
      onHasActiveAttr: boolean;
      onBridgeInstalled: boolean;
      initialPage: number;
      afterCommitPage: number;
      afterCommitLanded: boolean;
      commitRangesCreated: number;
      cancelKeptPage: number;
      cancelConfirmed: boolean;
      prepareNeighborReady: boolean;
      selectionMessages: boolean[];
      crossNextSection: number;
      crossNextPage: number;
      crossPrevSection: number;
      programmaticPage: number;
      longChapterPages: number;
      longChapterMaxRanges: number;
      curlFallbackInactive: boolean;
      scrolledFallbackInactive: boolean;
    }>(`(async () => {
      await customElements.whenDefined('foliate-paginator');

      const messages = [];
      window.webkit = {
        messageHandlers: {
          lanternPageTurn: {
            postMessage(msg) {
              messages.push(JSON.parse(JSON.stringify(msg)));
              // Simulate Swift immediately echoing onCommit for programmatic turns.
              if (msg && msg.t === 'turn' && window.__lanternPageTurnOverlay) {
                setTimeout(() => {
                  window.__lanternPageTurnOverlay.onCommit(msg.token, msg.dir);
                }, 8);
              }
            },
          },
        },
      };

      const makeChapterUrl = (title, paragraphs) => {
        const body = Array.from({ length: paragraphs }, (_, i) =>
          '<p>[' + title + ' P' + (i + 1) + '] Lantern native UIKit 120Hz page-turn overlay test paragraph with steady English prose for deterministic column pagination across multiple screens.</p>'
        ).join('\\n');
        const html = '<!doctype html><html><head><meta charset="utf-8"><style>body{font:18px/1.6 Georgia,serif;margin:0;background:#fbf8f1;color:#222;}</style></head><body><h1>' + title + '</h1>' + body + '</body></html>';
        return URL.createObjectURL(new Blob([html], { type: 'text/html' }));
      };

      const sections = [
        { load: async () => makeChapterUrl('Chapter 1', 20), unload() {} },
        { load: async () => makeChapterUrl('Chapter 2', 120), unload() {} },
      ];

      const p = document.createElement('foliate-paginator');
      p.setAttribute('animated', '');
      p.setAttribute('turn-style', 'cover');
      p.setAttribute('max-column-count', '1');
      p.setAttribute('margin', '24px');
      p.setAttribute('gap', '4%');
      document.body.append(p);
      p.open({ dir: 'ltr', sections });
      await p.goTo({ index: 0, anchor: 0 });
      await new Promise(r => setTimeout(r, 80));

      // 1. Default OFF: zero native-overlay activity.
      const offHasActiveAttr = p.hasAttribute('data-native-overlay-active');
      const offBridgeInstalled = Boolean(window.__lanternPageTurnOverlay);
      const offMessageCount = messages.length;

      // 2. Enable native-overlay.
      p.setAttribute('native-overlay', '');
      await new Promise(r => setTimeout(r, 40));
      const onHasActiveAttr = p.hasAttribute('data-native-overlay-active');
      const onBridgeInstalled = Boolean(window.__lanternPageTurnOverlay);
      const initialPage = p.page;

      // 3. Simulate onPrepare -> neighborReady + onCancel (halfway cancel).
      messages.length = 0;
      window.__lanternPageTurnOverlay.onPrepare(101, 1);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const prepareNeighborReady = messages.some(m => m.t === 'neighborReady' && m.token === 101);
      window.__lanternPageTurnOverlay.onCancel(101);
      await new Promise(r => setTimeout(r, 20));
      const cancelKeptPage = p.page;
      const cancelConfirmed = messages.some(m => m.t === 'cancelled' && m.token === 101);

      // 4. Simulate onCommit (+1) and count live Ranges created during page turn.
      const doc0 = p.getContents()[0].doc;
      let rangeCount = 0;
      const origCreateRange = doc0.createRange.bind(doc0);
      doc0.createRange = () => { rangeCount++; return origCreateRange(); };

      messages.length = 0;
      rangeCount = 0;
      window.__lanternPageTurnOverlay.onCommit(102, 1);
      await new Promise(r => setTimeout(r, 80));
      const afterCommitPage = p.page;
      const afterCommitLanded = messages.some(m => m.t === 'landed' && m.token === 102);
      const commitRangesCreated = rangeCount;
      doc0.createRange = origCreateRange;

      // 5. Programmatic next() turn routes through native overlay bridge.
      await p.next();
      await new Promise(r => setTimeout(r, 80));
      const programmaticPage = p.page;

      // 6. Selection active lock & unlock.
      messages.length = 0;
      const sel = doc0.getSelection();
      const firstP = doc0.querySelector('p');
      const rSel = doc0.createRange();
      rSel.selectNodeContents(firstP);
      sel.removeAllRanges();
      sel.addRange(rSel);
      doc0.dispatchEvent(new Event('selectionchange'));
      sel.removeAllRanges();
      doc0.dispatchEvent(new Event('selectionchange'));
      const selectionMessages = messages.filter(m => m.t === 'selection').map(m => m.active);

      // 7. Cross-chapter forward (last page of Ch 1 -> Ch 2 page 1) & backward (Ch 2 page 1 -> Ch 1 last page).
      await p.goTo({ index: 0, anchor: () => 1 });
      await new Promise(r => setTimeout(r, 60));
      window.__lanternPageTurnOverlay.onCommit(103, 1);
      await new Promise(r => setTimeout(r, 140));
      const crossNextSection = p.getContents()[0].index;
      const crossNextPage = p.page;

      // Measure long chapter (Ch 2) Ranges budget across 5 forward turns.
      const doc1 = p.getContents()[0].doc;
      const longChapterPages = Math.max(1, p.pages - 2);
      const origCreateRange1 = doc1.createRange.bind(doc1);
      let longChapterMaxRanges = 0;
      for (let i = 0; i < 5; i++) {
        let rc = 0;
        doc1.createRange = () => { rc++; return origCreateRange1(); };
        window.__lanternPageTurnOverlay.onCommit(200 + i, 1);
        await new Promise(r => setTimeout(r, 60));
        if (rc > longChapterMaxRanges) longChapterMaxRanges = rc;
      }
      doc1.createRange = origCreateRange1;

      // Return to page 1 of Ch 2 and commit backward cross-chapter turn.
      await p.goTo({ index: 1, anchor: 0 });
      await new Promise(r => setTimeout(r, 60));
      window.__lanternPageTurnOverlay.onCommit(104, -1);
      await new Promise(r => setTimeout(r, 140));
      const crossPrevSection = p.getContents()[0].index;

      // 8. Automatic fallback on curl & scrolled.
      p.setAttribute('turn-style', 'curl');
      await new Promise(r => setTimeout(r, 20));
      const curlFallbackInactive = !p.hasAttribute('data-native-overlay-active');

      p.setAttribute('turn-style', 'slide');
      p.setAttribute('flow', 'scrolled');
      await new Promise(r => setTimeout(r, 20));
      const scrolledFallbackInactive = !p.hasAttribute('data-native-overlay-active');

      p.destroy();
      return {
        offHasActiveAttr,
        offBridgeInstalled,
        offMessageCount,
        onHasActiveAttr,
        onBridgeInstalled,
        initialPage,
        afterCommitPage,
        afterCommitLanded,
        commitRangesCreated,
        cancelKeptPage,
        cancelConfirmed,
        prepareNeighborReady,
        selectionMessages,
        crossNextSection,
        crossNextPage,
        crossPrevSection,
        programmaticPage,
        longChapterPages,
        longChapterMaxRanges,
        curlFallbackInactive,
        scrolledFallbackInactive,
      };
    })()`);

    assert.equal(result.offHasActiveAttr, false);
    assert.equal(result.offBridgeInstalled, false);
    assert.equal(result.offMessageCount, 0);

    assert.equal(result.onHasActiveAttr, true);
    assert.equal(result.onBridgeInstalled, true);
    assert.equal(result.prepareNeighborReady, true);
    assert.equal(result.cancelConfirmed, true);
    assert.equal(result.cancelKeptPage, result.initialPage);

    assert.equal(result.afterCommitPage, result.initialPage + 1);
    assert.equal(result.afterCommitLanded, true);
    assert.ok(result.commitRangesCreated <= 2, `expected <= 2 Ranges per turn, got ${result.commitRangesCreated}`);

    assert.equal(result.programmaticPage, result.afterCommitPage + 1);
    assert.deepEqual(result.selectionMessages, [true, false]);

    assert.equal(result.crossNextSection, 1);
    assert.equal(result.crossNextPage, 1);
    assert.equal(result.crossPrevSection, 0);

    assert.ok(result.longChapterPages >= 15, `expected long chapter >= 15 pages, got ${result.longChapterPages}`);
    assert.ok(result.longChapterMaxRanges <= 2, `expected long chapter <= 2 Ranges/turn, got ${result.longChapterMaxRanges}`);

    assert.equal(result.curlFallbackInactive, true);
    assert.equal(result.scrolledFallbackInactive, true);
  } finally {
    await stopHeadlessChrome({ cdp, chrome, server, userDataDir });
  }
});
