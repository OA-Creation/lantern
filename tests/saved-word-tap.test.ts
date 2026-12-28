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

/** At phone width, marks a word at the page's edge as saved, then as watched, and taps it. */
async function tapMarkedWord() {
  const probe = window as any;
  let vocab: unknown[] = [];
  probe.__PERF_OVERRIDES__ = { list_vocab_words: () => vocab };
  const waitFor = async <T>(read: () => T, label: string) => {
    const start = performance.now();
    for (;;) {
      const value = read();
      if (value) return value;
      if (performance.now() - start > 15000) throw new Error(`timed out: ${label}`);
      await new Promise((done) => setTimeout(done, 25));
    }
  };
  const settle = () => new Promise((done) => setTimeout(done, 700));
  const card = () => !!document.querySelector("[data-quick-bar]");
  const list = () => document.querySelectorAll("[role=tab]")[1]?.getAttribute("aria-selected") === "true";

  (await waitFor(() => document.querySelector<HTMLElement>('[data-book-cover="book-epub-reading"]'), "shelf")).click();
  const view = await waitFor(() => {
    const found = document.querySelector("foliate-view") as any;
    return found?.renderer?.getContents()[0]?.doc.body.textContent.trim() ? found : null;
  }, "book");
  await settle();

  const { doc, index } = view.renderer.getContents()[0];
  const frame = doc.defaultView.frameElement;
  const edgeWord = () => {
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement.closest("a,h1,h2,h3,ruby")) continue;
      for (const match of node.data.matchAll(/\b[a-z]{5,}\b/g)) {
        const range = doc.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const box = range.getBoundingClientRect();
        const left = box.left + frame.getBoundingClientRect().left;
        const top = box.top + frame.getBoundingClientRect().top;
        if (left > 0 && left + box.width < innerWidth / 4 && top > 100 && top < innerHeight - 150) {
          return { range, word: match[0] };
        }
      }
    }
    return null;
  };
  const { range, word } = (await waitFor(edgeWord, "a word at the edge"))!;
  const cfi = view.getCFI(index, range);
  const tapAs = async (list_status: string) => {
    vocab = [{
      id: "w", book_id: "book-epub-reading", word, definition: "meaning", cfi, list_status,
      mastery: "learning", created_at: 1, updated_at: 1,
    }];
    dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId: "book-epub-reading" } }));
    await settle();
    // Found again: the word's gloss rebuilds the text it was found in.
    const box = view.resolveCFI(cfi).anchor(doc).getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, view: doc.defaultView, detail: 1,
      clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
    doc.elementFromPoint(at.clientX, at.clientY).dispatchEvent(new (doc.defaultView as any).MouseEvent("click", at));
    await settle();
    return { card: card(), list: list(), marked: view.markAnswersTap(cfi) };
  };
  const watched = await tapAs("watchlist");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await settle();
  const closed = !card();
  return { width: innerWidth, watched, closed, saved: await tapAs("confirmed") };
}

test("a saved word tapped at a phone page's edge opens its list alone", { timeout: 60000 }, async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "lantern-saved-word-tap-"));
  const results = new EventEmitter();
  const server = await createServer({
    configFile: resolve("vite.config.harness.ts"),
    cacheDir: join(userDataDir, "vite.noindex"),
    server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [{
      name: "saved-word-tap-probe",
      enforce: "pre",
      transformIndexHtml: () => [{
        tag: "script", injectTo: "head-prepend",
        children: `(${tapMarkedWord.toString()})().catch(error => ({ error: String(error) }))
          .then(data => fetch("/__result?" + encodeURIComponent(JSON.stringify(data))))`,
      }],
      configureServer(vite) {
        vite.middlewares.use("/__result", (req, res) => {
          results.emit("result", JSON.parse(decodeURIComponent(req.url!.split("?")[1])));
          res.end();
        });
      },
    }],
  });
  t.after(() => server.close());
  await server.listen();
  const args = buildHeadlessChromeArgs(userDataDir, ["--window-size=500,900"]);
  args[args.length - 1] = server.resolvedUrls!.local[0];
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), args);
  t.after(() => stopHeadlessChrome({ chrome, userDataDir }));
  chrome.once("error", (error) => results.emit("error", error));
  const [result] = await once(results, "result", { signal: t.signal });
  assert.equal(result.error, undefined);
  assert.ok(result.width < 768, `the window is ${result.width} px wide`);
  assert.deepEqual(result.watched, { card: true, list: false, marked: false });
  assert.equal(result.closed, true);
  assert.deepEqual(result.saved, { card: false, list: true, marked: true });
});
