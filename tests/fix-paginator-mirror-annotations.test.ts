import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE,
  PASSIVE_VOCAB_ROOT_ATTRIBUTE,
  PASSIVE_VOCAB_STYLE_ATTRIBUTE,
  passiveVocabRubyCss,
  uniformGlossLineHeight,
} from "../src/components/passive-vocab.ts";
import {
  SENTENCE_GLOSS_ATTRIBUTE,
  SENTENCE_GLOSS_TEXT_ATTRIBUTE,
  sentenceGlossCss,
} from "../src/components/sentence-gloss.ts";

// DOM-free harness matching tests/feat-realistic-page-curl.test.ts.
Object.assign(globalThis, {
  NodeFilter: {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    SHOW_CDATA_SECTION: 8,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  },
  HTMLElement: class {},
  customElements: { define() {} },
});

const {
  serializeStyleSheetRules,
  serializeStyleElementCss,
  syncElementAttributes,
  computeMirrorStyleFingerprint,
} = await import("../public/foliate-js/paginator.js") as {
  serializeStyleSheetRules: (sheet: unknown) => string | null;
  serializeStyleElementCss: (styleEl: unknown) => string;
  syncElementAttributes: (sourceEl: unknown, targetEl: unknown) => void;
  computeMirrorStyleFingerprint: (liveDoc: unknown, pageCount?: number, expandedSize?: number) => string;
};

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// 1. Unit tests for mirror serialization, attribute sync, and CSSOM fingerprint
// ---------------------------------------------------------------------------

test("serializeStyleElementCss captures CSSOM insertRule rules even when textContent is empty", () => {
  const cssomOnly = {
    textContent: "",
    sheet: {
      cssRules: [
        { cssText: "[data-sentence-gloss]::before { content: attr(data-sentence-gloss-text); display: block; }" },
        { cssText: "ruby[data-passive-vocab-root] { display: inline-block; }" },
      ],
    },
  };
  assert.equal(
    serializeStyleElementCss(cssomOnly),
    "[data-sentence-gloss]::before { content: attr(data-sentence-gloss-text); display: block; }\n"
      + "ruby[data-passive-vocab-root] { display: inline-block; }",
  );

  // Mixed textContent + appended CSSOM rule prefers the authoritative sheet.cssRules.
  const mixed = {
    textContent: "p { color: black; }",
    sheet: {
      cssRules: [
        { cssText: "p { color: black; }" },
        { cssText: "p { margin-bottom: 18px; }" },
      ],
    },
  };
  assert.equal(serializeStyleElementCss(mixed), "p { color: black; }\np { margin-bottom: 18px; }");

  // Falls back cleanly to raw textContent when sheet is inaccessible or absent.
  const noSheet = { textContent: "body { font-size: 18px; }", sheet: null };
  assert.equal(serializeStyleElementCss(noSheet), "body { font-size: 18px; }");

  const throwingSheet = {
    textContent: "body { line-height: 1.7; }",
    sheet: {
      get cssRules() {
        throw new Error("SecurityError");
      },
    },
  };
  assert.equal(serializeStyleSheetRules(throwingSheet.sheet), null);
  assert.equal(serializeStyleElementCss(throwingSheet), "body { line-height: 1.7; }");
});

test("syncElementAttributes mirrors regular & namespaced attributes and removes stale ones", () => {
  const makeEl = (initial: Array<{ name: string; value: string; namespaceURI?: string | null; localName?: string }>) => {
    const list = initial.map((a) => ({ ...a }));
    return {
      get attributes() {
        return list;
      },
      getAttribute(name: string) {
        return list.find((a) => !a.namespaceURI && a.name === name)?.value ?? null;
      },
      setAttribute(name: string, value: string) {
        const hit = list.find((a) => !a.namespaceURI && a.name === name);
        if (hit) hit.value = value;
        else list.push({ name, value, namespaceURI: null, localName: name });
      },
      removeAttribute(name: string) {
        const idx = list.findIndex((a) => !a.namespaceURI && a.name === name);
        if (idx >= 0) list.splice(idx, 1);
      },
      getAttributeNS(ns: string, localName: string) {
        return list.find((a) => a.namespaceURI === ns && a.localName === localName)?.value ?? null;
      },
      setAttributeNS(ns: string, name: string, value: string) {
        const localName = name.includes(":") ? name.split(":")[1] : name;
        const hit = list.find((a) => a.namespaceURI === ns && a.localName === localName);
        if (hit) hit.value = value;
        else list.push({ name, value, namespaceURI: ns, localName });
      },
      removeAttributeNS(ns: string, localName: string) {
        const idx = list.findIndex((a) => a.namespaceURI === ns && a.localName === localName);
        if (idx >= 0) list.splice(idx, 1);
      },
    };
  };

  const src = makeEl([
    { name: "lang", value: "en" },
    { name: "class", value: "theme-paper" },
    { name: "data-lantern-dark-media-active", value: "1" },
    { name: "style", value: "--lantern-indent: 1.5em;" },
    { name: "xml:lang", value: "en", namespaceURI: "http://www.w3.org/XML/1998/namespace", localName: "lang" },
  ]);
  const dst = makeEl([
    { name: "lang", value: "fr" },
    { name: "data-stale", value: "yes" },
  ]);

  syncElementAttributes(src, dst);

  assert.equal(dst.getAttribute("lang"), "en");
  assert.equal(dst.getAttribute("class"), "theme-paper");
  assert.equal(dst.getAttribute("data-lantern-dark-media-active"), "1");
  assert.equal(dst.getAttribute("style"), "--lantern-indent: 1.5em;");
  assert.equal(dst.getAttribute("data-stale"), null);
  assert.equal(dst.getAttributeNS("http://www.w3.org/XML/1998/namespace", "lang"), "en");
});

