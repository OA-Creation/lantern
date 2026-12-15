#!/usr/bin/env node
/**
 * Headless mobile frame-by-frame regression test for black-flash & snap-back
 * glitches when returning from「设置 → 高级」or「设置 → 关于」on cold start.
 *
 * Drives headless Chrome over CDP at an iPhone 393×812 touch viewport against
 * the browser harness (`vite.config.harness.ts`), never opens a visible window,
 * and repeats >= 20 cold-start cycles entering and returning from `advanced`
 * and `about` via both real touch back-button taps and left-edge swipes (plus
 * nested `advanced -> child pane -> back -> back`).
 *
 * During every return transition it inspects:
 *   1. Every CDP screencast PNG frame for whole-screen pure-black frames
 *      (r,g,b <= 6 covering >= 80% of the viewport, or light-mode luma drop).
 *   2. Every rAF frame for compositor snap-back (screen jumping back to x=0
 *      after sliding off-screen), stuck `data-presence="closing"` frames
 *      stalled by `.pressable` CSS transitions, or `motion-scrim` class flips.
 *   3. Opaque `html`/`body` background colors (preventing transparent gaps from
 *      exposing WKWebView / UIWindow black backing on iOS cold start).
 *   4. Zero wrong-section first-paint frames on reopen (e.g. opening `about`
 *      after `advanced` must not paint `advanced` on frame 0).
 *
 *   node scripts/e2e-phone-settings-back-flash.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VIEWPORT = { width: 393, height: 812 };
const CYCLES_PER_MODE = Number(process.env.LANTERN_FLASH_CYCLES ?? 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  if (!found) {
    throw new Error(`No Chrome found. Tried:\n  ${candidates.join("\n  ")}`);
  }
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

function decodePngFrameStats(buf) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idats = [];
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 4;
  const raw = inflateSync(Buffer.concat(idats));
  const stride = width * bpp;
  const recon = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const srcStart = y * (stride + 1) + 1;
    const dstStart = y * stride;
    for (let i = 0; i < stride; i += 1) {
      const x = raw[srcStart + i];
      const a = i >= bpp ? recon[dstStart + i - bpp] : 0;
      const b = y > 0 ? recon[dstStart - stride + i] : 0;
      const c = y > 0 && i >= bpp ? recon[dstStart - stride + i - bpp] : 0;
      let v = x;
      if (filter === 1) v = (x + a) & 0xff;
      else if (filter === 2) v = (x + b) & 0xff;
      else if (filter === 3) v = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (x + paeth(a, b, c)) & 0xff;
      recon[dstStart + i] = v;
    }
  }
  let totalLuma = 0;
  let pureBlack = 0;
  let samples = 0;
  for (let y = 0; y < height; y += 4) {
    for (let x = 0; x < width; x += 4) {
      const idx = y * stride + x * bpp;
      const r = recon[idx];
      const g = recon[idx + 1];
      const b = recon[idx + 2];
      totalLuma += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (r <= 6 && g <= 6 && b <= 6) pureBlack += 1;
      samples += 1;
    }
  }
  return {
    meanLuma: Math.round((totalLuma / Math.max(1, samples)) * 10) / 10,
    pureBlackRatio: Math.round((pureBlack / Math.max(1, samples)) * 1000) / 1000,
  };
}

class Cdp {
  #ws;
  #id = 1;
  #pending = new Map();
  #listeners = new Map();

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method) {
        for (const fn of this.#listeners.get(msg.method) ?? []) fn(msg.params);
        return;
      }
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

  on(method, fn) {
    if (!this.#listeners.has(method)) this.#listeners.set(method, new Set());
    this.#listeners.get(method).add(fn);
    return () => this.#listeners.get(method)?.delete(fn);
  }

  send(method, params = {}, timeoutMs = 15_000) {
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

  close() {
    try {
      this.#ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForSelector(cdp, selector, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const found = await cdp.eval((sel) => Boolean(document.querySelector(sel)), selector);
    if (found) return;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

async function waitForGone(cdp, selector, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const found = await cdp.eval((sel) => Boolean(document.querySelector(sel)), selector);
    if (!found) return;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for selector to disappear: ${selector}`);
}

/** Real touch tap so `:active` and `.pressable` CSS transitions actually run. */
async function realTouchTap(cdp, selector) {
  await waitForSelector(cdp, selector);
  const pt = await cdp.eval((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`Element not found: ${sel}`);
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, selector);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: pt.x, y: pt.y }],
  });
  await sleep(35);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

async function realTouchSwipe(cdp, startX, endX, y = 320, steps = 10, stepMs = 12) {
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: startX, y }],
  });
  for (let i = 1; i <= steps; i += 1) {
    await sleep(stepMs);
    const x = Math.round(startX + ((endX - startX) * i) / steps);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y }],
    });
  }
  await sleep(12);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

