"use strict";

const fs = require("node:fs");
const path = require("node:path");

function loadPlaywright() {
  const pwDir = process.env.PW_DIR;
  if (pwDir) {
    try {
      return require(path.join(pwDir, "node_modules", "playwright"));
    } catch {
      try {
        return require(path.join(pwDir, "node_modules", "playwright-core"));
      } catch {
        // fall through
      }
    }
  }
  try {
    return require("playwright");
  } catch {
    return require("playwright-core");
  }
}

const pw = loadPlaywright();
const ENGINE = process.env.PERF_BROWSER || "chromium";
if (!pw[ENGINE]) {
  throw new Error(`Unknown PERF_BROWSER=${ENGINE}; expected chromium or webkit`);
}

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:1441").replace(/\/+$/, "");
const QUERY = "?platform=ios&lang=zh";
const READING_BOOK = "book-epub-reading";
const OUT_DIR = path.resolve(__dirname, "../../motion-out");

function ensureOutDir() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  return OUT_DIR;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const FORBIDDEN_MAC_CHROME_APP_RE =
  /(?:^|[\\/])Google Chrome(?: (?:Canary|Beta|Dev))?\.app(?:[\\/]|$)/i;

async function launchBrowser(options = {}) {
  const executablePath = ENGINE === "chromium" ? (process.env.PERF_CHROME || undefined) : undefined;
  if (executablePath && FORBIDDEN_MAC_CHROME_APP_RE.test(executablePath)) {
    throw new Error(
      `Refusing to use macOS system Google Chrome.app from PERF_CHROME="${executablePath}". ` +
        "Omit PERF_CHROME to use Playwright's bundled Chromium.",
    );
  }
  return pw[ENGINE].launch({
    headless: process.env.HEADED === "1" ? false : true,
    ...options,
    ...(executablePath ? { executablePath } : {}),
  });
}

async function createMobileContext(browser, overrides = {}) {
  const base = {
    viewport: { width: 393, height: 812 },
    hasTouch: true,
    deviceScaleFactor: 3,
    // WebKit in Playwright rejects `isMobile: true` with an explicit error;
    // keep it for Chromium and emulate mobile touch + pointer on both.
    ...(ENGINE === "chromium" ? { isMobile: true } : {}),
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    ...overrides,
  };
  return browser.newContext(base);
}

// ---------------------------------------------------------------------------
// Minimal valid multi-chapter EPUB3 generator (STORE ZIP, zero dependencies).
// The harness default EPUB (`minimal-deflated.epub`) has only 1 paragraph and
// therefore only 1 page; paging and scroll measurements need real multi-page
// chapters.
// ---------------------------------------------------------------------------
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoreZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

