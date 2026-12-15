// @browser-test
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import {
  buildHeadlessChromeArgs,
  CDP_CALL_TIMEOUT_MS,
  CHROME_STARTUP_TIMEOUT_MS,
  stopHeadlessChrome,
  waitForBrowserWsUrl,
} from "./headless-chrome-helper.ts";
import {
  resolveWideReaderHeaderBoxClass,
  TOP_INSET_SLIM,
} from "../src/utils/top-inset.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

function findPlaywrightHeadlessShell(): string | null {
  const cacheDir = path.join(homedir(), "Library", "Caches", "ms-playwright");
  if (!existsSync(cacheDir)) return null;
  let dirs: string[];
  try {
    dirs = readdirSync(cacheDir)
      .filter((name) => name.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse();
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const base = path.join(cacheDir, dir);
    for (const sub of ["chrome-headless-shell-mac-arm64", "chrome-headless-shell-mac-x64", "chrome-linux"]) {
      const bin = path.join(base, sub, "chrome-headless-shell");
      if (existsSync(bin)) return bin;
    }
  }
  return null;
}

function findHeadlessBrowser(): { binary: string; isHeadlessShell: boolean } {
  const envBin = process.env.CHROME_BIN || process.env.CHROME_PATH;
  if (envBin && existsSync(envBin)) {
    return { binary: envBin, isHeadlessShell: path.basename(envBin).includes("headless-shell") };
  }
  const pwShell = findPlaywrightHeadlessShell();
  if (pwShell) {
    return { binary: pwShell, isHeadlessShell: true };
  }
  // Linux CI runners (never launch /Applications/Google Chrome.app on macOS).
  const linuxCandidates = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ];
  for (const candidate of linuxCandidates) {
    if (existsSync(candidate)) {
      return { binary: candidate, isHeadlessShell: false };
    }
  }
  throw new Error(
    "No headless Chromium binary found (checked CHROME_BIN/CHROME_PATH, Playwright chromium_headless_shell, and Linux system paths)",
  );
}

class MinimalCdp {
  #ws: WebSocket;
  #nextId = 1;
  #pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

  constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (!msg.id) return;
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
      else entry.resolve(msg.result);
    });
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = this.#nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP timeout after ${CDP_CALL_TIMEOUT_MS}ms: ${method}`));
      }, CDP_CALL_TIMEOUT_MS);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.#ws.send(JSON.stringify(payload));
    });
  }

  close(): void {
    try {
      this.#ws.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Translates the Tailwind utility tokens returned by `resolveWideReaderHeaderBoxClass`
 * and `TOP_INSET_SLIM` into concrete CSS declarations for the standalone browser
 * layout fixture so tests validate the actual exported class strings rather than
 * hand-copied duplicates.
 */
function cssForHeaderClasses(classList: string): string {
  const tokens = classList.trim().split(/\s+/);
  const rules: string[] = [];
  for (const token of tokens) {
    if (token === "h-titlebar") rules.push("height: var(--spacing-titlebar);");
    else if (token === "pl-lights-clear") rules.push("padding-left: var(--spacing-lights-clear);");
    else if (token === "pr-section") rules.push("padding-right: var(--spacing-section);");
    else if (token === "px-section") rules.push("padding-left: var(--spacing-section); padding-right: var(--spacing-section);");
    else if (token === "py-2") rules.push("padding-top: 0.5rem; padding-bottom: 0.5rem;");
    else if (token === "pb-2") rules.push("padding-bottom: 0.5rem;");
    else if (token === "px-3") rules.push("padding-left: 0.75rem; padding-right: 0.75rem;");
    else if (token === "pt-safe-top") rules.push("padding-top: var(--spacing-safe-top);");
    else if (token === "pt-titlebar-slim") rules.push("padding-top: var(--spacing-titlebar-slim);");
    else if (token.startsWith("pt-[") && token.endsWith("]")) rules.push(`padding-top: ${token.slice(4, -1)};`);
    else if (token.startsWith("pl-[") && token.endsWith("]")) rules.push(`padding-left: ${token.slice(4, -1)};`);
    else if (token.startsWith("pr-[") && token.endsWith("]")) rules.push(`padding-right: ${token.slice(4, -1)};`);
    else if (token.startsWith("md:")) continue;
    else throw new Error(`Unhandled header utility token in layout fixture: ${token}`);
  }
  return rules.join(" ");
}

describe("iPad reader top bar safe-area clearance", () => {
  test("resolveWideReaderHeaderBoxClass preserves macOS/desktop and clears iPadOS status bar without native glass", () => {
    const macMain = resolveWideReaderHeaderBoxClass({ hasTitleBarInset: true }, false);
    assert.equal(macMain, "h-titlebar pl-lights-clear pr-section");

    const macStandalone = resolveWideReaderHeaderBoxClass({ hasTitleBarInset: true }, true);
    assert.equal(macStandalone, "px-3 md:gap-0 md:px-section pt-titlebar-slim pb-2");

    const ipadOrWinMain = resolveWideReaderHeaderBoxClass({ hasTitleBarInset: false }, false);
    assert.match(ipadOrWinMain, /pt-\[max\(0\.5rem,var\(--spacing-safe-top\)\)\]/);
    assert.match(ipadOrWinMain, /pb-2/);
    assert.match(ipadOrWinMain, /pl-\[max\(var\(--spacing-section\),var\(--spacing-safe-left\)\)\]/);
    assert.match(ipadOrWinMain, /pr-\[max\(var\(--spacing-section\),var\(--spacing-safe-right\)\)\]/);
    // Reader zero-glass redline: never depend on --native-ipad-topbar-clearance.
    assert.doesNotMatch(ipadOrWinMain, /--native-ipad-topbar-clearance/);

    const winStandalone = resolveWideReaderHeaderBoxClass({ hasTitleBarInset: false }, true);
    assert.equal(winStandalone, "px-3 md:gap-0 md:px-section pt-safe-top pb-2");

    // Reader.tsx must delegate wideHeaderBox to resolveWideReaderHeaderBoxClass
    // and never reference iPad native tab-bar clearance.
    const readerSrc = readFileSync(path.join(ROOT, "src/pages/Reader.tsx"), "utf8");
    assert.match(readerSrc, /resolveWideReaderHeaderBoxClass\(platform,\s*isStandaloneWindow\)/);
    assert.doesNotMatch(readerSrc, /--native-ipad-topbar-clearance/);
    assert.ok(TOP_INSET_SLIM === "pt-titlebar-slim" || TOP_INSET_SLIM === "pt-safe-top");
  });

  describe("browser layout assertions (top bar top edge >= safe area)", () => {
    let server: Server | null = null;
    let port = 0;
    let chrome: ChildProcess | null = null;
    let cdp: MinimalCdp | null = null;
    let userDataDir = "";

    before(async () => {
      server = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html data-window="main">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; }
  :root {
    --spacing-section: max(24px, 1.5%);
    --spacing-titlebar: 52px;
    --spacing-titlebar-slim: 40px;
    --spacing-lights-clear: 92px;
    --spacing-safe-top: var(--native-safe-top, env(safe-area-inset-top, 0px));
    --spacing-safe-left: var(--native-safe-left, env(safe-area-inset-left, 0px));
    --spacing-safe-right: var(--native-safe-right, env(safe-area-inset-right, 0px));
  }
  .reader-shell { display: flex; flex-direction: column; height: 100vh; }
  header.wide {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    flex-shrink: 0;
  }
  header.narrow {
    display: flex;
    flex-shrink: 0;
  }
  .toolbar-group {
    display: flex;
    align-items: center;
    height: 36px;
    border-radius: 9999px;
    gap: 2px;
    padding: 0 4px;
  }
  .narrow-strip {
    display: flex;
    height: 40px;
    flex: 1;
    align-items: center;
    justify-content: space-between;
    padding: 0 4px;
  }
  .narrow-btn { width: 40px; height: 40px; }
</style>
</head>
<body><div id="mount"></div></body>
</html>`);
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      port = addr.port;

      const { binary, isHeadlessShell } = findHeadlessBrowser();
      userDataDir = await mkdtemp(path.join(tmpdir(), "lantern-ipad-statusbar-test-"));
      let args = buildHeadlessChromeArgs(userDataDir);
      if (isHeadlessShell) {
        args = args.filter((arg) => arg !== "--headless=new");
      }
      chrome = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
      const wsUrl = await waitForBrowserWsUrl(chrome, userDataDir, CHROME_STARTUP_TIMEOUT_MS);
      const ws = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", (err) => reject(err), { once: true });
      });
      cdp = new MinimalCdp(ws);
    });

    after(async () => {
      await stopHeadlessChrome({ cdp, chrome, server, userDataDir });
    });

    interface LayoutCase {
      name: string;
      width: number;
      height: number;
      safeTop: number;
      safeLeft?: number;
      safeRight?: number;
      isNarrow: boolean;
      hasTitleBarInset: boolean;
      expectedHeaderPadTop: number;
      expectedMinControlTop: number;
      expectedMinLeft?: number;
      expectedMaxRightInset?: number;
      expectedHeaderHeight?: number;
    }

    const cases: LayoutCase[] = [
      {
        name: "iPad Pro 13-inch portrait (iPadOS 26/27 safeTop=32)",
        width: 1032,
        height: 1376,
        safeTop: 32,
        isNarrow: false,
        hasTitleBarInset: false,
        expectedHeaderPadTop: 32,
        expectedMinControlTop: 32,
      },
      {
        name: "iPad Pro 13-inch landscape (iPadOS 26/27 safeTop=32)",
        width: 1376,
        height: 1032,
        safeTop: 32,
        isNarrow: false,
        hasTitleBarInset: false,
        expectedHeaderPadTop: 32,
        expectedMinControlTop: 32,
      },
      {
        name: "iPad portrait (iPadOS safeTop=24)",
        width: 834,
        height: 1194,
        safeTop: 24,
        isNarrow: false,
        hasTitleBarInset: false,
        expectedHeaderPadTop: 24,
        expectedMinControlTop: 24,
      },
      {
        name: "iPad wide Split View (768px, safeTop=32)",
        width: 768,
        height: 1024,
        safeTop: 32,
        isNarrow: false,
        hasTitleBarInset: false,
        expectedHeaderPadTop: 32,
        expectedMinControlTop: 32,
      },
      {
        name: "iPad Stage Manager windowed (safeTop=0 falls back to 8px gutter)",
        width: 900,
        height: 700,
        safeTop: 0,
        isNarrow: false,
        hasTitleBarInset: false,
        expectedHeaderPadTop: 8,
        expectedMinControlTop: 8,
      },
      {
        name: "iPad compact Split View (500px, narrow strip, safeTop=32)",
        width: 500,
        height: 1024,
        safeTop: 32,
        isNarrow: true,
        hasTitleBarInset: false,
        expectedHeaderPadTop: 32,
        expectedMinControlTop: 32,
      },
      {
        name: "iPhone portrait (390px, narrow strip, safeTop=59)",
        width: 390,
        height: 844,
        safeTop: 59,
        isNarrow: true,
        hasTitleBarInset: false,
        expectedHeaderPadTop: 59,
        expectedMinControlTop: 59,
      },
      {
        name: "Desktop macOS main window (1280x800, titlebar lights intact)",
        width: 1280,
        height: 800,
        safeTop: 0,
        isNarrow: false,
        hasTitleBarInset: true,
        expectedHeaderPadTop: 0,
        expectedMinControlTop: 8,
        expectedMinLeft: 92,
        expectedHeaderHeight: 52,
      },
      {
        name: "Desktop Windows/Linux main window (1280x800, 0px diff from py-2)",
        width: 1280,
        height: 800,
        safeTop: 0,
        isNarrow: false,
        hasTitleBarInset: false,
        expectedHeaderPadTop: 8,
        expectedMinControlTop: 8,
        expectedHeaderHeight: 52,
      },
      {
        name: "Wide tablet with landscape horizontal cutouts (safeLeft=44, safeRight=44)",
        width: 1024,
        height: 768,
        safeTop: 24,
        safeLeft: 44,
        safeRight: 44,
        isNarrow: false,
        hasTitleBarInset: false,
        expectedHeaderPadTop: 24,
        expectedMinControlTop: 24,
        expectedMinLeft: 44,
        expectedMaxRightInset: 44,
      },
    ];

    for (const tc of cases) {
      test(tc.name, async () => {
        assert.ok(cdp);
        const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: `http://127.0.0.1:${port}/`,
        });
        try {
          const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
            targetId,
            flatten: true,
          });
          await cdp.send("Page.enable", {}, sessionId);
          await cdp.send("Emulation.setDeviceMetricsOverride", {
            width: tc.width,
            height: tc.height,
            deviceScaleFactor: 2,
            mobile: tc.isNarrow,
          }, sessionId);
          await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` }, sessionId);

          // Wait for mount element
          for (let i = 0; i < 40; i++) {
            const ready = await cdp.send<{ result: { value: boolean } }>("Runtime.evaluate", {
              expression: "Boolean(document.getElementById('mount'))",
              returnByValue: true,
            }, sessionId);
            if (ready.result.value) break;
            await new Promise((r) => setTimeout(r, 25));
          }

          const headerBoxClass = tc.isNarrow
            ? (tc.hasTitleBarInset ? "pt-titlebar-slim" : "pt-safe-top")
            : resolveWideReaderHeaderBoxClass({ hasTitleBarInset: tc.hasTitleBarInset }, false);
          const headerInlineCss = cssForHeaderClasses(headerBoxClass);

          const measured = await cdp.send<{
            result: {
              value: {
                headerPadTop: number;
                headerHeight: number;
                minControlTop: number;
                leftEdge: number;
                rightEdge: number;
                scrollWidth: number;
              };
            };
          }>("Runtime.evaluate", {
            expression: `(() => {
              const root = document.documentElement;
              root.style.setProperty("--native-safe-top", "${tc.safeTop}px");
              root.style.setProperty("--native-safe-left", "${tc.safeLeft ?? 0}px");
              root.style.setProperty("--native-safe-right", "${tc.safeRight ?? 0}px");
              const mount = document.getElementById("mount");
              mount.innerHTML = ${JSON.stringify(
                tc.isNarrow
                  ? `<div class="reader-shell"><header class="narrow" style="${headerInlineCss}"><div class="narrow-strip"><button class="narrow-btn" id="c-left">Back</button><span>Chapter</span><button class="narrow-btn" id="c-right">AI</button></div></header></div>`
                  : `<div class="reader-shell"><header class="wide" style="${headerInlineCss}"><div class="toolbar-group" id="c-left"><button>Shelf</button></div><div class="toolbar-group" id="c-right"><button>TOC</button><button>AA</button><button>AI</button></div></header></div>`,
              )};
              const header = mount.querySelector("header");
              const left = mount.querySelector("#c-left").getBoundingClientRect();
              const right = mount.querySelector("#c-right").getBoundingClientRect();
              const headerRect = header.getBoundingClientRect();
              return {
                headerPadTop: parseFloat(getComputedStyle(header).paddingTop),
                headerHeight: Math.round(headerRect.height * 100) / 100,
                minControlTop: Math.round(Math.min(left.top, right.top) * 100) / 100,
                leftEdge: Math.round(left.left * 100) / 100,
                rightEdge: Math.round(right.right * 100) / 100,
                scrollWidth: document.documentElement.scrollWidth,
              };
            })()`,
            returnByValue: true,
          }, sessionId);

          const m = measured.result.value;
          assert.equal(m.headerPadTop, tc.expectedHeaderPadTop, `${tc.name}: header padding-top`);
          assert.ok(
            m.minControlTop >= tc.safeTop,
            `${tc.name}: top bar control top (${m.minControlTop}px) must be >= safeTop (${tc.safeTop}px)`,
          );
          assert.equal(m.minControlTop, tc.expectedMinControlTop, `${tc.name}: minControlTop`);
          if (tc.expectedHeaderHeight !== undefined) {
            assert.equal(m.headerHeight, tc.expectedHeaderHeight, `${tc.name}: header height`);
          }
          if (tc.expectedMinLeft !== undefined) {
            assert.ok(
              m.leftEdge >= tc.expectedMinLeft,
              `${tc.name}: left edge (${m.leftEdge}px) must be >= ${tc.expectedMinLeft}px`,
            );
          }
          if (tc.expectedMaxRightInset !== undefined) {
            assert.ok(
              m.rightEdge <= tc.width - tc.expectedMaxRightInset,
              `${tc.name}: right edge (${m.rightEdge}px) must stay clear of ${tc.expectedMaxRightInset}px right safe area`,
            );
          }
          assert.ok(
            m.scrollWidth <= tc.width + 1,
            `${tc.name}: no horizontal overflow (${m.scrollWidth} > ${tc.width})`,
          );
        } finally {
          await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
        }
      });
    }
  });
});