async function installProbes(cdp) {
  await cdp.eval(() => {
    window.__backTrace = [];
    window.__backTracing = false;
    window.__startBackTrace = () => {
      window.__backTrace = [];
      window.__backTracing = true;
      const tick = () => {
        if (!window.__backTracing) return;
        const modal = document.querySelector('.settings-scope[tabindex="-1"]');
        const screen = modal?.querySelector(".phone-drawer-settings-screen");
        const presence = modal?.closest("[data-presence]");
        const screenRect = screen ? screen.getBoundingClientRect() : null;
        window.__backTrace.push({
          t: Math.round(performance.now()),
          modal: Boolean(modal),
          presence: presence?.getAttribute("data-presence") ?? null,
          hasMotionScrim: modal ? modal.classList.contains("motion-scrim") : false,
          screenX: screenRect ? Math.round(screenRect.x) : null,
          heading: modal?.querySelector("h2")?.textContent?.trim() ?? null,
        });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };
    window.__stopBackTrace = () => {
      window.__backTracing = false;
      return window.__backTrace;
    };
  });
}

async function runMode(cdp, origin, { name, query, dark }) {
  const report = {
    mode: name,
    cycles: 0,
    screencastFrames: 0,
    blackFrameCycles: 0,
    snapBackCycles: 0,
    closingStallCycles: 0,
    scrimFlipCycles: 0,
    wrongTitleFirstPaintCycles: 0,
    transparentRoot: false,
    details: [],
  };

  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }],
  });
  await cdp.send("Page.navigate", { url: `${origin}/${query}` });
  await waitForSelector(cdp, ".phone-drawer-root > div[aria-hidden='true']");
  await sleep(500);
  await installProbes(cdp);

  const rootBg = await cdp.eval(() => ({
    html: getComputedStyle(document.documentElement).backgroundColor,
    body: getComputedStyle(document.body).backgroundColor,
  }));
  const isTransparent = (c) => !c || c === "transparent" || c === "rgba(0, 0, 0, 0)";
  if (isTransparent(rootBg.html) || isTransparent(rootBg.body)) {
    report.transparentRoot = true;
    report.details.push(`transparent root background: ${JSON.stringify(rootBg)}`);
  }

  // Open PhoneDrawer via real left-edge touch swipe.
  await realTouchSwipe(cdp, 5, 280, 320);
  await sleep(550);

  const liveFrames = [];
  const offScreencast = cdp.on("Page.screencastFrame", async (params) => {
    liveFrames.push(decodePngFrameStats(Buffer.from(params.data, "base64")));
    await cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "png", everyNthFrame: 1 });

  try {
    const expectedTitle = (target) => {
      if (query.includes("lang=zh")) return target === "advanced" ? "高级" : "关于";
      return target === "advanced" ? "Advanced" : "About";
    };

    for (let i = 0; i < CYCLES_PER_MODE; i += 1) {
      const target = i % 2 === 0 ? "advanced" : "about";
      // Alternate tap-back and swipe-back (including first 2 cold-start cycles: 1 tap + 1 swipe).
      const method = i % 2 === 0 ? "tap" : "swipe";
      report.cycles += 1;

      // Track first paint title on open to catch post-paint useEffect stale-section flashes.
      await cdp.eval(() => window.__startBackTrace());
      await realTouchTap(cdp, `[data-settings-home="${target}"]`);
      await waitForSelector(cdp, '.settings-scope[tabindex="-1"]');
      await sleep(480);
      const enterTrace = await cdp.eval(() => window.__stopBackTrace());
      const firstModalFrame = enterTrace.find((f) => f.modal && f.heading);
      if (firstModalFrame && firstModalFrame.heading !== expectedTitle(target)) {
        report.wrongTitleFirstPaintCycles += 1;
        report.details.push(
          `iter ${i + 1} (${target}/${method}): stale first-paint title "${firstModalFrame.heading}" != "${expectedTitle(target)}"`,
        );
      }

      // Now measure the return transition frame-by-frame.
      liveFrames.length = 0;
      await cdp.eval(() => window.__startBackTrace());
      if (method === "tap") {
        await realTouchTap(cdp, "[data-settings-back]");
      } else {
        await realTouchSwipe(cdp, 6, 290, 320);
      }
      await waitForGone(cdp, '.settings-scope[tabindex="-1"]');
      await sleep(120);
      const backTrace = await cdp.eval(() => window.__stopBackTrace());
      const frames = liveFrames.splice(0, liveFrames.length);
      report.screencastFrames += frames.length;

      const hasBlackFrame = frames.some((f) => f.pureBlackRatio >= 0.8 || (!dark && f.meanLuma < 25));
      if (hasBlackFrame) {
        report.blackFrameCycles += 1;
        report.details.push(`iter ${i + 1} (${target}/${method}): black frame detected in ${JSON.stringify(frames)}`);
      }

      let maxScreenX = -1;
      let snappedBack = false;
      for (const frame of backTrace) {
        if (frame.screenX !== null) {
          if (frame.screenX > maxScreenX) maxScreenX = frame.screenX;
          if (maxScreenX >= 100 && frame.screenX <= 2) {
            snappedBack = true;
            break;
          }
        }
      }
      const closingFrames = backTrace.filter((f) => f.presence === "closing");
      const scrimFlipFrames = backTrace.filter((f) => f.hasMotionScrim);

      if (snappedBack) {
        report.snapBackCycles += 1;
        if (report.details.length < 8) {
          report.details.push(`iter ${i + 1} (${target}/${method}): screen snapped back to x=0 after x=${maxScreenX}`);
        }
      }
      if (closingFrames.length > 0) {
        report.closingStallCycles += 1;
        if (report.details.length < 8) {
          report.details.push(`iter ${i + 1} (${target}/${method}): ${closingFrames.length} stuck closing frames`);
        }
      }
      if (scrimFlipFrames.length > 0) {
        report.scrimFlipCycles += 1;
        if (report.details.length < 8) {
          report.details.push(`iter ${i + 1} (${target}/${method}): motion-scrim class flipped during drawer close`);
        }
      }
    }

    // Bonus: nested inside advanced (advanced -> child pane -> back to advanced -> back to desk).
    for (const method of ["tap", "swipe"]) {
      await realTouchTap(cdp, '[data-settings-home="advanced"]');
      await waitForSelector(cdp, '[data-settings-pane]');
      await sleep(450);
      await realTouchTap(cdp, '[data-settings-pane]');
      await sleep(450);
      liveFrames.length = 0;
      if (method === "tap") {
        await realTouchTap(cdp, "[data-settings-back]");
      } else {
        await realTouchSwipe(cdp, 6, 290, 320);
      }
      await sleep(500);
      if (method === "tap") {
        await realTouchTap(cdp, "[data-settings-back]");
      } else {
        await realTouchSwipe(cdp, 6, 290, 320);
      }
      await waitForGone(cdp, '.settings-scope[tabindex="-1"]');
      await sleep(120);
      const frames = liveFrames.splice(0, liveFrames.length);
      report.screencastFrames += frames.length;
      if (frames.some((f) => f.pureBlackRatio >= 0.8 || (!dark && f.meanLuma < 25))) {
        report.blackFrameCycles += 1;
        report.details.push(`nested advanced (${method}): black frame detected`);
      }
    }
  } finally {
    offScreencast();
    await cdp.send("Page.stopScreencast").catch(() => {});
  }

  return report;
}

