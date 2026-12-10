import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { isRedundantHeading } from "../src/components/learning-card/heading.ts";
import { cardVocabFields, projection } from "../src/components/learning-card/projection.ts";
import { LearningCardStreamParser } from "../src/components/learning-card/streaming.ts";
import type { LearningCardResult, LearningModuleId } from "../src/components/learning-card/types.ts";
import { isShortGloss } from "../src/components/vocab/gloss.ts";

const { isFootnoteReference, extractFootnote } = await import("../public/foliate-js/footnotes.js") as {
  isFootnoteReference: (a: unknown, href?: string) => { yes: boolean; maybe: () => boolean };
  extractFootnote: (doc: unknown, anchor: (doc: unknown) => unknown) => unknown;
};

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// Minimal DOM + Range simulator for DOM-free footnotes.js unit testing
// ---------------------------------------------------------------------------

class FakeNode {
  nodeType: number;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  rawText: string;

  constructor(nodeType: number, text = "") {
    this.nodeType = nodeType;
    this.rawText = text;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.rawText;
    if (this.childNodes.length === 0) return this.rawText;
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this.rawText = value;
    this.childNodes = [];
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}

class FakeElement extends FakeNode {
  localName: string;
  tagName: string;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  nsAttrs = new Map<string, string>();
  ownerDocument: FakeDocument | null = null;

  constructor(tag: string, ownerDocument: FakeDocument | null = null) {
    super(1, "");
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }

  set id(v: string) {
    this.attrs.set("id", v);
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }

  set className(v: string) {
    this.attrs.set("class", v);
  }

  get href(): string {
    return this.attrs.get("href") ?? "";
  }

  set href(v: string) {
    this.attrs.set("href", v);
  }

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((node): node is FakeElement => node instanceof FakeElement);
  }

  get nextElementSibling(): FakeElement | null {
    let cur = this.nextSibling;
    while (cur) {
      if (cur instanceof FakeElement) return cur;
      cur = cur.nextSibling;
    }
    return null;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  getAttributeNS(ns: string, name: string): string | null {
    return this.nsAttrs.get(`${ns}::${name}`) ?? null;
  }

  setAttributeNS(ns: string, name: string, value: string): void {
    this.nsAttrs.set(`${ns}::${name}`, String(value));
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) => {
      const s = part.trim();
      if (s === "*") return true;
      const bareAttr = /^\[([a-z0-9_-]+)\]$/i.exec(s);
      if (bareAttr) return this.attrs.has(bareAttr[1]);
      const tagAttr = /^([a-z0-9_-]+)\[([a-z0-9_-]+)\]$/i.exec(s);
      if (tagAttr) {
        return this.localName === tagAttr[1].toLowerCase() && this.attrs.has(tagAttr[2]);
      }
      return this.localName === s.toLowerCase();
    });
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class FakeRange {
  startContainer: FakeNode | null = null;
  startOffset = 0;
  endContainer: FakeNode | null = null;
  endOffset = 0;

  setStartBefore(node: FakeNode): void {
    assert.ok(node.parentNode, "start node must have a parent");
    this.startContainer = node.parentNode;
    this.startOffset = node.parentNode.childNodes.indexOf(node);
  }

  setEndAfter(node: FakeNode): void {
    assert.ok(node.parentNode, "end node must have a parent");
    this.endContainer = node.parentNode;
    this.endOffset = node.parentNode.childNodes.indexOf(node) + 1;
  }

  extractContents(): FakeNode {
    assert.ok(this.startContainer && this.startContainer === this.endContainer);
    const frag = new FakeNode(11);
    const slice = this.startContainer.childNodes.slice(this.startOffset, this.endOffset);
    for (const node of slice) frag.appendChild(node);
    return frag;
  }
}

class FakeDocument {
  body: FakeElement;
  defaultView = {
    getComputedStyle(el: FakeElement) {
      return { verticalAlign: el.style.verticalAlign ?? "baseline" };
    },
  };

