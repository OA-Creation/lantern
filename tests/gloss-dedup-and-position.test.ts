// @browser-test
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
  placePreglossInText,
  type VisiblePregloss,
} from "../src/components/pregloss.ts";
import { passiveVocabRubyCss } from "../src/components/passive-vocab.ts";
import {
  buildHeadlessChromeArgs,
  CDP_CALL_TIMEOUT_MS,
  CHROME_STARTUP_TIMEOUT_MS,
  stopHeadlessChrome,
  waitForBrowserWsUrl,
} from "./headless-chrome-helper.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function item(quote: string, gloss = "释义", extra: Partial<VisiblePregloss> = {}): VisiblePregloss {
  return {
    quote,
    lemma: quote.toLowerCase(),
    kind: "new_word",
    level: "C1",
    gloss,
    key: false,
    ...extra,
  };
}

test("placePreglossInText skips overlapping quotes in both directions and keeps non-overlapping later matches", () => {
  const text =
    "He rigorously rejects collective guilt, instead stressing individual and collective responsibility. " +
    "Later she rigorously rejects another proposal.";

  // Shorter quote before longer overlapping quote: first takes [3, 13);
  // longer quote skips occurrence 0 (overlapping [3, 13)) and lands on occurrence 1.
  const shortFirst = placePreglossInText(text, [
    item("rigorously", "坚决地"),
    item("rigorously rejects", "坚决拒绝"),
  ]);
  assert.deepEqual(
    shortFirst.map((entry) => [entry.item.quote, entry.ordinal]),
    [
      ["rigorously", 0],
      ["rigorously rejects", 1],
    ],
  );

  // Longer quote before shorter overlapping quote on single occurrence: only one survives.
  const single = "He rigorously rejects collective guilt, instead stressing altruism.";
  const longFirst = placePreglossInText(single, [
    item("rigorously rejects", "坚决拒绝"),
    item("rigorously", "坚决地"),
    item("collective guilt", "集体罪责"),
    item("guilt", "罪责"),
    item("He rigorously", "他坚决地"),
    item("altruism", "利他主义"),
  ]);
  assert.deepEqual(
    longFirst.map((entry) => [entry.item.quote, entry.ordinal]),
    [
      ["rigorously rejects", 0],
      ["collective guilt", 0],
      ["altruism", 0],
    ],
  );

  // Partial overlap (tail of first overlaps head of second) also drops the second.
  const partial = placePreglossInText(single, [
    item("He rigorously", "他坚决地"),
    item("rigorously rejects", "坚决地"),
  ]);
  assert.deepEqual(
    partial.map((entry) => [entry.item.quote, entry.ordinal]),
    [["He rigorously", 0]],
  );
});

test("passiveVocabRubyCss suppresses ::before on empty ruby wrappers", () => {
  const css = passiveVocabRubyCss().replace(/\s+/g, " ");
  assert.match(css, /ruby\[data-passive-vocab-root\]:empty::before \{ content: none; \}/);
});

test("useFoliateAnnotations guards all overlapping gloss ranges and re-syncs gloss layout on Aa reflow & resize", () => {
  const src = readFileSync(path.join(REPO_ROOT, "src/pages/reader/useFoliateAnnotations.ts"), "utf8");
  assert.match(src, /rangeTouchesPassiveVocab\(range\)/);
  assert.match(src, /layerSettings\.fontSize/);
  assert.match(src, /reflowTypographySignature/);
  assert.match(src, /window\.addEventListener\("resize", onResize\)/);
});

function findChromiumBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROMIUM_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/Chromium",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((p): p is string => Boolean(p));
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return null;
}

