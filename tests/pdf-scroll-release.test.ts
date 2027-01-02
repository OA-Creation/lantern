// @browser-test
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createServer } from "vite";
import {
  buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome, stopHeadlessChrome,
} from "./headless-chrome-helper.ts";
import { longPdf } from "./long-pdf-fixture.ts";

// Runs in the real reader. Every page listens on the app's own window; a
// listener left behind keeps that page's whole document in memory after its
// iframe is gone. Counts those listeners before and after reading to the end.
async function exerciseReader() {
  const counted = new Set<unknown>();
  const { addEventListener: add, removeEventListener: remove } = window;
  window.addEventListener = function (type: string, fn: any, options?: any) {
    if (type === "blur") counted.add(fn);
    return add.call(window, type, fn, options);
  } as typeof window.addEventListener;
  window.removeEventListener = function (type: string, fn: any, options?: any) {
    if (type === "blur") counted.delete(fn);
    return remove.call(window, type, fn, options);
  } as typeof window.removeEventListener;
  Object.assign(window, {
    __PERF_OVERRIDES__: {
      get_book: (_args: unknown, original: () => object) =>
        ({ ...original(), available: true, current_cfi: null, progress: 0 }),
    },
  });
  const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
  const view = () => document.querySelector("foliate-view") as any;
  const deadline = performance.now() + 30000;
  while (!view()?.renderer?.getContents?.().length) {
    if (performance.now() > deadline) throw new Error("the PDF did not open");
    await sleep(50);
  }
  await sleep(500);
  const { renderer } = view();
  const out: Record<string, string> = { renderer: renderer.localName, before: String(counted.size) };
  const end = renderer.scrollHeight - renderer.clientHeight;
  while (end - renderer.scrollTop > 1) {
    renderer.scrollTop += 300;
    await new Promise(requestAnimationFrame);
  }
  await sleep(1000);
  out.index = String(renderer.index);
  out.after = String(counted.size);
  return out;
}

test("a PDF page that scrolled away leaves no listener behind", { timeout: 90000 }, async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), "lantern-pdf-release-"));
  const pdf = join(userDataDir, "long.pdf");
  await writeFile(pdf, longPdf(40));
  // Read by the harness when the server starts (`vite.config.harness.ts`).
  process.env.HARNESS_PDF = pdf;
  const results = new EventEmitter();
  const server = await createServer({
    configFile: resolve("vite.config.harness.ts"),
    cacheDir: join(userDataDir, "vite.noindex"),
    server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [{
      name: "pdf-release-probe",
      transformIndexHtml: () => [{
        tag: "script", injectTo: "head-prepend", attrs: { type: "module" },
        children: `(${exerciseReader.toString()})().catch(e => ({ error: String(e) }))
          .then(data => fetch("/__result?" + new URLSearchParams(data)))`,
      }],
      configureServer(vite) {
        vite.middlewares.use("/__result", (req, res) => {
          results.emit("result", new URL(req.url!, "http://localhost").searchParams);
          res.end();
        });
      },
    }],
  });
  t.after(() => server.close());
  await server.listen();
  const args = buildHeadlessChromeArgs(userDataDir, ["--window-size=1280,800"]);
  args[args.length - 1] = new URL("/reader/book-pdf-unread", server.resolvedUrls!.local[0]).href;
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), args);
  t.after(() => stopHeadlessChrome({ chrome, userDataDir }));
  chrome.once("error", error => results.emit("error", error));
  const [result] = await once(results, "result", { signal: t.signal });
  t.diagnostic(String(result));
  assert.equal(result.get("error"), null);
  assert.equal(result.get("renderer"), "foliate-pdf-scroll");
  assert.ok(Number(result.get("index")) >= 38, `stopped at ${result.get("index")}`);
  // One per mounted page; the number of mounted pages differs by a few.
  assert.ok(Number(result.get("after")) <= Number(result.get("before")) + 4, String(result));
});
