// @browser-test
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { crc32 } from "node:zlib";
import { createServer } from "vite";
import {
  buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome, stopHeadlessChrome,
} from "./headless-chrome-helper.ts";

// Runs in the real reader (harness book: The Wind in the Willows, public
// domain). Presses the next-page key six times, 100ms apart — faster than one
// page-turn animation — under each page-turn style, and reports how many pages
// the paginator actually moved. Before the fix the presses in between
// collapsed into one, so six presses turned three pages.
async function exerciseReader() {
  localStorage.setItem("lantern-language", "en");
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const waitFor = async <T>(read: () => T, label: string) => {
    const deadline = performance.now() + 20000;
    while (performance.now() < deadline) {
      const value = read();
      if (value) return value;
      await sleep(25);
    }
    const view = document.querySelector("foliate-view") as (Element & { renderer?: any }) | null;
    let pages = "?";
    try { pages = String(view?.renderer?.pages); } catch { /* loading */ }
    throw new Error("Timed out waiting for " + label + " at " + location.pathname
      + " renderer=" + view?.renderer?.localName + " pages=" + pages);
  };
  Object.assign(window, {
    __PERF_OVERRIDES__: {
      get_book: (_args, original) => ({ ...original(), current_cfi: null, progress: 0 }),
    },
  });
  type Paginator = Element & { page: number; pages: number };
  const paginator = () => {
    const view = document.querySelector("foliate-view") as (Element & { renderer?: Paginator }) | null;
    const renderer = view?.renderer;
    try {
      return renderer?.localName === "foliate-paginator" && renderer.pages > 20 ? renderer : null;
    } catch {
      return null; // its section is still loading
    }
  };
  const cover = await waitFor(() =>
    document.querySelector<HTMLElement>('[data-book-cover="book-epub-reading"]'), "shelf");
  cover.click();
  const renderer = await waitFor(paginator, "paginated book");
  await sleep(800);
  const press = (key: string) => window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  // Waits until the page has stayed put for half a second.
  const settledPage = async () => {
    let last = renderer.page;
    let stableSince = performance.now();
    const deadline = performance.now() + 8000;
    while (performance.now() < deadline) {
      await sleep(25);
      if (renderer.page !== last) {
        last = renderer.page;
        stableSince = performance.now();
      } else if (performance.now() - stableSince > 500) return last;
    }
    return last;
  };
  const { invoke } = await import("/harness/tauri/core.ts" as string);
  const { emit } = await import("/harness/tauri/event.ts" as string);
  const out: Record<string, string> = {};
  for (const style of ["slide", "cover", "curl", "light", "none"]) {
    await invoke("set_setting", { key: "page_turn_animation", value: style });
    await emit("settings-changed", { values: { page_turn_animation: style } });
    await sleep(300);
    const before = await settledPage();
    const startedAt = performance.now();
    for (let i = 0; i < 6; i += 1) {
      press("ArrowRight");
      await sleep(100);
    }
    const after = await settledPage();
    out[style] = String(after - before);
    out[style + "Ms"] = String(Math.round(performance.now() - startedAt - 500));
  }
  // Slow presses keep one page each.
  const before = await settledPage();
  for (let i = 0; i < 3; i += 1) {
    press("ArrowLeft");
    await sleep(600);
  }
  out.slowBack = String(before - await settledPage());
  return out;
}


// A one-chapter EPUB long enough to page through: the opening of The Wind in
// the Willows (Kenneth Grahame, 1908, public domain), repeated. Stored, not
// deflated, so building it needs nothing beyond node.
function longEpub(): Buffer {
  const paragraph = "The Mole had been working very hard all the morning, spring-cleaning his little "
    + "home. First with brooms, then with dusters; then on ladders and steps and chairs, with a brush "
    + "and a pail of whitewash; till he had dust in his throat and eyes, and splashes of whitewash all "
    + "over his black fur, and an aching back and weary arms.";
  const body = Array.from({ length: 160 }, (_, i) => `<p>${i + 1}. ${paragraph}</p>`).join("\n");
  const files: Array<[string, string]> = [
    ["mimetype", "application/epub+zip"],
    ["META-INF/container.xml", `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>
<rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`],
    ["EPUB/package.opf", `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id" xml:lang="en">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:lantern-rapid-turn</dc:identifier>
<dc:title>The Wind in the Willows</dc:title><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-12-22T00:00:00Z</meta></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="c1" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest>
<spine><itemref idref="c1"/></spine></package>`],
    ["EPUB/nav.xhtml", `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head>
<body><nav epub:type="toc"><ol><li><a href="chapter.xhtml">The River Bank</a></li></ol></nav></body></html>`],
    ["EPUB/chapter.xhtml", `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en"><head><title>The River Bank</title></head>
<body><h1>The River Bank</h1>${body}</body></html>`],
  ];
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text);
    const nameBytes = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(10, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(10, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test("rapid page turns", { timeout: 90000 }, async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), "lantern-rapid-turn-"));
  const epub = join(userDataDir, "willows-long.epub");
  await writeFile(epub, longEpub());
  // Read by the harness when the server starts (`vite.config.harness.ts`).
  process.env.HARNESS_EPUB = epub;
  const results = new EventEmitter();
  const server = await createServer({
    configFile: resolve("vite.config.harness.ts"),
    cacheDir: join(userDataDir, "vite.noindex"),
    server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [{
      name: "rapid-turn-probe",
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
  args[args.length - 1] = server.resolvedUrls!.local[0];
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), args);
  t.after(() => stopHeadlessChrome({ chrome, userDataDir }));
  chrome.once("error", error => results.emit("error", error));
  const [result] = await once(results, "result", { signal: t.signal });
  assert.equal(result.get("error"), null);
  for (const style of ["slide", "cover", "curl", "light", "none"]) {
    await t.test(`six quick presses turn six pages (${style})`, () => {
      assert.equal(result.get(style), "6", `ms=${result.get(style + "Ms")}`);
    });
  }
  await t.test("slow presses still turn one page each", () => {
    assert.equal(result.get("slowBack"), "3");
  });
});
