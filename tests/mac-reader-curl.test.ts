// @browser-test
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createServer } from "vite";
import { connect, sleep } from "../scripts/e2e-windows-lib.mjs";
import {
  buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome,
  stopHeadlessChrome, waitForBrowserWsUrl,
} from "./headless-chrome-helper.ts";

let server: Awaited<ReturnType<typeof createServer>>;
let chrome: ReturnType<typeof spawnHeadlessChrome>;
let cdp: Awaited<ReturnType<typeof connect>>;
let userDataDir: string;
const read = (expr: string) => cdp.evaluate(expr);
async function until(expr: string) {
  for (let i = 0; i < 200; i++) {
    if (await read(expr)) return;
    await sleep(100);
  }
  assert.fail(`Timed out waiting for ${expr}`);
}

async function clickAt(point: { x: number; y: number }) {
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
}

async function clickButton(label: string) {
  const button = `[...document.querySelectorAll('button')].find(b =>
    b.ariaLabel === ${JSON.stringify(label)} || b.innerText.trim() === ${JSON.stringify(label)})`;
  await until(`Boolean(${button})`);
  await read(`(${button}).scrollIntoView({ block: "nearest" })`);
  await sleep(250);
  await clickAt(await read(`(() => {
    const r = (${button}).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`));
}

before(async () => {
  server = await createServer({ configFile: "vite.config.harness.ts", server: { port: 0, host: "127.0.0.1" }, logLevel: "error" });
  await server.listen();
  userDataDir = await mkdtemp(join(tmpdir(), "mac-reader-"));
  chrome = spawnHeadlessChrome(findHeadlessChromium(), buildHeadlessChromeArgs(userDataDir));
  const ws = new URL(await waitForBrowserWsUrl(chrome, userDataDir));
  const targets = await (await fetch(`http://${ws.host}/json/list`)).json();
  cdp = await connect(targets.find((t: { type: string }) => t.type === "page").webSocketDebuggerUrl);
  // Chrome on Linux includes the window frame in --window-size.
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1200, height: 1220, deviceScaleFactor: 1, mobile: false,
  });
  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.__PERF_OVERRIDES__ = {
      get_all_settings: (_, defaults) => ({ ...defaults(), page_turn_animation: "curl",
        reading_mode: "paginated", page_columns: "2", font_size: "22", margins: "4", reader_theme: "paper" }),
    };
    if (location.search.includes("jump")) history.replaceState({usr:{crossBookJump:{
      from:{bookId:"source",title:"Source"},
      quote:{marker:"1",bookId:"book-epub-reading",bookTitle:"Book",sectionIndex:0,text:"quote"}
    }}}, "");
  ` });
  await openReader(true);
});

async function openReader(jump: boolean) {
  const url = server.resolvedUrls!.local[0] + "reader/book-epub-reading?lang=en" + (jump ? "&jump" : "");
  await cdp.send("Page.navigate", { url });
  await until('document.querySelector("foliate-view")?.renderer?.heads?.length > 0');
  if (jump) await until('document.querySelector("main [role=status] button") != null');
  await sleep(650);
  assert.ok(await read('!!document.querySelector("main[data-reader-fullscreen-sheet]")'));
  assert.deepEqual(await read('[innerWidth, innerHeight]'), [1200, 1220]);
}

after(async () => {
  await stopHeadlessChrome({ cdp, chrome, userDataDir });
  await server?.close();
});

test("Mac curl retains both columns at 1200 × 1220", async () => {
  assert.equal(await read('document.querySelector("foliate-view").renderer.heads.length'), 2);
  assert.equal(await read('document.querySelector("foliate-view").renderer.getBoundingClientRect().top'), 0);
});

test("Mac curl leaves the cross-book return controls below the toolbar", async () => {
  assert.ok(await read('document.querySelector("main [role=status] button").getBoundingClientRect().top >= document.querySelector("header").getBoundingClientRect().bottom'));
});

test("Mac curl settings receive pointer clicks through the dismissal layer", async () => {
  await openReader(false);
  await clickButton("Typography");
  await sleep(300);
  await clickButton("A+");
  await sleep(350);
  assert.ok(await read('document.querySelector("[data-reader-settings]")?.innerText.includes("24px")'));
  await clickButton("Dark");
  await until('getComputedStyle(document.querySelector("[data-reader-shell]")).backgroundColor === "rgb(18, 18, 22)"');
  await clickButton("Page curl");
  await clickButton("Cover");
  await until('!document.querySelector("main[data-reader-fullscreen-sheet]")');
  assert.ok(await read('!!document.querySelector("[data-reader-settings]")'));
  await until('!document.querySelector(".surface-menu")');
  await clickAt({ x: 100, y: 400 });
  await until('!document.querySelector("[data-reader-settings]")');
});
