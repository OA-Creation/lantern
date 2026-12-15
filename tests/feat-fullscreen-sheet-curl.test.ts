// @browser-test
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import {
  buildHeadlessChromeArgs,
  CDP_CALL_TIMEOUT_MS,
  CHROME_STARTUP_TIMEOUT_MS,
  stopHeadlessChrome,
  waitForBrowserWsUrl,
} from "./headless-chrome-helper.ts";

// DOM-free harness matching tests/feat-realistic-page-curl.test.ts.
Object.assign(globalThis, {
  NodeFilter: {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    SHOW_CDATA_SECTION: 8,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  },
  HTMLElement: class {},
  customElements: { define() {} },
});

interface CurlPaperPalette {
  isDark: boolean;
  paperBg: string;
  base: string;
  highlight: string;
  shade: string;
  edge: string;
  shadowRgb: string;
  underShadowAlpha: number;
  flapShadowAlpha: number;
  bleedOpacity: number;
  innerCreaseAlpha: number;
  flapSpecAlpha: number;
  flapFoldShadeAlpha: number;
}

interface CurlReflectionMatrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
  css: string;
}

interface CurlGeometry {
  direction: "forward" | "backward";
  progress: number;
  yRatio: number;
  foldCenterX: number;
  tiltDeg: number;
  xTop: number;
  xBot: number;
  unpeeled: Array<[number, number]>;
  peeled: Array<[number, number]>;
  flapPoly: Array<[number, number]>;
  topClipPath: string;
  flapClipPath: string;
  flapWidth: number;
  rollWidth: number;
  underShadowWidth: number;
  underShadowOpacity: number;
  underShadowOrigin: [number, number];
  flapShadowOpacity: number;
  flapEdgeStart: [number, number] | null;
  flapEdgeLength: number;
  flapEdgeAngleDeg: number;
  innerCreaseWidth: number;
  innerCreaseOpacity: number;
  reflectionMatrix: [number, number, number, number, number, number];
  reflectionMatrixCss: string;
  diag: number;
}

