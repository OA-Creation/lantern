// @browser-test
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { build } from "esbuild";
import {
  buildHeadlessChromeArgs,
  CDP_CALL_TIMEOUT_MS,
  CHROME_STARTUP_TIMEOUT_MS,
  findHeadlessChromium,
  spawnHeadlessChrome,
  stopHeadlessChrome,
  waitForBrowserWsUrl,
} from "./headless-chrome-helper.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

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

async function bundleTouchFixture(): Promise<string> {
  const entry = `
    import React, { useEffect, useRef, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { MenuButton, MenuRow } from ${JSON.stringify(path.join(ROOT, "src/components/composer/ChatComposer.tsx"))};
    import { pushKeyLayer } from ${JSON.stringify(path.join(ROOT, "src/components/layer-stack.ts"))};
    import outsideDismiss from ${JSON.stringify(path.join(ROOT, "src/components/outside-dismiss.ts"))};

    function App() {
      const [sheetOpen, setSheetOpen] = useState(true);
      const [spoiler, setSpoiler] = useState(false);
      const [pickerOpen, setPickerOpen] = useState(false);
      const [sendCount, setSendCount] = useState(0);
      const [bookTapCount, setBookTapCount] = useState(0);
      const [focusCount, setFocusCount] = useState(0);
      const [scrimCloseCount, setScrimCloseCount] = useState(0);
      const pickerRef = useRef(null);
      const startedInsideRef = useRef(false);

      useEffect(() => {
        if (!pickerOpen) return;
        return pushKeyLayer({ onEscape: () => setPickerOpen(false) });
      }, [pickerOpen]);

      useEffect(() => {
        if (!pickerOpen) return;
        return outsideDismiss.push({
          contains: (t) => outsideDismiss.isNodeInside(pickerRef.current, t),
          onDismiss: () => setPickerOpen(false),
        });
      }, [pickerOpen]);

      useEffect(() => {
        window.__TEST_STATE__ = {
          sheetOpen,
          spoiler,
          pickerOpen,
          sendCount,
          bookTapCount,
          focusCount,
          scrimCloseCount,
          menuCount: document.querySelectorAll('[role="menu"]').length,
        };
      });

      return (
        <div style={{ width: 390, height: 844, position: "relative" }}>
          <button
            id="book-word"
            type="button"
            onClick={() => setBookTapCount((n) => n + 1)}
            style={{ position: "fixed", top: 120, left: 100, width: 180, height: 60 }}
          >
            Book Word
          </button>

          {sheetOpen && (
            <div
              id="sheet-scrim"
              style={{ position: "fixed", inset: 0, zIndex: 90, background: "rgba(0,0,0,0.35)" }}
              onPointerDown={(e) => {
                startedInsideRef.current = e.target !== e.currentTarget;
              }}
              onClick={(e) => {
                if (e.target === e.currentTarget && !startedInsideRef.current) {
                  setScrimCloseCount((n) => n + 1);
                  setSheetOpen(false);
                }
                startedInsideRef.current = false;
              }}
            >
              <div
                id="sheet-dialog"
                role="dialog"
                aria-modal="true"
                onPointerDown={(e) => {
                  // Exact BottomSheet.tsx line 684 behavior that broke bubble-phase document listeners.
                  e.stopPropagation();
                  startedInsideRef.current = true;
                }}
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: 0,
                  height: 460,
                  background: "#fff",
                  transform: "translate3d(0, 0px, 0)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: 16, position: "relative" }}>
                  <button
                    id="title-trigger"
                    type="button"
                    onClick={() => setPickerOpen((v) => !v)}
                    style={{ height: 40, padding: "0 12px" }}
                  >
                    Discussion Title
                  </button>
                  <MenuButton label="More" icon={<span style={{ display: "inline-block", width: 44, height: 44, lineHeight: "44px" }}>…</span>} active={sheetOpen}>
                    {(close) => (
                      <>
                        <MenuRow
                          role="menuitemcheckbox"
                          checked={spoiler}
                          label="Spoiler Guard"
                          onSelect={() => setSpoiler((v) => !v)}
                        />
                        <MenuRow label="Close Action" onSelect={() => close()} />
                      </>
                    )}
                  </MenuButton>
                  {pickerOpen && (
                    <div
                      id="title-picker"
                      ref={pickerRef}
                      style={{ position: "absolute", top: 64, left: 16, right: 16, background: "#f7f7f7", padding: 12, zIndex: 50 }}
                    >
                      <button type="button" onClick={() => setPickerOpen(false)}>Chat 1</button>
                    </div>
                  )}
                </div>

                <div style={{ position: "absolute", left: 16, right: 16, bottom: 20, display: "flex", gap: 8 }}>
                  <textarea
                    id="composer-input"
                    onFocus={() => setFocusCount((n) => n + 1)}
                    style={{ flex: 1, height: 44 }}
                  />
                  <button
                    id="composer-send"
                    type="button"
                    onClick={() => setSendCount((n) => n + 1)}
                    style={{ width: 64, height: 44 }}
                  >
                    Send
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    createRoot(document.getElementById("root")).render(<App />);
  `;

  const result = await build({
    stdin: { contents: entry, resolveDir: ROOT, loader: "tsx" },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    plugins: [
      {
        name: "stub-ui-deps",
        setup(builder) {
          builder.onResolve({ filter: /^react-i18next$/ }, () => ({ path: "react-i18next", namespace: "stub" }));
          builder.onLoad({ filter: /^react-i18next$/, namespace: "stub" }, () => ({
            contents: "export const useTranslation = () => ({ t: (k) => k });",
          }));
          builder.onResolve({ filter: /\.\.\/presence$/ }, () => ({ path: "presence", namespace: "stub" }));
          builder.onLoad({ filter: /^presence$/, namespace: "stub" }, () => ({
            contents: "export const Presence = ({ children }) => children || null;",
          }));
          builder.onResolve({ filter: /\.\.\/icons\.ts$/ }, () => ({ path: "icons", namespace: "stub" }));
          builder.onLoad({ filter: /^icons$/, namespace: "stub" }, () => ({
            contents: "const I = () => null; export const ArrowDown = I; export const ArrowUp = I; export const Plus = I; export const Square = I;",
          }));
          builder.onResolve({ filter: /\.\.\/ui\/GlassCircleButton$/ }, () => ({ path: "glass", namespace: "stub" }));
          builder.onLoad({ filter: /^glass$/, namespace: "stub" }, () => ({
            contents: "export default function GlassCircleButton() { return null; }",
          }));
        },
      },
    ],
  });

  return result.outputFiles[0].text;
}