class CdpClient {
  #ws: WebSocket;
  #nextId = 1;
  #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === "number") {
        const entry = this.#pending.get(msg.id);
        if (entry) {
          this.#pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
          else entry.resolve(msg.result);
        }
      }
    });
    ws.addEventListener("close", () => {
      for (const entry of this.#pending.values()) entry.reject(new Error("CDP closed"));
      this.#pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket connect failed")), { once: true });
    });
    return new CdpClient(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${CDP_CALL_TIMEOUT_MS}ms`));
      }, CDP_CALL_TIMEOUT_MS);
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{ result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval failed");
    }
    return res.result?.value as T;
  }

  close() {
    try { this.#ws.close(); } catch { /* noop */ }
  }
}

async function bundleGlossModules(): Promise<string> {
  const result = await build({
    stdin: {
      contents: `
        export * from "./src/components/passive-vocab.ts";
        export * from "./src/components/pregloss.ts";
      `,
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
  });
  return result.outputFiles[0].text;
}

function buildGlossHarnessHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #fbfaf7; }
  foliate-paginator { display: block; width: 393px; height: 852px; }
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
    installPassiveVocabAnnotations,
    updatePassiveVocabAnnotations,
    cleanupPassiveVocabAnnotations,
    placePregloss,
    preglossRange,
    capPreglossPerScreen,
    passiveVocabGlossFontPx,
    RUBY_GLOSS_LINE_HEIGHT,
  } from '/gloss-bundle.js';

  const makeChapter0Html = () => {
    const filler = (label, n) => Array.from({ length: n }, (_, i) =>
      '<p>' + label + ' sentence ' + (i + 1) + ': Ordinary narrative prose fills the page calmly so the chapter spans several clean columns without touching the target vocabulary words.</p>'
    ).join('');
    return '<!doctype html><html><head><meta charset="utf-8"><style>' +
      'html,body{margin:0;padding:0;background:#fbfaf7;color:#1b1a17;font:18px/1.65 Georgia,serif;text-align:justify;}' +
      'p{margin:0 0 0.8em;}' +
      '</style></head><body>' +
      '<h1>Chapter One</h1>' +
      '<p>In the face of the current environmental crisis. He rigorously rejects collective <em>guilt</em>, instead stressing individual and collective <em>responsibility</em>. And he underlines the possibility of altruism and transcending the self.</p>' +
      '<p>Someone who thinks and behaves like this will always retain their dignity and self-respect. And they demonstrate steadfastness and free will.</p>' +
      filler('Midpage', 8) +
      '<p>On a later column the expedition met capricious winds, yet their resilience and equanimity carried every traveler safely home.</p>' +
      filler('Closing', 8) +
      '</body></html>';
  };

  const makeChapter1Html = () => {
    const filler = Array.from({ length: 8 }, (_, i) =>
      '<p>Second chapter passage ' + (i + 1) + ': Quiet reflections follow along the coast as evening settles over the harbor.</p>'
    ).join('');
    return '<!doctype html><html><head><meta charset="utf-8"><style>' +
      'html,body{margin:0;padding:0;background:#fbfaf7;color:#1b1a17;font:18px/1.65 Georgia,serif;text-align:justify;}' +
      'p{margin:0 0 0.8em;}' +
      '</style></head><body>' +
      '<h1>Chapter Two</h1>' +
      '<p>An intrepid cartographer traced the archipelago with meticulous precision while luminous clouds gathered overhead.</p>' +
      filler +
      '</body></html>';
  };

  const chapterUrls = [
    URL.createObjectURL(new Blob([makeChapter0Html()], { type: 'text/html' })),
    URL.createObjectURL(new Blob([makeChapter1Html()], { type: 'text/html' })),
  ];

  const paginator = document.createElement('foliate-paginator');
  paginator.setAttribute('flow', 'paginated');
  paginator.setAttribute('gap', '7%');
  paginator.setAttribute('max-column-count', '1');
  paginator.setAttribute('max-inline-size', '360px');
  paginator.setAttribute('turn-style', 'cover');
  paginator.setAttribute('animated', '');
  document.body.appendChild(paginator);

  const book = {
    dir: 'ltr',
    sections: chapterUrls.map((url) => ({
      load: async () => url,
      unload: () => {},
    })),
  };
  paginator.open(book);
  await paginator.goTo({ index: 0, anchor: () => 0 });

  const waitFrames = (n = 4) => new Promise(r => {
    const step = () => (--n <= 0 ? r() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  });
  await waitFrames(8);

  const CHAPTER_0_OVERLAPPING_CANDIDATES = [
    // Exact 4.2.0 overlap pattern: "rigorously" + "rigorously rejects" + "He rigorously" + duplicate
    { quote: 'rigorously', lemma: 'rigorously', kind: 'new_word', level: 'C1', gloss: '坚决地', key: true },
    { quote: 'rigorously rejects', lemma: 'rigorously reject', kind: 'idiom', level: 'C1', gloss: '坚决地', key: false },
    { quote: 'He rigorously', lemma: 'rigorously', kind: 'rare_sense', level: 'C1', gloss: '坚决地', key: false },
    { quote: 'He rigorously rejects', lemma: 'rigorously reject', kind: 'idiom', level: 'C2', gloss: '坚决地', key: false },
    { quote: 'rigorously', lemma: 'rigorously', kind: 'new_word', level: 'C1', gloss: '坚决地', key: false },
    // Phrase spanning <em> + overlapping word inside it
    { quote: 'collective guilt', lemma: 'collective guilt', kind: 'idiom', level: 'C1', gloss: '集体罪责', key: true },
    { quote: 'guilt', lemma: 'guilt', kind: 'new_word', level: 'B2', gloss: '罪责', key: false },
    { quote: 'altruism', lemma: 'altruism', kind: 'new_word', level: 'C1', gloss: '利他主义精神', key: true },
    { quote: 'transcending', lemma: 'transcend', kind: 'new_word', level: 'C1', gloss: '超越自我界限', key: true },
    { quote: 'steadfastness', lemma: 'steadfastness', kind: 'new_word', level: 'C2', gloss: '坚定', key: true },
    // Adjacent words on a later page to test spreadGlosses + page turn
    { quote: 'capricious', lemma: 'capricious', kind: 'new_word', level: 'C2', gloss: '反复无常的', key: true },
    { quote: 'resilience', lemma: 'resilience', kind: 'new_word', level: 'C1', gloss: '韧性', key: true },
    { quote: 'equanimity', lemma: 'equanimity', kind: 'new_word', level: 'C2', gloss: '镇定自若', key: true },
  ];

  const CHAPTER_1_CANDIDATES = [
    { quote: 'intrepid', lemma: 'intrepid', kind: 'new_word', level: 'C2', gloss: '无畏的', key: true },
    { quote: 'intrepid cartographer', lemma: 'cartographer', kind: 'idiom', level: 'C2', gloss: '制图师', key: false },
    { quote: 'archipelago', lemma: 'archipelago', kind: 'new_word', level: 'C2', gloss: '群岛', key: true },
    { quote: 'meticulous', lemma: 'meticulous', kind: 'new_word', level: 'C1', gloss: '一丝不苟的', key: true },
    { quote: 'luminous', lemma: 'luminous', kind: 'new_word', level: 'C1', gloss: '发光的', key: true },
  ];

  function currentDoc() {
    return paginator.getContents()[0]?.doc ?? null;
  }

  function installPreglossPipeline(items, { uniformLineHeight = 1.65 } = {}) {
    const doc = currentDoc();
    const screenSize = Number(paginator.size) || 393;
    const placed = capPreglossPerScreen(
      placePregloss(doc, items).flatMap((entry) => {
        const range = preglossRange(doc, entry.item.quote, entry.ordinal);
        if (!range) return [];
        const rect = range.getBoundingClientRect();
        return [{ ...entry, screen: Math.floor(rect.left / screenSize) }];
      }),
    );
    const byId = new Map(placed.map((entry) => ['pregloss:' + entry.ordinal + ':' + entry.item.quote, entry]));
    const annotations = [...byId].map(([cfi, entry]) => ({
      cfi,
      word: entry.item.quote,
      label: entry.item.gloss,
      stage: 'definition',
      kind: 'pregloss',
      data: JSON.stringify({ lemma: entry.item.lemma, kind: entry.item.kind, level: entry.item.level, gloss: entry.item.gloss }),
    }));
    installPassiveVocabAnnotations({
      doc,
      annotations,
      resolveRange: (cfi) => {
        const entry = byId.get(cfi);
        return entry ? preglossRange(doc, entry.item.quote, entry.ordinal) : null;
      },
      style: 'ruby',
      narrowViewport: true,
      uniformLineHeight,
    });
  }

  function installRawOverlappingDirectly() {
    // Bypass placePregloss to verify installPassiveVocabAnnotations itself refuses
    // overlapping ranges, duplicate CFIs, and partially intersecting rubies.
    const doc = currentDoc();
    const specs = [
      { cfi: 'direct:rigorously', quote: 'rigorously', label: '坚决地' },
      { cfi: 'direct:rigorously-rejects', quote: 'rigorously rejects', label: '坚决地' },
      { cfi: 'direct:he-rigorously', quote: 'He rigorously', label: '坚决地' },
      { cfi: 'direct:he-rigorously-rejects', quote: 'He rigorously rejects', label: '坚决地' },
      { cfi: 'direct:rigorously', quote: 'rigorously', label: '坚决地' },
      { cfi: 'direct:rigorously-dup-cfi', quote: 'rigorously', label: '坚决地' },
      { cfi: 'direct:collective-guilt', quote: 'collective guilt', label: '集体罪责' },
      { cfi: 'direct:guilt', quote: 'guilt', label: '罪责' },
      { cfi: 'direct:altruism', quote: 'altruism', label: '利他主义' },
      { cfi: 'direct:steadfastness', quote: 'steadfastness', label: '坚定' },
    ];
    installPassiveVocabAnnotations({
      doc,
      annotations: specs.map((s) => ({ cfi: s.cfi, word: s.quote, label: s.label, stage: 'definition', kind: 'pregloss' })),
      resolveRange: (cfi) => {
        const spec = specs.find((s) => s.cfi === cfi);
        return spec ? preglossRange(doc, spec.quote, 0) : null;
      },
      style: 'ruby',
      narrowViewport: true,
      uniformLineHeight: 1.65,
    });
  }

  function testIncrementalOverlap() {
    // Non-uniform-line-height path uses updatePassiveVocabAnnotations.
    const doc = currentDoc();
    installPassiveVocabAnnotations({
      doc,
      annotations: [
        { cfi: 'saved:rigorously', word: 'rigorously', label: '坚决地', stage: 'definition', kind: 'saved' },
      ],
      resolveRange: (cfi) => (cfi === 'saved:rigorously' ? preglossRange(doc, 'rigorously', 0) : null),
      style: 'ruby',
      narrowViewport: true,
    });
    const updated = updatePassiveVocabAnnotations({
      doc,
      annotations: [
        { cfi: 'saved:rigorously', word: 'rigorously', label: '坚决地', stage: 'definition', kind: 'saved' },
        { cfi: 'saved:rigorously-rejects', word: 'rigorously rejects', label: '坚决地', stage: 'definition', kind: 'saved' },
        { cfi: 'saved:altruism', word: 'altruism', label: '利他主义', stage: 'definition', kind: 'saved' },
      ],
      resolveRange: (cfi) => {
        if (cfi === 'saved:rigorously') return preglossRange(doc, 'rigorously', 0);
        if (cfi === 'saved:rigorously-rejects') return preglossRange(doc, 'rigorously rejects', 0);
        if (cfi === 'saved:altruism') return preglossRange(doc, 'altruism', 0);
        return null;
      },
      style: 'ruby',
      narrowViewport: true,
    });
    return { updated, state: inspectGlosses() };
  }

  function inspectGlosses() {
    const doc = currentDoc();
    const view = doc.defaultView;
    const rubies = Array.from(doc.querySelectorAll('ruby[data-passive-vocab-root]'));
    const nestedCount = doc.querySelectorAll('[data-passive-vocab-root] [data-passive-vocab-root]').length;
    const items = rubies.map((ruby) => {
      const rect = ruby.getBoundingClientRect();
      const own = view.getComputedStyle(ruby);
      const before = view.getComputedStyle(ruby, '::before');
      const basePx = parseFloat(own.fontSize) || 18;
      const glossFontPx = passiveVocabGlossFontPx(basePx);
      const glossHeight = glossFontPx * RUBY_GLOSS_LINE_HEIGHT;
      const beforeWidth = parseFloat(before.width);
      const width = Number.isFinite(beforeWidth) && beforeWidth > 0 ? beforeWidth : (ruby.getAttribute('data-passive-vocab-ruby-text') || '').length * glossFontPx;
      const shiftPx = parseFloat(ruby.style.getPropertyValue('--lantern-passive-vocab-shift')) || 0;
      const centre = (rect.left + rect.right) / 2 + shiftPx;
      // bottom: calc(100% + 0.1em) places the ::before bottom above rect.top by 0.1 * glossFontPx.
      const beforeBottomVal = parseFloat(before.bottom);
      const glossBottom = Number.isFinite(beforeBottomVal) ? rect.bottom - beforeBottomVal : rect.top;
      const glossTop = glossBottom - glossHeight;
      return {
        word: (ruby.textContent || '').trim(),
        gloss: ruby.getAttribute('data-passive-vocab-ruby-text') || '',
        empty: (ruby.textContent || '').trim().length === 0,
        wordRect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
        glossRect: { left: centre - width / 2, right: centre + width / 2, top: glossTop, bottom: glossBottom, width, height: glossHeight },
        shiftPx,
        beforeContent: before.content,
        beforePosition: before.position,
        // Strictly above the word's border box (never squeezed into the English text line)
        aboveWord: rect.height > 0 && glossBottom <= rect.top + 0.5,
        onCurrentPage: rect.width > 0 && rect.left >= -2 && rect.right <= (paginator.size || 393) + 2,
      };
    });

    // Check pairwise horizontal overlap among glosses on the same visual line
    const overlaps = [];
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i].glossRect;
        const b = items[j].glossRect;
        const sameRow = a.top < b.bottom && a.bottom > b.top;
        const horizOverlap = a.left < b.right - 0.5 && a.right > b.left + 0.5;
        if (sameRow && horizOverlap) {
          overlaps.push([items[i].word, items[j].word]);
        }
      }
    }

    // Check mirror iframe if present
    const sr = window.__getShadow(paginator);
    const mirrorFrame = sr?.querySelector('#cover-layer iframe');
    const mirrorDoc = mirrorFrame?.contentDocument;
    const mirrorRubies = mirrorDoc ? mirrorDoc.querySelectorAll('ruby[data-passive-vocab-root]').length : null;
    const mirrorEmpty = mirrorDoc
      ? Array.from(mirrorDoc.querySelectorAll('ruby[data-passive-vocab-root]')).filter((el) => !el.textContent?.trim()).length
      : null;

    return {
      sectionIndex: paginator.getContents()[0]?.index ?? -1,
      page: paginator.page,
      pages: paginator.pages,
      totalRubies: rubies.length,
      emptyCount: items.filter((it) => it.empty).length,
      nestedCount,
      notAboveWord: items.filter((it) => !it.aboveWord).map((it) => it.word),
      overlaps,
      words: items.map((it) => it.word),
      glosses: items.map((it) => it.gloss),
      onPageWords: items.filter((it) => it.onCurrentPage).map((it) => it.word),
      items,
      textLength: (doc.body.textContent || '').length,
      mirrorRubies,
      mirrorEmpty,
    };
  }

  window.__GLOSS_TEST__ = {
    getRawBodyText() {
      return currentDoc().body.textContent || '';
    },
    async runDirectOverlapTest() {
      installRawOverlappingDirectly();
      await waitFrames(4);
      return inspectGlosses();
    },
    async runIncrementalOverlapTest() {
      const res = testIncrementalOverlap();
      await waitFrames(4);
      res.state = inspectGlosses();
      return res;
    },
    async runFullPreglossChapter0() {
      installPreglossPipeline(CHAPTER_0_OVERLAPPING_CANDIDATES);
      await waitFrames(4);
      return inspectGlosses();
    },
    async setFontSizeAndReflow(fontSizePx) {
      paginator.setStyles('html, body { font-size: ' + fontSizePx + 'px !important; }');
      await waitFrames(6);
      installPreglossPipeline(CHAPTER_0_OVERLAPPING_CANDIDATES);
      await waitFrames(4);
      return inspectGlosses();
    },
    async turnNext() {
      await paginator.next();
      await waitFrames(6);
      return inspectGlosses();
    },
    async turnPrev() {
      await paginator.prev();
      await waitFrames(6);
      return inspectGlosses();
    },
    async switchToChapter1AndInstall() {
      await paginator.goTo({ index: 1, anchor: () => 0 });
      await waitFrames(6);
      installPreglossPipeline(CHAPTER_1_CANDIDATES);
      await waitFrames(4);
      return inspectGlosses();
    },
    async switchBackToChapter0AndReinstallTwice() {
      await paginator.goTo({ index: 0, anchor: () => 0 });
      await waitFrames(6);
      // Simulate cached read + filled response both triggering install
      installPreglossPipeline(CHAPTER_0_OVERLAPPING_CANDIDATES);
      await waitFrames(2);
      installPreglossPipeline(CHAPTER_0_OVERLAPPING_CANDIDATES);
      await waitFrames(4);
      return inspectGlosses();
    },
    async resizeAndReflow(widthPx) {
      paginator.style.width = widthPx + 'px';
      paginator.setAttribute('max-inline-size', Math.max(300, widthPx - 32) + 'px');
      await waitFrames(6);
      installPreglossPipeline(CHAPTER_0_OVERLAPPING_CANDIDATES);
      await waitFrames(4);
      return inspectGlosses();
    },
    async cleanupAndGetBodyText() {
      cleanupPassiveVocabAnnotations(currentDoc());
      await waitFrames(2);
      return {
        rubiesLeft: currentDoc().querySelectorAll('ruby[data-passive-vocab-root]').length,
        text: currentDoc().body.textContent || '',
      };
    },
  };

  window.__READY__ = true;
</script>
</body>
</html>`;
}

type GlossInspect = {
  sectionIndex: number;
  page: number;
  pages: number;
  totalRubies: number;
  emptyCount: number;
  nestedCount: number;
  notAboveWord: string[];
  overlaps: [string, string][];
  words: string[];
  glosses: string[];
  onPageWords: string[];
  textLength: number;
  mirrorRubies: number | null;
  mirrorEmpty: number | null;
};

function assertCleanGlosses(state: GlossInspect, expectedWords: string[], label: string) {
  assert.equal(state.emptyCount, 0, `${label}: must have zero empty <ruby> wrappers (inline-line bug)`);
  assert.equal(state.nestedCount, 0, `${label}: must have zero nested <ruby> wrappers`);
  assert.deepEqual(state.notAboveWord, [], `${label}: every gloss must sit strictly above its word`);
  assert.deepEqual(state.overlaps, [], `${label}: glosses on the same line must not overlap`);
  assert.equal(state.totalRubies, expectedWords.length, `${label}: total gloss count must equal target word count`);
  assert.deepEqual(state.words, expectedWords, `${label}: wrapped words must match expected non-overlapping targets`);
  if (state.mirrorEmpty !== null) {
    assert.equal(state.mirrorEmpty, 0, `${label}: mirror document must have zero empty <ruby> wrappers`);
  }
}

test("headless Chromium: overlapping glosses never duplicate/nest/squeeze inline, and survive font reflow, page turns, chapter switches, and resize", async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip("Chromium/Chrome binary not available in this environment");
    return;
  }

  const glossBundleJs = await bundleGlossModules();
  const harnessHtml = buildGlossHarnessHtml();
  let server: Server | null = null;
  let chrome: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  const userDataDir = await mkdtemp(path.join(tmpdir(), "lantern-gloss-dedup-"));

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
        const contentType = ext === ".js" ? "application/javascript; charset=utf-8" : "text/plain";
        res.writeHead(200, { "Content-Type": contentType });
        res.end(readFileSync(filePath));
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    chrome = spawn(chromeBin, buildHeadlessChromeArgs(userDataDir), {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const browserWsUrl = await waitForBrowserWsUrl(chrome, userDataDir, CHROME_STARTUP_TIMEOUT_MS);
    const httpBase = browserWsUrl.replace(/^ws:\/\//, "http://").replace(/\/devtools\/.*$/, "");
    const targets = await (await fetch(`${httpBase}/json/list`)).json() as Array<{
      type: string;
      webSocketDebuggerUrl?: string;
    }>;
    const pageTarget = targets.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl);

    cdp = await CdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 393,
      height: 852,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.send("Page.navigate", { url: `${baseUrl}/harness.html` });

    await cdp.eval(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 15000;
      const poll = () => {
        if (window.__READY__) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('harness timeout'));
        setTimeout(poll, 50);
      };
      poll();
    })`);

    const originalText = await cdp.eval<string>(`window.__GLOSS_TEST__.getRawBodyText()`);

    // 1. Direct DOM-level defense: overlapping ranges ("rigorously" + "rigorously rejects"
    //    + "He rigorously" + "He rigorously rejects" + duplicate CFI + "collective guilt" + "guilt")
    //    produce exactly 1 <ruby> per target word, 0 empty rubies, 0 nested rubies.
    const direct = await cdp.eval<GlossInspect>(`window.__GLOSS_TEST__.runDirectOverlapTest()`);
    assertCleanGlosses(direct, ["rigorously", "collective guilt", "altruism", "steadfastness"], "direct overlap");
    assert.equal(direct.words.filter((w) => w === "rigorously").length, 1);

    // 2. Incremental update path (`updatePassiveVocabAnnotations`) also rejects overlapping ranges.
    const incremental = await cdp.eval<{ updated: boolean; state: GlossInspect }>(
      `window.__GLOSS_TEST__.runIncrementalOverlapTest()`,
    );
    assert.equal(incremental.updated, true);
    assertCleanGlosses(incremental.state, ["rigorously", "altruism"], "incremental overlap");

    // 3. Full pregloss pipeline (placePregloss + capPreglossPerScreen + installPassiveVocabAnnotations).
    const ch0Expected = [
      "rigorously",
      "collective guilt",
      "altruism",
      "transcending",
      "steadfastness",
      "capricious",
      "resilience",
      "equanimity",
    ];
    const initial = await cdp.eval<GlossInspect>(`window.__GLOSS_TEST__.runFullPreglossChapter0()`);
    assertCleanGlosses(initial, ch0Expected, "initial chapter 0");
    assert.deepEqual(
      initial.onPageWords,
      ["rigorously", "collective guilt", "altruism", "transcending", "steadfastness"],
      "page 1 must show exactly the 5 target words on screen",
    );

    // 4. Font size reflow (Aa: 18px -> 25px -> 14px -> 18px): count stays exact,
    //    no overlap, no empty/nested rubies, every gloss stays above its word.
    const largeFont = await cdp.eval<GlossInspect>(`window.__GLOSS_TEST__.setFontSizeAndReflow(25)`);
    assertCleanGlosses(largeFont, ch0Expected, "reflow fontSize=25px");

    const smallFont = await cdp.eval<GlossInspect>(`window.__GLOSS_TEST__.setFontSizeAndReflow(14)`);
    assertCleanGlosses(smallFont, ch0Expected, "reflow fontSize=14px");

    const normalFont = await cdp.eval<GlossInspect>(`window.__GLOSS_TEST__.setFontSizeAndReflow(18)`);
    assertCleanGlosses(normalFont, ch0Expected, "reflow fontSize=18px");

    // 5. Page turn forward & backward: glosses stay intact, non-duplicated, and well-positioned.
    const page2 = await cdp.eval<GlossInspect>(`window.__GLOSS_TEST__.turnNext()`);
    assert.equal(page2.page, 2);
    assertCleanGlosses(page2, ch0Expected, "after turnNext to page 2");

    const backToPage1 = await cdp.eval<GlossInspect>(`window.__GLOSS_TEST__.turnPrev()`);
    assert.equal(backToPage1.page, 1);
    assertCleanGlosses(backToPage1, ch0Expected, "after turnPrev back to page 1");
    assert.deepEqual(backToPage1.onPageWords, ["rigorously", "collective guilt", "altruism", "transcending", "steadfastness"]);

    // 6. Chapter switch -> Chapter 1 -> back to Chapter 0 (with double install simulating cache + fill):
    //    exact count, no accumulation, no overlap, strictly above words.
    const ch1 = await cdp.eval<GlossInspect>(`window.__GLOSS_TEST__.switchToChapter1AndInstall()`);
    assert.equal(ch1.sectionIndex, 1);
    assertCleanGlosses(ch1, ["intrepid", "archipelago", "meticulous", "luminous"], "chapter 1");

    const returnedCh0 = await cdp.eval<GlossInspect>(`window.__GLOSS_TEST__.switchBackToChapter0AndReinstallTwice()`);
    assert.equal(returnedCh0.sectionIndex, 0);
    assertCleanGlosses(returnedCh0, ch0Expected, "returned to chapter 0 after double install");

    // 7. Viewport width resize (393px -> 640px -> 393px): exact count, no overlap, above words.
    const wider = await cdp.eval<GlossInspect>(`window.__GLOSS_TEST__.resizeAndReflow(640)`);
    assertCleanGlosses(wider, ch0Expected, "resize 640px");

    const narrowAgain = await cdp.eval<GlossInspect>(`window.__GLOSS_TEST__.resizeAndReflow(393)`);
    assertCleanGlosses(narrowAgain, ch0Expected, "resize back to 393px");

    // 8. Cleanup restores the exact original chapter text with zero leftover rubies.
    const cleaned = await cdp.eval<{ rubiesLeft: number; text: string }>(
      `window.__GLOSS_TEST__.cleanupAndGetBodyText()`,
    );
    assert.equal(cleaned.rubiesLeft, 0);
    assert.equal(cleaned.text, originalText);
  } finally {
    await stopHeadlessChrome({ cdp, chrome, server, userDataDir });
  }
});