let cachedEpub = null;
function getTestEpubBuffer() {
  if (process.env.MOTION_EPUB && fs.existsSync(process.env.MOTION_EPUB)) {
    return fs.readFileSync(process.env.MOTION_EPUB);
  }
  if (cachedEpub) return cachedEpub;

  const sampleSentences = [
    "The river flowed quietly past the willows, carrying small leaves and bright ripples toward the bend beyond the meadow.",
    "Mole paused by the bank and listened to the steady rustle of reeds, wondering how many pages of water lay downstream.",
    "Ratty adjusted the oars with practised ease, explaining that a well-trimmed boat turns smoothly when nobody fights the current.",
    "Across the valley, sunlight shifted along the tall grass while distant bells marked the slow afternoon.",
    "Every paragraph in this chapter holds enough ordinary prose to span multiple screens on a phone display, allowing realistic pagination and scrolling tests.",
    "Badger kept his lantern trimmed and his shelves neatly ordered, insisting that clear margins make long evenings far easier on the eyes.",
  ];

  const chapterCount = 4;
  const paragraphsPerChapter = 36;
  const makeChapterXhtml = (idx) => {
    const paras = [];
    for (let p = 0; p < paragraphsPerChapter; p += 1) {
      const s1 = sampleSentences[(p + idx) % sampleSentences.length];
      const s2 = sampleSentences[(p * 2 + idx + 1) % sampleSentences.length];
      const s3 = sampleSentences[(p * 3 + idx + 2) % sampleSentences.length];
      paras.push(`    <p><strong>Ch.${idx + 1} ¶${p + 1}.</strong> ${s1} ${s2} ${s3}</p>`);
    }
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head><title>Chapter ${idx + 1}</title></head>
  <body>
    <h1>Chapter ${idx + 1}: The River Bank</h1>
${paras.join("\n")}
  </body>
</html>`;
  };

  const manifestItems = [];
  const spineItems = [];
  const navItems = [];
  const entries = [
    { name: "mimetype", data: "application/epub+zip" },
    {
      name: "META-INF/container.xml",
      data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    },
  ];

  for (let i = 0; i < chapterCount; i += 1) {
    const file = `ch${i + 1}.xhtml`;
    manifestItems.push(`    <item id="ch${i + 1}" href="${file}" media-type="application/xhtml+xml"/>`);
    spineItems.push(`    <itemref idref="ch${i + 1}"/>`);
    navItems.push(`        <li><a href="${file}">Chapter ${i + 1}: The River Bank</a></li>`);
    entries.push({ name: `EPUB/${file}`, data: makeChapterXhtml(i) });
  }

  entries.push({
    name: "EPUB/nav.xhtml",
    data: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">
  <head><title>Contents</title></head>
  <body>
    <nav epub:type="toc">
      <ol>
${navItems.join("\n")}
      </ol>
    </nav>
  </body>
</html>`,
  });

  entries.push({
    name: "EPUB/package.opf",
    data: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">lantern-motion-probe-epub</dc:identifier>
    <dc:title>The Wind in the Willows (Motion Probe)</dc:title>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">2026-12-08T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${manifestItems.join("\n")}
  </manifest>
  <spine>
${spineItems.join("\n")}
  </spine>
</package>`,
  });

  cachedEpub = buildStoreZip(entries);
  return cachedEpub;
}

async function mountTestEpubRoute(page) {
  const epubBuf = getTestEpubBuffer();
  await page.route("**/__harness/book.epub*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/epub+zip",
      headers: { "Access-Control-Allow-Origin": "*" },
      body: epubBuf,
    });
  });
}

// ---------------------------------------------------------------------------
// Page init script:
//  1) Captures closed shadow roots (for foliate-paginator) into a WeakMap so
//     probes can inspect `#container.scrollLeft`, page width, and animations
//     without touching any application source file.
//  2) Wraps `document.startViewTransition` to log exact timestamps & rejection
//     reasons for `book-open`, `book-close`, and page-turn view transitions.
//  3) Installs a 4ms timer stall detector (engine-neutral across Chromium & WebKit).
//  4) Applies optional `__MOTION_SETTINGS__` overrides via `__PERF_OVERRIDES__`.
// ---------------------------------------------------------------------------
function installMotionProbeInit(config = {}) {
  if (window.top !== window) return;

  // 1) ShadowRoot capture (non-invasive observation)
  const shadows = new WeakMap();
  globalThis.__MOTION_SHADOWS__ = shadows;
  const origAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = origAttachShadow.call(this, init);
    shadows.set(this, root);
    return root;
  };

  // 2) ViewTransition instrumentation
  const vtLog = (globalThis.__MOTION_VT__ = []);
  const origSVT = document.startViewTransition;
  if (typeof origSVT === "function") {
    document.startViewTransition = function (update) {
      const root = document.documentElement;
      const entry = {
        id: vtLog.length + 1,
        routeMotionStart: root.dataset.routeMotion || null,
        pageAnimStart: root.dataset.readerPageAnimation || null,
        pageDirStart: root.dataset.readerPageDirection || null,
        startAt: performance.now(),
        updateStartAt: null,
        updateDoneAt: null,
        readyAt: null,
        finishedAt: null,
        routeMotionEnd: null,
        readyError: null,
        finishedError: null,
        skipped: false,
      };
      vtLog.push(entry);

      const wrappedUpdate = async () => {
        entry.updateStartAt = performance.now();
        try {
          if (typeof update === "function") return await update();
        } finally {
          entry.updateDoneAt = performance.now();
          entry.routeMotionAfterUpdate = root.dataset.routeMotion || null;
        }
      };

      const vt = origSVT.call(this, wrappedUpdate);
      const origSkip = vt.skipTransition?.bind(vt);
      if (origSkip) {
        vt.skipTransition = () => {
          entry.skipped = true;
          return origSkip();
        };
      }
      vt.ready.then(
        () => {
          entry.readyAt = performance.now();
        },
        (err) => {
          entry.readyAt = performance.now();
          entry.readyError = err ? String(err.name ? `${err.name}: ${err.message}` : err) : "rejected";
        },
      );
      vt.finished.then(
        () => {
          entry.finishedAt = performance.now();
          entry.routeMotionEnd = root.dataset.routeMotion || null;
        },
        (err) => {
          entry.finishedAt = performance.now();
          entry.routeMotionEnd = root.dataset.routeMotion || null;
          entry.finishedError = err ? String(err.name ? `${err.name}: ${err.message}` : err) : "rejected";
        },
      );
      return vt;
    };
  }

  // 3) 4ms stall detector (identical to scripts/perf/lib.cjs)
  const longList = (globalThis.__LONG__ = []);
  let lastTick = performance.now();
  const tick = () => {
    const now = performance.now();
    if (now - lastTick > 50) longList.push({ start: lastTick, dur: now - lastTick });
    lastTick = now;
    setTimeout(tick, 4);
  };
  setTimeout(tick, 4);

  // 4) Optional settings + book CFI overrides
  const settingsOverrides = config.settings || {};
  const clearStartCfi = config.clearStartCfi !== false;
  globalThis.__PERF_OVERRIDES__ = Object.assign(globalThis.__PERF_OVERRIDES__ || {}, {
    get_all_settings: (_args, standard) => ({ ...standard(), ...settingsOverrides }),
    get_setting: (args, standard) =>
      Object.prototype.hasOwnProperty.call(settingsOverrides, args?.key)
        ? settingsOverrides[args.key]
        : standard(),
    ...(clearStartCfi
      ? {
          get_book: (args, standard) => {
            const b = standard();
            if (b && b.id === "book-epub-reading") return { ...b, current_cfi: null };
            return b;
          },
          list_books: (_args, standard) => {
            const page = standard();
            if (page && Array.isArray(page.books)) {
              return {
                ...page,
                books: page.books.map((b) =>
                  b.id === "book-epub-reading" ? { ...b, current_cfi: null } : b,
                ),
              };
            }
            return page;
          },
        }
      : {}),
  });

  // 5) Helper to sample rAF frame gaps on demand (generation-guarded so rapid
  // stop/start never leaves two overlapping loops running).
  globalThis.__MOTION_RAF__ = {
    active: false,
    runId: 0,
    gaps: [],
    start() {
      this.gaps = [];
      this.active = true;
      const myId = ++this.runId;
      let prev = performance.now();
      const loop = (now) => {
        if (!this.active || this.runId !== myId) return;
        this.gaps.push(now - prev);
        prev = now;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame((t) => {
        prev = t;
        if (this.active && this.runId === myId) requestAnimationFrame(loop);
      });
    },
    stop() {
      this.active = false;
      this.runId += 1;
      return this.gaps.slice();
    },
  };
}

async function waitForReaderReady(page, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await page.evaluate(() => {
      const view = document.querySelector("foliate-view");
      const contents = view?.renderer?.getContents?.() ?? [];
      const docReady = contents.length > 0 && Boolean(contents[0]?.doc?.body?.textContent?.trim());
      const logged = (window.__HARNESS__?.calls ?? []).some(
        (c) => c.command === "log_webview_warning" && /(^|\n)reader\.open\.ready/.test(String(c.args?.message)),
      );
      return docReady && logged;
    });
    if (ready) return true;
    await sleep(50);
  }
  return false;
}

async function waitForHomeShelf(page, timeoutMs = 15000) {
  await page.waitForSelector(`[data-book-cover="${READING_BOOK}"]`, { timeout: timeoutMs });
}

// Simulate a touch drag inside the chapter iframe document.
// Dispatches BOTH PointerEvents (which `useReaderInteractions.ts` listens to)
// and TouchEvents (which `paginator.js` listens to), matching real mobile browsers.
async function dispatchChapterSwipe(page, opts = {}) {
  const {
    startX = 300,
    endX = 110,
    startY = 400,
    endY = 400,
    steps = 12,
    durationMs = 180,
    cancelInsteadOfEnd = false,
    sendPointer = true,
    sendTouch = true,
    secondFingerAtStep = -1,
  } = opts;

  return page.evaluate(
    async ({
      startX,
      endX,
      startY,
      endY,
      steps,
      durationMs,
      cancelInsteadOfEnd,
      sendPointer,
      sendTouch,
      secondFingerAtStep,
    }) => {
      const view = document.querySelector("foliate-view");
      const doc = view?.renderer?.getContents?.()?.[0]?.doc;
      if (!doc) return { ok: false, reason: "no-chapter-doc" };
      const win = doc.defaultView;
      const frame = win?.frameElement;
      const frameRect = frame?.getBoundingClientRect() || { left: 0, top: 0 };

      // Pick a target element near the center of the currently visible column
      const localX = Math.max(10, startX - frameRect.left);
      const localY = Math.max(10, startY - frameRect.top);
      const target = doc.elementFromPoint(localX, localY) || doc.body;

      const makeTouch = (id, screenX, screenY) => {
        const clientX = screenX - frameRect.left;
        const clientY = screenY - frameRect.top;
        // WebKit exposes `Touch` as a function but throws `TypeError: Illegal constructor`
        // when invoked with `new`. Fall back to a Touch-shaped object.
        if (typeof win.Touch === "function") {
          try {
            return new win.Touch({
              identifier: id,
              target,
              clientX,
              clientY,
              screenX,
              screenY,
              pageX: clientX,
              pageY: clientY,
            });
          } catch {
            // fall through to plain Touch-like record
          }
        }
        return {
          identifier: id,
          target,
          clientX,
          clientY,
          screenX,
          screenY,
          pageX: clientX,
          pageY: clientY,
        };
      };

      const fireTouch = (type, changed, active) => {
        let ev;
        try {
          ev = new win.TouchEvent(type, {
            bubbles: true,
            cancelable: true,
            touches: active,
            targetTouches: active,
            changedTouches: changed,
          });
        } catch {
          ev = new win.Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(ev, "touches", { value: active });
          Object.defineProperty(ev, "targetTouches", { value: active });
          Object.defineProperty(ev, "changedTouches", { value: changed });
        }
        target.dispatchEvent(ev);
      };

      const firePointer = (type, screenX, screenY, pointerId = 1, isPrimary = true) => {
        if (typeof win.PointerEvent !== "function") return;
        const clientX = screenX - frameRect.left;
        const clientY = screenY - frameRect.top;
        try {
          const ev = new win.PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId,
            pointerType: "touch",
            isPrimary,
            button: 0,
            buttons: type === "pointerup" || type === "pointercancel" ? 0 : 1,
            clientX,
            clientY,
            screenX,
            screenY,
          });
          target.dispatchEvent(ev);
        } catch {
          // ignore if engine rejects synthetic PointerEvent
        }
      };

      const stepMs = Math.max(8, Math.round(durationMs / Math.max(1, steps)));
      const t0 = makeTouch(1, startX, startY);
      if (sendPointer) firePointer("pointerdown", startX, startY);
      if (sendTouch) fireTouch("touchstart", [t0], [t0]);

      let lastX = startX;
      let lastY = startY;
      for (let i = 1; i <= steps; i += 1) {
        await new Promise((r) => setTimeout(r, stepMs));
        const frac = i / steps;
        lastX = startX + (endX - startX) * frac;
        lastY = startY + (endY - startY) * frac;
        const t = makeTouch(1, lastX, lastY);
        const active = [t];
        if (secondFingerAtStep === i) {
          const t2 = makeTouch(2, lastX + 40, lastY + 40);
          active.push(t2);
          if (sendTouch) fireTouch("touchstart", [t2], active);
        }
        if (sendPointer) firePointer("pointermove", lastX, lastY);
        if (sendTouch) fireTouch("touchmove", [t], active);
      }

      await new Promise((r) => setTimeout(r, 8));
      const tEnd = makeTouch(1, lastX, lastY);
      if (cancelInsteadOfEnd) {
        if (sendPointer) firePointer("pointercancel", lastX, lastY);
        if (sendTouch) fireTouch("touchcancel", [tEnd], []);
      } else {
        if (sendPointer) firePointer("pointerup", lastX, lastY);
        if (sendTouch) fireTouch("touchend", [tEnd], []);
      }
      return { ok: true };
    },
    {
      startX,
      endX,
      startY,
      endY,
      steps,
      durationMs,
      cancelInsteadOfEnd,
      sendPointer,
      sendTouch,
      secondFingerAtStep,
    },
  );
}

