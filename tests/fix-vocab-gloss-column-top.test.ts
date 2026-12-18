// @browser-test
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
  PASSIVE_VOCAB_COL_TOP_ATTRIBUTE,
  passiveVocabGlossReservePx,
  reserveColumnTopGlosses,
  resolveColumnTopGlossMarks,
} from "../src/components/passive-vocab.ts";
import {
  buildHeadlessChromeArgs,
  CDP_CALL_TIMEOUT_MS,
  CHROME_STARTUP_TIMEOUT_MS,
  findHeadlessChromium,
  spawnHeadlessChrome,
  stopHeadlessChrome,
  waitForBrowserWsUrl,
} from "./headless-chrome-helper.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

test("passiveVocabGlossReservePx respects both the px floor and em scale", () => {
  assert.equal(passiveVocabGlossReservePx(14), 14);
  assert.equal(passiveVocabGlossReservePx(18), 14);
  assert.equal(passiveVocabGlossReservePx(19), 14);
  assert.ok(passiveVocabGlossReservePx(24) > 17);
  assert.ok(passiveVocabGlossReservePx(32) > 23);
});

test("resolveColumnTopGlossMarks marks top-line glosses, keeps interior lines untouched, and unmarks pushed-down lines without oscillating", () => {
  // basePx = 19 -> reserve = 14px, hysteresis upper bound = 14 + 14.25 = 28.25px
  const marks = resolveColumnTopGlossMarks([
    // Line 1 unmarked (half-leading ~9px < 13.5px) -> must be marked
    { relTop: 9, basePx: 19, marked: false },
    // Line 1 already marked (margin-top pushed wrapper to ~14px) -> stays marked
    { relTop: 14, basePx: 19, marked: true },
    // Line 1 already marked with tiny publisher paragraph top margin (~18px) -> stays marked
    { relTop: 18, basePx: 19, marked: true },
    // Previously marked, then pushed down onto Line 2 (~52px > 28.25px) -> unmark
    { relTop: 52, basePx: 19, marked: true },
    // Interior Line 2 unmarked (~48px) -> stays unmarked
    { relTop: 48, basePx: 19, marked: false },
    // Detached / unmeasurable / offscreen -> never marked
    { relTop: Number.NaN, basePx: 19, marked: true },
    { relTop: -40, basePx: 19, marked: false },
    { relTop: 8, basePx: 0, marked: false },
  ]);
  assert.deepEqual(marks, [true, true, true, false, false, false, false, false]);
});

test("reserveColumnTopGlosses converges across a 10-column cascade without stopping early at 6 passes", () => {
  // Simulate 10 columns where marking column k pushes column k+1's ruby onto line 1 (relTop = 9).
  const marked = new Array<boolean>(10).fill(false);
  const fakeDoc = {
    defaultView: {
      getComputedStyle: () => ({ writingMode: "horizontal-tb", paddingTop: "0px", fontSize: "19px" }),
    },
    documentElement: {
      getBoundingClientRect: () => ({ top: 0, left: 0, width: 390, height: 680 }),
    },
  };
  const wrappers = marked.map((_, index) => ({
    ownerDocument: fakeDoc,
    hasAttribute: (name: string) => name === PASSIVE_VOCAB_COL_TOP_ATTRIBUTE && marked[index],
    setAttribute: (name: string) => {
      if (name === PASSIVE_VOCAB_COL_TOP_ATTRIBUTE) marked[index] = true;
    },
    removeAttribute: (name: string) => {
      if (name === PASSIVE_VOCAB_COL_TOP_ATTRIBUTE) marked[index] = false;
    },
    getBoundingClientRect: () => {
      // Column 0 starts on line 1; column k > 0 lands on line 1 only after column k-1 is marked.
      const onLine1 = index === 0 || marked[index - 1];
      const top = !onLine1 ? 48 : marked[index] ? 14 : 9;
      return { top, bottom: top + 19, left: index * 390 + 20, right: index * 390 + 80, width: 60, height: 19 };
    },
  })) as unknown as HTMLElement[];

  assert.equal(reserveColumnTopGlosses(wrappers), true);
  assert.deepEqual(marked, new Array<boolean>(10).fill(true));
});

