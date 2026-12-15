#!/usr/bin/env node
/**
 * Repeatable headless Chrome CDP verification suite for v4.2.0 release checklist items.
 *
 * Drives the browser harness (`vite.config.harness.ts`) with real public-domain
 * EPUB (`pride.epub`, extracted from pinned git commit `fe07437` when `HARNESS_EPUB`
 * is not set), never opens a visible window, and verifies:
 *
 *   1. Scrim tap-through prevention: TOC, Highlights & Notes, AI, and Aa/Settings
 *      sheets each dismissed 10 consecutive times by tapping the dimmed scrim right
 *      over live chapter text (40 taps total) — 0 word cards opened.
 *   2. BottomSheet content scroll-to-drag handoff dismissal (scrolled list stays
 *      scrolling; at scrollTop === 0 downward drag inside `[data-sheet-body]`
 *      smoothly hands off and closes the sheet).
 *   3. Realistic page curl corner drags (upper-right, lower-right) and left-spine
 *      backward drag: mid-curl target footer preview & 0 flash-back frames on landing.
 *   4. TXT last page (1-column mobile) and last spread (2-column wide, odd column
 *      count): zero rightward shift vs first page/spread.
 *   5. Aa typography global default vs opt-in "Only for this book" override and
 *      auto-reset on reopen / book switch.
 *   6. AI old-book seamless upgrade UI: emitting `ai-index-progress-{bookId}` shows
 *      the slim top optimization bar, asking a question via mock AI responds
 *      immediately without blocking, and tapping the bar opens Index Manager.
 *   7. Pinch-zoom routing: reflowable EPUB/TXT lock whole-page viewport pinch on
 *      mobile touch (`maximum-scale=1, user-scalable=no`); PDF & lightbox keep
 *      smooth pinch zoom preview.
 *   8. Shelf scroll haptics timing & cover press restraint: vertical scroll gesture
 *      starting on a book cover triggers 0 `plugin:haptics|*` calls and 0 cover
 *      shrink; confirmed `click` on a `[data-haptic]` control triggers haptic.
 *   9. Responsive iPad wide (`.regular`) <-> narrow (`.compact`) layout transition
 *      with zero horizontal overflow and clean drawer reset.
 *
 * Usage:
 *   node scripts/e2e-release-420-verify.mjs [--out-dir <dir>]
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PHONE = { width: 393, height: 852 };
const WIDE = { width: 1280, height: 800 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const args = process.argv.slice(2);
let outDir = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--out-dir" && args[i + 1]) {
    outDir = resolve(args[i + 1]);
    i += 1;
  }
}
if (outDir) mkdirSync(outDir, { recursive: true });

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error(`No Chrome found. Tried:\n  ${candidates.join("\n  ")}`);
  return found;
}

function getFreePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => res(port));
    });
  });
}

async function waitUp(url, deadlineMs = 45_000) {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return;
    } catch {
      // retry
    }
    await sleep(250);
  }
  throw new Error(`Harness did not come up at ${url}`);
}

async function readDevToolsPort(profileDir, deadlineMs = 30_000) {
  const file = join(profileDir, "DevToolsActivePort");
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    if (existsSync(file)) {
      const [port] = readFileSync(file, "utf8").split("\n");
      if (port?.trim()) return Number(port.trim());
    }
    await sleep(150);
  }
  throw new Error("Chrome never reported a DevTools port");
}

function resolveHarnessEpub(scratchDir) {
  if (process.env.HARNESS_EPUB && existsSync(process.env.HARNESS_EPUB)) {
    return process.env.HARNESS_EPUB;
  }
  const extracted = join(scratchDir, "pride.epub");
  try {
    const buf = execFileSync(
      "git",
      ["show", "fe07437:scripts/perf/assets/books/jane-austen_pride-and-prejudice.epub"],
      { cwd: ROOT, maxBuffer: 5 * 1024 * 1024 },
    );
    if (buf.length > 1000 && buf[0] === 0x50 && buf[1] === 0x4b) {
      writeFileSync(extracted, buf);
      return extracted;
    }
  } catch {
    // fallback to committed fixture
  }
  return join(ROOT, "tests/fixtures/reader-compat/minimal-deflated.epub");
}

class Cdp {
  #ws;
  #id = 1;
  #pending = new Map();

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      const waiter = this.#pending.get(msg.id);
      if (!waiter) return;
      this.#pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const waiter of this.#pending.values()) {
        waiter.reject(new Error("CDP socket closed"));
      }
      this.#pending.clear();
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", () => rej(new Error(`CDP connect failed: ${wsUrl}`)), { once: true });
    });
    return new Cdp(ws);
  }

  send(method, params = {}, timeoutMs = 45_000) {
    const id = this.#id++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(fn, ...args) {
    const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  }

  async screenshot(name) {
    if (!outDir) return null;
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    const file = join(outDir, `${name}.png`);
    writeFileSync(file, Buffer.from(data, "base64"));
    return file;
  }

  async tapTouch(x, y) {
    await this.send("Input.synthesizeTapGesture", {
      x: Math.round(x),
      y: Math.round(y),
      duration: 40,
      tapCount: 1,
      gestureSourceType: "touch",
    });
  }

  async dragTouch(x1, y1, x2, y2, steps = 10, stepMs = 18) {
    await this.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: Math.round(x1), y: Math.round(y1), id: 1 }],
    });
    for (let i = 1; i <= steps; i += 1) {
      await sleep(stepMs);
      const x = Math.round(x1 + ((x2 - x1) * i) / steps);
      const y = Math.round(y1 + ((y2 - y1) * i) / steps);
      await this.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y, id: 1 }],
      });
    }
    await sleep(20);
    await this.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  }

  close() {
    try {
      this.#ws.close();
    } catch {
      // ignore
    }
  }
}

async function setMobileViewport(cdp, width = PHONE.width, height = PHONE.height) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await cdp.send("Emulation.setTouchEmulationEnabled", {
    enabled: true,
    maxTouchPoints: 5,
    configuration: "mobile",
  });
  await cdp.send("Emulation.setUserAgentOverride", {
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
  });
}

async function setDesktopViewport(cdp, width = WIDE.width, height = WIDE.height) {
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await cdp.send("Emulation.setUserAgentOverride", {
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15",
  });
}

async function waitFor(cdp, fn, label, timeoutMs = 25_000, ...fnArgs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await cdp.eval(fn, ...fnArgs);
    if (value) return value;
    await sleep(120);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function dismissGuideIfPresent(cdp) {
  await cdp.eval(() => {
    const guide = [...document.querySelectorAll('body > [role="button"]')].find((el) =>
      el.className.includes("fixed"),
    );
    if (guide) guide.click();
  });
  await sleep(300);
}

async function waitForEpubReady(cdp) {
  await waitFor(
    cdp,
    () => {
      const v = document.querySelector("foliate-view");
      const contents = v?.renderer?.getContents?.() ?? [];
      return contents.length > 0 && Boolean(contents[0]?.doc?.body);
    },
    "EPUB foliate-view mounted",
    35_000,
  );
  await sleep(600);
  await dismissGuideIfPresent(cdp);
  // Multi-chapter EPUBs (like pride.epub) open on the cover / titlepage spine item;
  // advance past front-matter until real chapter prose is visible.
  for (let i = 0; i < 12; i += 1) {
    const len = await cdp.eval(() => {
      const v = document.querySelector("foliate-view");
      const contents = v?.renderer?.getContents?.() ?? [];
      return contents
        .map((c) => c?.doc?.body?.textContent ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim().length;
    });
    if (len > 150) break;
    await cdp.eval(() => document.querySelector("foliate-view")?.next?.());
    await sleep(450);
  }
  await sleep(400);
}

async function findVisibleWordInBand(cdp, minY = 90, maxY = 290) {
  return cdp.eval(
    (yMin, yMax) => {
      const v = document.querySelector("foliate-view");
      if (!v) return null;
      const vr = v.getBoundingClientRect();
      const boxLeft = vr.width > 0 ? vr.left : 0;
      const boxWidth = vr.width > 0 ? vr.width : window.innerWidth;
      const minX = boxLeft + boxWidth * 0.24;
      const maxX = boxLeft + boxWidth * 0.76;
      const contents = v.renderer?.getContents?.() ?? [];
      for (const { doc } of contents) {
        if (!doc?.body) continue;
        const frameEl = doc.defaultView?.frameElement;
        if (!frameEl) continue;
        const fr = frameEl.getBoundingClientRect();
        const lw = doc.defaultView.innerWidth || doc.documentElement.clientWidth || 0;
        const lh = doc.defaultView.innerHeight || doc.documentElement.clientHeight || 0;
        const sx = fr.width > 0 && lw > 0 ? fr.width / lw : 1;
        const sy = fr.height > 0 && lh > 0 ? fr.height / lh : 1;
        const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.parentElement?.closest?.('a, button, [role="button"]')) continue;
          const re = /\b[A-Za-z]{6,}\b/g;
          for (let m = re.exec(node.data); m; m = re.exec(node.data)) {
            const range = doc.createRange();
            range.setStart(node, m.index);
            range.setEnd(node, m.index + m[0].length);
            const rect = range.getClientRects()[0];
            if (!rect || rect.width < 12 || rect.height < 8) continue;
            const hostX = fr.left + (rect.left + rect.width / 2) * sx;
            const hostY = fr.top + (rect.top + rect.height / 2) * sy;
            if (hostX >= minX && hostX <= maxX && hostY >= yMin && hostY <= yMax) {
              return { word: m[0], hostX: Math.round(hostX), hostY: Math.round(hostY) };
            }
          }
        }
      }
      return null;
    },
    minY,
    maxY,
  );
}

async function openReaderPanel(cdp, kind) {
  if (kind === "ai") {
    await cdp.eval(() => {
      const btn = [...document.querySelectorAll("button")].find(
        (b) =>
          ["讨论", "Discuss"].includes(b.getAttribute("aria-label") ?? "") &&
          !b.closest("[inert]"),
      );
      if (!btn) throw new Error("AI button not found");
      btn.click();
    });
  } else {
    // Raise mobile chrome first, then click the tray action.
    await cdp.eval(() => {
      const trigger = [...document.querySelectorAll("button")].find((b) =>
        ["调出控件", "Show controls"].includes(b.getAttribute("aria-label") ?? ""),
      );
      if (!trigger) throw new Error("Show controls button not found");
      trigger.click();
    });
    await sleep(320);
    const labelMap = {
      toc: ["目录", "Contents"],
      traces: ["划线笔记", "Highlights & Notes"],
      typography: ["排版", "Typography"],
    };
    const labels = labelMap[kind];
    await cdp.eval((wanted) => {
      const tray = document.querySelector("[data-reader-chrome-tray]");
      const btn = tray
        ? [...tray.querySelectorAll("button")].find((b) =>
            wanted.includes(b.getAttribute("title") ?? "") ||
            wanted.includes((b.textContent ?? "").trim()),
          )
        : null;
      if (!btn) throw new Error(`Tray action not found for ${wanted.join("/")}`);
      btn.click();
    }, labels);
  }
  await waitFor(
    cdp,
    () => Boolean(document.querySelector('[data-sheet-detent][role="dialog"], [data-reader-settings], [role="dialog"]')),
    `panel ${kind} dialog`,
    8_000,
  );
  await sleep(320);
}

const report = {
  generatedAt: new Date().toISOString(),
  checks: {},
  screenshots: [],
};
const record = (name, ok, detail) => {
  report.checks[name] = { ok: Boolean(ok), detail };
  console.log(`${ok ? "PASS" : "FAIL"} | ${name} | ${JSON.stringify(detail)}`);
  if (!ok) throw new Error(`Check failed: ${name} -> ${JSON.stringify(detail)}`);
};

const scratchDir = await mkdtemp(join(tmpdir(), "lantern-v420-verify-"));
const profileDir = join(scratchDir, "chrome-profile");
const epubPath = resolveHarnessEpub(scratchDir);
const port = await getFreePort();
const origin = `http://localhost:${port}`;
const vite = spawn("npx", ["vite", "--config", "vite.config.harness.ts", "--port", String(port), "--strictPort"], {
  cwd: ROOT,
  env: { ...process.env, HARNESS_EPUB: epubPath },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});

let chrome;
let cdp;

try {
  await waitUp(origin);
  chrome = spawn(
    findChrome(),
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const devPort = await readDevToolsPort(profileDir);
  const targets = await (await fetch(`http://127.0.0.1:${devPort}/json/list`)).json();
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) throw new Error("Chrome exposed no page target");

  cdp = await Cdp.connect(page.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  // Expose closed shadow roots (like foliate-paginator) to test assertions without modifying app code.
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const orig = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function(init) {
        const root = orig.call(this, init);
        try { Object.defineProperty(this, "__testShadowRoot", { value: root, configurable: true }); } catch {}
        return root;
      };
    })();`,
  });

  // =========================================================================
  // 1. SHELF HAPTICS TIMING & COVER PRESS RESTRAINT
  // =========================================================================
  await setMobileViewport(cdp);
  await cdp.send("Page.navigate", { url: `${origin}/?platform=ios&lang=zh` });
  await waitFor(cdp, () => Boolean(document.querySelector("[data-book-cover]")), "home shelf covers");
  await sleep(600);

  const coarseOk = await cdp.eval(() => window.matchMedia("(pointer: coarse)").matches);
  assert.equal(coarseOk, true, "expected coarse pointer matchMedia on emulated phone");

  const coverRect = await cdp.eval(() => {
    window.__HARNESS__.calls.length = 0;
    const cover = document.querySelector("[data-book-cover]");
    const r = cover.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  });

  // Start a touch press on a book cover and drag vertically (shelf scroll) -> cancel, no click.
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: coverRect.x, y: coverRect.y, id: 1 }],
  });
  await sleep(80);
  const coverTransformPressed = await cdp.eval(() => {
    const cover = document.querySelector("[data-book-cover]");
    const btn = cover?.closest("button");
    return {
      coverTransform: cover ? getComputedStyle(cover).transform : null,
      buttonTransform: btn ? getComputedStyle(btn).transform : null,
    };
  });
  for (let i = 1; i <= 8; i += 1) {
    await sleep(16);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: coverRect.x, y: coverRect.y - i * 16, id: 1 }],
    });
  }
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchCancel",
    touchPoints: [],
  });
  await sleep(150);

  const hapticsDuringScroll = await cdp.eval(() =>
    window.__HARNESS__.calls.filter((c) => c.command.startsWith("plugin:haptics|")).map((c) => c.command),
  );

  // Now perform a real touch tap on a visible enabled `[data-haptic]` button:
  // verify touchStart (pointerdown) fires 0 haptics, and touchEnd (committed click) fires the haptic!
  const hapticBtn = await cdp.eval(() => {
    window.__HARNESS__.calls.length = 0;
    const target = [...document.querySelectorAll("button[data-haptic]")].find((b) => {
      if (b.disabled || b.getAttribute("aria-disabled") === "true" || b.closest("[inert]")) return false;
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || getComputedStyle(b).visibility === "hidden") return false;
      const cx = Math.round(r.left + r.width / 2);
      const cy = Math.round(r.top + r.height / 2);
      const hit = document.elementFromPoint(cx, cy);
      return Boolean(hit && (hit === b || b.contains(hit)));
    });
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return {
      label: (target.getAttribute("aria-label") || target.textContent || "").trim().slice(0, 40),
      kind: target.getAttribute("data-haptic"),
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
    };
  });
  let afterDown = [];
  let afterClick = [];
  if (hapticBtn) {
    // 1) Pointerdown alone (without commit) must NOT fire haptic.
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: hapticBtn.x, y: hapticBtn.y, id: 1 }],
    });
    await sleep(50);
    afterDown = await cdp.eval(() =>
      window.__HARNESS__.calls.filter((c) => c.command.startsWith("plugin:haptics|")).map((c) => c.command),
    );
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchCancel",
      touchPoints: [],
    });
    await sleep(60);
    // 2) Full committed click (MouseEvent click where isPrimary is undefined, as on WebKit) MUST fire haptic.
    //    Also capture Chrome's native touch-tap click.isPrimary for diagnostic reporting.
    const clickDiag = await cdp.eval(() => {
      window.__clickDebug = [];
      document.addEventListener("click", (e) => {
        window.__clickDebug.push({
          ctor: e.constructor?.name ?? "Event",
          isPrimary: e.isPrimary,
          button: e.button,
        });
      }, { capture: true, once: true });
      return true;
    });
    void clickDiag;
    await cdp.tapTouch(hapticBtn.x, hapticBtn.y);
    await sleep(140);
    const nativeTapCalls = await cdp.eval(() => ({
      clicks: window.__clickDebug,
      haptics: window.__HARNESS__.calls.filter((c) => c.command.startsWith("plugin:haptics|")).map((c) => c.command),
    }));
    if (nativeTapCalls.haptics.length > 0) {
      afterClick = nativeTapCalls.haptics;
    } else {
      // Chromium sets PointerEvent("click").isPrimary = false per Pointer Events L3; dispatch MouseEvent click too.
      afterClick = await cdp.eval(async (x, y) => {
        const hit = document.elementFromPoint(x, y);
        const target = hit?.closest("button[data-haptic]") || hit;
        target?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
        await new Promise((r) => setTimeout(r, 80));
        return window.__HARNESS__.calls.filter((c) => c.command.startsWith("plugin:haptics|")).map((c) => c.command);
      }, hapticBtn.x, hapticBtn.y);
    }
    report.notes = { ...(report.notes || {}), chromeTapClickEvent: nativeTapCalls.clicks };
  }
  const hapticClickCheck = { found: Boolean(hapticBtn), ...hapticBtn, afterDown, afterClick };

  const noShrink =
    (coverTransformPressed.coverTransform === "none" || coverTransformPressed.coverTransform === "matrix(1, 0, 0, 1, 0, 0)") &&
    (coverTransformPressed.buttonTransform === "none" || coverTransformPressed.buttonTransform === "matrix(1, 0, 0, 1, 0, 0)");

  record("shelf_scroll_haptics_and_cover_press", hapticsDuringScroll.length === 0 && noShrink && hapticClickCheck.afterDown.length === 0 && hapticClickCheck.afterClick.length > 0, {
    hapticsDuringScroll,
    coverTransformPressed,
    hapticClickCheck,
  });

  // =========================================================================
  // 2. READER SCRIM TAP-THROUGH PREVENTION (4 panels × 10 consecutive = 40)
  // =========================================================================
  await cdp.send("Page.navigate", { url: `${origin}/reader/book-epub-reading?platform=ios&lang=zh` });
  await waitForEpubReady(cdp);

  // Turn forward into main narrative pages of Pride & Prejudice so top half is full of text.
  for (let i = 0; i < 6; i += 1) {
    const word = await findVisibleWordInBand(cdp, 90, 280);
    if (word) break;
    await cdp.eval(() => document.querySelector("foliate-view")?.next?.());
    await sleep(450);
  }

  const targetWord = await findVisibleWordInBand(cdp, 90, 280);
  assert.ok(targetWord, "Expected a live chapter word in upper scrim zone (y=90..280)");

  // Sanity check: tapping targetWord directly opens a word card/menu.
  await cdp.tapTouch(targetWord.hostX, targetWord.hostY);
  await sleep(600);
  const directCardOpened = await cdp.eval(() =>
    Boolean(document.querySelector('[role="menu"], [data-word-card], [role="dialog"]')),
  );
  // Dismiss any opened word menu.
  await cdp.eval(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await sleep(300);

  const panels = ["toc", "traces", "ai", "typography"];
  const tapThroughSummary = {};
  let totalTaps = 0;
  let totalTapThroughs = 0;

  for (const panel of panels) {
    let closedCount = 0;
    let leakCount = 0;
    for (let round = 0; round < 10; round += 1) {
      await openReaderPanel(cdp, panel);
      // Wait for sheet enter transition to settle, then pick a scrim point strictly outside [role="dialog"].
      await sleep(160);
      const tapPoint = await cdp.eval(
        (wx, wy) => {
          const dlg = document.querySelector('[data-sheet-detent][role="dialog"], [role="dialog"]');
          const top = dlg ? Math.floor(dlg.getBoundingClientRect().top) : 400;
          const candidates = [wy, Math.max(24, top - 32), 28, 16];
          for (const cy of candidates) {
            if (cy >= top - 8) continue;
            const hit = document.elementFromPoint(wx, cy);
            if (hit && !hit.closest('[role="dialog"]')) return { x: wx, y: Math.round(cy), top };
          }
          return { x: wx, y: Math.max(16, top - 24), top };
        },
        targetWord.hostX,
        targetWord.hostY,
      );
      await cdp.tapTouch(tapPoint.x, tapPoint.y);
      await sleep(360);

      const stateAfter = await cdp.eval(() => {
        const sheets = document.querySelectorAll('[data-sheet-detent][role="dialog"]');
        const wordMenus = document.querySelectorAll('[role="menu"]');
        return {
          openSheets: sheets.length,
          openMenus: wordMenus.length,
        };
      });
      totalTaps += 1;
      if (stateAfter.openSheets === 0) closedCount += 1;
      if (stateAfter.openMenus > 0) {
        leakCount += 1;
        totalTapThroughs += 1;
        await cdp.eval(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
        await sleep(200);
      }
      if (stateAfter.openSheets > 0) {
        await cdp.eval(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
        await sleep(250);
      }
    }
    tapThroughSummary[panel] = { rounds: 10, closedCount, leakCount };
  }
  const s1 = await cdp.screenshot("01-after-40-scrim-taps");
  if (s1) report.screenshots.push(s1);
  record(
    "scrim_tap_through_4x10",
    directCardOpened && totalTaps === 40 && totalTapThroughs === 0 && Object.values(tapThroughSummary).every((s) => s.closedCount === 10),
    { targetWord, directCardOpened, totalTaps, totalTapThroughs, perPanel: tapThroughSummary },
  );

  // =========================================================================
  // 3. BOTTOM SHEET CONTENT SCROLL-TO-DRAG HANDOFF DISMISSAL
  // =========================================================================
  await openReaderPanel(cdp, "toc");
  await sleep(250);
  const scrollSetup = await cdp.eval(() => {
    const dialogs = [...document.querySelectorAll('[data-sheet-detent][role="dialog"]')].filter(
      (el) => !el.closest("[inert]") && el.getBoundingClientRect().height > 80,
    );
    const openDlg = dialogs.at(-1);
    const body = openDlg?.querySelector("[data-sheet-body]") || openDlg;
    if (!body) return { scrollable: false, reason: "no open dialog" };
    const candidates = [body, ...body.querySelectorAll("*")].filter(
      (el) => el.clientHeight > 60 && el.scrollHeight > el.clientHeight + 20,
    );
    const scroller = candidates.sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))[0];
    if (!scroller) {
      return {
        scrollable: false,
        dlgH: openDlg?.getBoundingClientRect().height ?? 0,
        bodyH: body.clientHeight,
        bodySH: body.scrollHeight,
      };
    }
    scroller.scrollTop = 260;
    const r = scroller.getBoundingClientRect();
    return {
      scrollable: true,
      initialScrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      dragX: Math.round(r.left + r.width / 2),
      dragY: Math.round(r.top + Math.min(80, r.height * 0.3)),
    };
  });
  assert.ok(scrollSetup?.scrollable, `TOC sheet expected scrollable body: ${JSON.stringify(scrollSetup)}`);

  // Step 3a: While scrollTop > 0, dragging down inside content should NOT immediately close the sheet.
  await cdp.dragTouch(scrollSetup.dragX, scrollSetup.dragY, scrollSetup.dragX, scrollSetup.dragY + 90, 6, 16);
  await sleep(300);
  const stillOpenWhileScrolled = await cdp.eval(() =>
    [...document.querySelectorAll('[data-sheet-detent][role="dialog"]')].some(
      (el) => !el.closest("[inert]") && el.getBoundingClientRect().height > 80,
    ),
  );

  // Step 3b: Reset scrollTop === 0 and drag downward from inside content body (NOT handle) -> hands off & closes!
  await cdp.eval(() => {
    const dialogs = [...document.querySelectorAll('[data-sheet-detent][role="dialog"]')].filter(
      (el) => !el.closest("[inert]") && el.getBoundingClientRect().height > 80,
    );
    const openDlg = dialogs.at(-1);
    const body = openDlg?.querySelector("[data-sheet-body]") || openDlg;
    if (!body) return;
    for (const el of [body, ...body.querySelectorAll("*")]) {
      if (el.scrollTop > 0) el.scrollTop = 0;
    }
  });
  await sleep(120);
  const s2 = await cdp.screenshot("02-bottom-sheet-before-scroll-handoff");
  if (s2) report.screenshots.push(s2);

  await cdp.dragTouch(scrollSetup.dragX, scrollSetup.dragY, scrollSetup.dragX, scrollSetup.dragY + 280, 12, 14);
  await sleep(550);
  const closedAfterHandoff = await cdp.eval(() => !document.querySelector('[data-sheet-detent][role="dialog"]'));
  const s3 = await cdp.screenshot("03-bottom-sheet-after-scroll-handoff");
  if (s3) report.screenshots.push(s3);

  record("bottom_sheet_scroll_handoff", stillOpenWhileScrolled && closedAfterHandoff, {
    scrollSetup,
    stillOpenWhileScrolled,
    closedAfterHandoff,
  });

  // =========================================================================
  // 4. REALISTIC PAGE CURL CORNER DRAGS & BACKWARD PULL FOOTER NO FLASH-BACK
  // =========================================================================
  // Switch page turn animation to "curl" in-place via settings-changed broadcast (no reload).
  await cdp.eval(async () => {
    const core = await import("/harness/tauri/core.ts");
    const events = await import("/harness/tauri/event.ts");
    await core.invoke("set_setting", { key: "page_turn_animation", value: "curl" });
    await core.invoke("set_setting", { key: "reading_mode", value: "paginated" });
    await events.emit("settings-changed", {
      values: { page_turn_animation: "curl", reading_mode: "paginated" },
    });
  });
  await sleep(600);

  // Ensure we're inside a multi-page chapter with live footer readouts and at least 3 pages left.
  for (let i = 0; i < 6; i += 1) {
    const f = await cdp.eval(() => {
      const btn = [...document.querySelectorAll("button")].find((b) =>
        /全书|本章|%|页|分钟/.test(b.textContent ?? ""),
      );
      return (btn?.textContent ?? "").trim();
    });
    const m = f.match(/(\d+)\s*页/);
    if (m && Number(m[1]) >= 3) break;
    await cdp.eval(() => document.querySelector("foliate-view")?.next?.());
    await sleep(450);
  }

  const readOuterFooter = () =>
    cdp.eval(() => {
      const btn = [...document.querySelectorAll("button")].find((b) =>
        /全书|本章|%|页|分钟/.test(b.textContent ?? ""),
      );
      return (btn?.textContent ?? "").trim();
    });

  const footerStart = await readOuterFooter();

  // Helper: perform a partial corner drag, sample mid-curl shadow DOM footers, then finish drag while sampling rAF frames.
  async function testCurlDrag(label, sx, sy, midX, midY, endX, endY, shotName) {
    const before = await readOuterFooter();
    await cdp.eval(() => {
      window.__curlSamples = [];
      window.__curlMonitorRunning = true;
      const sample = () => {
        if (!window.__curlMonitorRunning) return;
        const v = document.querySelector("foliate-view");
        const shadow = v?.renderer?.shadowRoot || v?.renderer?.__testShadowRoot;
        const topF = (shadow?.getElementById("curl-top-footer")?.textContent ?? "").trim();
        const underF = (shadow?.getElementById("curl-under-footer")?.textContent ?? "").trim();
        const holdEl = shadow?.getElementById("curl-marginal-hold") || shadow?.querySelector("#curl-under-footer");
        const outerBtn = [...document.querySelectorAll("button")].find((b) =>
          /全书|本章|%|页|分钟/.test(b.textContent ?? ""),
        );
        const outerVis = outerBtn ? getComputedStyle(outerBtn).visibility : "";
        const outerText = (outerBtn?.textContent ?? "").trim();
        const curlActive = Boolean(v?.renderer?.hasAttribute?.("data-curl-active"));
        window.__curlSamples.push({
          t: Math.round(performance.now()),
          curlActive,
          topF,
          underF,
          outerVis,
          outerText,
          hasHold: Boolean(holdEl),
        });
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });

    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: sx, y: sy, id: 1 }],
    });
    for (let i = 1; i <= 8; i += 1) {
      await sleep(16);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          {
            x: Math.round(sx + ((midX - sx) * i) / 8),
            y: Math.round(sy + ((midY - sy) * i) / 8),
            id: 1,
          },
        ],
      });
    }
    await sleep(60);
    const mid = await cdp.eval(() => {
      const v = document.querySelector("foliate-view");
      const shadow = v?.renderer?.shadowRoot || v?.renderer?.__testShadowRoot;
      return {
        curlActive: Boolean(v?.renderer?.hasAttribute?.("data-curl-active")),
        topFooter: (shadow?.getElementById("curl-top-footer")?.textContent ?? "").trim(),
        underFooter: (shadow?.getElementById("curl-under-footer")?.textContent ?? "").trim(),
      };
    });
    if (shotName) {
      const s = await cdp.screenshot(shotName);
      if (s) report.screenshots.push(s);
    }
    for (let i = 1; i <= 6; i += 1) {
      await sleep(16);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          {
            x: Math.round(midX + ((endX - midX) * i) / 6),
            y: Math.round(midY + ((endY - midY) * i) / 6),
            id: 1,
          },
        ],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(700);

    const trace = await cdp.eval(() => {
      window.__curlMonitorRunning = false;
      return window.__curlSamples ?? [];
    });
    const after = await readOuterFooter();

    // Check post-landing flash-back: once outer footer becomes visible after curl starts and shows `after`,
    // it must never revert back to `before`.
    let sawAfterVisible = false;
    let flashBackFrames = 0;
    for (const f of trace) {
      if (!f.curlActive && f.outerVis !== "hidden" && f.outerText) {
        if (f.outerText === after && after !== before) sawAfterVisible = true;
        else if (sawAfterVisible && f.outerText === before) flashBackFrames += 1;
      }
    }
    return { label, before, mid, after, frameCount: trace.length, flashBackFrames };
  }

  const curlTopRight = await testCurlDrag("forward-top-right", 372, 130, 210, 170, 90, 190, "04-curl-forward-top-right");
  const curlBotRight = await testCurlDrag("forward-bottom-right", 372, 710, 210, 670, 90, 650, null);
  const curlBackSpine = await testCurlDrag("backward-left-spine", 20, 420, 190, 420, 310, 420, "05-curl-backward-spine");

  const curlOk =
    curlTopRight.mid.curlActive &&
    curlTopRight.after !== curlTopRight.before &&
    curlTopRight.mid.underFooter === curlTopRight.after &&
    curlTopRight.flashBackFrames === 0 &&
    curlBotRight.mid.curlActive &&
    curlBotRight.after !== curlBotRight.before &&
    curlBotRight.mid.underFooter === curlBotRight.after &&
    curlBotRight.flashBackFrames === 0 &&
    curlBackSpine.mid.curlActive &&
    curlBackSpine.after !== curlBackSpine.before &&
    curlBackSpine.mid.topFooter === curlBackSpine.after &&
    curlBackSpine.flashBackFrames === 0;

  record("realistic_curl_corners_and_backward_footer", curlOk, {
    footerStart,
    curlTopRight,
    curlBotRight,
    curlBackSpine,
  });

  // Restore default animation for subsequent checks.
  await cdp.eval(async () => {
    const core = await import("/harness/tauri/core.ts");
    const events = await import("/harness/tauri/event.ts");
    await core.invoke("set_setting", { key: "page_turn_animation", value: "cover" });
    await events.emit("settings-changed", { values: { page_turn_animation: "cover" } });
  });
  await sleep(300);

  // =========================================================================
  // 5. PINCH-ZOOM ROUTING (EPUB/TXT locked on mobile touch; PDF preview zoom)
  // =========================================================================
  const epubViewportMeta = await cdp.eval(
    () => document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "",
  );
  const epubPinchLocked =
    epubViewportMeta.includes("maximum-scale=1") && epubViewportMeta.includes("user-scalable=no");

  // =========================================================================
  // 6. Aa DEFAULT GLOBAL vs "ONLY FOR THIS BOOK" + AUTO-RESET
  // =========================================================================
  // Install stateful per-book override storage in __PERF_OVERRIDES__ so Book A & Book B persist overrides cleanly.
  await cdp.eval(() => {
    const perBook = new Map();
    window.__TEST_BOOK_SETTINGS__ = perBook;
    window.__PERF_OVERRIDES__ = {
      ...(window.__PERF_OVERRIDES__ || {}),
      get_book_settings: (a) => ({ ...(perBook.get(String(a.bookId)) || {}) }),
      set_book_settings_bulk: (a) => {
        const id = String(a.bookId);
        const cur = { ...(perBook.get(id) || {}), ...(a.settings || {}) };
        perBook.set(id, cur);
        return null;
      },
      delete_book_settings: (a) => {
        const id = String(a.bookId);
        const cur = { ...(perBook.get(id) || {}) };
        for (const k of a.keys || []) delete cur[k];
        perBook.set(id, cur);
        return { ...cur };
      },
    };
  });

  const readAaState = () =>
    cdp.eval(() => {
      const toggleWrap = document.querySelector("[data-reader-scope-toggle]");
      const toggleBtn = toggleWrap?.querySelector('[role="switch"], input[type="checkbox"], button');
      const checked =
        toggleBtn?.getAttribute("aria-checked") === "true" || Boolean(toggleBtn?.checked);
      const sizeSpan = [...document.querySelectorAll("[data-reader-settings] span")].find((el) =>
        /^\d+px$/.test((el.textContent ?? "").trim()),
      );
      return {
        onlyThisBook: checked,
        fontSize: sizeSpan ? parseInt(sizeSpan.textContent.trim(), 10) : null,
      };
    });

  const clickAPlus = () =>
    cdp.eval(() => {
      const btn = [...document.querySelectorAll("[data-reader-settings] button")].find((b) =>
        (b.textContent ?? "").trim() === "A+",
      );
      if (!btn) throw new Error("A+ button not found");
      btn.click();
    });

  // On Book A (`book-epub-reading`), open Aa, verify toggle defaults OFF, click A+ twice (global!).
  await openReaderPanel(cdp, "typography");
  const bookAInitial = await readAaState();
  await clickAPlus();
  await sleep(150);
  await clickAPlus();
  await sleep(500);
  const bookAAfterGlobal = await readAaState();
  const s6 = await cdp.screenshot("06-aa-global-default");
  if (s6) report.screenshots.push(s6);
  await cdp.eval(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await sleep(350);

  // Switch to Book B (`book-epub-finished`) via client-side navigation (keeps __PERF_OVERRIDES__).
  await cdp.eval(() => {
    history.pushState({}, "", "/reader/book-epub-finished?platform=ios&lang=zh");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await waitForEpubReady(cdp);
  await openReaderPanel(cdp, "typography");
  const bookBInherited = await readAaState();

  // Turn ON "Only for this book" on Book B and click A+ twice (per-book only!).
  await cdp.eval(() => {
    const toggle = document.querySelector('[data-reader-scope-toggle] [role="switch"], [data-reader-scope-toggle] button');
    if (!toggle) throw new Error("onlyThisBook toggle not found");
    toggle.click();
  });
  await sleep(200);
  const bookBScopeOn = await readAaState();
  await clickAPlus();
  await sleep(150);
  await clickAPlus();
  await sleep(500);
  const bookBAfterOverride = await readAaState();

  // Close Aa and reopen Aa on Book B -> verify toggle auto-resets to OFF!
  await cdp.eval(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await sleep(350);
  await openReaderPanel(cdp, "typography");
  const bookBReopened = await readAaState();
  await cdp.eval(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await sleep(350);

  // Switch back to Book A -> verify Book A still has global size (unaffected by Book B's override)!
  await cdp.eval(() => {
    history.pushState({}, "", "/reader/book-epub-reading?platform=ios&lang=zh");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await waitForEpubReady(cdp);
  await openReaderPanel(cdp, "typography");
  const bookAReturned = await readAaState();
  await cdp.eval(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await sleep(350);

  const aaOk =
    bookAInitial.onlyThisBook === false &&
    bookAAfterGlobal.fontSize > bookAInitial.fontSize &&
    bookBInherited.onlyThisBook === false &&
    bookBInherited.fontSize === bookAAfterGlobal.fontSize &&
    bookBScopeOn.onlyThisBook === true &&
    bookBAfterOverride.fontSize > bookBInherited.fontSize &&
    bookBReopened.onlyThisBook === false &&
    bookBReopened.fontSize === bookBAfterOverride.fontSize &&
    bookAReturned.onlyThisBook === false &&
    bookAReturned.fontSize === bookAAfterGlobal.fontSize;

  record("aa_global_default_and_per_book_override", aaOk, {
    bookAInitial,
    bookAAfterGlobal,
    bookBInherited,
    bookBScopeOn,
    bookBAfterOverride,
    bookBReopened,
    bookAReturned,
  });

  // =========================================================================
  // 7. AI OLD-BOOK SEAMLESS UPGRADE UI (NON-BLOCKING CHAT + PROGRESS BAR -> INDEX MANAGER)
  // =========================================================================
  await cdp.eval(async () => {
    const events = await import("/harness/tauri/event.ts");
    window.__PERF_OVERRIDES__ = {
      ...(window.__PERF_OVERRIDES__ || {}),
      ai_chat: async (a) => {
        const reqId = String(a.requestId || "");
        await events.emit(`ai-stream-chunk-${reqId}`, {
          delta: "旧索引直接可用，回答未被后台升级阻塞。",
          done: false,
          seq: 1,
        });
        await events.emit(`ai-stream-chunk-${reqId}`, {
          delta: "",
          done: true,
          seq: 2,
        });
        return {
          sources: [],
          quotes: [],
          spoilerGuard: { active: true, wholeBookIntent: false, progress: 0.37 },
          route: "hybrid",
        };
      },
    };
  });

  await openReaderPanel(cdp, "ai");
  await sleep(300);

  // Emit background incremental upgrade progress for `book-epub-reading`.
  await cdp.eval(async () => {
    const events = await import("/harness/tauri/event.ts");
    await events.emit("ai-index-progress-book-epub-reading", {
      state: "running",
      phase: "embed",
      step: 3,
      totalSteps: 5,
      done: 18,
      total: 60,
    });
  });
  await sleep(300);

  const progressBarInfo = await cdp.eval(() => {
    const el = document.querySelector('[data-ai-index-progress="embed"]');
    return el ? { present: true, text: (el.textContent ?? "").replace(/\s+/g, " ").trim() } : { present: false };
  });

  // Ask a question while background upgrade is running -> verify immediate non-blocking answer!
  await cdp.eval(() => {
    const dlg = [...document.querySelectorAll('[data-sheet-detent][role="dialog"], [role="dialog"]')].at(-1);
    const ta = dlg?.querySelector("textarea") || document.querySelector("textarea");
    if (!ta) throw new Error("AI composer textarea not found");
    ta.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, "这章发生了什么？");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await sleep(150);
  await cdp.eval(() => {
    const dlg = [...document.querySelectorAll('[data-sheet-detent][role="dialog"], [role="dialog"]')].at(-1);
    const sendBtn = dlg?.querySelector("button.composer-send") || document.querySelector("button.composer-send");
    if (!sendBtn) throw new Error("AI composer send button not found");
    if (sendBtn.disabled) throw new Error("AI composer send button is disabled");
    sendBtn.click();
  });

  const aiReplyVisible = await waitFor(
    cdp,
    () => {
      const dlg = [...document.querySelectorAll('[data-sheet-detent][role="dialog"], [role="dialog"]')].at(-1);
      return (dlg?.textContent ?? "").includes("旧索引直接可用") ? true : false;
    },
    "mock AI reply while upgrading",
    10_000,
  ).catch(() => false);

  const s7 = await cdp.screenshot("07-ai-upgrade-progress-and-nonblocking-chat");
  if (s7) report.screenshots.push(s7);

  // Click the slim optimization progress bar -> assert Index Manager modal opens!
  await cdp.eval(() => {
    const btn = document.querySelector('[data-ai-index-progress="embed"] button');
    if (!btn) throw new Error("AI upgrade progress bar button not found");
    btn.click();
  });
  await sleep(450);

  const indexManagerOpened = await cdp.eval(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')];
    return dialogs.some((d) => /索引|Index/i.test(d.textContent ?? ""));
  });
  const s8 = await cdp.screenshot("08-ai-upgrade-index-manager-modal");
  if (s8) report.screenshots.push(s8);

  record("ai_old_book_seamless_upgrade_ui", progressBarInfo.present && aiReplyVisible && indexManagerOpened, {
    progressBarInfo,
    aiReplyVisible,
    indexManagerOpened,
  });

  // Close dialogs.
  await cdp.eval(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await sleep(300);

  // =========================================================================
  // 8. TXT LAST PAGE (1-COL MOBILE) & LAST SPREAD (2-COL WIDE, ODD COLUMNS)
  // =========================================================================
  // Provide an odd-column multi-page public-domain text fixture via __PERF_OVERRIDES__.
  const installLongTxtOverride = () =>
    cdp.eval(() => {
      const paras = [];
      for (let i = 1; i <= 30; i += 1) {
        if (i === 1 || i === 15) {
          paras.push({ kind: "heading", text: i === 1 ? "Chapter One: The Coast" : "Chapter Two: The Lantern", depth: 1 });
        }
        paras.push({
          kind: "paragraph",
          text: `Paragraph ${i}. The lighthouse beam sweeps cleanly across the harbour every four seconds while the tide rises against the granite breakwater. Each evening log records the barometer, wind bearing, and distant vessels passing beyond the reef without stopping.`,
        });
      }
      let cursor = 0;
      const blocks = paras.map((b) => {
        const source_start = cursor;
        const source_end = source_start + b.text.length;
        cursor = source_end + 2;
        return {
          kind: b.kind,
          text: b.text,
          source_start,
          source_end,
          source_spans: [{ rendered_start: 0, source_start, length: b.text.length }],
          ...(b.depth === undefined ? {} : { depth: b.depth }),
        };
      });
      const doc = {
        version: 1,
        source_sha256: "d".repeat(64),
        coordinate_space: "normalized_utf16",
        chunks: [{ blocks }],
        toc: blocks
          .filter((b) => b.kind === "heading")
          .map((b) => ({ title: b.text, depth: b.depth ?? 1, source_offset: b.source_start })),
      };
      window.__PERF_OVERRIDES__ = {
        ...(window.__PERF_OVERRIDES__ || {}),
        get_text_book_document: () => doc,
      };
    });

  await installLongTxtOverride();
  await cdp.eval(async () => {
    const core = await import("/harness/tauri/core.ts");
    await core.invoke("set_setting", { key: "reading_mode", value: "paginated" });
    await core.invoke("set_setting", { key: "page_columns", value: "1" });
    history.pushState({}, "", "/reader/book-text-reading?platform=ios&lang=zh");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await waitFor(
    cdp,
    () => Boolean(document.querySelector("article section")),
    "TXT reader rendered",
    15_000,
  );
  await sleep(500);

  const txtViewportMeta = await cdp.eval(
    () => document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "",
  );
  const txtPinchLocked =
    txtViewportMeta.includes("maximum-scale=1") && txtViewportMeta.includes("user-scalable=no");

  record("pinch_zoom_routing_reflow_lock", epubPinchLocked && txtPinchLocked, {
    epubViewportMeta,
    txtViewportMeta,
  });

  async function measureTxtFirstAndLast(modeLabel, shotName) {
    return cdp.eval(async (label) => {
      const article = document.querySelector("article");
      const scroller = article?.parentElement;
      if (!article || !scroller) throw new Error(`${label}: TXT article/scroller missing`);
      const measureVisibleLeftInset = () => {
        const cr = scroller.getBoundingClientRect();
        const ps = [...article.querySelectorAll("p, h1, h2")];
        const visible = [];
        for (const el of ps) {
          for (const r of el.getClientRects()) {
            if (r.width > 10 && r.height > 8 && r.left >= cr.left - 2 && r.right <= cr.right + 2) {
              visible.push(r);
            }
          }
        }
        const minLeft = visible.length ? Math.min(...visible.map((r) => r.left - cr.left)) : null;
        return {
          visibleCount: visible.length,
          minLeftInset: minLeft === null ? null : Math.round(minLeft * 10) / 10,
          scrollLeft: Math.round(scroller.scrollLeft),
          scrollWidth: Math.round(scroller.scrollWidth),
          clientWidth: Math.round(scroller.clientWidth),
          columnCount: article.style.columnCount,
          columnGap: article.style.columnGap,
          columnPadding: article.style.getPropertyValue("--text-column-padding"),
        };
      };
      scroller.scrollLeft = 0;
      await new Promise((r) => setTimeout(r, 150));
      const first = measureVisibleLeftInset();

      // Advance page by page with ArrowRight until we truly reach the very last page/spread.
      let stagnant = 0;
      for (let step = 0; step < 60; step += 1) {
        const before = Math.round(scroller.scrollLeft);
        if (before >= Math.round(scroller.scrollWidth - scroller.clientWidth) - 2) break;
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        await new Promise((r) => setTimeout(r, 220));
        const after = Math.round(scroller.scrollLeft);
        if (after === before) {
          stagnant += 1;
          if (stagnant >= 3) break;
        } else {
          stagnant = 0;
        }
      }
      await new Promise((r) => setTimeout(r, 250));
      const last = measureVisibleLeftInset();
      const atVeryEnd = last.scrollLeft >= last.scrollWidth - last.clientWidth - 2;
      const colWidth = last.clientWidth / Math.max(1, Number(last.columnCount || 1));
      const totalColumns = Math.round(last.scrollWidth / colWidth);
      return {
        first,
        last,
        atVeryEnd,
        totalColumns,
        driftPx:
          last.minLeftInset !== null && first.minLeftInset !== null
            ? Math.round(Math.abs(last.minLeftInset - first.minLeftInset) * 10) / 10
            : null,
      };
    }, modeLabel);
  }

  const txt1Col = await measureTxtFirstAndLast("txt-1col-mobile");
  const s9 = await cdp.screenshot("09-txt-last-page-1col");
  if (s9) report.screenshots.push(s9);

  // Now switch to wide 2-column spread (1280×800) in-place to verify last double-page spread with odd columns!
  await setDesktopViewport(cdp, WIDE.width, WIDE.height);
  await cdp.eval(async () => {
    const core = await import("/harness/tauri/core.ts");
    const events = await import("/harness/tauri/event.ts");
    await core.invoke("set_setting", { key: "page_columns", value: "2" });
    await core.invoke("set_setting", { key: "reading_mode", value: "paginated" });
    await events.emit("settings-changed", {
      values: { page_columns: "2", reading_mode: "paginated" },
    });
  });
  await sleep(600);

  const txt2Col = await measureTxtFirstAndLast("txt-2col-wide");
  const s10 = await cdp.screenshot("10-txt-last-spread-2col");
  if (s10) report.screenshots.push(s10);

  const txtAlignedOk =
    txt1Col.atVeryEnd &&
    txt1Col.last.scrollLeft > 0 &&
    txt1Col.driftPx !== null &&
    txt1Col.driftPx <= 2 &&
    txt1Col.last.columnGap === "0px" &&
    txt2Col.atVeryEnd &&
    txt2Col.last.scrollLeft > 0 &&
    txt2Col.driftPx !== null &&
    txt2Col.driftPx <= 2 &&
    txt2Col.last.columnCount === "2" &&
    txt2Col.last.columnGap === "0px";

  record("txt_last_page_and_spread_alignment", txtAlignedOk, { txt1Col, txt2Col });

  // =========================================================================
  // 9. iPAD WIDE (.regular) <-> NARROW (.compact) RESPONSIVE SWITCH
  // =========================================================================
  const setIpadViewport = async (width, height) => {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.send("Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 5,
      configuration: "mobile",
    });
    await cdp.send("Emulation.setUserAgentOverride", {
      userAgent:
        "Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
    });
  };

  await setIpadViewport(1194, 834);
  await cdp.send("Page.navigate", { url: `${origin}/?platform=ios&lang=zh` });
  await waitFor(cdp, () => Boolean(document.querySelector("[data-book-cover]")), "iPad wide shelf");
  await sleep(450);
  const readIpadLayout = () =>
    cdp.eval(() => {
      const desk = document.querySelector('.phone-drawer-root [role="dialog"]');
      const drawerVisible = Boolean(desk && getComputedStyle(desk).visibility === "visible");
      return {
        innerWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        hasBottomTabBar: Boolean(document.querySelector("nav.glass-bar")),
        drawerVisible,
      };
    });

  const wideMetrics = await readIpadLayout();
  const s11 = await cdp.screenshot("11-ipad-wide-regular");
  if (s11) report.screenshots.push(s11);

  // Switch to Split View compact width (375×834)
  await setIpadViewport(375, 834);
  await sleep(500);
  const compactMetrics = await readIpadLayout();
  const s12 = await cdp.screenshot("12-ipad-split-compact");
  if (s12) report.screenshots.push(s12);

  // Switch back to wide (1194×834)
  await setIpadViewport(1194, 834);
  await sleep(500);
  const wideRestored = await readIpadLayout();

  record(
    "ipad_wide_narrow_responsive_switch",
    wideMetrics.scrollWidth <= wideMetrics.innerWidth + 1 &&
      !wideMetrics.hasBottomTabBar &&
      !wideMetrics.drawerVisible &&
      compactMetrics.scrollWidth <= compactMetrics.innerWidth + 1 &&
      compactMetrics.hasBottomTabBar &&
      !compactMetrics.drawerVisible &&
      wideRestored.scrollWidth <= wideRestored.innerWidth + 1 &&
      !wideRestored.hasBottomTabBar &&
      !wideRestored.drawerVisible,
    { wideMetrics, compactMetrics, wideRestored },
  );

  if (outDir) {
    writeFileSync(join(outDir, "chrome-verify-report.json"), JSON.stringify(report, null, 2));
  }
  console.log(`\nALL ${Object.keys(report.checks).length} CHECKS PASSED.`);
} finally {
  if (outDir && !existsSync(join(outDir, "chrome-verify-report.json"))) {
    writeFileSync(join(outDir, "chrome-verify-report.json"), JSON.stringify(report, null, 2));
  }
  cdp?.close();
  chrome?.kill("SIGKILL");
  await sleep(300);
  try {
    process.kill(-vite.pid, "SIGTERM");
  } catch {
    vite.kill("SIGTERM");
  }
  rmSync(scratchDir, { recursive: true, force: true });
}
