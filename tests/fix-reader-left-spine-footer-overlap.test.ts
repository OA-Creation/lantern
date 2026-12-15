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
  computeSpineLayout,
  sameSpineLayout,
} from "../src/pages/reader/reader-spine.ts";
import {
  buildHeadlessChromeArgs,
  CDP_CALL_TIMEOUT_MS,
  CHROME_STARTUP_TIMEOUT_MS,
  stopHeadlessChrome,
  waitForBrowserWsUrl,
} from "./headless-chrome-helper.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

interface RectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function rectsIntersect(a: RectBox | null, b: RectBox | null): boolean {
  if (!a || !b) return false;
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

// ---------------------------------------------------------------------------
// 1. Pure unit tests for computeSpineLayout / sameSpineLayout
// ---------------------------------------------------------------------------

test("computeSpineLayout matches existing non-curl paginated/scroll placement and stops edge zone at footer", () => {
  const desktopPaginated = computeSpineLayout({
    container: { top: 52, bottom: 800, height: 748 },
    text: { top: 52, bottom: 760, height: 708 },
    footer: { top: 760, bottom: 800, height: 40 },
    margin: 48,
    maxHeight: 1440,
  });
  assert.deepEqual(desktopPaginated, {
    edgeBottom: 40,
    spineTop: 48,
    spineBottom: 48,
    visible: true,
  });

  const desktopScroll = computeSpineLayout({
    container: { top: 52, bottom: 800, height: 748 },
    text: { top: 52, bottom: 760, height: 708 },
    footer: { top: 760, bottom: 800, height: 40 },
    margin: 16,
  });
  assert.deepEqual(desktopScroll, {
    edgeBottom: 40,
    spineTop: 16,
    spineBottom: 16,
    visible: true,
  });
});

test("computeSpineLayout keeps spine and edge zone strictly above an overlaid fullscreen-curl footer", () => {
  // Desktop curl: <main> extends to y=800 behind absolute 40px footer (y=760..800).
  const desktopCurl = computeSpineLayout({
    container: { top: 52, bottom: 800, height: 748 },
    text: { top: 52, bottom: 800, height: 748 },
    footer: { top: 760, bottom: 800, height: 40 },
    margin: 48,
    maxHeight: 1440,
  });
  assert.deepEqual(desktopCurl, {
    edgeBottom: 40,
    spineTop: 48,
    spineBottom: 48,
    visible: true,
  });

  // iPad curl (touch h-11=44 + safe-bottom=20 => 64px footer): previously overlapped by 16px.
  const ipadCurl = computeSpineLayout({
    container: { top: 52, bottom: 1194, height: 1142 },
    text: { top: 52, bottom: 1194, height: 1142 },
    footer: { top: 1130, bottom: 1194, height: 64 },
    margin: 48,
    maxHeight: 1440,
  });
  assert.deepEqual(ipadCurl, {
    edgeBottom: 64,
    spineTop: 48,
    spineBottom: 48,
    visible: true,
  });

  // Touch tablet with zero safe-bottom (44 + 8 = 52px footer): previously overlapped by 4px.
  const touchNoSafe = computeSpineLayout({
    container: { top: 52, bottom: 768, height: 716 },
    text: { top: 52, bottom: 768, height: 716 },
    footer: { top: 716, bottom: 768, height: 52 },
    margin: 48,
    maxHeight: 1440,
  });
  assert.deepEqual(touchNoSafe, {
    edgeBottom: 52,
    spineTop: 48,
    spineBottom: 48,
    visible: true,
  });
});

test("computeSpineLayout clamps short windows, hides ultra-short windows, and ceils fractional footer heights", () => {
  // Short desktop window (900x180 -> 88px body above 40px footer): clamps inset instead of falling back to 16px.
  const shortWindow = computeSpineLayout({
    container: { top: 52, bottom: 180, height: 128 },
    text: { top: 52, bottom: 140, height: 88 },
    footer: { top: 140, bottom: 180, height: 40 },
    margin: 48,
    maxHeight: 1440,
  });
  assert.deepEqual(shortWindow, {
    edgeBottom: 40,
    spineTop: 32,
    spineBottom: 32,
    visible: true,
  });

  // Ultra-short window (18px above footer): hides spine cleanly while keeping edgeBottom above footer.
  const ultraShort = computeSpineLayout({
    container: { top: 52, bottom: 110, height: 58 },
    text: { top: 52, bottom: 70, height: 18 },
    footer: { top: 70, bottom: 110, height: 40 },
    margin: 48,
    maxHeight: 1440,
  });
  assert.equal(ultraShort.edgeBottom, 40);
  assert.equal(ultraShort.visible, false);

  // Fractional zoom / DPR footer height rounds up so edgeZone.bottom <= footer.top strictly.
  const zoomed = computeSpineLayout({
    container: { top: 52, bottom: 800, height: 748 },
    text: { top: 52, bottom: 800, height: 748 },
    footer: { top: 759.3, bottom: 800, height: 40.7 },
    margin: 48,
    maxHeight: 1440,
  });
  assert.equal(zoomed.edgeBottom, 41);
  assert.ok(800 - zoomed.edgeBottom <= 759.3);

  // Tall monitor caps text block at maxHeight (1440px).
  const tall = computeSpineLayout({
    container: { top: 52, bottom: 1800, height: 1748 },
    text: { top: 52, bottom: 1760, height: 1708 },
    footer: { top: 1760, bottom: 1800, height: 40 },
    margin: 48,
    maxHeight: 1440,
  });
  assert.equal(tall.spineTop, 134);
  assert.equal(tall.spineBottom, 134);
  assert.equal(tall.visible, true);

  assert.equal(sameSpineLayout(tall, { ...tall }), true);
  assert.equal(sameSpineLayout(tall, { ...tall, edgeBottom: 41 }), false);
  assert.equal(sameSpineLayout(null, tall), false);
});

test("Reader.tsx wires silentFooterEl to ReaderLeftSideWithSpine and guards wide curl bottom inset", () => {
  const readerSrc = readFileSync(path.join(REPO_ROOT, "src/pages/Reader.tsx"), "utf8");
  assert.match(readerSrc, /footerArea=\{silentFooterEl\}/);
  assert.match(readerSrc, /ref=\{attachSilentFooter\}/);
  assert.match(readerSrc, /data-reader-footer=""/);
  assert.match(readerSrc, /max\(56px,\s*calc\(max\(0\.5rem,\s*var\(--spacing-safe-bottom\)\)\s*\+\s*48px\)\)/);
});

// ---------------------------------------------------------------------------
// 2. Headless Chromium layout regression tests against the real ReaderLeftSide
// ---------------------------------------------------------------------------

function findChromiumBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROMIUM_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/Chromium",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((p): p is string => Boolean(p));
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return null;
}