const port = await getFreePort();
const origin = `http://localhost:${port}`;
const vite = spawn("npx", ["vite", "--config", "vite.config.harness.ts", "--port", String(port), "--strictPort"], {
  cwd: ROOT,
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});

const profileDir = await mkdtemp(join(tmpdir(), "lantern-settings-flash-"));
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
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await cdp.send("Emulation.setUserAgentOverride", {
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  });

  const light = await runMode(cdp, origin, { name: "light-zh", query: "?platform=ios&lang=zh", dark: false });
  const dark = await runMode(cdp, origin, { name: "dark-en", query: "?platform=ios&lang=en", dark: true });

  for (const r of [light, dark]) {
    console.log(
      `· ${r.mode}: cycles=${r.cycles} screencastFrames=${r.screencastFrames} ` +
        `black=${r.blackFrameCycles} snapBack=${r.snapBackCycles} closingStall=${r.closingStallCycles} ` +
        `scrimFlip=${r.scrimFlipCycles} staleFirstPaint=${r.wrongTitleFirstPaintCycles} transparentRoot=${r.transparentRoot}`,
    );
    for (const d of r.details) console.log(`    ! ${d}`);
  }

  for (const r of [light, dark]) {
    assert.equal(r.transparentRoot, false, `${r.mode}: html/body must have opaque background-color`);
    assert.equal(r.blackFrameCycles, 0, `${r.mode}: detected whole-screen black frame(s)`);
    assert.equal(r.snapBackCycles, 0, `${r.mode}: screen snapped back to x=0 before unmount`);
    assert.equal(r.closingStallCycles, 0, `${r.mode}: closing presence stalled on CSS transitions`);
    assert.equal(r.scrimFlipCycles, 0, `${r.mode}: motion-scrim flipped onto drawer-backed modal during close`);
    assert.equal(r.wrongTitleFirstPaintCycles, 0, `${r.mode}: stale previous-section title painted on reopen`);
  }

  console.log(
    `PASS: ${light.cycles + dark.cycles} cold-start advanced/about back transitions (${light.screencastFrames + dark.screencastFrames} frames) with 0 black/snap-back/stale flashes.`,
  );
} finally {
  cdp?.close();
  chrome?.kill("SIGKILL");
  await sleep(300);
  try {
    process.kill(-vite.pid, "SIGTERM");
  } catch {
    vite.kill("SIGTERM");
  }
  rmSync(profileDir, { recursive: true, force: true });
}