  constructor() {
    this.body = new FakeElement("body", this);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeNode {
    return new FakeNode(3, text);
  }

  createRange(): FakeRange {
    return new FakeRange();
  }
}

const EPUB_NS = "http://www.idpf.org/2007/ops";

function makeLink(doc: FakeDocument, href: string, text: string): FakeElement {
  const a = doc.createElement("a");
  a.setAttribute("href", href);
  a.appendChild(doc.createTextNode(text));
  return a;
}

// ---------------------------------------------------------------------------
// I5-2: Non-superscript footnote marker heuristics
// ---------------------------------------------------------------------------

test("[I5-2] detects non-superscript Chinese and legacy Calibre footnote markers", () => {
  const positiveCases: Array<[string, string]> = [
    ["#fn1", "[1]"],
    ["notes.xhtml#note_12", "〔12〕"],
    ["../Text/endnotes.xhtml#endnote-3", "(3)"],
    ["#footnote4", "（4）"],
    ["#annot5", "【5】"],
    ["#n1", "①"],
    ["#1", "⑳"],
    ["#c1_n2", "㉑"],
    ["#ref2", "*"],
    ["#_ftn1", "**"],
    ["#_edn2", "†"],
    ["#calibre_link-15", "‡"],
    ["#filepos98123", "※"],
    ["#zhu1", "注1"],
    ["#fn2", "注 2"],
    ["#note3", "註3"],
    ["#12", "[注12]"],
    ["#fn_1", "1"],
  ];

  for (const [href, text] of positiveCases) {
    const doc = new FakeDocument();
    const wrapper = doc.createElement("div");
    wrapper.className = "chapter-content";
    const p = doc.createElement("p");
    const a = makeLink(doc, href, text);
    p.appendChild(a);
    wrapper.appendChild(p);
    doc.body.appendChild(wrapper);

    const ref = isFootnoteReference(a);
    assert.equal(ref.yes, false, `expected heuristic (not epub:type) for ${text} -> ${href}`);
    assert.equal(ref.maybe(), true, `expected maybe() === true for ${text} -> ${href}`);
  }
});

test("[I5-2] rejects TOC/nav links, non-anchor hrefs, chapter anchors, prose links, and backlinks", () => {
  // 1. Inside <nav>, .toc, epub:type="toc", role="doc-toc", and #calibre_toc_1
  const tocBuilders: Array<(doc: FakeDocument) => FakeElement> = [
    (doc) => doc.createElement("nav"),
    (doc) => {
      const div = doc.createElement("div");
      div.className = "toc";
      return div;
    },
    (doc) => {
      const section = doc.createElement("section");
      section.setAttributeNS(EPUB_NS, "type", "toc");
      return section;
    },
    (doc) => {
      const div = doc.createElement("div");
      div.setAttribute("role", "doc-toc");
      return div;
    },
    (doc) => {
      const div = doc.createElement("div");
      div.id = "calibre_toc_1";
      return div;
    },
  ];

  for (const buildContainer of tocBuilders) {
    const doc = new FakeDocument();
    const container = buildContainer(doc);
    const a = makeLink(doc, "ch1.xhtml#fn1", "[1]");
    container.appendChild(a);
    doc.body.appendChild(container);
    assert.equal(isFootnoteReference(a).maybe(), false, "TOC/nav links must not trigger footnote popover");
  }

  // 2. Non-footnote hrefs and prose links in normal chapters
  const negativeCases: Array<[string, string]> = [
    ["chapter01.xhtml", "[1]"],
    ["#", "[1]"],
    ["https://example.com/#fn1", "[1]"],
    ["mailto:reader@example.com#fn1", "*"],
    ["#ch1", "[1]"],
    ["#chapter-1", "[1]"],
    ["#sec2", "(2)"],
    ["#fig1", "[1]"],
    ["#toc1", "①"],
    ["#1", "1"],
    ["#fn1", "See Chapter 3"],
  ];

  for (const [href, text] of negativeCases) {
    const doc = new FakeDocument();
    const p = doc.createElement("p");
    const a = makeLink(doc, href, text);
    p.appendChild(a);
    doc.body.appendChild(p);
    assert.equal(isFootnoteReference(a).maybe(), false, `expected maybe() === false for ${text} -> ${href}`);
  }

  // 3. Explicit backlinks remain excluded
  const backDoc = new FakeDocument();
  const backlink = makeLink(backDoc, "#fn1", "[1]");
  backlink.setAttributeNS(EPUB_NS, "type", "backlink");
  backDoc.body.appendChild(backlink);
  assert.equal(isFootnoteReference(backlink).maybe(), false);
});

test("[I5-2] preserves EPUB 3 noteref and superscript detection", () => {
  const doc = new FakeDocument();
  const noteref = makeLink(doc, "#fn1", "note");
  noteref.setAttributeNS(EPUB_NS, "type", "noteref");
  doc.body.appendChild(noteref);
  assert.equal(isFootnoteReference(noteref).yes, true);

  const sup = doc.createElement("sup");
  const supLink = makeLink(doc, "#anything", "1");
  sup.appendChild(supLink);
  doc.body.appendChild(sup);
  assert.equal(isFootnoteReference(supLink).maybe(), true);
});

// ---------------------------------------------------------------------------
// I5-2: Resilient footnote extraction for loose-body & shared containers
// ---------------------------------------------------------------------------

test("[I5-2] extractFootnote slices loose body text and inline nodes up to <br> or next anchor", () => {
  const doc = new FakeDocument();
  const fn1 = doc.createElement("a");
  fn1.id = "fn1";
  fn1.appendChild(doc.createTextNode("[1]"));
  const em = doc.createElement("em");
  em.appendChild(doc.createTextNode("明代刊本"));
  const back = makeLink(doc, "#ref1", "↩");
  const br = doc.createElement("br");
  const fn2 = doc.createElement("a");
  fn2.id = "fn2";
  fn2.appendChild(doc.createTextNode("[2]"));

  doc.body.appendChild(fn1);
  doc.body.appendChild(doc.createTextNode(" 第一条散装脚注，见"));
  doc.body.appendChild(em);
  doc.body.appendChild(doc.createTextNode("。"));
  doc.body.appendChild(back);
  doc.body.appendChild(br);
  doc.body.appendChild(fn2);
  doc.body.appendChild(doc.createTextNode(" 第二条散装脚注。"));

  const extracted = extractFootnote(doc, () => fn1) as FakeRange;
  assert.ok(extracted instanceof FakeRange, "loose body footnote should return a Range");
  const frag = extracted.extractContents();
  assert.equal(frag.textContent, "[1] 第一条散装脚注，见明代刊本。↩");
  assert.equal(doc.body.textContent.includes("第二条散装脚注"), true);
});

test("[I5-2] extractFootnote stops at adjacent footnote anchor even without <br> and handles span-wrapped anchors", () => {
  const doc = new FakeDocument();
  const span = doc.createElement("span");
  const fn1 = doc.createElement("a");
  fn1.id = "fn1";
  fn1.appendChild(doc.createTextNode("①"));
  span.appendChild(fn1);

  const fn2 = doc.createElement("a");
  fn2.id = "fn2";
  fn2.appendChild(doc.createTextNode("②"));

  doc.body.appendChild(span);
  doc.body.appendChild(doc.createTextNode(" 无换行分隔的第一条。"));
  doc.body.appendChild(fn2);
  doc.body.appendChild(doc.createTextNode(" 第二条。"));

  const extracted = extractFootnote(doc, () => fn1) as FakeRange;
  assert.ok(extracted instanceof FakeRange);
  assert.equal(extracted.extractContents().textContent, "① 无换行分隔的第一条。");
});

test("[I5-2] extractFootnote handles empty anchor before block, single div.footnote, and shared multi-note div", () => {
  // 1. Empty <a id="fn1"> directly under body before <p>
  const bodyDoc = new FakeDocument();
  const emptyAnchor = bodyDoc.createElement("a");
  emptyAnchor.id = "fn1";
  const para = bodyDoc.createElement("p");
  para.appendChild(bodyDoc.createTextNode("跟在空锚点后的脚注段落。"));
  bodyDoc.body.appendChild(emptyAnchor);
  bodyDoc.body.appendChild(bodyDoc.createTextNode("\n"));
  bodyDoc.body.appendChild(para);
  assert.equal(extractFootnote(bodyDoc, () => emptyAnchor), para);

  // 2. Single <div class="footnote"> containing an inline citation link with an id stays intact
  const singleDivDoc = new FakeDocument();
  const singleDiv = singleDivDoc.createElement("div");
  singleDiv.className = "footnote";
  const singleAnchor = singleDivDoc.createElement("a");
  singleAnchor.id = "fn1";
  singleAnchor.appendChild(singleDivDoc.createTextNode("[1]"));
  const inlineCitation = makeLink(singleDivDoc, "#bib1", "Smith 1999");
  inlineCitation.id = "cite1";
  singleDiv.appendChild(singleAnchor);
  singleDiv.appendChild(singleDivDoc.createTextNode(" See "));
  singleDiv.appendChild(inlineCitation);
  singleDiv.appendChild(singleDivDoc.createTextNode(" for details."));
  singleDivDoc.body.appendChild(singleDiv);
  assert.equal(extractFootnote(singleDivDoc, () => singleAnchor), singleDiv);

  // 3. Shared <div class="footnotes"> with multiple sibling notes slices only the targeted note
  const buildSharedDoc = () => {
    const sharedDoc = new FakeDocument();
    const sharedDiv = sharedDoc.createElement("div");
    sharedDiv.className = "footnotes";
    const a1 = sharedDoc.createElement("a");
    a1.id = "fn1";
    a1.appendChild(sharedDoc.createTextNode("[1]"));
    const a2 = sharedDoc.createElement("a");
    a2.id = "fn2";
    a2.appendChild(sharedDoc.createTextNode("[2]"));
    sharedDiv.appendChild(a1);
    sharedDiv.appendChild(sharedDoc.createTextNode(" 第一条共享容器脚注。"));
    sharedDiv.appendChild(sharedDoc.createElement("br"));
    sharedDiv.appendChild(a2);
    sharedDiv.appendChild(sharedDoc.createTextNode(" 第二条共享容器脚注。"));
    sharedDoc.body.appendChild(sharedDiv);
    return { sharedDoc, a1, a2 };
  };

  const firstRun = buildSharedDoc();
  const note1 = extractFootnote(firstRun.sharedDoc, () => firstRun.a1) as FakeRange;
  assert.ok(note1 instanceof FakeRange);
  assert.equal(note1.extractContents().textContent, "[1] 第一条共享容器脚注。");

  const secondRun = buildSharedDoc();
  const note2 = extractFootnote(secondRun.sharedDoc, () => secondRun.a2) as FakeRange;
  assert.ok(note2 instanceof FakeRange);
  assert.equal(note2.extractContents().textContent, "[2] 第二条共享容器脚注。");

  // 4. Completely empty anchor with no content still throws cleanly so caller falls back to jump
  const emptyDoc = new FakeDocument();
  const orphan = emptyDoc.createElement("a");
  orphan.id = "fn99";
  emptyDoc.body.appendChild(orphan);
  assert.throws(() => extractFootnote(emptyDoc, () => orphan), /Failed to extract footnote/);
});

// ---------------------------------------------------------------------------
// I5-1: Single-word phrasal verb / separable phrase learning card compatibility
// ---------------------------------------------------------------------------

test("[I5-1] phrase-upgraded word card streams, preserves heading, and projects a concise gloss", () => {
  const allowed = new Set<LearningModuleId>([
    "context_meaning",
    "word_info",
    "target_translation",
    "collocations",
  ]);
  const raw = JSON.stringify({
    version: 1,
    kind: "word",
    modules: {
      context_meaning: {
        heading: "`take ... into account`",
        summary: "把……考虑在内",
        details: [
          "在句中与 `into account` 构成离合固定搭配 `take ... into account`，表示把隐含风险纳入考量。",
        ],
      },
      word_info: {
        heading: "take",
        meta: ["/teɪk/", "verb", "take"],
        details: ["本句中构成离合固定搭配 `take ... into account`。"],
      },
      target_translation: { summary: "把……考虑在内" },
      collocations: {
        items: [
          { title: "`take ... into account`", text: "把……考虑在内（本句用法）" },
          { title: "`take ... for granted`", text: "把……视为理所当然" },
        ],
      },
    },
  });

  // Stream in small chunks to verify LearningCardStreamParser compatibility
  const parser = new LearningCardStreamParser(allowed);
  const streamed: LearningCardResult["modules"] = {};
  for (let i = 0; i < raw.length; i += 19) {
    Object.assign(streamed, parser.push(raw.slice(i, i + 19)));
  }

  assert.equal(streamed.context_meaning?.heading, "`take ... into account`");
  assert.equal(streamed.context_meaning?.summary, "把……考虑在内");
  assert.equal(streamed.collocations?.items?.[0]?.title, "`take ... into account`");

  // Heading carrying the detected expression is never stripped as redundant
  assert.equal(isRedundantHeading(streamed.context_meaning?.heading, "当前语境含义"), false);
  assert.equal(isRedundantHeading(streamed.context_meaning?.heading, "Context meaning"), false);

  // Projection keeps the ruby gloss short (from summary, not heading) while
  // preserving the expression heading inside contextExplanation.
  const card: LearningCardResult = {
    version: 1,
    kind: "word",
    sourceText: "take",
    modules: streamed,
  };
  const vocabFields = cardVocabFields(card);
  assert.equal(vocabFields.gloss, "把……考虑在内");
  assert.equal(isShortGloss(vocabFields.gloss), true);
  assert.match(vocabFields.contextExplanation ?? "", /^`take \.\.\. into account`\n把……考虑在内/);

  const projected = projection(card);
  assert.equal(projected.definition, "把……考虑在内");
});

test("[I5-1] learning_card.rs prompt guides single-word lookups to surface phrasal verbs and separable idioms", () => {
  const rustSource = readFileSync(
    path.join(REPO_ROOT, "src-tauri/src/commands/ai/learning_card.rs"),
    "utf8",
  );
  assert.match(rustSource, /phrasal verb, separable phrasal verb, idiom, or fixed collocation/);
  assert.match(rustSource, /`put up with`/);
  assert.match(rustSource, /`take \.\.\. into account`/);
  assert.match(rustSource, /put that complete expression in `heading`/);
  assert.match(rustSource, /lead with that exact expression as the first item/);
});