class CdpClient {
  #ws: WebSocket;
  #nextId = 1;
  #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.#pending.has(msg.id)) {
        const { resolve, reject } = this.#pending.get(msg.id)!;
        this.#pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${CDP_CALL_TIMEOUT_MS}ms`));
      }, CDP_CALL_TIMEOUT_MS);
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval failed");
    }
    return res.result?.value as T;
  }

  close() {
    try { this.#ws.close(); } catch { /* noop */ }
  }
}

async function bundleReaderLeftSideHarness(): Promise<string> {
  const result = await build({
    stdin: {
      contents: `
        import React, { useCallback, useRef, useState } from "react";
        import { createRoot } from "react-dom/client";
        import ReaderLeftSide from "./src/pages/reader/ReaderLeftSide.tsx";
        import { spineSegments } from "./src/pages/reader/reader-spine.ts";

        const CHAPTERS = [
          { title: "One", depth: 0, sectionIndex: 0 },
          { title: "Two", depth: 0, sectionIndex: 1 },
          { title: "Three", depth: 0, sectionIndex: 2 },
        ];
        const FRACTIONS = [0, 0.35, 0.7];
        const SEGMENTS = spineSegments(CHAPTERS, FRACTIONS, 42);

        function HarnessApp() {
          const [cfg, setCfg] = useState({
            curl: false,
            scroll: false,
            footerHeight: 40,
            sideMode: "closed",
          });
          const [textArea, setTextArea] = useState(null);
          const [footerArea, setFooterArea] = useState(null);
          const slotRef = useRef(null);

          const attachText = useCallback((el) => setTextArea(el), []);
          const attachFooter = useCallback((el) => setFooterArea(el), []);

          window.__setHarnessConfig = (patch) => {
            setCfg((prev) => ({ ...prev, ...patch }));
          };

          const textBox = cfg.scroll ? { margin: 16 } : { margin: 48, maxHeight: 1440 };
          const side = { view: "toc", mode: cfg.sideMode };
          const slotWidth = cfg.sideMode === "pinned" ? 288 : 0;

          return React.createElement(
            "div",
            {
              "data-reader-stage": "",
              style: { display: "flex", flexDirection: "column", height: "100vh", width: "100vw", overflow: "hidden" },
            },
            React.createElement("header", {
              style: { height: "52px", flexShrink: 0 },
            }),
            React.createElement(
              "div",
              {
                style: { position: "relative", display: "flex", flex: 1, minHeight: 0, overflow: "hidden" },
              },
              React.createElement(
                ReaderLeftSide,
                {
                  side,
                  segments: SEGMENTS,
                  textArea,
                  footerArea,
                  textBox,
                  slotWidth,
                  slotRef,
                  chapterCount: 3,
                  canSearch: true,
                  peekOnHover: true,
                  onPeek: () => setCfg((p) => ({ ...p, sideMode: "peek" })),
                  onEndPeek: () => setCfg((p) => ({ ...p, sideMode: "closed" })),
                  onPin: () => setCfg((p) => ({ ...p, sideMode: p.sideMode === "pinned" ? "floating" : "pinned" })),
                  onShowView: () => {},
                },
                React.createElement("div", null, "TOC"),
              ),
              React.createElement(
                "div",
                {
                  style: { position: "relative", display: "flex", flex: 1, flexDirection: "column", minWidth: 0 },
                },
                React.createElement("main", {
                  ref: attachText,
                  className: "reader-page-viewport",
                  style: { position: "relative", flex: 1, overflow: "hidden" },
                }),
                React.createElement(
                  "footer",
                  {
                    ref: attachFooter,
                    "data-reader-footer": "",
                    style: cfg.curl
                      ? { position: "absolute", left: 0, right: 0, bottom: 0, height: cfg.footerHeight + "px", zIndex: 20, paddingLeft: "24px", display: "flex", alignItems: "center" }
                      : { flexShrink: 0, height: cfg.footerHeight + "px", paddingLeft: "24px", display: "flex", alignItems: "center" },
                  },
                  React.createElement("button", { type: "button", style: { height: "32px" } }, "全书 42%"),
                ),
              ),
            ),
          );
        }

        createRoot(document.getElementById("root")).render(React.createElement(HarnessApp));
      `,
      resolveDir: REPO_ROOT,
      loader: "tsx",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
    plugins: [
      {
        name: "mock-i18next",
        setup(b) {
          b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: "react-i18next", namespace: "mock" }));
          b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
            contents: `export function useTranslation() { return { t: (k) => k }; }`,
            loader: "js",
          }));
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}

