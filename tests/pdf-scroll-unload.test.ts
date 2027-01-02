// @browser-test
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import test from "node:test";
import {
  buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome, stopHeadlessChrome,
} from "./headless-chrome-helper.ts";
import { longPdf } from "./long-pdf-fixture.ts";

const PAGES = 120;

// Runs in the page, on the real foliate-view and PDF.js.
async function exercise() {
  const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
  const frame = () => new Promise(requestAnimationFrame);
  const waitFor = async (read: () => unknown, label: string) => {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const value = read();
      if (value) return value;
      await sleep(25);
    }
    throw new Error("Timed out waiting for " + label);
  };
  await import("/foliate-js/view.js" as string);
  const view = document.createElement("foliate-view") as any;
  view.setAttribute("pdf-mode", "scroll");
  document.body.append(view);
  await view.open(new File([await (await fetch("/long.pdf")).blob()], "long.pdf", { type: "application/pdf" }));
  const { renderer, book } = view;
  if (renderer.localName !== "foliate-pdf-scroll") throw new Error("renderer is " + renderer.localName);

  // Pages the book is holding: loaded and not handed back.
  const held = new Map<number, number>();
  const note = (index: number, by: number) => held.set(index, (held.get(index) ?? 0) + by);
  for (const { index } of renderer.getContents()) note(index, 1);
  let slowLoads = 0;
  for (const [index, section] of book.sections.entries()) {
    const { load, unload } = section;
    section.load = async () => {
      if (slowLoads) await sleep(slowLoads);
      const src = await load();
      held.set(index, 1);
      return src;
    };
    section.unload = () => { held.set(index, 0); unload(); };
  }
  const heldPages = () => [...held].filter(([, count]) => count > 0).map(([index]) => index);
  const page = (index: number) => renderer.getContents().find((c: any) => c.index === index);
  const drawn = (index: number) => {
    const content = page(index);
    return content?.overlayer && content.doc.querySelector("canvas")
      && content.doc.querySelector(".textLayer span") ? content : null;
  };
  const scrollTo = async (end: number, step: number) => {
    let peak = 0;
    while (Math.abs(renderer.scrollTop - end) > 1) {
      const left = end - renderer.scrollTop;
      renderer.scrollTop += Math.sign(left) * Math.min(Math.abs(left), step);
      await frame();
      peak = Math.max(peak, heldPages().length);
    }
    await sleep(400);
    return { peak, settled: heldPages().length };
  };
  const bottom = () => renderer.scrollHeight - renderer.clientHeight;
  const out: Record<string, unknown> = {};

  // A highlight on the first page, drawn again each time the page comes back.
  const first = await waitFor(() => drawn(0), "first page") as any;
  const word = first.doc.createRange();
  word.selectNodeContents(first.doc.querySelector(".textLayer span").firstChild);
  const value = view.getCFI(0, word);
  const highlights: string[] = [];
  view.addEventListener("draw-annotation", (e: any) => {
    highlights.push(e.detail.range.toString());
    e.detail.draw(() => document.createElementNS("http://www.w3.org/2000/svg", "g"), {});
  });
  view.addEventListener("create-overlay", (e: any) => {
    if (e.detail.index === 0) view.addAnnotation({ value });
  });

  out.down = await scrollTo(bottom(), 300);
  await waitFor(() => drawn(119), "last page");
  out.firstGone = !page(0);
  out.up = await scrollTo(0, 300);
  await waitFor(() => drawn(0), "first page again");
  await sleep(300);
  out.highlight = highlights.at(-1) ?? "";
  out.top = renderer.scrollTop;

  // Flinging while loads are slow: pages that left before their load finished.
  slowLoads = 120;
  out.flingDown = await scrollTo(bottom(), 1500);
  out.flingUp = await scrollTo(0, 1500);
  await waitFor(() => drawn(0), "first page after a fling");
  slowLoads = 0;

  // Jump, and the page is where it should be, and drawn.
  await renderer.goTo({ index: 60 });
  const at = renderer.scrollTop;
  await waitFor(() => drawn(60), "page 61");
  await sleep(400);
  out.jump = { index: renderer.index, moved: renderer.scrollTop - at, held: heldPages().length };

  // Zoom in and out, then change the window's size, far from both ends.
  for (const [name, change] of [
    ["zoomIn", () => renderer.setAttribute("zoom", "2")],
    ["zoomOut", () => renderer.setAttribute("zoom", "1")],
    ["resize", () => { view.style.height = "400px"; }],
  ] as Array<[string, () => void]>) {
    change();
    await sleep(700);
    await waitFor(() => drawn(60), "page 61 after " + name);
    out[name] = { index: renderer.index, held: heldPages().length };
  }
  view.style.height = "";
  await sleep(700); // the pages are drawn again, which clears a selection

  // The selection survives scrolling away; its page goes once it is cleared.
  const { doc } = await waitFor(() => drawn(60), "page to select on") as any;
  doc.getSelection().selectAllChildren(doc.querySelector(".textLayer span"));
  await sleep(50);
  await scrollTo(bottom(), 300);
  out.selected = page(60)?.doc.getSelection().toString();
  doc.getSelection().removeAllRanges();
  await scrollTo(bottom() - 100, 50);
  out.releasedAfterSelection = !page(60);
  return out;
}

