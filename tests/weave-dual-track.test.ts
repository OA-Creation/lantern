import assert from "node:assert/strict";
import test from "node:test";
import {
  WEAVE_CFI_IGNORE_ATTRIBUTE,
  WEAVE_DATA_ATTRIBUTE,
  WEAVE_EN_ATTRIBUTE,
  WEAVE_HIDDEN_ATTRIBUTE,
  clampWeaveGlossShift,
  cleanupWeave,
  indexWeaveText,
  installWeave,
  planWeave,
  weaveCss,
  weaveWrapperAttributes,
  type VisibleWeave,
  type WeavePlacement,
} from "../src/components/weave.ts";

// epubcfi.js reads NodeFilter off the global, the way it does inside the reader.
(globalThis as { NodeFilter?: unknown }).NodeFilter = {
  FILTER_ACCEPT: 1,
  FILTER_REJECT: 2,
  FILTER_SKIP: 3,
};

const {
  fromRange,
  toRange,
  parse,
  skipTransparent,
  TRANSPARENT_ATTRIBUTE,
  IGNORE_ATTRIBUTE,
} = await import("../public/foliate-js/epubcfi.js") as {
  fromRange: (range: unknown, filter?: unknown) => string;
  toRange: (doc: unknown, parts: unknown, filter?: unknown) => {
    startContainer: unknown;
    startOffset: number;
    endContainer: unknown;
    endOffset: number;
  };
  parse: (cfi: string) => unknown;
  skipTransparent: unknown;
  TRANSPARENT_ATTRIBUTE: string;
  IGNORE_ATTRIBUTE: string;
};

const { visibleRects } = await import("../public/foliate-js/overlayer.js") as {
  visibleRects: (range: unknown) => Array<{ left: number; top: number; width: number; height: number }>;
};

function makeItem(quote: string, english: string, extra: Partial<VisibleWeave> = {}): VisibleWeave {
  return {
    quote,
    english,
    lemma: english,
    level: "B1",
    priority: 3,
    guess: 1,
    inVocab: false,
    glossOrdinal: null,
    needsAnchor: false,
    ...extra,
  };
}

class FakeNode {
  parentNode: FakeElement | null = null;
  ownerDocument: FakeDocument | null = null;
  get parentElement() {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  get nextSibling(): FakeElement | FakeText | null {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this as unknown as FakeElement | FakeText);
    return index >= 0 ? (this.parentNode.childNodes[index + 1] ?? null) : null;
  }
  get previousSibling(): FakeElement | FakeText | null {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this as unknown as FakeElement | FakeText);
    return index > 0 ? (this.parentNode.childNodes[index - 1] ?? null) : null;
  }
}

class FakeText extends FakeNode {
  nodeType = 3;
  data: string;
  childNodes: Array<FakeElement | FakeText> = [];
  constructor(data: string) {
    super();
    this.data = data;
  }
  get nodeValue() {
    return this.data;
  }
  get length() {
    return this.data.length;
  }
  get textContent() {
    return this.data;
  }
  splitText(offset: number) {
    const tail = new FakeText(this.data.slice(offset));
    tail.ownerDocument = this.ownerDocument;
    this.data = this.data.slice(0, offset);
    const parent = this.parentNode!;
    parent.childNodes.splice(parent.childNodes.indexOf(this) + 1, 0, tail);
    tail.parentNode = parent;
    return tail;
  }
}