const HARNESS_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
  .absolute { position: absolute; }
  .relative { position: relative; }
  .flex { display: flex; }
  .flex-col { flex-direction: column; }
  .h-full { height: 100%; }
  .shrink-0 { flex-shrink: 0; }
  .top-0 { top: 0; }
  .top-2 { top: 8px; }
  .bottom-2 { bottom: 8px; }
  .left-0 { left: 0; }
  .left-2 { left: 8px; }
  .inset-x-0 { left: 0; right: 0; }
  .w-6 { width: 24px; }
  .w-\\[3px\\] { width: 3px; }
  .gap-\\[2px\\] { gap: 2px; }
  .min-h-\\[2px\\] { min-height: 2px; }
  .min-h-0 { min-height: 0; }
  .flex-1 { flex: 1 1 0%; }
  .overflow-hidden { overflow: hidden; }
  .pointer-events-none { pointer-events: none; }
  .opacity-0 { opacity: 0; }
  .z-20 { z-index: 20; }
  .z-30 { z-index: 30; }
</style>
</head>
<body>
<div id="root"></div>
<script type="module" src="/bundle.js"></script>
</body>
</html>`;

test("headless Chromium: left spine and edge zone never overlap bottom progress footer across all viewports and modes", async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip("No Chromium binary available on PATH");
    return;
  }

  const bundleJs = await bundleReaderLeftSideHarness();
  const server: Server = createServer((req, res) => {
    if (req.url === "/bundle.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(bundleJs);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(HARNESS_HTML);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const userDataDir = await mkdtemp(path.join(tmpdir(), "lantern-spine-test-"));
  let chrome: ChildProcess | null = null;
  let cdp: CdpClient | null = null;

  try {
    chrome = spawn(chromeBin, buildHeadlessChromeArgs(userDataDir, ["--window-size=1280,800"]), {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const browserWsUrl = await waitForBrowserWsUrl(chrome, userDataDir, CHROME_STARTUP_TIMEOUT_MS);
    const debugPort = new URL(browserWsUrl).port;
    const targets = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as Array<{
      type: string;
      webSocketDebuggerUrl: string;
    }>;
    const pageTarget = targets.find((entry) => entry.type === "page");
    assert.ok(pageTarget, "Chrome did not expose a page target");

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (err) => reject(err), { once: true });
    });
    cdp = new CdpClient(ws);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: baseUrl });

    await cdp.eval(`(async () => {
      for (let i = 0; i < 60; i++) {
        if (typeof window.__setHarnessConfig === "function" && document.querySelector("[data-reader-footer]")) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("Harness did not mount");
    })()`);

    const cases: Array<{
      name: string;
      w: number;
      h: number;
      curl: boolean;
      scroll: boolean;
      footerHeight: number;
      sideMode?: "closed" | "floating" | "pinned";
      expectSpineVisible: boolean;
    }> = [
      { name: "desktop-1280x800-paginated-cover", w: 1280, h: 800, curl: false, scroll: false, footerHeight: 40, expectSpineVisible: true },
      { name: "desktop-1280x800-paginated-curl", w: 1280, h: 800, curl: true, scroll: false, footerHeight: 40, expectSpineVisible: true },
      { name: "desktop-1280x800-scroll", w: 1280, h: 800, curl: false, scroll: true, footerHeight: 40, expectSpineVisible: true },
      { name: "desktop-768x600-paginated-curl", w: 768, h: 600, curl: true, scroll: false, footerHeight: 40, expectSpineVisible: true },
      { name: "desktop-900x180-short-cover", w: 900, h: 180, curl: false, scroll: false, footerHeight: 40, expectSpineVisible: true },
      { name: "desktop-900x180-short-curl", w: 900, h: 180, curl: true, scroll: false, footerHeight: 40, expectSpineVisible: true },
      { name: "desktop-900x110-ultrashort", w: 900, h: 110, curl: false, scroll: false, footerHeight: 40, expectSpineVisible: false },
      { name: "desktop-1440x1800-tall-curl", w: 1440, h: 1800, curl: true, scroll: false, footerHeight: 40, expectSpineVisible: true },
      { name: "ipad-834x1194-portrait-curl-safe20", w: 834, h: 1194, curl: true, scroll: false, footerHeight: 64, expectSpineVisible: true },
      { name: "ipad-1194x834-landscape-curl-safe20", w: 1194, h: 834, curl: true, scroll: false, footerHeight: 64, expectSpineVisible: true },
      { name: "ipad-1024x768-curl-nosafe", w: 1024, h: 768, curl: true, scroll: false, footerHeight: 52, expectSpineVisible: true },
      // Dynamic safe-bottom arrival while staying in curl mode (footer grows 52 -> 64 without <main> resizing)
      { name: "ipad-1024x768-curl-safe-arrived", w: 1024, h: 768, curl: true, scroll: false, footerHeight: 64, expectSpineVisible: true },
      // Open floating TOC card then close back to spine
      { name: "desktop-1280x800-toc-open", w: 1280, h: 800, curl: true, scroll: false, footerHeight: 40, sideMode: "floating", expectSpineVisible: false },
      { name: "desktop-1280x800-toc-closed-again", w: 1280, h: 800, curl: true, scroll: false, footerHeight: 40, sideMode: "closed", expectSpineVisible: true },
    ];

    for (const c of cases) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: c.w,
        height: c.h,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await cdp.eval(`(async () => {
        window.__setHarnessConfig(${JSON.stringify({
          curl: c.curl,
          scroll: c.scroll,
          footerHeight: c.footerHeight,
          sideMode: c.sideMode ?? "closed",
        })});
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        await new Promise((r) => setTimeout(r, 40));
      })()`);

      const boxes = await cdp.eval<{
        edge: RectBox | null;
        spine: RectBox | null;
        footer: RectBox | null;
        footerBtn: RectBox | null;
      }>(`(() => {
        const box = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        return {
          edge: box(document.querySelector("[data-reader-spine-zone]")),
          spine: box(document.querySelector("[data-reader-spine]")),
          footer: box(document.querySelector("[data-reader-footer]")),
          footerBtn: box(document.querySelector("[data-reader-footer] button")),
        };
      })()`);

      assert.ok(boxes.footer, `${c.name}: footer must exist`);
      assert.equal(
        rectsIntersect(boxes.edge, boxes.footer),
        false,
        `${c.name}: edge hit zone must not overlap footer (edge=${JSON.stringify(boxes.edge)}, footer=${JSON.stringify(boxes.footer)})`,
      );
      if (boxes.edge) {
        assert.ok(
          boxes.edge.bottom <= boxes.footer.top + 0.01,
          `${c.name}: edge.bottom (${boxes.edge.bottom}) must stay <= footer.top (${boxes.footer.top})`,
        );
      }

      if (c.expectSpineVisible) {
        assert.ok(boxes.spine, `${c.name}: spine should be visible`);
        assert.ok(boxes.spine.height >= 24, `${c.name}: spine height (${boxes.spine.height}) should be >= 24px`);
        assert.equal(
          rectsIntersect(boxes.spine, boxes.footer),
          false,
          `${c.name}: spine must not overlap footer (spine=${JSON.stringify(boxes.spine)}, footer=${JSON.stringify(boxes.footer)})`,
        );
        assert.equal(
          rectsIntersect(boxes.spine, boxes.footerBtn),
          false,
          `${c.name}: spine must not overlap footer readout button`,
        );
        assert.ok(
          boxes.spine.bottom <= boxes.footer.top - 4 + 0.01,
          `${c.name}: spine.bottom (${boxes.spine.bottom}) must leave >= 4px gap above footer.top (${boxes.footer.top})`,
        );
      } else {
        assert.equal(boxes.spine, null, `${c.name}: spine should be hidden`);
      }
    }
  } finally {
    await stopHeadlessChrome({ cdp, chrome, server, userDataDir });
  }
});