test("computeMirrorStyleFingerprint detects silent CSSOM insertRule, adoptedStyleSheets, and page count changes", () => {
  const sheet = { cssRules: [{ cssText: "p { margin: 0; }" }], disabled: false };
  const adopted = { cssRules: [{ cssText: ".note { opacity: 0.5; }" }], disabled: false };
  const doc = {
    styleSheets: [sheet],
    adoptedStyleSheets: [adopted],
  };

  const fp1 = computeMirrorStyleFingerprint(doc, 8, 2400);
  assert.equal(fp1, computeMirrorStyleFingerprint(doc, 8, 2400));

  // Silent CSSOM mutation (same rule count, 1 character changed) must flip fingerprint.
  sheet.cssRules[0] = { cssText: "p { margin: 8px; }" };
  const fp2 = computeMirrorStyleFingerprint(doc, 8, 2400);
  assert.notEqual(fp2, fp1);

  // adoptedStyleSheets change must flip fingerprint.
  adopted.cssRules.push({ cssText: ".gloss { display: block; }" });
  const fp3 = computeMirrorStyleFingerprint(doc, 8, 2400);
  assert.notEqual(fp3, fp2);

  // Page count / expanded width change must flip fingerprint.
  const fp4 = computeMirrorStyleFingerprint(doc, 10, 3200);
  assert.notEqual(fp4, fp3);
});

// ---------------------------------------------------------------------------
// 2. Real headless Chromium reproduction: 6+ page EPUB chapter with grey
//    Chinese sentence translations + word pregloss rubies + CSSOM + adopted CSS
// ---------------------------------------------------------------------------

function findChromeBinary(): string {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((value): value is string => Boolean(value));
  const found = candidates.find((candidate) => existsSync(candidate));
  assert.ok(found, `No headless Chrome binary found (tried: ${candidates.join(", ")})`);
  return found;
}

class MinimalCdp {
  #ws: WebSocket;
  #nextId = 1;
  #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id !== "number") return;
      const waiter = this.#pending.get(msg.id);
      if (!waiter) return;
      this.#pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message ?? "CDP error"));
      else waiter.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const waiter of this.#pending.values()) waiter.reject(new Error("CDP closed"));
      this.#pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<MinimalCdp> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error(`CDP connect failed: ${wsUrl}`)), { once: true });
    });
    return new MinimalCdp(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, 20_000);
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
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "evaluate threw";
      throw new Error(detail);
    }
    return res.result?.value as T;
  }

  close() {
    try {
      this.#ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchHeadlessChrome(url: string): Promise<{
  chrome: ChildProcess;
  cdp: MinimalCdp;
  userDataDir: string;
}> {
  const chromeBin = findChromeBinary();
  const userDataDir = await mkdtemp(path.join(tmpdir(), "lantern-mirror-test-"));
  const chrome = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--no-first-run",
      "--no-default-browser-check",
      "--mute-audio",
      "--window-size=440,760",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const browserWsUrl = await new Promise<string>((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Chrome startup timed out:\n${stderr}`)), 15_000);
    chrome.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    chrome.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}):\n${stderr}`));
    });
  });

  const httpBase = browserWsUrl.replace(/^ws:\/\//, "http://").replace(/\/devtools\/.*$/, "");
  const targets = await (await fetch(`${httpBase}/json/list`)).json() as Array<{
    type: string;
    webSocketDebuggerUrl?: string;
  }>;
  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  assert.ok(pageTarget?.webSocketDebuggerUrl, "No page target found in headless Chrome");

  const cdp = await MinimalCdp.connect(pageTarget.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 440,
    height: 760,
    deviceScaleFactor: 2,
    mobile: false,
  });

  const navDone = cdp.send("Page.navigate", { url });
  await navDone;
  // Wait for document readyState === 'complete' and window.__HARNESS_READY__
  for (let i = 0; i < 100; i += 1) {
    const ready = await cdp.evaluate<boolean>("Boolean(window.__HARNESS_READY__)");
    if (ready) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return { chrome, cdp, userDataDir };
}

