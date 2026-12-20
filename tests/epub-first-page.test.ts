// @browser-test
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createServer } from "vite";
import {
  buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome, stopHeadlessChrome,
} from "./headless-chrome-helper.ts";

// Runs in the real reader. Hold the first section until the layout hint is
// visible, then fail it once. Retry must open the unmodified synthetic EPUB.
async function exerciseReader() {
  localStorage.setItem("lantern-language", "en");
  const waitFor = async <T>(read: () => T, label: string) => {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const value = read();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("Timed out waiting for " + label);
  };
  Object.assign(window, {
    __PERF_OVERRIDES__: {
      get_book: (_args, original) => ({ ...original(), current_cfi: null, progress: 0 }),
    },
  });
  const cover = await waitFor(() =>
    document.querySelector<HTMLElement>('[data-book-cover="book-epub-reading"]'), "shelf");
  const defined = customElements.whenDefined("foliate-view");
  cover.click();
  const { prototype } = await defined;
  const init = prototype.init;
  prototype.init = function (options) {
    prototype.init = init;
    this.book.sections[0].load = async () => {
      await waitFor(() => Array.from(document.querySelectorAll('[role="status"]'))
        .some(el => el.textContent?.includes("Laying out the page…")), "layout status");
      if (document.querySelector("footer")?.textContent?.includes("Book 0%")) {
        throw new Error("Progress shown before first page");
      }
      throw new Error("synthetic section failure");
    };
    return init.call(this, options);
  };
  const alert = await waitFor(() => document.querySelector('[role="alert"]'), "open error");
  const retry = Array.from(alert.querySelectorAll("button")).find(button => button.textContent === "Retry");
  if (!retry) throw new Error("Missing Retry");
  const message = alert.textContent;
  retry.click();
  const view = await waitFor(() => {
    const el = document.querySelector("foliate-view") as any;
    return el?.lastLocation && el;
  }, "first relocation after retry");
  const [{ doc }] = view.renderer.getContents();
  return { message, text: doc.body.textContent.includes("分页测试"), pages: view.renderer.pages - 2 };
}

test("EPUB first page", { timeout: 60000 }, async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), "lantern-first-page-"));
  process.env.HARNESS_EPUB = resolve("tests/fixtures/reader-compat/empty-font-url.epub");
  const results = new EventEmitter();
  const server = await createServer({
    configFile: resolve("vite.config.harness.ts"),
    cacheDir: join(userDataDir, "vite.noindex"),
    server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [{
      name: "first-page-probe",
      transformIndexHtml: () => [{
        tag: "script", injectTo: "head-prepend",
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
  const args = buildHeadlessChromeArgs(userDataDir);
  args[args.length - 1] = server.resolvedUrls!.local[0];
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), args);
  t.after(() => stopHeadlessChrome({ chrome, userDataDir }));
  chrome.once("error", error => results.emit("error", error));
  const [result] = await once(results, "result", { signal: t.signal });
  assert.equal(result.get("error"), null);
  await t.test("layout status leads to an actionable failure with the original error", () => {
    const message = result.get("message");
    assert.match(message, /Couldn’t display the text\. Try again\./);
    assert.match(message, /synthetic section failure/);
  });
  await t.test("Retry paginates an external stylesheet with an empty font url()", () => {
    assert.equal(result.get("text"), "true");
    assert.ok(Number(result.get("pages")) > 1);
  });
});