const {
  computeCurlGeometry,
  computeCurlReflectionMatrix,
  computeCurlContentClipPath,
  computeCurlPaperPalette,
} = await import("../public/foliate-js/paginator.js") as {
  computeCurlGeometry: (input: {
    width: number;
    height: number;
    progress?: number;
    yRatio?: number;
    direction?: "forward" | "backward";
  }) => CurlGeometry;
  computeCurlReflectionMatrix: (
    foldCenterX: number,
    centerY: number,
    tiltRad: number,
  ) => CurlReflectionMatrix;
  computeCurlContentClipPath: (input: {
    xTop: number;
    xBot: number;
    sheetHeight: number;
    contentLeft?: number;
    contentTop?: number;
    contentWidth: number;
    contentHeight: number;
    progress?: number;
    direction?: "forward" | "backward";
  }) => string;
  computeCurlPaperPalette: (backgroundCss?: string, prefersDark?: boolean) => CurlPaperPalette;
};

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function hexRgb(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  assert.ok(m, `expected #RRGGBB hex, got ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luma255(hex: string): number {
  const [r, g, b] = hexRgb(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// ---------------------------------------------------------------------------
// 1. Bidirectional Physics: Backward Pull From Left Spine (Apple Books / WeChat Read)
// ---------------------------------------------------------------------------

test("computeCurlGeometry backward mode pulls prev page from left spine (x=0 -> W) with right-side curled back-face", () => {
  const W = 393;
  const H = 852;

  // At progress=0: resting on current page N — previous page N-1 completely hidden, zero shadows.
  const start = computeCurlGeometry({ width: W, height: H, progress: 0, yRatio: 0.72, direction: "backward" });
  assert.equal(start.direction, "backward");
  assert.equal(start.foldCenterX, 0);
  assert.equal(start.topClipPath, "polygon(0px 0px, 0px 0px, 0px 0px)");
  assert.equal(start.flapClipPath, "");
  assert.equal(start.underShadowOpacity, 0);
  assert.equal(start.flapShadowOpacity, 0);
  assert.equal(start.innerCreaseOpacity, 0);

  // At progress=0.01 (1% drag right): fold sits at x ≈ 1% W, tiny emerging curled edge; >96% of current page N stays untouched!
  const peek = computeCurlGeometry({ width: W, height: H, progress: 0.01, yRatio: 0.5, direction: "backward" });
  assert.ok(Math.abs(peek.foldCenterX - W * 0.01) < 0.01);
  assert.ok(peek.flapWidth > 0 && peek.flapWidth < W * 0.03, `peek flapWidth=${peek.flapWidth}`);
  const occupiedFraction = (peek.foldCenterX + peek.flapWidth) / W;
  assert.ok(occupiedFraction < 0.04, `1% backward pull should keep >96% of current page N untouched, occupied=${occupiedFraction}`);

  // At progress=0.50 (middle): fold at W/2, prev page front left of fold, curled back-face flap strictly RIGHT of fold!
  const mid = computeCurlGeometry({ width: W, height: H, progress: 0.5, yRatio: 0.5, direction: "backward" });
  assert.equal(mid.foldCenterX, W / 2);
  assert.equal(mid.tiltDeg, 0);
  assert.ok(mid.flapClipPath.startsWith("polygon("));
  assert.ok(mid.topClipPath.startsWith("polygon("));
  assert.equal(mid.flapShadowOpacity, 0, "backward mode casts shadow off right flap edge via underShadow, no double flapShadow");
  assert.ok(mid.underShadowOpacity > 0.9);
  assert.ok(mid.innerCreaseOpacity > 0.9);

  // Every vertex of unpeeled (N-1 front) is <= foldCenterX; every vertex of flapPoly (curled back) is >= foldCenterX!
  for (const [x] of mid.unpeeled) {
    assert.ok(x <= mid.foldCenterX + 0.05, `backward unpeeled x=${x} exceeded fold=${mid.foldCenterX}`);
  }
  for (const [x, y] of mid.flapPoly) {
    assert.ok(x >= mid.foldCenterX - 0.05 && x <= W + 0.05, `backward flap x=${x} out of [fold, W]`);
    assert.ok(y >= -0.05 && y <= H + 0.05, `backward flap y=${y} out of [0, H]`);
  }
  // Under-shadow origin sits at the right outer edge of the curled flap (casting onto stationary current page N).
  assert.ok(mid.underShadowOrigin[0] > mid.foldCenterX + 20, `underShadowOriginX=${mid.underShadowOrigin[0]}`);

  // Lower-left grab (yRatio=0.85) leads at the bottom (xBot > xTop, negative tiltDeg).
  const botLeft = computeCurlGeometry({ width: W, height: H, progress: 0.5, yRatio: 0.85, direction: "backward" });
  assert.ok(botLeft.tiltDeg < -8 && botLeft.tiltDeg > -16, `botLeft tiltDeg=${botLeft.tiltDeg}`);
  assert.ok(botLeft.xBot > botLeft.xTop, `expected bottom-left lead xBot(${botLeft.xBot}) > xTop(${botLeft.xTop})`);

  // Upper-left grab (yRatio=0.15) mirrors symmetrically (xTop > xBot, positive tiltDeg).
  const topLeft = computeCurlGeometry({ width: W, height: H, progress: 0.5, yRatio: 0.15, direction: "backward" });
  assert.ok(Math.abs(topLeft.tiltDeg + botLeft.tiltDeg) < 1e-6);
  assert.ok(topLeft.xTop > topLeft.xBot);

  // At progress=1: previous page N-1 fully flattened (unclipped), flap & shadows gone.
  const end = computeCurlGeometry({ width: W, height: H, progress: 1, yRatio: 0.72, direction: "backward" });
  assert.equal(end.foldCenterX, W);
  assert.equal(end.topClipPath, "");
  assert.equal(end.flapClipPath, "");
  assert.equal(end.underShadowOpacity, 0);
  assert.equal(end.innerCreaseOpacity, 0);
});

// ---------------------------------------------------------------------------
// 2. Exact 2D Isometric Reflection Matrix & Content-Box Clip Alignment
// ---------------------------------------------------------------------------

test("computeCurlReflectionMatrix is an exact isometric involution fixing every point on the fold line", () => {
  const cx = 210;
  const cy = 426;
  for (const deg of [-18, -10, 0, 9.5, 16]) {
    const rad = (deg * Math.PI) / 180;
    const m = computeCurlReflectionMatrix(cx, cy, rad);
    assert.ok(m.css.startsWith("matrix("));

    // Determinant of a 2D reflection is strictly -1 (exact isometry + mirror flip).
    const det = m.a * m.d - m.b * m.c;
    assert.ok(Math.abs(det + 1) < 1e-9, `det=${det} for deg=${deg}`);

    const apply = (x: number, y: number): [number, number] => [
      m.a * x + m.c * y + m.e,
      m.b * x + m.d * y + m.f,
    ];

    // Points on the fold line stay fixed.
    const tx = -Math.sin(rad);
    const ty = Math.cos(rad);
    for (const s of [-250, 0, 180]) {
      const px = cx + s * tx;
      const py = cy + s * ty;
      const [rx, ry] = apply(px, py);
      assert.ok(Math.hypot(rx - px, ry - py) < 1e-6, `fold point drifted at deg=${deg}, s=${s}`);
    }

    // Applying reflection twice returns the original point (involution).
    const [r1x, r1y] = apply(340, 120);
    const [r2x, r2y] = apply(r1x, r1y);
    assert.ok(Math.hypot(r2x - 340, r2y - 120) < 1e-6, `not an involution at deg=${deg}`);
  }
});

test("computeCurlContentClipPath aligns content box clip seamlessly to full-screen sheet fold line", () => {
  // Full sheet 393x852, content box inset at left=14, top=56, size 365x748.
  const full = computeCurlGeometry({ width: 393, height: 852, progress: 0.45, yRatio: 0.85, direction: "forward" });
  const localClip = computeCurlContentClipPath({
    xTop: full.xTop,
    xBot: full.xBot,
    sheetHeight: 852,
    contentLeft: 14,
    contentTop: 56,
    contentWidth: 365,
    contentHeight: 748,
    progress: 0.45,
    direction: "forward",
  });
  assert.ok(localClip.startsWith("polygon("));

  // When fold is still strictly inside the right margin (progress=0.01, xFold ≈ 389 > 14+365=379),
  // the content box remains full rectangle (no premature clipping of body text).
  const marginPeel = computeCurlGeometry({ width: 393, height: 852, progress: 0.01, yRatio: 0.5, direction: "forward" });
  const marginContentClip = computeCurlContentClipPath({
    xTop: marginPeel.xTop,
    xBot: marginPeel.xBot,
    sheetHeight: 852,
    contentLeft: 14,
    contentTop: 56,
    contentWidth: 365,
    contentHeight: 748,
    progress: 0.01,
    direction: "forward",
  });
  assert.equal(marginContentClip, "polygon(0.00px 0.00px, 365.00px 0.00px, 365.00px 748.00px, 0.00px 748.00px)");

  // Backward progress=0 collapses content box; progress=1 clears clip.
  assert.equal(
    computeCurlContentClipPath({
      xTop: 0, xBot: 0, sheetHeight: 852, contentLeft: 14, contentTop: 56,
      contentWidth: 365, contentHeight: 748, progress: 0, direction: "backward",
    }),
    "polygon(0px 0px, 0px 0px, 0px 0px)",
  );
  assert.equal(
    computeCurlContentClipPath({
      xTop: 393, xBot: 393, sheetHeight: 852, contentLeft: 14, contentTop: 56,
      contentWidth: 365, contentHeight: 748, progress: 1, direction: "backward",
    }),
    "",
  );
});

// ---------------------------------------------------------------------------
// 3. Bleed-Through Opacity & Dark-Mode Luminance Safety (L <= 50)
// ---------------------------------------------------------------------------

test("computeCurlPaperPalette provides realistic bleed-through opacities and caps dark back-face luminance <= 50", () => {
  const light = computeCurlPaperPalette("#ffffff");
  assert.equal(light.paperBg, "#FFFFFF");
  assert.ok(light.bleedOpacity >= 0.09 && light.bleedOpacity <= 0.13, `light bleed=${light.bleedOpacity}`);
  assert.ok(light.innerCreaseAlpha > 0 && light.innerCreaseAlpha <= 0.15);

  const sepia = computeCurlPaperPalette("#F2E9D8");
  assert.equal(sepia.paperBg, "#F2E9D8");
  assert.ok(sepia.bleedOpacity >= 0.09 && sepia.bleedOpacity <= 0.13, `sepia bleed=${sepia.bleedOpacity}`);

  const green = computeCurlPaperPalette("#DDE8D8");
  assert.equal(green.paperBg, "#DDE8D8");
  assert.ok(green.bleedOpacity >= 0.09 && green.bleedOpacity <= 0.13, `green bleed=${green.bleedOpacity}`);

  const dark = computeCurlPaperPalette("#121216");
  assert.equal(dark.isDark, true);
  assert.equal(dark.paperBg, "#121216");
  assert.ok(dark.bleedOpacity >= 0.05 && dark.bleedOpacity <= 0.08, `dark bleed=${dark.bleedOpacity}`);
  const crestLuma = luma255(dark.highlight) * (1 - dark.flapSpecAlpha) + 255 * dark.flapSpecAlpha;
  assert.ok(crestLuma <= 50, `dark crest luminance ${crestLuma.toFixed(1)} must stay <= 50`);
});

// ---------------------------------------------------------------------------
// 4. Static Architecture Invariants (Reader.tsx & paginator.js)
// ---------------------------------------------------------------------------

test("Reader.tsx and paginator.js wire full-screen sheet curl without touching other turn styles or floating glass chrome", () => {
  const readerSrc = readFileSync(path.join(REPO_ROOT, "src/pages/Reader.tsx"), "utf8");
  const paginatorSrc = readFileSync(path.join(REPO_ROOT, "public/foliate-js/paginator.js"), "utf8");

  assert.match(readerSrc, /isFullscreenCurlSheet/);
  assert.match(readerSrc, /isFullscreenCurlHeaderOverlay\s*=\s*isFullscreenCurlSheet\s*&&\s*isNarrow/);
  assert.match(readerSrc, /--lantern-sheet-inset-top/);
  assert.match(readerSrc, /--lantern-sheet-inset-bottom/);
  assert.match(readerSrc, /addEventListener\("curl-state"/);
  assert.match(readerSrc, /setSheetMarginals/);
  assert.match(readerSrc, /showIcons:\s*isNarrow\s*&&\s*!chromeOpen/);
  // Desktop (!isNarrow) keeps outer header in-flow (`shrink-0`) and never hides it on curl-state.
  assert.match(readerSrc, /isFullscreenCurlHeaderOverlay\s*&&\s*active\s*\?\s*"hidden"\s*:\s*""/);
  assert.match(readerSrc, /data-reader-chrome="narrow"/);
  assert.match(readerSrc, /data-reader-chrome-tray=""/);

  // Curl layers live directly under #top (full-screen sheet), not trapped inside #container-wrap.
  assert.match(paginatorSrc, /id="curl-under-marginals"/);
  assert.match(paginatorSrc, /id="curl-top-left-icon"/);
  assert.match(paginatorSrc, /id="curl-top-right-icon"/);
  assert.match(paginatorSrc, /id="curl-bleed-right-icon"/);
  assert.match(paginatorSrc, /#installCurlHeaderIcons\(/);
  assert.match(paginatorSrc, /id="curl-sheet-top"/);
  assert.match(paginatorSrc, /id="curl-inner-crease"/);
  assert.match(paginatorSrc, /id="curl-flap-bleed"/);
  assert.match(paginatorSrc, /id="curl-flap-lighting"/);
  assert.match(paginatorSrc, /#ensureCurlBleedIframe\(/);
  assert.match(paginatorSrc, /#teardownCurlBleedMirror\(/);
  assert.doesNotMatch(paginatorSrc, /html2canvas/);
});

// ---------------------------------------------------------------------------
// 5. Real Headless Chromium CDP Verification (393x852, 852x393, 1280x800)
// ---------------------------------------------------------------------------

function findChromiumBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (existsSync(p)) return p;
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
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
        else entry.resolve(msg.result);
      }
    });
    ws.addEventListener("close", () => {
      for (const entry of this.pending.values()) entry.reject(new Error("CDP closed"));
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket connect failed")), { once: true });
    });
    return new CdpClient(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${CDP_CALL_TIMEOUT_MS}ms`));
      }, CDP_CALL_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description
          || res.exceptionDetails.text
          || "CDP Runtime.evaluate exception",
      );
    }
    return res.result?.value as T;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function buildFullscreenHarnessHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  html, body { margin: 0; padding: 0; width: 100vw; height: 100vh; overflow: hidden; background: #F2E9D8; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
  #shell { position: relative; width: 100vw; height: 100vh; overflow: hidden; background: #F2E9D8; }
  #outer-header { position: absolute; top: 0; left: 0; right: 0; height: 40px; z-index: 20; display: flex; align-items: center; gap: 4px; padding: 0 4px; box-sizing: border-box; color: #8A7C63; font-size: 12px; pointer-events: none; }
  #outer-header .slot { width: 40px; height: 40px; flex: 0 0 40px; display: grid; place-items: center; }
  #outer-header .title { flex: 1; min-width: 0; padding: 0 4px; text-align: center; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  #outer-footer { position: absolute; bottom: 0; left: 0; right: 0; height: 32px; z-index: 20; display: flex; align-items: flex-start; padding: 0 16px 8px; box-sizing: border-box; color: #8A7C63; font-size: 12px; pointer-events: none; }
  #viewport { position: relative; width: 100%; height: 100%; --lantern-sheet-inset-top: 56px; --lantern-sheet-inset-bottom: 48px; }
  foliate-paginator { display: block; width: 100%; height: 100%; }
</style>
</head>
<body>
<div id="shell">
  <div id="outer-header">
    <span id="outer-left-slot" class="slot"><svg width="20" height="20" viewBox="0 0 256 256" fill="currentColor"><path d="M222,128a6,6,0,0,1-6,6H54.49l61.75,61.76a6,6,0,1,1-8.48,8.48l-72-72a6,6,0,0,1,0-8.48l72-72a6,6,0,0,1,8.48,8.48L54.49,122H216A6,6,0,0,1,222,128Z"></path></svg></span>
    <span id="outer-header-title" class="title">Chapter 3 · The Sea Wall</span>
    <span id="outer-right-slot" class="slot"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.125"><path d="M12.3 2.6c.6 3.4 5.2 5.9 5.2 10.6a5.5 5.5 0 0 1-11 .1c0-2.4 1.2-4.1 2.6-5.2.3 1.6 1.1 2.5 2.1 2.8-.6-3-.2-5.9 1.1-8.3Z"></path><path d="M8.2 21.4c2.5.3 5.1.3 7.6 0"></path></svg></span>
  </div>
  <main id="viewport"></main>
  <footer id="outer-footer"><span id="outer-footer-text">全书 4% · 本章还剩 7 页</span></footer>
</div>
<script type="module">
  const shadowRoots = new WeakMap();
  const origAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(init) {
    const sr = origAttachShadow.call(this, init);
    shadowRoots.set(this, sr);
    return sr;
  };
  window.__getShadow = el => shadowRoots.get(el);

  await import('/public/foliate-js/paginator.js');

  const paragraphs = [];
  for (let i = 1; i <= 90; i++) {
    paragraphs.push(
      '<p id="p-' + i + '" data-para="' + i + '">'
      + '<span class="gloss" data-gloss="第' + i + '段中文行间译注：海雾漫过古老的灯塔，纸页随海风轻轻掀起，光影在纸背上留下柔和的倒影。"></span>'
      + 'Paragraph ' + i + ': Across the quiet harbor, the weathered notebook lay open beneath the lantern light while autumn tides folded gently against the stone jetty and distant bells rang through the mist.'
      + '</p>'
    );
  }
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8" /><style>'
    + 'body { margin: 0; font-family: Georgia, serif; font-size: 17px; line-height: 1.7; color: #3B3325; background: #F2E9D8; }'
    + 'p { margin: 0 0 0.9em; }'
    + '.gloss::before { content: attr(data-gloss); display: block; font-size: 0.78em; color: #8A7C63; margin-bottom: 4px; }'
    + '</style></head><body>' + paragraphs.join('') + '</body></html>';
  const sectionUrl = URL.createObjectURL(new Blob([html], { type: 'text/html' }));

  const paginator = document.createElement('foliate-paginator');
  paginator.setAttribute('animated', '');
  paginator.setAttribute('turn-style', 'curl');
  paginator.setAttribute('gap', '6%');
  paginator.setAttribute('max-inline-size', '620px');
  paginator.setAttribute('max-column-count', '2');
  document.getElementById('viewport').appendChild(paginator);

  const outerHeader = document.getElementById('outer-header');
  const outerFooter = document.getElementById('outer-footer');
  const curlEvents = [];
  paginator.addEventListener('curl-state', (e) => {
    const active = Boolean(e.detail?.active);
    curlEvents.push(active);
    outerHeader.style.visibility = active ? 'hidden' : '';
    outerFooter.style.visibility = active ? 'hidden' : '';
  });

  // Once switched on, a host like Reader.tsx: \`relocate\` re-renders the
  // outer footer a task later (React), then hands the sheet the new texts
  // (its effect). The texts name the page so a stale copy is easy to tell.
  let hostOn = false;
  const footerFor = page => '全书 4% · 第 ' + page + ' 页';
  const outerFooterText = document.getElementById('outer-footer-text');
  paginator.addEventListener('relocate', () => {
    if (!hostOn) return;
    setTimeout(() => {
      const page = paginator.page;
      outerFooterText.textContent = footerFor(page);
      paginator.setSheetMarginals({
        footerCurrent: footerFor(page),
        footerNext: footerFor(page + 1),
        footerPrev: footerFor(page - 1),
      });
    }, 0);
  });

  paginator.setSheetMarginals({
    header: 'Chapter 3 · The Sea Wall',
    footerCurrent: '全书 4% · 本章还剩 7 页',
    footerNext: '全书 4% · 本章还剩 6 页',
    footerPrev: '全书 4% · 本章还剩 8 页',
    narrow: true,
    showIcons: true,
    leftIconKind: 'arrow',
    topSafe: '0px',
    bottomSafe: '8px',
    textColor: '#8A7C63',
    hidden: false,
  });

  paginator.open({
    dir: 'ltr',
    sections: [{ load: async () => sectionUrl, unload: () => {} }],
  });
  await paginator.goTo({ index: 0, anchor: 0 });
  paginator.setStyles(['', 'html, body { background: #F2E9D8 !important; color: #3B3325 !important; }']);

  const waitFrames = (n = 4) => new Promise(resolve => {
    let left = n;
    const tick = () => (--left <= 0 ? resolve() : requestAnimationFrame(tick));
    requestAnimationFrame(tick);
  });
  const waitForMirrorsReady = () => new Promise((resolve, reject) => {
    const deadline = performance.now() + 10_000;
    const check = () => {
      const sr = window.__getShadow(paginator);
      const coverTrack = sr?.getElementById('cover-track');
      const bleedTrack = sr?.getElementById('curl-bleed-track');
      const coverDoc = coverTrack?.querySelector('iframe')?.contentDocument;
      const bleedDoc = bleedTrack?.querySelector('iframe')?.contentDocument;
      if (
        coverTrack?.style.width
        && bleedTrack?.style.width
        && coverDoc?.readyState === 'complete'
        && bleedDoc?.readyState === 'complete'
        && coverDoc.querySelectorAll('.gloss').length === 90
        && bleedDoc.querySelectorAll('.gloss').length === 90
      ) {
        return resolve();
      }
      if (performance.now() > deadline) {
        return reject(new Error('curl mirror iframes did not finish loading'));
      }
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  });
  await waitForMirrorsReady();
  await waitFrames(2);

  window.__CURL_TEST__ = {
    async jumpToPage(n) {
      paginator.snapToAlignedPage();
      let guard = 0;
      while (paginator.page < n && guard++ < 25) await paginator.next();
      while (paginator.page > n && guard++ < 25) await paginator.prev();
      await waitFrames(4);
      return { page: paginator.page, pages: paginator.pages, stride: paginator.size };
    },
    async inspectAtDrag(fraction) {
      const sr = window.__getShadow(paginator);
      const stride = paginator.size;
      paginator.scrollBy(Math.round(stride * fraction), 0);
      await waitFrames(3);

      const sheetTop = sr.getElementById('curl-sheet-top');
      const underShadow = sr.getElementById('curl-under-shadow');
      const underShadowBar = sr.getElementById('curl-under-shadow-bar');
      const flap = sr.getElementById('curl-flap');
      const flapBleed = sr.getElementById('curl-flap-bleed');
      const bleedTrack = sr.getElementById('curl-bleed-track');
      const innerCrease = sr.getElementById('curl-inner-crease');
      const topHeader = sr.getElementById('curl-top-header');
      const topLeftIcon = sr.getElementById('curl-top-left-icon');
      const topRightIcon = sr.getElementById('curl-top-right-icon');
      const bleedRightIcon = sr.getElementById('curl-bleed-right-icon');
      const topFooter = sr.getElementById('curl-top-footer');
      const underFooter = sr.getElementById('curl-under-footer');

      const sheetRect = sheetTop.getBoundingClientRect();
      const shadowRect = underShadow.getBoundingClientRect();
      const flapRect = flap.getBoundingClientRect();
      const outerLeftRect = document.getElementById('outer-left-slot').getBoundingClientRect();
      const outerRightRect = document.getElementById('outer-right-slot').getBoundingClientRect();
      const sheetLeftRect = topLeftIcon.getBoundingClientRect();
      const sheetRightRect = topRightIcon.getBoundingClientRect();
      const bleedIframe = bleedTrack.querySelector('iframe');
      const bleedDoc = bleedIframe?.contentDocument;

      return {
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
        curlActiveAttr: paginator.hasAttribute('data-curl-active'),
        outerHeaderVis: outerHeader.style.visibility,
        outerFooterVis: outerFooter.style.visibility,
        sheetRect: { top: sheetRect.top, height: sheetRect.height, width: sheetRect.width },
        shadowRect: { top: shadowRect.top, height: shadowRect.height },
        flapRect: { top: flapRect.top, height: flapRect.height },
        topClipPath: sheetTop.style.clipPath,
        flapClipPath: flap.style.clipPath,
        underShadowTransform: underShadowBar.style.transform,
        innerCreaseVis: innerCrease.style.visibility,
        bleedTransform: flapBleed.style.transform,
        bleedOpacity: Number(flapBleed.style.opacity),
        bleedHasIframe: Boolean(bleedIframe),
        bleedBg: bleedDoc?.body ? bleedDoc.defaultView.getComputedStyle(bleedDoc.body).backgroundColor : null,
        bleedGlossCount: bleedDoc ? bleedDoc.querySelectorAll('.gloss').length : 0,
        topHeaderText: topHeader.textContent,
        topFooterText: topFooter.textContent,
        underFooterText: underFooter.textContent,
        topFooterPainted: getComputedStyle(topFooter).visibility === 'visible',
        leftIconHasSvg: Boolean(topLeftIcon.querySelector('svg')),
        rightIconHasSvg: Boolean(topRightIcon.querySelector('svg')),
        bleedRightIconHasSvg: Boolean(bleedRightIcon.querySelector('svg')),
        leftIconDriftPx: Math.max(
          Math.abs(sheetLeftRect.left - outerLeftRect.left),
          Math.abs(sheetLeftRect.top - outerLeftRect.top),
          Math.abs(sheetLeftRect.width - outerLeftRect.width),
          Math.abs(sheetLeftRect.height - outerLeftRect.height),
        ),
        rightIconDriftPx: Math.max(
          Math.abs(sheetRightRect.left - outerRightRect.left),
          Math.abs(sheetRightRect.top - outerRightRect.top),
          Math.abs(sheetRightRect.width - outerRightRect.width),
          Math.abs(sheetRightRect.height - outerRightRect.height),
        ),
      };
    },
    // Every printed running head / foot the curl layers carry that the
    // browser would paint right now. At rest this must be empty: the outer
    // chrome is the only copy on screen, and a leftover sheet copy (with the
    // text of the last curl) overprints it with stale numbers.
    paintedSheetMarginals() {
      const sr = window.__getShadow(paginator);
      const ids = [
        'curl-under-header', 'curl-under-footer',
        'curl-top-header', 'curl-top-footer',
        'curl-bleed-header', 'curl-bleed-footer',
        'curl-under-left-icon', 'curl-top-left-icon',
      ];
      return ids.filter(id => {
        const el = sr.getElementById(id);
        return el && getComputedStyle(el).visibility === 'visible';
      });
    },
    async resetAndInspect() {
      paginator.snapToAlignedPage();
      await waitFrames(3);
      return {
        curlActiveAttr: paginator.hasAttribute('data-curl-active'),
        outerHeaderVis: outerHeader.style.visibility,
        outerFooterVis: outerFooter.style.visibility,
        curlEvents: [...curlEvents],
        paintedSheetMarginals: this.paintedSheetMarginals(),
      };
    },
    async startHost() {
      hostOn = true;
      const page = paginator.page;
      outerFooterText.textContent = footerFor(page);
      paginator.setSheetMarginals({
        footerCurrent: footerFor(page),
        footerNext: footerFor(page + 1),
        footerPrev: footerFor(page - 1),
      });
      await waitFrames(2);
    },
    async turnAndInspect(dir) {
      const startPage = paginator.page;
      const sr = window.__getShadow(paginator);
      const underFooter = sr.getElementById('curl-under-footer');
      // What the footer corner shows on each frame of the turn and after it.
      const frames = [];
      let sampling = true;
      const sample = () => {
        if (!sampling) return;
        const curl = paginator.hasAttribute('data-curl-active');
        const outerShown = getComputedStyle(outerFooter).visibility === 'visible';
        frames.push({
          curl,
          outer: outerShown ? outerFooterText.textContent : null,
          under: getComputedStyle(underFooter).visibility === 'visible' ? underFooter.textContent : null,
          sheet: this.paintedSheetMarginals(),
        });
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      // A full animated curl turn, as a tap or key gives it.
      await (dir > 0 ? paginator.next() : paginator.prev());
      await waitFrames(12);
      sampling = false;
      const endPage = paginator.page;
      const firstOuter = frames.findIndex((f, i) => i > 0 && f.outer !== null && frames[i - 1].outer === null);
      return {
        moved: endPage - startPage,
        curlActiveAttr: paginator.hasAttribute('data-curl-active'),
        outerFooterVis: outerFooter.style.visibility,
        paintedSheetMarginals: this.paintedSheetMarginals(),
        expected: footerFor(endPage),
        // The outer footer's text on the frame it comes back.
        outerBack: firstOuter >= 0 ? frames[firstOuter].outer : null,
        // Frames, after the curl let go, with a sheet copy still painted.
        doubled: frames.filter(f => !f.curl && f.sheet.length > 0).length,
        // Frames with neither the outer footer nor the under page's showing.
        blank: frames.filter(f => f.outer === null && f.under === null && f.curl).length,
        // Frames during #curlMarginalHold (top sheet already hidden, outer still hidden)
        // where #curl-under-footer showed anything other than the landed page's footer.
        staleHold: frames.filter(
          f => f.curl && !f.sheet.includes('curl-top-footer') && f.under !== null && f.under !== footerFor(endPage),
        ).length,
        frames: frames.length,
      };
    },
    async inspectAdjacentProgress(dir) {
      const page = paginator.page;
      const pctFor = p => '全书 ' + (p * 3) + '% · 第 ' + p + ' 页';
      outerFooterText.textContent = pctFor(page);
      paginator.setSheetMarginals({
        footerCurrent: pctFor(page),
        footerNext: pctFor(page + 1),
        footerPrev: pctFor(page - 1),
      });
      await waitFrames(2);
      const mid = await this.inspectAtDrag(dir > 0 ? 0.45 : -0.45);
      await this.resetAndInspect();
      return {
        currentText: pctFor(page),
        targetText: pctFor(page + dir),
        topFooterText: mid.topFooterText,
        underFooterText: mid.underFooterText,
      };
    },
    async switchToCoverAndCheckCleanup() {
      paginator.setAttribute('turn-style', 'cover');
      await waitFrames(4);
      const sr = window.__getShadow(paginator);
      return {
        bleedIframeCount: sr.getElementById('curl-bleed-track').querySelectorAll('iframe').length,
        curlActiveAttr: paginator.hasAttribute('data-curl-active'),
        paintedSheetMarginals: this.paintedSheetMarginals(),
      };
    },
  };
  window.__READY__ = true;
</script>
</body>
</html>`;
}

describe("headless Chromium: full-screen sheet curl", () => {
  const chromeBin = findChromiumBinary();
  let server: Server | null = null;
  let baseUrl = "";
  let chrome: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  let userDataDir = "";

  const teardownBrowser = async () => {
    const resources = { cdp, chrome, server, userDataDir };
    cdp = null;
    chrome = null;
    server = null;
    userDataDir = "";
    await stopHeadlessChrome(resources);
  };

  before(
    async () => {
      if (!chromeBin) return;
      const harnessHtml = buildFullscreenHarnessHtml();
      userDataDir = await mkdtemp(path.join(tmpdir(), "lantern-fullscreen-curl-"));
      try {
        server = createServer((req, res) => {
          const urlPath = (req.url || "/").split("?")[0];
          if (urlPath === "/" || urlPath === "/harness.html") {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(harnessHtml);
            return;
          }
          const filePath = path.join(REPO_ROOT, urlPath.replace(/^\/+/, ""));
          if (filePath.startsWith(REPO_ROOT) && existsSync(filePath)) {
            const ext = path.extname(filePath);
            const contentType = ext === ".js" ? "application/javascript; charset=utf-8" : "text/plain";
            res.writeHead(200, { "Content-Type": contentType });
            res.end(readFileSync(filePath));
            return;
          }
          res.writeHead(404);
          res.end("Not Found");
        });
        await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
        const addr = server.address();
        assert.ok(addr && typeof addr === "object");
        baseUrl = `http://127.0.0.1:${addr.port}`;

        chrome = spawn(chromeBin, buildHeadlessChromeArgs(userDataDir), {
          stdio: ["ignore", "pipe", "pipe"],
        });

        const browserWsUrl = await waitForBrowserWsUrl(chrome, userDataDir, CHROME_STARTUP_TIMEOUT_MS);
        const httpBase = browserWsUrl.replace(/^ws:\/\//, "http://").replace(/\/devtools\/.*$/, "");
        const targets = await (await fetch(`${httpBase}/json/list`)).json() as Array<{
          type: string;
          webSocketDebuggerUrl?: string;
        }>;
        const pageTarget = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
        assert.ok(pageTarget?.webSocketDebuggerUrl, "No page target found in headless Chrome");

        cdp = await CdpClient.connect(pageTarget.webSocketDebuggerUrl);
        await cdp.send("Page.enable");
        await cdp.send("Runtime.enable");
      } catch (err) {
        await teardownBrowser();
        throw err;
      }
    },
    { timeout: CHROME_STARTUP_TIMEOUT_MS + 15_000 },
  );

  after(teardownBrowser);

  test("headless Chromium: full-screen sheet curl spans 100% viewport height, mirrors bleed-through, syncs marginals, and pulls prev from left spine", async (t) => {
    if (!chromeBin || !cdp) {
      t.skip("Chromium/Chrome binary not available in this environment");
      return;
    }

    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 393,
      height: 852,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.send("Page.navigate", { url: `${baseUrl}/harness.html` });

    await cdp.eval(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 15000;
      const poll = () => {
        if (window.__READY__) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('harness timeout'));
        setTimeout(poll, 50);
      };
      poll();
    })`);

    await cdp.eval(`window.__CURL_TEST__.jumpToPage(3)`);

    // 1. Forward 35% peel on iPhone 393x852: full 100% screen height, reversed bleed-through active,
    //    outer silent header/footer hidden synchronously, under-page footer previews next page!
    const fwd = await cdp.eval<{
      viewportH: number;
      curlActiveAttr: boolean;
      outerHeaderVis: string;
      outerFooterVis: string;
      sheetRect: { top: number; height: number; width: number };
      shadowRect: { top: number; height: number };
      flapRect: { top: number; height: number };
      topClipPath: string;
      flapClipPath: string;
      innerCreaseVis: string;
      bleedTransform: string;
      bleedOpacity: number;
      bleedHasIframe: boolean;
      bleedBg: string | null;
      bleedGlossCount: number;
      topHeaderText: string;
      topFooterText: string;
      underFooterText: string;
      topFooterPainted: boolean;
      leftIconHasSvg: boolean;
      rightIconHasSvg: boolean;
      bleedRightIconHasSvg: boolean;
      leftIconDriftPx: number;
      rightIconDriftPx: number;
    }>(`window.__CURL_TEST__.inspectAtDrag(0.35)`);

    assert.equal(fwd.curlActiveAttr, true);
    assert.equal(fwd.outerHeaderVis, "hidden");
    assert.equal(fwd.outerFooterVis, "hidden");
    assert.equal(fwd.sheetRect.top, 0, "sheet top must reach y=0");
    assert.equal(fwd.sheetRect.height, fwd.viewportH, "sheet height must equal 100% viewport height");
    assert.equal(fwd.shadowRect.top, 0);
    assert.equal(fwd.shadowRect.height, fwd.viewportH);
    assert.equal(fwd.flapRect.top, 0);
    assert.equal(fwd.flapRect.height, fwd.viewportH);
    assert.equal(fwd.innerCreaseVis, "visible");
    assert.equal(fwd.bleedHasIframe, true);
    assert.ok(fwd.bleedTransform.startsWith("matrix("), `expected matrix reflection, got ${fwd.bleedTransform}`);
    assert.ok(fwd.bleedOpacity >= 0.09 && fwd.bleedOpacity <= 0.13, `bleedOpacity=${fwd.bleedOpacity}`);
    assert.equal(fwd.bleedBg, "rgba(0, 0, 0, 0)", "bleed iframe must stay transparent so only ink shows through");
    assert.equal(fwd.bleedGlossCount, 90, "bleed mirror must include all Chinese sentence glosses");
    assert.equal(fwd.topHeaderText, "Chapter 3 · The Sea Wall");
    assert.equal(fwd.topFooterText, "全书 4% · 本章还剩 7 页");
    assert.equal(fwd.underFooterText, "全书 4% · 本章还剩 6 页");
    assert.equal(fwd.topFooterPainted, true, "mid-curl the top sheet carries the footer the outer one handed off");
    assert.equal(fwd.leftIconHasSvg, true, "narrow sheet top header must render ArrowLeft SVG");
    assert.equal(fwd.rightIconHasSvg, true, "narrow sheet top header must render AiMark SVG");
    assert.equal(fwd.bleedRightIconHasSvg, true, "narrow bleed layer must include AiMark SVG");
    assert.equal(fwd.leftIconDriftPx, 0, `ArrowLeft icon drifted ${fwd.leftIconDriftPx}px on frame-0 handoff`);
    assert.equal(fwd.rightIconDriftPx, 0, `AiMark icon drifted ${fwd.rightIconDriftPx}px on frame-0 handoff`);

    const afterFwdReset = await cdp.eval<{
      curlActiveAttr: boolean;
      outerHeaderVis: string;
      outerFooterVis: string;
      paintedSheetMarginals: string[];
    }>(`window.__CURL_TEST__.resetAndInspect()`);
    assert.equal(afterFwdReset.curlActiveAttr, false);
    assert.equal(afterFwdReset.outerHeaderVis, "");
    assert.equal(afterFwdReset.outerFooterVis, "");
    assert.deepEqual(
      afterFwdReset.paintedSheetMarginals,
      [],
      "at rest no curl-layer running head/foot may paint over the outer chrome",
    );

    // 2. Backward 40% pull from left spine: prev page footer on top sheet, current page footer stationary underneath!
    const bwd = await cdp.eval<{
      sheetRect: { top: number; height: number };
      topFooterText: string;
      underFooterText: string;
      flapClipPath: string;
      bleedTransform: string;
      bleedOpacity: number;
    }>(`window.__CURL_TEST__.inspectAtDrag(-0.40)`);
    assert.equal(bwd.sheetRect.top, 0);
    assert.equal(bwd.sheetRect.height, 852);
    assert.ok(bwd.flapClipPath.startsWith("polygon("));
    assert.ok(bwd.bleedTransform.startsWith("matrix("));
    assert.ok(bwd.bleedOpacity >= 0.09 && bwd.bleedOpacity <= 0.13);
    assert.equal(bwd.topFooterText, "全书 4% · 本章还剩 8 页");
    assert.equal(bwd.underFooterText, "全书 4% · 本章还剩 7 页");

    const afterBwdReset = await cdp.eval<{ paintedSheetMarginals: string[] }>(
      `window.__CURL_TEST__.resetAndInspect()`,
    );
    assert.deepEqual(afterBwdReset.paintedSheetMarginals, []);

    // 2b. Whole animated curl turns, forward and back: once each lands the
    //     only footer on screen is the outer one. A leftover sheet footer
    //     overprinted it with the numbers of the last curl (7% / 17 页
    //     over 8% / 10 页 on maple's iPhone, 2026-12-13).
    //     The outer footer also comes back already reading the new page:
    //     until the host has heard `relocate` the under page's printed
    //     footer stays up, so the corner never flicks new -> old -> new.
    await cdp.eval(`window.__CURL_TEST__.startHost()`);
    for (const dir of [1, 1, -1, 1, -1, -1]) {
      const turned = await cdp.eval<{
        moved: number;
        curlActiveAttr: boolean;
        outerFooterVis: string;
        paintedSheetMarginals: string[];
        expected: string;
        outerBack: string | null;
        doubled: number;
        blank: number;
        staleHold: number;
        frames: number;
      }>(`window.__CURL_TEST__.turnAndInspect(${dir})`);
      const label = dir > 0 ? "forward" : "backward";
      assert.equal(turned.moved, dir, `curl turn ${dir} should move one page`);
      assert.equal(turned.curlActiveAttr, false);
      assert.equal(turned.outerFooterVis, "");
      assert.deepEqual(
        turned.paintedSheetMarginals,
        [],
        `after a ${label} curl turn no sheet copy of the footer may stay painted`,
      );
      assert.equal(turned.doubled, 0, `${label}: a sheet footer painted beside the outer one`);
      assert.equal(turned.outerBack, turned.expected, `${label}: the outer footer came back with stale numbers`);
      assert.equal(turned.blank, 0, `${label}: the footer corner went blank during the handoff`);
      assert.equal(turned.staleHold, 0, `${label}: #curlMarginalHold flashed back to the old page's footer`);
    }

    // 2c. Mid-curl percentage preview in both directions: forward under-page
    //     shows next page's own whole-book %; backward incoming top sheet shows
    //     previous page's own whole-book % while under-page keeps current page's.
    const midFwdPct = await cdp.eval<{
      currentText: string;
      targetText: string;
      topFooterText: string;
      underFooterText: string;
    }>(`window.__CURL_TEST__.inspectAdjacentProgress(1)`);
    assert.equal(midFwdPct.topFooterText, midFwdPct.currentText);
    assert.equal(midFwdPct.underFooterText, midFwdPct.targetText);

    const midBwdPct = await cdp.eval<{
      currentText: string;
      targetText: string;
      topFooterText: string;
      underFooterText: string;
    }>(`window.__CURL_TEST__.inspectAdjacentProgress(-1)`);
    assert.equal(midBwdPct.topFooterText, midBwdPct.targetText);
    assert.equal(midBwdPct.underFooterText, midBwdPct.currentText);

    // 3. Switching away to cover tears down #curlBleedIframe cleanly.
    const cleanup = await cdp.eval<{ bleedIframeCount: number; curlActiveAttr: boolean; paintedSheetMarginals: string[] }>(
      `window.__CURL_TEST__.switchToCoverAndCheckCleanup()`,
    );
    assert.equal(cleanup.bleedIframeCount, 0);
    assert.equal(cleanup.curlActiveAttr, false);
    assert.deepEqual(cleanup.paintedSheetMarginals, [], "no curl running head/foot survives a switch to cover");
  });
});