function buildTestHarnessHtml(): string {
  const sentCss = JSON.stringify(sentenceGlossCss());
  const rubyCss = JSON.stringify(passiveVocabRubyCss());
  const uniformCss = JSON.stringify(`
    html body, html :is(p, span, div, li, td, th, blockquote, h1, h2, h3, h4, h5, h6) {
      line-height: ${uniformGlossLineHeight(1.65)} !important;
    }
    html ruby[${PASSIVE_VOCAB_ROOT_ATTRIBUTE}] {
      margin-top: 0;
    }
  `);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <style>
    html, body { margin: 0; padding: 0; width: 440px; height: 760px; overflow: hidden; background: #F2E9D8; }
    foliate-paginator { display: block; width: 440px; height: 760px; }
  </style>
</head>
<body>
<script type="module">
  // Capture the closed shadow root on <foliate-paginator> inside this test page
  // so assertions can inspect #cover-layer / #cover-track / #coverIframe directly
  // without altering production paginator.js encapsulation.
  const shadowRoots = new WeakMap();
  const origAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(init) {
    const sr = origAttachShadow.call(this, init);
    shadowRoots.set(this, sr);
    return sr;
  };
  window.__getPaginatorShadow = el => shadowRoots.get(el);

  await import('/public/foliate-js/paginator.js');

  const SENTENCE_CSS = ${sentCss};
  const RUBY_CSS = ${rubyCss};
  const UNIFORM_CSS = ${uniformCss};
  const SENTENCE_ATTR = ${JSON.stringify(SENTENCE_GLOSS_ATTRIBUTE)};
  const SENTENCE_TEXT_ATTR = ${JSON.stringify(SENTENCE_GLOSS_TEXT_ATTRIBUTE)};
  const RUBY_ROOT_ATTR = ${JSON.stringify(PASSIVE_VOCAB_ROOT_ATTRIBUTE)};
  const RUBY_STYLE_ATTR = ${JSON.stringify(PASSIVE_VOCAB_STYLE_ATTRIBUTE)};
  const CFI_TRANSPARENT = ${JSON.stringify(PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE)};

  // Build a realistic 36-paragraph English EPUB chapter (spans 7+ pages at 440x760).
  const paragraphs = [];
  for (let i = 1; i <= 36; i++) {
    paragraphs.push(
      '<p id="p-' + i + '" data-para="' + i + '">'
      + 'Paragraph ' + i + ': The melancholy cartographer examined the '
      + '<span class="target-word" data-word-idx="' + i + '">labyrinthine</span>'
      + ' coastline with painstaking discipline while autumn storms rattled the brass instruments across his cedar desk. '
      + 'Every marginal note recorded another elusive current that shifted beneath the lighthouse beacon before dawn.'
      + '</p>'
    );
  }
  const pubCssUrl = URL.createObjectURL(new Blob([
    'body { font-family: Georgia, serif; font-size: 17px; line-height: 1.65; color: #3B3325; background: #F2E9D8; } p { margin: 0 0 0.9em; }'
  ], { type: 'text/css' }));
  const chapterXhtml = '<!doctype html><html lang="en"><head><meta charset="utf-8" />'
    + '<link rel="stylesheet" href="' + pubCssUrl + '" />'
    + '</head><body>' + paragraphs.join('\\n') + '</body></html>';
  const sectionUrl = URL.createObjectURL(new Blob([chapterXhtml], { type: 'text/html' }));

  const paginator = document.createElement('foliate-paginator');
  paginator.setAttribute('animated', '');
  paginator.setAttribute('turn-style', 'curl');
  paginator.setAttribute('gap', '6%');
  paginator.setAttribute('margin', '44px');
  paginator.setAttribute('max-inline-size', '720px');
  paginator.setAttribute('max-column-count', '1');
  document.body.appendChild(paginator);

  paginator.open({
    dir: 'ltr',
    sections: [{ load: async () => sectionUrl, unload: () => {} }],
  });

  await paginator.goTo({ index: 0, anchor: 0 });
  paginator.setStyles([
    '',
    'html, body { background: #F2E9D8 !important; color: #3B3325 !important; font-family: Georgia, serif !important; font-size: 17px !important; line-height: 1.65 !important; } '
      + 'html[data-lantern-test-mode="annotated"] p { letter-spacing: var(--lantern-test-tracking, 0.01em); }',
  ]);

  const waitFrames = (n = 3) => new Promise(resolve => {
    let left = n;
    const tick = () => {
      if (--left <= 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  // Wait for initial #coverIframe to finish loading BEFORE async annotations arrive,
  // reproducing the real-world sequence where sentence glosses & pregloss arrive late!
  const liveDoc = paginator.getContents()[0].doc;
  const fontFaceStyle = liveDoc.createElement('style');
  fontFaceStyle.id = 'lantern-builtin-font-faces';
  fontFaceStyle.textContent = '@font-face { font-family: "LanternTestSerif"; src: local("Georgia"); }';
  liveDoc.head.appendChild(fontFaceStyle);
  await waitFrames(8);

  const initialMirrorDoc = window.__getPaginatorShadow(paginator).getElementById('cover-track').querySelector('iframe')?.contentDocument;
  const initialMirrorLink = initialMirrorDoc?.head?.querySelector('link[rel="stylesheet"]') ?? null;
  const initialMirrorFontStyle = initialMirrorDoc?.getElementById('lantern-builtin-font-faces') ?? null;

  // 1. Stamp html/body attributes & CSS variables (like reader-typography / dark-media-guard).
  liveDoc.documentElement.setAttribute('data-lantern-test-mode', 'annotated');
  liveDoc.documentElement.style.setProperty('--lantern-test-tracking', '0.02em');
  liveDoc.body.setAttribute('data-lantern-body-tag', 'active');

  // 2. Inject Lantern's exact grey Chinese sentence translation style & nodes on EVERY paragraph!
  const sentStyle = liveDoc.createElement('style');
  sentStyle.setAttribute('data-sentence-gloss-style', '');
  sentStyle.textContent = SENTENCE_CSS;
  liveDoc.head.appendChild(sentStyle);

  // 3. Inject Lantern's exact uniform line-height & ruby pregloss styles!
  const uniformStyle = liveDoc.createElement('style');
  uniformStyle.setAttribute(RUBY_STYLE_ATTR, 'uniform');
  uniformStyle.textContent = UNIFORM_CSS;
  liveDoc.head.appendChild(uniformStyle);

  const rubyStyle = liveDoc.createElement('style');
  rubyStyle.setAttribute(RUBY_STYLE_ATTR, '');
  rubyStyle.setAttribute('data-passive-vocab-sheet', 'ruby');
  rubyStyle.textContent = RUBY_CSS;
  liveDoc.head.appendChild(rubyStyle);

  // 4. Inject a CSSOM-only <style> via insertRule() (empty textContent!) AND an adoptedStyleSheet!
  const cssomStyle = liveDoc.createElement('style');
  cssomStyle.id = 'lantern-cssom-test';
  liveDoc.head.appendChild(cssomStyle);
  cssomStyle.sheet.insertRule('p[data-para] { padding-top: 6px; }', 0);

  if (typeof liveDoc.defaultView?.CSSStyleSheet === 'function' && 'adoptedStyleSheets' in liveDoc) {
    const adopted = new liveDoc.defaultView.CSSStyleSheet();
    adopted.replaceSync('p[data-para] { padding-bottom: 4px; }');
    liveDoc.adoptedStyleSheets = [adopted];
  }

  // 5. Insert grey Chinese sentence translation line + word pregloss ruby into EVERY paragraph.
  for (const p of Array.from(liveDoc.querySelectorAll('p[data-para]'))) {
    const idx = p.getAttribute('data-para');
    const glossLine = liveDoc.createElement('span');
    glossLine.setAttribute(SENTENCE_ATTR, JSON.stringify({ key: 'k-' + idx, sentence: 's', translation: '第' + idx + '段译文：忧郁的制图师在秋风暴雨中仔细审视蜿蜒的海岸线。', level: 'C1', reason: 'syntax' }));
    glossLine.setAttribute(SENTENCE_TEXT_ATTR, '第' + idx + '段译文：忧郁的制图师在秋风暴雨中仔细审视蜿蜒的海岸线。');
    glossLine.setAttribute(CFI_TRANSPARENT, '');
    glossLine.setAttribute('lang', 'zh-Hans');
    p.insertBefore(glossLine, p.firstChild);

    const targetWord = p.querySelector('.target-word');
    if (targetWord) {
      const ruby = liveDoc.createElement('ruby');
      ruby.setAttribute(RUBY_ROOT_ATTR, '');
      ruby.setAttribute(CFI_TRANSPARENT, '');
      ruby.className = 'lantern-passive-vocab-ruby';
      ruby.setAttribute('data-passive-vocab-ruby-text', '错综复杂的');
      ruby.setAttribute('data-passive-vocab-kind', 'pregloss');
      ruby.style.setProperty('--lantern-passive-vocab-shift', '2px');
      targetWord.replaceWith(ruby);
      ruby.appendChild(liveDoc.createTextNode('labyrinthine'));
    }
  }

  // Let ResizeObserver -> View#expand() + MutationObserver -> cover sync settle.
  await waitFrames(8);

  const updatedMirrorDoc = window.__getPaginatorShadow(paginator).getElementById('cover-track').querySelector('iframe')?.contentDocument;
  const mirrorNodePreservation = {
    linkPreserved: Boolean(initialMirrorLink) && updatedMirrorDoc?.head?.querySelector('link[rel="stylesheet"]') === initialMirrorLink,
    fontFacePreserved: Boolean(initialMirrorFontStyle) && updatedMirrorDoc?.getElementById('lantern-builtin-font-faces') === initialMirrorFontStyle,
    headStyleOrderMatches: (() => {
      const tagSeq = head => Array.from(head.children)
        .filter(el => el.tagName === 'STYLE' || (el.tagName === 'LINK' && /stylesheet/i.test(el.rel || '')))
        .map(el => el.tagName + (el.id ? '#' + el.id : ''));
      return JSON.stringify(tagSeq(liveDoc.head)) === JSON.stringify(tagSeq(updatedMirrorDoc.head));
    })(),
  };

  // Helpers exposed to the CDP test driver.
  const measurePageElements = (doc, pageNumber, stride, offsetX, offsetY) => {
    const pageLeft = (pageNumber - 1) * stride;
    const pageRight = pageNumber * stride;
    const inPage = rect => rect.width > 0 && rect.height > 0 && rect.left >= pageLeft - 1 && rect.left < pageRight - 1;
    const paras = [];
    for (const p of Array.from(doc.querySelectorAll('p[data-para]'))) {
      const rects = Array.from(p.getClientRects()).filter(inPage);
      if (rects.length === 0) continue;
      paras.push({
        id: p.id,
        text: p.textContent.trim().slice(0, 60),
        top: Number((rects[0].top + offsetY).toFixed(4)),
        left: Number((rects[0].left - pageLeft + offsetX).toFixed(4)),
        paddingTop: doc.defaultView.getComputedStyle(p).paddingTop,
        paddingBottom: doc.defaultView.getComputedStyle(p).paddingBottom,
        letterSpacing: doc.defaultView.getComputedStyle(p).letterSpacing,
      });
    }
    const sentenceGlosses = [];
    for (const el of Array.from(doc.querySelectorAll('[' + SENTENCE_ATTR + ']'))) {
      const r = el.getBoundingClientRect();
      if (!inPage(r)) continue;
      const before = doc.defaultView.getComputedStyle(el, '::before');
      sentenceGlosses.push({
        text: el.getAttribute(SENTENCE_TEXT_ATTR),
        beforeContent: before.content,
        beforeOpacity: before.opacity,
        top: Number((r.top + offsetY).toFixed(4)),
        height: Number(r.height.toFixed(4)),
      });
    }
    const rubies = [];
    for (const el of Array.from(doc.querySelectorAll('ruby[' + RUBY_ROOT_ATTR + ']'))) {
      const r = el.getBoundingClientRect();
      if (!inPage(r)) continue;
      const before = doc.defaultView.getComputedStyle(el, '::before');
      rubies.push({
        word: el.textContent,
        beforeContent: before.content,
        beforeOpacity: before.opacity,
        top: Number((r.top + offsetY).toFixed(4)),
      });
    }
    return {
      paras,
      sentenceGlosses,
      rubies,
      htmlAttr: doc.documentElement.getAttribute('data-lantern-test-mode'),
      bodyAttr: doc.body.getAttribute('data-lantern-body-tag'),
    };
  };

  window.__TEST__ = {
    getMirrorNodePreservation() {
      return mirrorNodePreservation;
    },
    async jumpToPage(pageNum) {
      paginator.snapToAlignedPage();
      let guard = 0;
      while (paginator.page < pageNum && guard++ < 20) {
        await paginator.next();
      }
      while (paginator.page > pageNum && guard++ < 20) {
        await paginator.prev();
      }
      await waitFrames(4);
      return { page: paginator.page, pages: paginator.pages, stride: paginator.size };
    },
    setTurnStyle(style) {
      paginator.setAttribute('turn-style', style);
    },
    async runForwardPeel5Pct(turnStyle) {
      paginator.setAttribute('turn-style', turnStyle);
      await waitFrames(4);
      await window.__TEST__.jumpToPage(5);
      const sr = window.__getPaginatorShadow(paginator);
      const container = sr.getElementById('container');
      const coverLayer = sr.getElementById('cover-layer');
      const coverTrack = sr.getElementById('cover-track');
      const stride = paginator.size;

      const containerRect = container.getBoundingClientRect();
      const liveBefore = measurePageElements(liveDoc, 5, stride, containerRect.left, containerRect.top);

      // Start a 5% forward peel/drag!
      paginator.scrollBy(Math.round(stride * 0.05), 0);
      await waitFrames(3);

      const coverIframe = coverTrack.querySelector('iframe');
      const mirrorDoc = coverIframe?.contentDocument;
      const coverVisibility = coverLayer.style.visibility;
      const coverTrackTransform = coverTrack.style.transform;
      const coverRect = coverLayer.getBoundingClientRect();
      const mirrorAtPeel = mirrorDoc
        ? measurePageElements(mirrorDoc, 5, stride, containerRect.left, coverRect.top)
        : null;

      // Reset drag cleanly back to Page 5
      paginator.snapToAlignedPage();
      await waitFrames(3);

      return {
        turnStyle,
        stride,
        pages: paginator.pages,
        coverVisibility,
        coverTrackTransform,
        expectedTrackTransform: 'translate3d(' + (-5 * stride) + 'px, 0px, 0px)',
        liveBefore,
        mirrorAtPeel,
      };
    },
    async runBackwardTurn5To4(turnStyle) {
      paginator.setAttribute('turn-style', turnStyle);
      await waitFrames(4);
      await window.__TEST__.jumpToPage(5);
      const sr = window.__getPaginatorShadow(paginator);
      const container = sr.getElementById('container');
      const coverLayer = sr.getElementById('cover-layer');
      const coverTrack = sr.getElementById('cover-track');
      const stride = paginator.size;

      // Simulate backward drag to 95% of Page 4 (so Page 4 in #cover-layer is almost settled)
      paginator.scrollBy(-Math.round(stride * 0.95), 0);
      await waitFrames(3);

      const coverIframe = coverTrack.querySelector('iframe');
      const mirrorDoc = coverIframe?.contentDocument;
      const coverVisibilityMid = coverLayer.style.visibility;
      const coverTrackTransformMid = coverTrack.style.transform;
      const containerRect = container.getBoundingClientRect();
      const coverRect = coverLayer.getBoundingClientRect();
      const mirrorPage4Mid = mirrorDoc
        ? measurePageElements(mirrorDoc, 4, stride, containerRect.left, coverRect.top)
        : null;

      // Complete the backward turn onto Page 4 and wait for animation to settle & hide #cover-layer.
      paginator.snap(0, 0);
      await new Promise(r => setTimeout(r, 480));
      await waitFrames(4);

      const settledPage = paginator.page;
      const coverVisibilityAfter = coverLayer.style.visibility;
      const livePage4After = measurePageElements(liveDoc, 4, stride, containerRect.left, containerRect.top);

      return {
        turnStyle,
        stride,
        settledPage,
        coverVisibilityMid,
        coverVisibilityAfter,
        coverTrackTransformMid,
        expectedTrackTransform: 'translate3d(' + (-4 * stride) + 'px, 0px, 0px)',
        mirrorPage4Mid,
        livePage4After,
      };
    },
    async runSameTickCssomInsertRuleSync() {
      paginator.setAttribute('turn-style', 'curl');
      await waitFrames(4);
      await window.__TEST__.jumpToPage(5);
      const sr = window.__getPaginatorShadow(paginator);
      const container = sr.getElementById('container');
      const coverTrack = sr.getElementById('cover-track');
      const stride = paginator.size;

      // Mutate CSSOM via insertRule() WITHOUT touching textContent (MutationObserver does NOT fire!)
      // and immediately start a 5% drag in the SAME synchronous tick!
      const sheetEl = liveDoc.getElementById('lantern-cssom-test');
      sheetEl.sheet.insertRule('p[data-para] { padding-top: 19px !important; }', sheetEl.sheet.cssRules.length);
      paginator.scrollBy(Math.round(stride * 0.05), 0);
      await waitFrames(2);

      const coverIframe = coverTrack.querySelector('iframe');
      const mirrorDoc = coverIframe?.contentDocument;
      const livePad = liveDoc.defaultView.getComputedStyle(liveDoc.querySelector('p[data-para]')).paddingTop;
      const mirrorPad = mirrorDoc.defaultView.getComputedStyle(mirrorDoc.querySelector('p[data-para]')).paddingTop;
      const containerRect = container.getBoundingClientRect();
      const coverLayer = sr.getElementById('cover-layer');
      const coverRect = coverLayer.getBoundingClientRect();
      const live5 = measurePageElements(liveDoc, 5, stride, containerRect.left, containerRect.top);
      const mirror5 = measurePageElements(mirrorDoc, 5, stride, containerRect.left, coverRect.top);

      paginator.snapToAlignedPage();
      await waitFrames(2);
      return { livePad, mirrorPad, live5, mirror5 };
    },
  };

  window.__HARNESS_READY__ = true;
</script>
</body>
</html>`;
}

interface MeasuredPage {
  paras: Array<{
    id: string;
    text: string;
    top: number;
    left: number;
    paddingTop: string;
    paddingBottom: string;
    letterSpacing: string;
  }>;
  sentenceGlosses: Array<{
    text: string;
    beforeContent: string;
    beforeOpacity: string;
    top: number;
    height: number;
  }>;
  rubies: Array<{
    word: string;
    beforeContent: string;
    beforeOpacity: string;
    top: number;
  }>;
  htmlAttr: string | null;
  bodyAttr: string | null;
}

function assertZeroPxMirrorMatch(label: string, live: MeasuredPage, mirror: MeasuredPage) {
  assert.ok(live.paras.length > 0, `${label}: expected visible paragraphs in live iframe`);
  assert.ok(live.sentenceGlosses.length > 0, `${label}: expected visible grey Chinese sentence translations`);
  assert.ok(live.rubies.length > 0, `${label}: expected visible word pregloss rubies`);

  assert.equal(mirror.htmlAttr, live.htmlAttr, `${label}: html data-* attribute mismatch`);
  assert.equal(mirror.bodyAttr, live.bodyAttr, `${label}: body data-* attribute mismatch`);

  // First visible English line text and coordinates must match verbatim with 0.00px drift.
  assert.equal(mirror.paras.length, live.paras.length, `${label}: paragraph count on page mismatch`);
  assert.equal(mirror.paras[0].id, live.paras[0].id, `${label}: first paragraph swapped on peel/settle!`);
  assert.equal(mirror.paras[0].text, live.paras[0].text, `${label}: first English line text changed!`);
  assert.equal(mirror.paras[0].paddingTop, live.paras[0].paddingTop, `${label}: CSSOM insertRule padding-top missing`);
  assert.equal(mirror.paras[0].paddingBottom, live.paras[0].paddingBottom, `${label}: adoptedStyleSheets padding-bottom missing`);
  assert.equal(mirror.paras[0].letterSpacing, live.paras[0].letterSpacing, `${label}: html CSS variable tracking missing`);
  for (let i = 0; i < live.paras.length; i += 1) {
    const dy = Math.abs(mirror.paras[i].top - live.paras[i].top);
    assert.equal(dy, 0, `${label}: paragraph[${i}] (${live.paras[i].id}) top drifted by ${dy}px`);
  }

  // Every visible grey Chinese sentence translation must exist, render ::before text, and match 0.00px.
  assert.equal(
    mirror.sentenceGlosses.length,
    live.sentenceGlosses.length,
    `${label}: grey Chinese sentence translation count mismatch`,
  );
  for (let i = 0; i < live.sentenceGlosses.length; i += 1) {
    const a = live.sentenceGlosses[i];
    const b = mirror.sentenceGlosses[i];
    assert.equal(b.text, a.text, `${label}: sentence gloss[${i}] text mismatch`);
    assert.equal(b.beforeContent, a.beforeContent, `${label}: sentence gloss[${i}] ::before content missing`);
    assert.notEqual(b.beforeContent, "none", `${label}: sentence gloss[${i}] ::before collapsed to none`);
    assert.equal(b.beforeOpacity, a.beforeOpacity, `${label}: sentence gloss[${i}] opacity mismatch`);
    assert.ok(b.height > 0, `${label}: sentence gloss[${i}] collapsed to 0px height`);
    assert.equal(Math.abs(b.top - a.top), 0, `${label}: sentence gloss[${i}] top drifted by ${Math.abs(b.top - a.top)}px`);
  }

  // Every visible word pregloss ruby must exist, render ::before text, and match 0.00px.
  assert.equal(mirror.rubies.length, live.rubies.length, `${label}: ruby pregloss count mismatch`);
  for (let i = 0; i < live.rubies.length; i += 1) {
    const a = live.rubies[i];
    const b = mirror.rubies[i];
    assert.equal(b.word, a.word, `${label}: ruby[${i}] word mismatch`);
    assert.equal(b.beforeContent, a.beforeContent, `${label}: ruby[${i}] ::before content missing`);
    assert.notEqual(b.beforeContent, "none", `${label}: ruby[${i}] ::before collapsed to none`);
    assert.equal(Math.abs(b.top - a.top), 0, `${label}: ruby[${i}] top drifted by ${Math.abs(b.top - a.top)}px`);
  }
}

test("headless Chromium: cover & curl #cover-layer match live iframe 0.00px on 5% forward peel, 5->4 backward settle, and same-tick CSSOM insertRule", async () => {
  const paginatorSource = readFileSync(path.join(REPO_ROOT, "public/foliate-js/paginator.js"), "utf8");
  const harnessHtml = buildTestHarnessHtml();

  const server: Server = createServer((req, res) => {
    if (req.url === "/public/foliate-js/paginator.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(paginatorSource);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(harnessHtml);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/`;

  let chrome: ChildProcess | null = null;
  let cdp: MinimalCdp | null = null;
  let userDataDir = "";

  try {
    ({ chrome, cdp, userDataDir } = await launchHeadlessChrome(url));

    const preservation = await cdp.evaluate<{
      linkPreserved: boolean;
      fontFacePreserved: boolean;
      headStyleOrderMatches: boolean;
    }>("window.__TEST__.getMirrorNodePreservation()");
    assert.equal(preservation.linkPreserved, true, "existing <link rel=stylesheet> must not be detached/reloaded");
    assert.equal(preservation.fontFacePreserved, true, "unchanged @font-face <style> must stay mounted in place");
    assert.equal(preservation.headStyleOrderMatches, true, "<head> stylesheet cascade order must match liveDoc 1:1");

    const jumped = await cdp.evaluate<{ page: number; pages: number; stride: number }>(
      "window.__TEST__.jumpToPage(5)",
    );
    assert.ok(jumped.pages >= 8, `Expected at least 6 content pages (pages >= 8), got ${jumped.pages}`);
    assert.equal(jumped.page, 5);

    // Test A: Forward 5% peel in both curl and cover modes — 0.00px drift, zero swapped lines or missing Chinese glosses.
    for (const style of ["curl", "cover"] as const) {
      const res = await cdp.evaluate<{
        coverVisibility: string;
        coverTrackTransform: string;
        expectedTrackTransform: string;
        liveBefore: MeasuredPage;
        mirrorAtPeel: MeasuredPage | null;
      }>(`window.__TEST__.runForwardPeel5Pct(${JSON.stringify(style)})`);

      assert.equal(res.coverVisibility, "visible", `${style} forward 5%: #cover-layer must be visible`);
      assert.equal(res.coverTrackTransform, res.expectedTrackTransform, `${style} forward 5%: #cover-track transform mismatch`);
      assert.ok(res.mirrorAtPeel, `${style} forward 5%: mirror iframe must be ready`);
      assertZeroPxMirrorMatch(`${style} forward 5% on Page 5`, res.liveBefore, res.mirrorAtPeel);
    }

    // Test B: Backward turn from Page 5 to Page 4 in both curl and cover modes — 0.00px vertical jump on settle!
    for (const style of ["curl", "cover"] as const) {
      const res = await cdp.evaluate<{
        settledPage: number;
        coverVisibilityMid: string;
        coverVisibilityAfter: string;
        coverTrackTransformMid: string;
        expectedTrackTransform: string;
        mirrorPage4Mid: MeasuredPage | null;
        livePage4After: MeasuredPage;
      }>(`window.__TEST__.runBackwardTurn5To4(${JSON.stringify(style)})`);

      assert.equal(res.coverVisibilityMid, "visible", `${style} backward 5->4: #cover-layer must be visible mid-turn`);
      assert.equal(res.coverTrackTransformMid, res.expectedTrackTransform, `${style} backward 5->4: #cover-track must align to Page 4`);
      assert.equal(res.settledPage, 4, `${style} backward 5->4: must settle on Page 4`);
      assert.equal(res.coverVisibilityAfter, "hidden", `${style} backward 5->4: #cover-layer must hide on settle`);
      assert.ok(res.mirrorPage4Mid, `${style} backward 5->4: mirror Page 4 snapshot missing`);
      assertZeroPxMirrorMatch(`${style} backward 5->4 mid vs settled Page 4`, res.livePage4After, res.mirrorPage4Mid);
    }

    // Test C: Silent CSSOM insertRule() with immediate same-tick drag syncs synchronously with 0.00px drift.
    const cssomRes = await cdp.evaluate<{
      livePad: string;
      mirrorPad: string;
      live5: MeasuredPage;
      mirror5: MeasuredPage;
    }>("window.__TEST__.runSameTickCssomInsertRuleSync()");

    assert.equal(cssomRes.livePad, "19px");
    assert.equal(cssomRes.mirrorPad, "19px");
    assertZeroPxMirrorMatch("same-tick CSSOM insertRule on Page 5", cssomRes.live5, cssomRes.mirror5);
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      chrome.kill("SIGKILL");
      await new Promise((r) => setTimeout(r, 150));
    }
    server.close();
    if (userDataDir) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup error
      }
    }
  }
});