// Inspect alignment & lingering state inside the reader and at top-level window.
async function inspectAlignment(page) {
  return page.evaluate(() => {
    const view = document.querySelector("foliate-view");
    const renderer = view?.renderer || null;
    const shadow = renderer ? globalThis.__MOTION_SHADOWS__?.get(renderer) : null;
    const container = shadow?.getElementById?.("container") || null;
    const viewEl = container?.firstElementChild || null;
    const iframe = viewEl?.querySelector?.("iframe") || null;

    const containerRect = container ? container.getBoundingClientRect() : null;
    const viewRect = viewEl ? viewEl.getBoundingClientRect() : null;
    const iframeRect = iframe ? iframe.getBoundingClientRect() : null;

    const size = renderer?.size ?? (containerRect ? containerRect.width : 0);
    const scrollLeft = container ? container.scrollLeft : null;
    const scrollTop = container ? container.scrollTop : null;
    const pageIdx = renderer?.page ?? null;
    const pages = renderer?.pages ?? null;
    const scrolled = renderer?.scrolled ?? null;

    let modResidualPx = null;
    if (!scrolled && typeof scrollLeft === "number" && size > 0) {
      const nearestPage = Math.round(scrollLeft / size);
      modResidualPx = Number((scrollLeft - nearestPage * size).toFixed(3));
    }

    const viewAnimations = viewEl && typeof viewEl.getAnimations === "function"
      ? viewEl.getAnimations().map((a) => ({
          playState: a.playState,
          currentTime: a.currentTime,
          fill: a.effect?.getTiming?.()?.fill ?? null,
        }))
      : [];
    const viewTransform = viewEl ? getComputedStyle(viewEl).transform : null;

    const viewportEl = document.querySelector(".reader-page-viewport");
    const viewportTransform = viewportEl ? getComputedStyle(viewportEl).transform : null;
    const viewportClasses = viewportEl
      ? [...viewportEl.classList].filter((c) => c.startsWith("reader-page-") && c !== "reader-page-viewport")
      : [];

    const root = document.documentElement;
    const vv = window.visualViewport;
    return {
      hasView: Boolean(view),
      hasShadow: Boolean(shadow),
      scrolled,
      page: pageIdx,
      pages,
      size: size ? Number(size.toFixed(3)) : 0,
      scrollLeft: typeof scrollLeft === "number" ? Number(scrollLeft.toFixed(3)) : null,
      scrollTop: typeof scrollTop === "number" ? Number(scrollTop.toFixed(3)) : null,
      modResidualPx,
      containerLeft: containerRect ? Number(containerRect.left.toFixed(3)) : null,
      containerWidth: containerRect ? Number(containerRect.width.toFixed(3)) : null,
      iframeLeft: iframeRect ? Number(iframeRect.left.toFixed(3)) : null,
      viewTransform,
      viewAnimations,
      viewportTransform,
      viewportClasses,
      pageTurnActive: viewportEl?.dataset?.pageTurnActive ?? null,
      rootDataset: {
        routeMotion: root.dataset.routeMotion ?? null,
        readerPageAnimation: root.dataset.readerPageAnimation ?? null,
        readerPageDirection: root.dataset.readerPageDirection ?? null,
        sheetReceding: root.hasAttribute("data-sheet-receding"),
        sheetRecede: root.style.getPropertyValue("--sheet-recede") || null,
      },
      windowScroll: { x: window.scrollX, y: window.scrollY },
      visualViewport: vv
        ? {
            scale: Number(vv.scale.toFixed(6)),
            offsetLeft: Number(vv.offsetLeft.toFixed(3)),
            offsetTop: Number(vv.offsetTop.toFixed(3)),
            width: Number(vv.width.toFixed(3)),
            height: Number(vv.height.toFixed(3)),
          }
        : null,
      misaligned:
        (typeof modResidualPx === "number" && Math.abs(modResidualPx) > 2)
        || (viewTransform != null && viewTransform !== "none")
        || viewAnimations.some((a) => a.playState !== "idle")
        || viewportClasses.length > 0
        || Math.abs(window.scrollX) > 1
        || (vv != null && (Math.abs(vv.offsetLeft) > 1 || Math.abs(vv.scale - 1) > 0.01)),
    };
  });
}

