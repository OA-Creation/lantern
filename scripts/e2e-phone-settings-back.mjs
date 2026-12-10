#!/usr/bin/env node
/**
 * Headless mobile regression test for returning from phone settings sub-pages
 * back to the PhoneDrawer Settings Desk (Scheme 1「推页桌面 · 满屏接力」).
 *
 * Drives headless Chrome over CDP at an iPhone 393×812 touch viewport against
 * the browser harness (`vite.config.harness.ts`), never opens a visible window,
 * and asserts that returning from Depth 1 / Depth 2 / Depth 3 sub-pages via
 * both the top-left back button and left-edge swipe leaves:
 *   - Settings Desk aligned at x === 0, width === innerWidth, transform === "none"
 *   - Every Settings Desk row and heading inside [0, innerWidth]
 *   - Home stage card peeking cleanly at x === 312 (not pushed off-screen)
 *   - Zero non-zero `scrollLeft` across documentElement, body, drawer, and modal
 *
 *   node scripts/e2e-phone-settings-back.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VIEWPORT = { width: 393, height: 812 };
const EXPECTED_STAGE_X = 312;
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
    await sleep(80);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

async function click(cdp, selector) {
  await waitForSelector(cdp, selector);
  await cdp.eval((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`Element not found: ${sel}`);
    el.click();
  }, selector);
}

async function swipeTouch(cdp, selector, startX, endX, y = 300, steps = 12, stepMs = 12, holdMs = 12) {
  await waitForSelector(cdp, selector);
  await cdp.eval(
    async (sel, sx, ex, py, n, interval, hold) => {
      const target = document.querySelector(sel);
      if (!target) throw new Error(`Swipe target not found: ${sel}`);
      const fire = (type, x) =>
        target.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            pointerId: 1,
            pointerType: "touch",
            isPrimary: true,
            clientX: x,
            clientY: py,
            buttons: type === "pointerup" ? 0 : 1,
          }),
        );
      fire("pointerdown", sx);
      for (let i = 1; i <= n; i += 1) {
        await new Promise((r) => setTimeout(r, interval));
        fire("pointermove", sx + ((ex - sx) * i) / n);
      }
      await new Promise((r) => setTimeout(r, hold));
      fire("pointerup", ex);
    },
    selector,
    startX,
    endX,
    y,
    steps,
    stepMs,
    holdMs,
  );
}

async function measure(cdp) {
  return cdp.eval(() => {
    const root = document.querySelector(".phone-drawer-root");
    const desk = root?.querySelector('[role="dialog"]') ?? null;
    const stage = root?.children[3] ?? null;
    const modal = document.querySelector('.settings-scope[tabindex="-1"]');
    const heading = desk?.querySelector("h2") ?? null;
    const rows = desk ? Array.from(desk.querySelectorAll("[data-settings-home]")) : [];
    const nonZeroScrollLefts = [];
    for (const el of [document.documentElement, document.body, ...document.querySelectorAll("*")]) {
      if (el.scrollLeft !== 0) {
        nonZeroScrollLefts.push({
          tag: el.tagName,
          role: el.getAttribute("role"),
          cls: typeof el.className === "string" ? el.className.slice(0, 80) : "",
          scrollLeft: el.scrollLeft,
        });
      }
    }
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.x * 10) / 10,
        right: Math.round(r.right * 10) / 10,
        width: Math.round(r.width * 10) / 10,
      };
    };
    return {
      innerWidth: window.innerWidth,
      deskRect: rectOf(desk),
      deskComputedTransform: desk ? getComputedStyle(desk).transform : null,
      deskInlineTransform: desk ? desk.style.transform : null,
      deskFilter: desk ? desk.style.filter : null,
      deskVisibility: desk ? getComputedStyle(desk).visibility : null,
      headingRect: rectOf(heading),
      rowRects: rows.map((row) => ({
        id: row.getAttribute("data-settings-home"),
        rect: rectOf(row),
      })),
      stageRect: rectOf(stage),
      modalPresent: Boolean(modal),
      modalRect: rectOf(modal),
      nonZeroScrollLefts,
    };
  });
}

function assertDeskRestored(label, m) {
  assert.equal(m.modalPresent, false, `${label}: SettingsModal should be closed`);
  assert.equal(m.deskVisibility, "visible", `${label}: Settings Desk should remain visible`);
  assert.deepEqual(
    m.nonZeroScrollLefts,
    [],
    `${label}: expected zero scrollLeft everywhere, got ${JSON.stringify(m.nonZeroScrollLefts)}`,
  );
  assert.ok(m.deskRect, `${label}: deskRect missing`);
  assert.equal(m.deskRect.x, 0, `${label}: Settings Desk x must be 0, got ${m.deskRect.x}`);
  assert.equal(m.deskRect.width, m.innerWidth, `${label}: Settings Desk width must match viewport`);
  assert.equal(
    m.deskComputedTransform,
    "none",
    `${label}: Settings Desk transform must be none, got ${m.deskComputedTransform}`,
  );
  assert.equal(m.deskFilter, "", `${label}: Settings Desk filter must be cleared`);
  assert.ok(m.headingRect && m.headingRect.x >= 0 && m.headingRect.right <= m.innerWidth, `${label}: heading clipped`);
  assert.ok(m.rowRects.length >= 6, `${label}: expected settings home rows`);
  for (const row of m.rowRects) {
    assert.ok(
      row.rect && row.rect.x >= 0 && row.rect.right <= m.innerWidth,
      `${label}: row ${row.id} outside viewport: ${JSON.stringify(row.rect)}`,
    );
  }
  assert.ok(
    m.stageRect && Math.abs(m.stageRect.x - EXPECTED_STAGE_X) <= 1,
    `${label}: Home stage should peek at x=${EXPECTED_STAGE_X}, got ${JSON.stringify(m.stageRect)}`,
  );
}

function assertSubPageClean(label, m) {
  assert.equal(m.modalPresent, true, `${label}: SettingsModal should be open`);
  assert.deepEqual(
    m.nonZeroScrollLefts,
    [],
    `${label}: expected zero scrollLeft while sub-page is open, got ${JSON.stringify(m.nonZeroScrollLefts)}`,
  );
  assert.ok(m.modalRect && m.modalRect.x === 0 && m.modalRect.width === m.innerWidth, `${label}: modal misaligned`);
}

async function runScenario(cdp, origin, { name, query, dark }) {
  console.log(`· scenario: ${name}`);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }],
  });
  await cdp.send("Page.navigate", { url: `${origin}/${query}` });
  await waitForSelector(cdp, ".phone-drawer-root > div[aria-hidden='true']");
  await sleep(600);

  // 1. Open PhoneDrawer by left-edge swipe from Home
  await swipeTouch(cdp, ".phone-drawer-root > div[aria-hidden='true']", 5, 260, 300);
  await sleep(550);
  assertDeskRestored(`${name} / drawer open`, await measure(cdp));

  // 2. Depth 1 single-pane (通用 / General) -> top-left back button
  await click(cdp, '[data-settings-home="general"]');
  await sleep(450);
  assertSubPageClean(`${name} / inside general`, await measure(cdp));
  await click(cdp, "[data-settings-back]");
  await sleep(600);
  assertDeskRestored(`${name} / back button from general`, await measure(cdp));

  // 3. Depth 1 single-pane (书库与同步 / Library) -> left-edge swipe back
  await click(cdp, '[data-settings-home="library"]');
  await sleep(450);
  assertSubPageClean(`${name} / inside library`, await measure(cdp));
  await swipeTouch(cdp, '.settings-scope[tabindex="-1"] > div', 5, 280, 300);
  await sleep(600);
  assertDeskRestored(`${name} / swipe back from library`, await measure(cdp));

  // 4. Profile pill -> General with focusDisplayName -> back button
  await click(cdp, "[data-settings-profile]");
  await sleep(500);
  assertSubPageClean(`${name} / inside general via profile pill`, await measure(cdp));
  await click(cdp, "[data-settings-back]");
  await sleep(600);
  assertDeskRestored(`${name} / back button from profile pill`, await measure(cdp));

  // 5. Depth 1 list (AI) -> Depth 2 pane (models) -> cancelled swipe -> swipe back -> swipe back to Desk
  await click(cdp, '[data-settings-home="ai"]');
  await sleep(450);
  assertSubPageClean(`${name} / inside ai list`, await measure(cdp));
  await click(cdp, '[data-settings-pane="services:models"]');
  await sleep(450);
  assertSubPageClean(`${name} / inside ai models (depth 2)`, await measure(cdp));
  // Swipe back Depth 2 -> Depth 1 (AI list)
  await swipeTouch(cdp, '.settings-scope[tabindex="-1"] > div', 5, 280, 300);
  await sleep(550);
  assertSubPageClean(`${name} / back to ai list (depth 1)`, await measure(cdp));
  // Cancelled slow partial swipe (~18%, held so release velocity < flick threshold) should keep modal open and desk pushed
  await swipeTouch(cdp, '.settings-scope[tabindex="-1"] > div', 5, 70, 300, 10, 25, 130);
  await sleep(450);
  assertSubPageClean(`${name} / after cancelled swipe on ai list`, await measure(cdp));
  // Full swipe back Depth 1 -> Settings Desk
  await swipeTouch(cdp, '.settings-scope[tabindex="-1"] > div', 5, 280, 300);
  await sleep(600);
  assertDeskRestored(`${name} / swipe back from ai list`, await measure(cdp));

  // 6. Depth 1 list (阅读 / Reading) -> Depth 2 (reading:aids) -> Depth 3 (生词辅助 / passive vocab) -> button back ×3
  await click(cdp, '[data-settings-home="reading"]');
  await sleep(450);
  await click(cdp, '[data-settings-pane="reading:aids"]');
  await sleep(450);
  assertSubPageClean(`${name} / inside reading:aids pane (depth 2)`, await measure(cdp));
  // Open Depth 3 (passive vocab sub-page)
  const openedDepth3 = await cdp.eval(() => {
    const btn = Array.from(document.querySelectorAll('.settings-scope[tabindex="-1"] button')).find(
      (b) => /生词辅助|Vocabulary assist/i.test(b.textContent || ""),
    );
    if (!btn) return false;
    btn.click();
    return true;
  });
  assert.equal(openedDepth3, true, `${name} / expected Depth 3 passive vocab entry inside reading:aids`);
  await sleep(450);
  assertSubPageClean(`${name} / inside passive vocab (depth 3)`, await measure(cdp));
  await click(cdp, "[data-settings-back]");
  await sleep(450);
  // Depth 2 -> Depth 1
  await click(cdp, "[data-settings-back]");
  await sleep(450);
  // Depth 1 -> Desk
  await click(cdp, "[data-settings-back]");
  await sleep(600);
  assertDeskRestored(`${name} / button back from reading stack`, await measure(cdp));

  // 7. Depth 1 list (高级 / Advanced) -> back button
  await click(cdp, '[data-settings-home="advanced"]');
  await sleep(450);
  assertSubPageClean(`${name} / inside advanced list`, await measure(cdp));
  await click(cdp, "[data-settings-back]");
  await sleep(600);
  assertDeskRestored(`${name} / button back from advanced`, await measure(cdp));

  // 8. Close drawer back to Home by swiping left on desk
  await swipeTouch(cdp, '.phone-drawer-root > [role="dialog"]', 240, 20, 300);
  await sleep(500);
  const closed = await measure(cdp);
  assert.equal(closed.deskVisibility, "hidden", `${name} / drawer close: desk should be hidden`);
  assert.ok(closed.stageRect && closed.stageRect.x === 0, `${name} / drawer close: Home stage should be at x=0`);
  assert.deepEqual(closed.nonZeroScrollLefts, [], `${name} / drawer close: zero scrollLeft`);
}

const port = await getFreePort();
const origin = `http://localhost:${port}`;
const vite = spawn("npx", ["vite", "--config", "vite.config.harness.ts", "--port", String(port), "--strictPort"], {
  cwd: ROOT,
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});

const profileDir = await mkdtemp(join(tmpdir(), "lantern-phone-settings-back-"));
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
    deviceScaleFactor: 3,
    mobile: true,
  });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await cdp.send("Emulation.setUserAgentOverride", {
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  });

  await runScenario(cdp, origin, { name: "light-zh", query: "?platform=ios&lang=zh", dark: false });
  await runScenario(cdp, origin, { name: "dark-en", query: "?platform=ios&lang=en", dark: true });

  console.log("PASS: all phone settings sub-page back transitions stayed aligned at x=0 with scrollLeft=0.");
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