function matchesSingleSelector(element: FakeElement, part: string): boolean {
  const trimmed = part.trim();
  const match = /^([a-z0-9]*)((?:\[[a-z-]+(?:="[^"]*")?\])*)$/.exec(trimmed);
  if (!match) return false;
  const [, tag, attrs] = match;
  if (tag && element.tagName !== tag) return false;
  const attrPattern = /\[([a-z-]+)(?:="([^"]*)")?\]/g;
  for (const attrMatch of attrs.matchAll(attrPattern)) {
    const [, name, value] = attrMatch;
    if (!element.attributes.has(name)) return false;
    if (value !== undefined && element.attributes.get(name) !== value) return false;
  }
  return true;
}

function matchesSelector(element: FakeElement, selector: string): boolean {
  return selector.split(",").some((part) => matchesSingleSelector(element, part));
}

interface FakeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

class FakeElement extends FakeNode {
  nodeType = 1;
  attributes = new Map<string, string>();
  childNodes: Array<FakeElement | FakeText> = [];
  tagName: string;
  mockRects: FakeRect[] = [];
  constructor(tagName: string) {
    super();
    this.tagName = tagName;
  }
  get textContent(): string {
    return this.childNodes.map((child) => (child instanceof FakeText ? child.data : child.textContent)).join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value) {
      const node = new FakeText(value);
      node.ownerDocument = this.ownerDocument;
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  append(...nodes: Array<FakeElement | FakeText | FakeFragment>) {
    for (const node of nodes) {
      if (node instanceof FakeFragment) {
        this.append(...node.childNodes);
        node.childNodes = [];
        continue;
      }
      node.parentNode?.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1);
      node.parentNode = this;
      if (this.ownerDocument) wireDoc(node, this.ownerDocument);
      this.childNodes.push(node);
    }
  }
  insertBefore(node: FakeElement | FakeText, before: FakeElement | FakeText) {
    node.parentNode?.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1);
    node.parentNode = this;
    if (this.ownerDocument) wireDoc(node, this.ownerDocument);
    this.childNodes.splice(this.childNodes.indexOf(before), 0, node);
  }
  replaceWith(fragment: FakeFragment) {
    const parent = this.parentNode!;
    const at = parent.childNodes.indexOf(this);
    const nodes = fragment.childNodes;
    fragment.childNodes = [];
    nodes.forEach((node) => {
      node.parentNode = parent;
      if (parent.ownerDocument) wireDoc(node, parent.ownerDocument);
    });
    parent.childNodes.splice(at, 1, ...nodes);
    this.parentNode = null;
  }
  remove() {
    this.parentNode?.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
    this.parentNode = null;
  }
  normalize() {
    for (let i = 0; i < this.childNodes.length; i += 1) {
      const current = this.childNodes[i];
      if (current instanceof FakeText) {
        while (this.childNodes[i + 1] instanceof FakeText) {
          current.data += (this.childNodes[i + 1] as FakeText).data;
          this.childNodes.splice(i + 1, 1);
        }
      } else {
        current.normalize();
      }
    }
  }
  contains(node: FakeNode | null): boolean {
    let cur: FakeNode | null = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  closest(selector: string): FakeElement | null {
    return matchesSelector(this, selector) ? this : this.parentElement?.closest(selector) ?? null;
  }
  descendants(): Array<FakeElement | FakeText> {
    return this.childNodes.flatMap((node) => (node instanceof FakeElement ? [node, ...node.descendants()] : [node]));
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.descendants().filter(
      (node): node is FakeElement => node instanceof FakeElement && matchesSelector(node, selector),
    );
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  getClientRects(): FakeRect[] {
    return this.mockRects;
  }
}

class FakeFragment {
  childNodes: Array<FakeElement | FakeText> = [];
  append(...nodes: Array<FakeElement | FakeText>) {
    for (const node of nodes) this.childNodes.push(node);
  }
}

function wireDoc(node: FakeElement | FakeText, doc: FakeDocument) {
  node.ownerDocument = doc;
  if (node instanceof FakeElement) {
    node.childNodes.forEach((child) => wireDoc(child, doc));
  }
}

interface FakeDocument {
  head: FakeElement;
  body: FakeElement;
  documentElement: FakeElement;
  createElement: (tag: string) => FakeElement;
  createTextNode: (data: string) => FakeText;
  createDocumentFragment: () => FakeFragment;
  createRange: () => {
    startContainer: FakeNode | null;
    startOffset: number;
    endContainer: FakeNode | null;
    endOffset: number;
    collapsed: boolean;
    setStart: (node: FakeNode, offset: number) => void;
    setEnd: (node: FakeNode, offset: number) => void;
    setStartAfter: (node: FakeNode) => void;
    getClientRects: () => FakeRect[];
  };
  querySelectorAll: (selector: string) => FakeElement[];
  querySelector: (selector: string) => FakeElement | null;
  createTreeWalker: (
    root: FakeElement,
    _show: number,
    filter: { acceptNode(node: FakeText): number },
  ) => { nextNode: () => FakeText | null };
}

function createFakeDocument(paragraphs: string[]) {
  const html = new FakeElement("html");
  const head = new FakeElement("head");
  const body = new FakeElement("body");
  html.append(head, body);
  const doc: FakeDocument = {
    head,
    body,
    documentElement: html,
    createElement: (tag: string) => {
      const el = new FakeElement(tag);
      el.ownerDocument = doc;
      return el;
    },
    createTextNode: (data: string) => {
      const node = new FakeText(data);
      node.ownerDocument = doc;
      return node;
    },
    createDocumentFragment: () => new FakeFragment(),
    createRange: () => {
      const r = {
        startContainer: null as FakeNode | null,
        startOffset: 0,
        endContainer: null as FakeNode | null,
        endOffset: 0,
        collapsed: false,
        setStart(node: FakeNode, offset: number) {
          r.startContainer = node;
          r.startOffset = offset;
        },
        setEnd(node: FakeNode, offset: number) {
          r.endContainer = node;
          r.endOffset = offset;
        },
        setStartAfter(node: FakeNode) {
          const parent = node.parentNode!;
          r.startContainer = parent;
          r.startOffset = parent.childNodes.indexOf(node as FakeElement | FakeText) + 1;
        },
        getClientRects: () => [] as FakeRect[],
      };
      return r;
    },
    querySelectorAll: (selector: string) => html.querySelectorAll(selector),
    querySelector: (selector: string) => html.querySelector(selector),
    createTreeWalker: (root: FakeElement, _show: number, filter: { acceptNode(node: FakeText): number }) => {
      const nodes = root.descendants().filter(
        (node): node is FakeText => node instanceof FakeText && filter.acceptNode(node) === 1,
      );
      let at = -1;
      return { nextNode: () => nodes[++at] ?? null };
    },
  };
  wireDoc(html, doc);
  const texts = paragraphs.map((value) => {
    const p = doc.createElement("p");
    const t = doc.createTextNode(value);
    p.append(t);
    body.append(p);
    return t;
  });
  return { doc: doc as unknown as Document, rawDoc: doc, body, head, texts };
}

const makeRange = (
  startContainer: FakeNode,
  startOffset: number,
  endContainer: FakeNode,
  endOffset: number,
) => ({
  startContainer,
  startOffset,
  endContainer,
  endOffset,
  collapsed: startContainer === endContainer && startOffset === endOffset,
});

const FILLER = "天".repeat(400);

test("dual-track weave leaves CFIs identical to plain text (before, inside, spanning, and after)", () => {
  const sentence = `他犹豫了很久，终于推开了那扇门。${FILLER}`;
  const plainSetup = createFakeDocument([sentence]);
  const plainText = plainSetup.texts[0];

  const wordStart = sentence.indexOf("犹豫");
  const wordEnd = wordStart + 2;
  const tailStart = sentence.indexOf("推开");
  const tailEnd = tailStart + 2;

  const plainBefore = fromRange(makeRange(plainText, 0, plainText, 1), skipTransparent);
  const plainWord = fromRange(makeRange(plainText, wordStart, plainText, wordEnd), skipTransparent);
  const plainSpan = fromRange(makeRange(plainText, 0, plainText, tailEnd), skipTransparent);
  const plainAfter = fromRange(makeRange(plainText, tailStart, plainText, tailEnd), skipTransparent);

  const weaveSetup = createFakeDocument([sentence]);
  installWeave(weaveSetup.doc, [makeItem("犹豫", "hesitate", { needsAnchor: true })]);

  const p = weaveSetup.body.childNodes[0] as FakeElement;
  const headText = p.childNodes[0] as FakeText;
  const outer = p.childNodes[1] as FakeElement;
  const hiddenText = (outer.childNodes[0] as FakeElement).childNodes[0] as FakeText;
  const tailText = p.childNodes[2] as FakeText;

  assert.equal(headText.data, "他");
  assert.equal(hiddenText.data, "犹豫");
  assert.equal(tailText.data.startsWith("了很久"), true);

  const weaveBefore = fromRange(makeRange(headText, 0, headText, 1), skipTransparent);
  const weaveWord = fromRange(makeRange(hiddenText, 0, hiddenText, 2), skipTransparent);
  const weaveSpan = fromRange(
    makeRange(headText, 0, tailText, tailText.data.indexOf("推开") + 2),
    skipTransparent,
  );
  const weaveAfter = fromRange(
    makeRange(tailText, tailText.data.indexOf("推开"), tailText, tailText.data.indexOf("推开") + 2),
    skipTransparent,
  );

  assert.equal(weaveBefore, plainBefore);
  assert.equal(weaveWord, plainWord);
  assert.equal(weaveSpan, plainSpan);
  assert.equal(weaveAfter, plainAfter);

  // Round-trip via toRange lands back on the original Chinese text nodes.
  const resolvedAfter = toRange(weaveSetup.doc, parse(plainAfter), skipTransparent);
  assert.equal(resolvedAfter.startContainer, tailText);
  assert.equal(resolvedAfter.startOffset, tailText.data.indexOf("推开"));
  assert.equal(resolvedAfter.endContainer, tailText);
  assert.equal(resolvedAfter.endOffset, tailText.data.indexOf("推开") + 2);

  // After cleanup, CFIs remain identical.
  cleanupWeave(weaveSetup.doc);
  const restoredText = (weaveSetup.body.childNodes[0] as FakeElement).childNodes[0] as FakeText;
  assert.equal(restoredText.data, sentence);
  assert.equal(fromRange(makeRange(restoredText, tailStart, restoredText, tailEnd), skipTransparent), plainAfter);
});

test("a [data-cfi-ignore] subtree (including nested elements) does not affect CFIs", () => {
  assert.equal(IGNORE_ATTRIBUTE, WEAVE_CFI_IGNORE_ATTRIBUTE);
  const plainSetup = createFakeDocument(["他犹豫了很久"]);
  const plainText = plainSetup.texts[0];
  const plainCfi = fromRange(makeRange(plainText, 3, plainText, 6), skipTransparent);

  const ignoredSetup = createFakeDocument([""]);
  const p = ignoredSetup.body.childNodes[0] as FakeElement;
  p.childNodes = [];
  const before = ignoredSetup.rawDoc.createTextNode("他");
  const outer = ignoredSetup.rawDoc.createElement("span");
  outer.setAttribute(TRANSPARENT_ATTRIBUTE, "");
  const hidden = ignoredSetup.rawDoc.createElement("span");
  hidden.setAttribute(TRANSPARENT_ATTRIBUTE, "");
  hidden.append(ignoredSetup.rawDoc.createTextNode("犹豫"));
  const en = ignoredSetup.rawDoc.createElement("span");
  en.setAttribute(IGNORE_ATTRIBUTE, "");
  const nestedMark = ignoredSetup.rawDoc.createElement("lantern-mark");
  nestedMark.append(ignoredSetup.rawDoc.createTextNode("hesitate"));
  en.append(nestedMark, ignoredSetup.rawDoc.createTextNode(" extra words"));
  outer.append(hidden, en);
  const after = ignoredSetup.rawDoc.createTextNode("了很久");
  p.append(before, outer, after);

  const filteredCfi = fromRange(makeRange(after, 0, after, 3), skipTransparent);
  const unfilteredCfi = fromRange(makeRange(after, 0, after, 3));

  assert.equal(filteredCfi, plainCfi);
  assert.notEqual(unfilteredCfi, plainCfi);
});

test("dual-track DOM structure, CSS rules, indexWeaveText, and cleanupWeave", () => {
  const original = `屋里很安静。他犹豫了很久。${FILLER}`;
  const { doc, body, head } = createFakeDocument([original]);
  installWeave(doc, [
    makeItem("犹豫", "hesitate", { needsAnchor: true }),
    makeItem("屋里很安静。", "It was quiet in the room.", { sentence: true, priority: 5, isNew: false }),
  ], { percent: 30, uniformLineHeight: 1.8 });

  const wrappers = doc.querySelectorAll(`[${WEAVE_DATA_ATTRIBUTE}]`) as unknown as FakeElement[];
  assert.ok(wrappers.length >= 1);
  const wordWrapper = wrappers.find((el) => el.getAttribute("data-weave-text") === "hesitate");
  assert.ok(wordWrapper, "expected word wrapper for hesitate");
  assert.equal(wordWrapper.childNodes.length, 2);

  const hidden = wordWrapper.childNodes[0] as FakeElement;
  const en = wordWrapper.childNodes[1] as FakeElement;
  assert.ok(hidden.hasAttribute(WEAVE_HIDDEN_ATTRIBUTE));
  assert.ok(hidden.hasAttribute(TRANSPARENT_ATTRIBUTE));
  assert.equal((hidden.childNodes[0] as FakeText).data, "犹豫");

  assert.ok(en.hasAttribute(WEAVE_EN_ATTRIBUTE));
  assert.ok(en.hasAttribute(WEAVE_CFI_IGNORE_ATTRIBUTE));
  assert.equal(en.getAttribute("lang"), "en");
  assert.equal(en.childNodes.length, 1);
  assert.ok(en.childNodes[0] instanceof FakeText);
  assert.equal((en.childNodes[0] as FakeText).data, "hesitate");

  // indexWeaveText ignores [data-weave-en] and indexes only original Chinese.
  assert.equal(indexWeaveText(doc).text, original);

  // CSS rules: no ::before English drawing, real margins for pad, wrapping for sentences, punctuation spacing, gloss shift.
  const css = weaveCss();
  assert.doesNotMatch(css, /data-weave\]::before/);
  assert.doesNotMatch(css, /\\2009/);
  assert.match(css, /data-weave-hidden[\s\S]*user-select:\s*none/);
  assert.match(css, /data-weave-hidden[\s\S]*pointer-events:\s*none/);
  assert.match(css, /data-weave-sentence.*data-weave-en[\s\S]*white-space:\s*normal/);
  assert.match(css, /margin-inline-start:/);
  assert.match(css, /margin-inline-end:/);
  assert.match(css, /--lantern-weave-gloss-shift/);

  // Sentence wrapper attributes include wrap & punctuation-end spacing when followed by Hanzi.
  const sentencePlacement: WeavePlacement = {
    item: makeItem("屋里很安静。", "It was quiet in the room.", { sentence: true }),
    ordinal: 0,
    start: 0,
    end: 6,
    gloss: false,
    padStart: false,
    padEnd: true,
  };
  const sentenceAttrs = weaveWrapperAttributes(sentencePlacement);
  assert.equal(sentenceAttrs.en[WEAVE_EN_ATTRIBUTE], "");
  assert.equal(sentenceAttrs.en[WEAVE_CFI_IGNORE_ATTRIBUTE], "");
  assert.equal(sentenceAttrs.en.lang, "en");
  assert.equal(sentenceAttrs.en["data-weave-wrap"], "");
  assert.equal(sentenceAttrs.en["data-weave-punct-end"], "");

  // Hint edge clamping keeps hints within column bounds.
  assert.equal(clampWeaveGlossShift(100, 140, 30, 0, 300), 0);
  assert.ok(clampWeaveGlossShift(0, 16, 40, 0, 300) > 0, "left-edge hint nudges right");
  assert.ok(clampWeaveGlossShift(284, 300, 40, 0, 300) < 0, "right-edge hint nudges left");

  cleanupWeave(doc);
  assert.equal(doc.querySelectorAll(`[${WEAVE_DATA_ATTRIBUTE}]`).length, 0);
  assert.equal(doc.querySelectorAll(`[${WEAVE_EN_ATTRIBUTE}]`).length, 0);
  assert.equal(head.childNodes.length, 0);
  assert.equal((body.childNodes[0] as FakeElement).textContent, original);
});

test("Intl.Segmenter word boundary guard prevents splitting Chinese names and compound words", () => {
  // "林安静" should not be split into "林 quiet", while "森林安静了下来" and standalone "安静" are still swapped.
  const text = `林安静走进了房间。森林安静了下来。屋里很安静。${FILLER}`;
  const plan = planWeave(text, [makeItem("安静", "quiet")]);
  const swappedStarts = plan.placements.map((entry) => entry.start);
  assert.equal(swappedStarts.includes(text.indexOf("林安静") + 1), false, "must not split 林安静");
  assert.equal(swappedStarts.includes(text.indexOf("森林安静") + 2), true, "2-char word 森林 before 安静 is still swapped");
  assert.equal(swappedStarts.includes(text.lastIndexOf("安静")), true, "standalone 安静 is still swapped");

  // A quote that cuts inside an Intl.Segmenter word (e.g. "学校" / "学生" inside "大学生",
  // or "安全" inside "安全感") is rejected, while the standalone word is still swapped.
  const compound = `他在学校里看见了几个大学生，对那个学生笑了笑。${FILLER}`;
  const compoundPlan = planWeave(compound, [makeItem("学生", "student")]);
  assert.deepEqual(
    compoundPlan.placements.map((entry) => entry.start),
    [compound.lastIndexOf("学生")],
  );
});

test("Overlayer visibleRects maps [data-weave-hidden] intersections to sibling [data-weave-en]", () => {
  const { rawDoc, body } = createFakeDocument([""]);
  const p = body.childNodes[0] as FakeElement;
  p.childNodes = [];
  const before = rawDoc.createTextNode("他");
  const outer = rawDoc.createElement("span");
  outer.setAttribute(WEAVE_DATA_ATTRIBUTE, "{}");
  const hidden = rawDoc.createElement("span");
  hidden.setAttribute(WEAVE_HIDDEN_ATTRIBUTE, "");
  const hiddenText = rawDoc.createTextNode("犹豫");
  hidden.append(hiddenText);
  const en = rawDoc.createElement("span");
  en.setAttribute(WEAVE_EN_ATTRIBUTE, "");
  en.append(rawDoc.createTextNode("hesitate"));
  en.mockRects = [{ left: 20, top: 10, width: 60, height: 18 }];
  outer.append(hidden, en);
  const after = rawDoc.createTextNode("了很久");
  p.append(before, outer, after);

  const beforeRect = { left: 0, top: 10, width: 18, height: 18 };
  const afterRect = { left: 82, top: 10, width: 50, height: 18 };

  // 1. Range wholly inside [data-weave-hidden] -> returns [data-weave-en] rect.
  const insideHiddenRange = {
    startContainer: hiddenText,
    startOffset: 0,
    endContainer: hiddenText,
    endOffset: 2,
    commonAncestorContainer: hiddenText,
    collapsed: false,
    intersectsNode: (node: FakeNode) => node === hidden || node === hiddenText,
    getClientRects: () => [],
  };
  assert.deepEqual(visibleRects(insideHiddenRange), en.mockRects);

  // 2. Range starting in preceding Chinese and ending inside [data-weave-hidden]
  //    (base rects non-empty!) -> keeps preceding rect AND appends [data-weave-en] rect.
  const crossEndRange = {
    startContainer: before,
    startOffset: 0,
    endContainer: hiddenText,
    endOffset: 2,
    commonAncestorContainer: p,
    collapsed: false,
    intersectsNode: (node: FakeNode) => node === before || node === outer || node === hidden || node === hiddenText,
    getClientRects: () => [beforeRect],
  };
  assert.deepEqual(visibleRects(crossEndRange), [beforeRect, ...en.mockRects]);

  // 3. Range spanning across the whole weave wrapper (already includes en) -> no duplicate en rect.
  const fullSpanRange = {
    startContainer: before,
    startOffset: 0,
    endContainer: after,
    endOffset: 3,
    commonAncestorContainer: p,
    collapsed: false,
    intersectsNode: () => true,
    getClientRects: () => [beforeRect, ...en.mockRects, afterRect],
  };
  assert.deepEqual(visibleRects(fullSpanRange), [beforeRect, ...en.mockRects, afterRect]);

  // 4. Range starting at the exact end of [data-weave-hidden] (offset 2, 0 chars covered)
  //    and ending in `after` -> does not falsely add [data-weave-en] rect.
  const afterOnlyRange = {
    startContainer: hiddenText,
    startOffset: 2,
    endContainer: after,
    endOffset: 3,
    commonAncestorContainer: p,
    collapsed: false,
    intersectsNode: (node: FakeNode) => node === hidden || node === en || node === after,
    getClientRects: () => [afterRect],
  };
  // Override createRange so scratch range returns only `afterRect`.
  rawDoc.createRange = () => {
    const r = {
      startContainer: null as FakeNode | null,
      startOffset: 0,
      endContainer: null as FakeNode | null,
      endOffset: 0,
      collapsed: false,
      setStart(node: FakeNode, offset: number) { r.startContainer = node; r.startOffset = offset; },
      setEnd(node: FakeNode, offset: number) { r.endContainer = node; r.endOffset = offset; },
      setStartAfter(node: FakeNode) {
        const parent = node.parentNode!;
        r.startContainer = parent;
        r.startOffset = parent.childNodes.indexOf(node as FakeElement | FakeText) + 1;
      },
      intersectsNode: (node: FakeNode) => node === after,
      getClientRects: () => [afterRect],
    };
    return r;
  };
  assert.deepEqual(visibleRects(afterOnlyRange), [afterRect]);
});