test("uniform line-height CSS keeps margin-top reserve for column-top rubies in both EPUB and TXT readers", () => {
  const passiveSrc = readFileSync(path.join(REPO_ROOT, "src/components/passive-vocab.ts"), "utf8");
  const txtSrc = readFileSync(path.join(REPO_ROOT, "src/components/TextBookReader.tsx"), "utf8");
  assert.match(passiveSrc, /:not\(\[\$\{PASSIVE_VOCAB_COL_TOP_ATTRIBUTE\}\]\)/);
  assert.match(txtSrc, /:not\(\[\$\{PASSIVE_VOCAB_COL_TOP_ATTRIBUTE\}\]\)/);
  assert.match(txtSrc, /reserveColumnTopGlosses\(/);
});

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else entry.resolve(msg.result);
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP connect timeout")), CDP_CALL_TIMEOUT_MS);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`CDP connect error: ${String(err)}`));
      }, { once: true });
    });
    return new CdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, CDP_CALL_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval failed");
    }
    return res.result?.value as T;
  }

  close() {
    this.ws.close();
  }
}

async function bundleGlossModules(): Promise<string> {
  const result = await build({
    stdin: {
      contents: `
        export {
          PASSIVE_VOCAB_COL_TOP_ATTRIBUTE,
          installPassiveVocabAnnotations,
          cleanupPassiveVocabAnnotations,
          passiveVocabGlossFontPx,
          RUBY_GLOSS_LINE_HEIGHT,
          RUBY_GLOSS_GAP,
        } from "./src/components/passive-vocab.ts";
        export {
          placePregloss,
          preglossRange,
        } from "./src/components/pregloss.ts";
      `,
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    write: false,
    platform: "browser",
  });
  return result.outputFiles[0].text;
}

function buildColumnTopHarnessHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #fff; }
  foliate-paginator { display: block; width: 390px; height: 680px; }
</style>
</head>
<body>
<script>
  const shadowMap = new WeakMap();
  const origAttach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(init) {
    const sr = origAttach.call(this, init);
    shadowMap.set(this, sr);
    return sr;
  };
  window.__getShadow = el => shadowMap.get(el);
</script>
<script type="module">
  import '/public/foliate-js/paginator.js';
  import {
    PASSIVE_VOCAB_COL_TOP_ATTRIBUTE,
    installPassiveVocabAnnotations,
    passiveVocabGlossFontPx,
    RUBY_GLOSS_LINE_HEIGHT,
    RUBY_GLOSS_GAP,
    placePregloss,
    preglossRange,
  } from '/gloss-bundle.js';

  // Build dense chapter prose with distinct target words on virtually every
  // line so every column boundary has a glossed word on its very first line.
  const words = [
    ['penchant', '特别喜爱'], ['grumpiness', '脾气暴躁'], ['trivial', '琐碎的小事'],
    ['meticulously', '一丝不苟地'], ['flared', '突然发作'], ['endearing', '讨人喜爱的'],
    ['knack', '诀窍、天赋'], ['injecting', '注入、引入'], ['spoiling', '溺爱；宠坏'],
    ['imparting', '传授、灌输'], ['purview', '职权范围'], ['embodied', '体现、践行'],
    ['archetype', '典型、原型'], ['grappling', '搏斗、应对'], ['deteriorating', '恶化的'],
    ['steadfast', '坚定不移'], ['altruism', '利他主义'], ['equanimity', '镇定自若'],
    ['capricious', '反复无常'], ['resilience', '韧性恢复'], ['luminous', '明亮发光'],
    ['intrepid', '无畏勇敢'], ['ephemeral', '转瞬即逝'], ['candid', '坦率真诚'],
    ['loquacious', '健谈话多'], ['sagacious', '睿智精明'], ['voracious', '求知若渴'],
    ['tenacious', '顽强执着'], ['ubiquitous', '无处不在'], ['fastidious', '挑剔讲究'],
  ];
  const sentences = words.map(([w, _g], i) =>
    'He had a ' + w + ' for injecting humor into ordinary situations by sharing warm stories with neighbors during quiet autumn evenings number ' + (i + 1) + '.'
  );
  const chapterHtml = '<!doctype html><html><head><meta charset="utf-8"><style>' +
    'html,body{margin:0;padding:0;background:#ffffff;color:#1b1a17;font:19px/1.6 Georgia,serif;text-align:justify;}' +
    'p{margin:0 0 0.6em;}' +
    '</style></head><body><p>' + sentences.join(' ') + '</p></body></html>';

  const url = URL.createObjectURL(new Blob([chapterHtml], { type: 'text/html' }));
  const paginator = document.createElement('foliate-paginator');
  paginator.setAttribute('flow', 'paginated');
  paginator.setAttribute('gap', '7%');
  paginator.setAttribute('max-column-count', '1');
  paginator.setAttribute('max-inline-size', '390px');
  paginator.setAttribute('turn-style', 'cover');
  paginator.setAttribute('animated', '');
  document.body.appendChild(paginator);

  paginator.open({ dir: 'ltr', sections: [{ load: async () => url, unload: () => {} }] });
  await paginator.goTo({ index: 0, anchor: () => 0 });

  const waitFrames = (n = 4) => new Promise(r => {
    const step = () => (--n <= 0 ? r() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  });
  await waitFrames(8);

  const items = words.map(([quote, gloss]) => ({
    quote, lemma: quote, kind: 'new_word', level: 'C1', gloss, key: true,
  }));

  function installAll() {
    const doc = paginator.getContents()[0].doc;
    const placed = placePregloss(doc, items);
    const byId = new Map(placed.map((entry) => ['pregloss:' + entry.ordinal + ':' + entry.item.quote, entry]));
    installPassiveVocabAnnotations({
      doc,
      annotations: [...byId].map(([cfi, entry]) => ({
        cfi,
        word: entry.item.quote,
        label: entry.item.gloss,
        stage: 'definition',
        kind: 'pregloss',
      })),
      resolveRange: (cfi) => {
        const entry = byId.get(cfi);
        return entry ? preglossRange(doc, entry.item.quote, entry.ordinal) : null;
      },
      style: 'ruby',
      narrowViewport: true,
      uniformLineHeight: 1.6,
    });
  }

  function inspectAll() {
    const doc = paginator.getContents()[0].doc;
    const view = doc.defaultView;
    const rootRect = doc.documentElement.getBoundingClientRect();
    const stride = Number(paginator.size) || 390;
    const rubies = Array.from(doc.querySelectorAll('ruby[data-passive-vocab-root]'));
    const rows = rubies.map((ruby) => {
      const rect = ruby.getBoundingClientRect();
      const own = view.getComputedStyle(ruby);
      const basePx = parseFloat(own.fontSize) || 19;
      const glossFontPx = passiveVocabGlossFontPx(basePx);
      const glossHeight = glossFontPx * RUBY_GLOSS_LINE_HEIGHT;
      const gapPx = glossFontPx * RUBY_GLOSS_GAP;
      const glossBottom = rect.top - gapPx;
      const glossTop = glossBottom - glossHeight;
      return {
        word: (ruby.textContent || '').trim(),
        col: Math.floor((rect.left - rootRect.left) / stride),
        relTop: Number((rect.top - rootRect.top).toFixed(2)),
        glossTop: Number((glossTop - rootRect.top).toFixed(2)),
        glossBottom: Number((glossBottom - rootRect.top).toFixed(2)),
        wordTop: Number((rect.top - rootRect.top).toFixed(2)),
        markedColTop: ruby.hasAttribute(PASSIVE_VOCAB_COL_TOP_ATTRIBUTE),
        marginTop: own.marginTop,
      };
    });
    const sr = window.__getShadow(paginator);
    const mirrorFrame = sr?.querySelector('#cover-layer iframe');
    const mirrorDoc = mirrorFrame?.contentDocument;
    const mirrorMarked = mirrorDoc
      ? Array.from(mirrorDoc.querySelectorAll('ruby[' + PASSIVE_VOCAB_COL_TOP_ATTRIBUTE + ']')).map((r) => (r.textContent || '').trim())
      : null;
    return {
      pages: paginator.pages,
      stride,
      rows,
      mirrorMarked,
    };
  }

  window.__API__ = {
    async runPhone(turnStyle, scrollSnap, fontCss) {
      paginator.style.width = '390px';
      paginator.style.height = '680px';
      paginator.setAttribute('max-column-count', '1');
      paginator.setAttribute('max-inline-size', '390px');
      paginator.setAttribute('turn-style', turnStyle);
      if (scrollSnap) paginator.setAttribute('scroll-snap', '');
      else paginator.removeAttribute('scroll-snap');
      const doc = paginator.getContents()[0].doc;
      if (fontCss) {
        doc.body.style.fontFamily = fontCss.family;
        doc.body.style.fontSize = fontCss.size + 'px';
      } else {
        doc.body.style.fontFamily = 'Georgia, serif';
        doc.body.style.fontSize = '19px';
      }
      await waitFrames(6);
      installAll();
      await waitFrames(6);
      return inspectAll();
    },
    async runMacSpread() {
      paginator.style.width = '1180px';
      paginator.style.height = '680px';
      paginator.setAttribute('max-column-count', '2');
      paginator.setAttribute('max-inline-size', '590px');
      paginator.setAttribute('turn-style', 'cover');
      paginator.removeAttribute('scroll-snap');
      await waitFrames(6);
      installAll();
      await waitFrames(6);
      return inspectAll();
    },
  };
  window.__READY__ = true;
</script>
</body>
</html>`;
}

type ColumnTopRow = {
  word: string;
  col: number;
  relTop: number;
  glossTop: number;
  glossBottom: number;
  wordTop: number;
  markedColTop: boolean;
  marginTop: string;
};

type ColumnTopInspect = {
  pages: number;
  stride: number;
  rows: ColumnTopRow[];
  mirrorMarked: string[] | null;
};

test("headless Chromium: column-top glosses stay inside their column across phone scroll-snap/cover/curl and Mac two-page spread without altering interior lines", { timeout: 60_000 }, async () => {
  const chromeBin = findHeadlessChromium();
  const glossBundleJs = await bundleGlossModules();
  const harnessHtml = buildColumnTopHarnessHtml();
  let server: Server | null = null;
  let chrome: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  const userDataDir = await mkdtemp(path.join(tmpdir(), "lantern-gloss-col-top-"));

  try {
    server = createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/" || urlPath === "/harness.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(harnessHtml);
        return;
      }
      if (urlPath === "/gloss-bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(glossBundleJs);
        return;
      }
      const filePath = path.join(REPO_ROOT, urlPath.replace(/^\/+/, ""));
      if (filePath.startsWith(REPO_ROOT) && existsSync(filePath)) {
        const ext = path.extname(filePath);
        res.writeHead(200, { "Content-Type": ext === ".js" ? "application/javascript; charset=utf-8" : "text/plain" });
        res.end(readFileSync(filePath));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const args = buildHeadlessChromeArgs(userDataDir, ["--window-size=1240,760"]);
    chrome = spawnHeadlessChrome(chromeBin, args);
    const browserWsUrl = await waitForBrowserWsUrl(chrome, userDataDir, CHROME_STARTUP_TIMEOUT_MS);
    const listUrl = browserWsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "/json/list");
    const targets = await (await fetch(listUrl)).json() as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, "Chrome page target must exist");
    cdp = await CdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/harness.html` });

    const readyDeadline = Date.now() + 15_000;
    while (Date.now() < readyDeadline) {
      if (await cdp.eval<boolean>("Boolean(window.__READY__)")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(await cdp.eval<boolean>("Boolean(window.__READY__)"), true, "harness must boot");

    const verifyMode = (state: ColumnTopInspect, label: string) => {
      assert.ok(state.rows.length >= 20, `${label}: expected glossed words`);
      const marked = state.rows.filter((r) => r.markedColTop);
      const interior = state.rows.filter((r) => !r.markedColTop);
      assert.ok(marked.length >= 2, `${label}: expected multiple column-top glosses to be marked, got ${marked.length}`);
      assert.ok(interior.length >= 10, `${label}: expected interior glosses to remain unmarked`);

      for (const row of state.rows) {
        assert.ok(
          row.glossTop >= 0,
          `${label}: gloss on "${row.word}" (col ${row.col}) overflowed above column top (glossTop=${row.glossTop})`,
        );
        assert.ok(
          row.glossBottom <= row.wordTop + 0.5,
          `${label}: gloss on "${row.word}" was squeezed into body text (glossBottom=${row.glossBottom}, wordTop=${row.wordTop})`,
        );
      }
      for (const row of marked) {
        assert.ok(
          parseFloat(row.marginTop) >= 13.5,
          `${label}: column-top ruby "${row.word}" must restore top margin reserve (got ${row.marginTop})`,
        );
        // Must actually be near the top of its column, never a stale mark on line 2+
        assert.ok(
          row.relTop <= 32,
          `${label}: marked ruby "${row.word}" must sit on line 1 (got relTop=${row.relTop})`,
        );
      }
      for (const row of interior) {
        assert.equal(
          row.marginTop,
          "0px",
          `${label}: interior ruby "${row.word}" must keep margin-top: 0 so line spacing stays uniform`,
        );
      }
    };

    // 1. iPhone scroll-snap mode (default Georgia 19px)
    const scrollSnap = await cdp.eval<ColumnTopInspect>("window.__API__.runPhone('slide', true)");
    verifyMode(scrollSnap, "phone-scroll-snap");

    // 1b. Deep multi-column cascade with fallback serif & varied font sizes (reproduces Ubuntu Linux col 6+ cascade)
    const serifCascade = await cdp.eval<ColumnTopInspect>(
      "window.__API__.runPhone('slide', true, { family: 'serif', size: 19 })",
    );
    verifyMode(serifCascade, "phone-scroll-snap-serif-19");

    const sansSmall = await cdp.eval<ColumnTopInspect>(
      "window.__API__.runPhone('slide', true, { family: 'sans-serif', size: 14 })",
    );
    verifyMode(sansSmall, "phone-scroll-snap-sans-14");

    const serifLarge = await cdp.eval<ColumnTopInspect>(
      "window.__API__.runPhone('slide', true, { family: 'Georgia, serif', size: 24 })",
    );
    verifyMode(serifLarge, "phone-scroll-snap-georgia-24");

    // 2. Cover mode (also verify mirror iframe syncs data-passive-vocab-col-top 1:1)
    const cover = await cdp.eval<ColumnTopInspect>("window.__API__.runPhone('cover', false)");
    verifyMode(cover, "phone-cover");
    if (cover.mirrorMarked !== null) {
      assert.deepEqual(
        cover.mirrorMarked,
        cover.rows.filter((r) => r.markedColTop).map((r) => r.word),
        "cover mirror iframe must preserve data-passive-vocab-col-top 1:1",
      );
    }

    // 3. Curl mode
    const curl = await cdp.eval<ColumnTopInspect>("window.__API__.runPhone('curl', false)");
    verifyMode(curl, "phone-curl");

    // 4. Mac two-page spread (max-column-count=2)
    const macSpread = await cdp.eval<ColumnTopInspect>("window.__API__.runMacSpread()");
    verifyMode(macSpread, "mac-2col-spread");
    const markedWordsAfterResize = macSpread.rows.filter((r) => r.markedColTop);
    assert.ok(
      markedWordsAfterResize.length >= 2,
      "Mac two-page spread must mark column-top glosses across left and right columns",
    );
  } finally {
    await stopHeadlessChrome({ cdp, chrome, server, userDataDir });
  }
});