describe("headless Chromium touch simulation: AI panel menus inside BottomSheet", () => {
  let server: Server | null = null;
  let chrome: ChildProcess | null = null;
  let cdp: MinimalCdp | null = null;
  let sessionId = "";
  let userDataDir = "";

  const evalJson = async <T = unknown>(expression: string): Promise<T> => {
    const res = await cdp!.send<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    if (res.exceptionDetails) {
      throw new Error(`Browser eval error: ${res.exceptionDetails.text}`);
    }
    return res.result?.value as T;
  };

  const waitForPaint = () =>
    evalJson<void>("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

  const waitForReady = async () => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const ready = await evalJson<boolean>(`Boolean(
        document.readyState === "complete"
        && window.__TEST_STATE__
        && document.querySelector('button[aria-label="More"]')?.getBoundingClientRect().width > 0
      )`);
      if (ready) break;
      if (Date.now() > deadline) throw new Error("Timed out waiting for touch fixture to mount");
      await new Promise((r) => setTimeout(r, 25));
    }
    await waitForPaint();
  };

  const touchTap = async (x: number, y: number) => {
    const rx = Math.round(x);
    const ry = Math.round(y);
    // Use `Input.dispatchTouchEvent` rather than `Input.synthesizeTapGesture`:
    // on Linux `--headless=new` (full Chrome) with mobile device emulation,
    // `synthesizeTapGesture` routes through the Aura window's synthetic gesture
    // target and can drop/misalign taps against the emulated viewport, whereas
    // `dispatchTouchEvent` feeds Blink's GestureRecognizer directly in CSS
    // viewport coordinates across both `chrome-headless-shell` and full Chrome.
    await cdp!.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: rx, y: ry, radiusX: 10, radiusY: 10, force: 1, id: 1 }],
    }, sessionId);
    await cdp!.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    }, sessionId);
    await waitForPaint();
  };

  const tapSelector = async (selector: string) => {
    const pt = await evalJson<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(pt, `element not found for tap: ${selector}`);
    await touchTap(pt.x, pt.y);
  };

  before(async () => {
    const bundleJs = await bundleTouchFixture();
    const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><style>html,body,button{touch-action:manipulation}</style></head><body style="margin:0"><div id="root"></div><script>${bundleJs}</script></body></html>`;

    server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const url = `http://127.0.0.1:${addr.port}/`;

    const chromeBin = findHeadlessChromium();
    userDataDir = await mkdtemp(path.join(tmpdir(), "lantern-outside-dismiss-"));
    chrome = spawnHeadlessChrome(chromeBin, buildHeadlessChromeArgs(userDataDir, ["--window-size=500,900"]));
    const wsUrl = await waitForBrowserWsUrl(chrome, userDataDir, CHROME_STARTUP_TIMEOUT_MS);

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (err) => reject(err), { once: true });
    });
    cdp = new MinimalCdp(ws);

    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    sessionId = attached.sessionId;

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("Page.bringToFront", {}, sessionId);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    }, sessionId);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);
    await cdp.send("Page.navigate", { url }, sessionId);
    await waitForReady();
  });

  after(async () => {
    await stopHeadlessChrome({ cdp, chrome, server, userDataDir });
  });

  test("real touch taps dismiss … menu and title picker inside BottomSheet without penetrating to Send, textarea, scrim, or book", async () => {
    const getState = () => evalJson<{
      sheetOpen: boolean;
      spoiler: boolean;
      pickerOpen: boolean;
      sendCount: number;
      bookTapCount: number;
      focusCount: number;
      scrimCloseCount: number;
      menuCount: number;
    }>(`({
      ...window.__TEST_STATE__,
      menuCount: document.querySelectorAll('[role="menu"]').length,
    })`);

    // 1. Open "…" menu via touch tap.
    await tapSelector('button[aria-label="More"]');
    let state = await getState();
    assert.equal(state.menuCount, 1, "… menu should open on touch tap");

    // 2. Tap spoiler toggle inside menu -> flips state AND stays open.
    await tapSelector('[role="menuitemcheckbox"]');
    state = await getState();
    assert.equal(state.spoiler, true, "spoiler toggle must flip on tap");
    assert.equal(state.menuCount, 1, "menu must remain open after toggling switch");

    // 3. Tap Send button inside BottomSheet (outside menu) -> closes menu, ZERO tap-through to Send!
    await tapSelector("#composer-send");
    state = await getState();
    assert.equal(state.menuCount, 0, "tapping Send inside BottomSheet must close … menu");
    assert.equal(state.sendCount, 0, "dismiss tap must NOT trigger Send");
    assert.equal(state.sheetOpen, true, "AI BottomSheet must stay open");

    // 4. Re-open "…" menu and tap composer textarea -> closes menu without focusing textarea!
    await tapSelector('button[aria-label="More"]');
    state = await getState();
    assert.equal(state.menuCount, 1);
    await tapSelector("#composer-input");
    state = await getState();
    assert.equal(state.menuCount, 0, "tapping textarea must close … menu");
    assert.equal(state.focusCount, 0, "dismiss tap must NOT focus textarea");

    // 5. Re-open "…" menu and tap the dark scrim above the sheet -> closes ONLY menu, sheet stays open, book untouched!
    await tapSelector('button[aria-label="More"]');
    state = await getState();
    assert.equal(state.menuCount, 1);
    await touchTap(195, 150);
    state = await getState();
    assert.equal(state.menuCount, 0, "tapping scrim above panel must close … menu");
    assert.equal(state.sheetOpen, true, "first tap on scrim must NOT close AI BottomSheet");
    assert.equal(state.scrimCloseCount, 0);
    assert.equal(state.bookTapCount, 0, "dismiss tap must NOT penetrate to book word behind scrim");

    // 6. Re-open "…" menu and tap the "…" trigger again -> closes cleanly without bounce-reopening.
    await tapSelector('button[aria-label="More"]');
    state = await getState();
    assert.equal(state.menuCount, 1);
    await tapSelector('button[aria-label="More"]');
    state = await getState();
    assert.equal(state.menuCount, 0, "tapping trigger while open must close menu without reopening");

    // 7. Re-open "…" menu and press Escape with focus on document.body -> closes ONLY menu!
    await tapSelector('button[aria-label="More"]');
    await evalJson("document.activeElement?.blur?.()");
    await cdp!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" }, sessionId);
    await waitForPaint();
    state = await getState();
    assert.equal(state.menuCount, 0, "Escape must close … menu even when focus is on body");
    assert.equal(state.sheetOpen, true);

    // 8. Open title picker dropdown and tap scrim above sheet -> closes ONLY picker, sheet stays open!
    await tapSelector("#title-trigger");
    state = await getState();
    assert.equal(state.pickerOpen, true);
    await touchTap(195, 150);
    state = await getState();
    assert.equal(state.pickerOpen, false, "tapping scrim must close title picker");
    assert.equal(state.sheetOpen, true, "first scrim tap must NOT close sheet while title picker was open");

    // 9. Second tap on scrim (no menu open) closes AI BottomSheet normally.
    await touchTap(195, 150);
    state = await getState();
    assert.equal(state.sheetOpen, false, "subsequent scrim tap must close BottomSheet normally");
    assert.equal(state.scrimCloseCount, 1);
    assert.equal(state.bookTapCount, 0);
  });
});