// Open mobile raised chrome (by tapping center blank/top strip) and click back button.
async function triggerBookClose(page) {
  // First ensure chrome is raised if back button is currently inert
  const clickBack = async () =>
    page.evaluate(() => {
      const buttons = [...document.querySelectorAll("button")];
      const back = buttons.find((b) => {
        const label = b.getAttribute("aria-label") || "";
        return /返回|书架|library|back/i.test(label) && !b.closest("[inert]");
      });
      if (!back) return false;
      back.click();
      return true;
    });

  if (await clickBack()) return true;

  // Tap middle of screen to raise mobile chrome, or dispatch Escape / tap middle of viewport
  await page.evaluate(() => {
    const view = document.querySelector("foliate-view");
    const doc = view?.renderer?.getContents?.()?.[0]?.doc;
    if (doc) {
      // Click on top padding / blank area inside doc at horizontal center
      const frame = doc.defaultView?.frameElement;
      const rect = frame?.getBoundingClientRect() || { left: 0, top: 0 };
      const x = window.innerWidth / 2 - rect.left;
      const y = 8;
      doc.body.dispatchEvent(
        new doc.defaultView.MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: x,
          clientY: y,
        }),
      );
    }
  });
  await sleep(120);
  if (await clickBack()) return true;

  // Fallback: tap directly at (196, 60) via Playwright touchscreen/mouse
  await page.mouse.click(196, 60);
  await sleep(150);
  if (await clickBack()) return true;

  // Final fallback: force-click back button even if inert was mid-transition
  return page.evaluate(() => {
    const buttons = [...document.querySelectorAll("button")];
    const back = buttons.find((b) => /返回|书架|library|back/i.test(b.getAttribute("aria-label") || ""));
    if (!back) return false;
    back.click();
    return true;
  });
}