test("a long scrolled PDF keeps only nearby pages", { timeout: 90000 }, async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), "lantern-pdf-unload-"));
  const results = new EventEmitter();
  const pdf = longPdf(PAGES);
  const types: Record<string, string> = { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css" };
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url!, "http://localhost");
    if (pathname === "/result") {
      let body = "";
      for await (const chunk of req) body += chunk;
      res.end();
      results.emit("result", JSON.parse(body));
    } else if (pathname === "/long.pdf") {
      res.end(pdf);
    } else if (pathname === "/") {
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html><style>body{margin:0}foliate-view{display:block;height:800px}</style>
        <body><script type="module">(${exercise.toString()})().catch(e => ({ error: String(e.stack ?? e) }))
        .then(data => fetch("/result", { method: "POST", body: JSON.stringify(data) }))</script>`);
    } else {
      try {
        const body = await readFile(join(resolve("public"), pathname));
        res.setHeader("content-type", types[extname(pathname)] ?? "application/octet-stream");
        res.end(body);
      } catch {
        res.statusCode = 404;
        res.end();
      }
    }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const args = buildHeadlessChromeArgs(userDataDir, ["--window-size=1000,900"]);
  args[args.length - 1] = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), args);
  t.after(() => stopHeadlessChrome({ chrome, userDataDir }));
  chrome.once("error", error => results.emit("error", error));
  const [result] = await once(results, "result", { signal: t.signal });
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.error, undefined);

  // 7 viewports of 800px hold at most 15 of these 412px rows; one more at each
  // edge may be waiting for the observer.
  const limit = 17;
  for (const name of ["down", "up"]) {
    assert.ok(result[name].peak <= limit + 3, `${name}: ${result[name].peak} pages at once`);
  }
  for (const name of ["down", "up", "flingDown", "flingUp"]) {
    assert.ok(result[name].settled <= limit, `${name}: ${result[name].settled} of ${PAGES} pages kept`);
  }
  assert.equal(result.firstGone, true);
  assert.match(result.highlight, /^1\. The Mole/);
  assert.equal(result.top, 0);
  assert.equal(result.jump.index, 60);
  assert.equal(result.jump.moved, 0);
  for (const name of ["jump", "zoomIn", "zoomOut", "resize"]) {
    assert.ok(result[name].held <= limit, `${name}: ${result[name].held} pages kept`);
    assert.equal(result[name].index, 60, name);
  }
  assert.match(result.selected, /^61\. The Mole/);
  assert.equal(result.releasedAfterSelection, true);
});