function percentile(arr, p) {
  if (!arr.length) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function median(arr) {
  const nums = arr.filter((n) => typeof n === "number" && Number.isFinite(n));
  if (!nums.length) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return Number(val.toFixed(2));
}

function summarizeFrameGaps(gaps) {
  if (!gaps || !gaps.length) {
    return { count: 0, p50: null, p95: null, max: null, over20ms: 0, over33ms: 0, over50ms: 0 };
  }
  return {
    count: gaps.length,
    p50: percentile(gaps, 50),
    p95: percentile(gaps, 95),
    max: Number(Math.max(...gaps).toFixed(2)),
    over20ms: gaps.filter((g) => g > 20).length,
    over33ms: gaps.filter((g) => g > 33.4).length,
    over50ms: gaps.filter((g) => g > 50).length,
  };
}

module.exports = {
  pw,
  ENGINE,
  BASE_URL,
  QUERY,
  READING_BOOK,
  OUT_DIR,
  ensureOutDir,
  sleep,
  launchBrowser,
  createMobileContext,
  mountTestEpubRoute,
  installMotionProbeInit,
  waitForReaderReady,
  waitForHomeShelf,
  dispatchChapterSwipe,
  inspectAlignment,
  triggerBookClose,
  percentile,
  median,
  summarizeFrameGaps,
};
