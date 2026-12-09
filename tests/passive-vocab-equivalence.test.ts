import assert from "node:assert/strict";
import test from "node:test";
import {
  PASSIVE_VOCAB_NOWRAP_ATTRIBUTE,
  PASSIVE_VOCAB_ROOT_ATTRIBUTE,
  cleanupPassiveVocabAnnotations,
  installPassiveVocabAnnotations,
  updatePassiveVocabAnnotations,
  type PassiveVocabDomAnnotation,
} from "../src/components/passive-vocab.ts";
import { syncWordMarks } from "../src/components/reader-interaction.ts";

class NodeStub {
  nodeType: number;
  parentNode: ElemStub | null = null;
  childNodes: NodeStub[] = [];
  ownerDocument: DocStub;
  constructor(nodeType: number, doc: DocStub) { this.nodeType = nodeType; this.ownerDocument = doc; }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get previousSibling() { const i = this.parentNode?.childNodes.indexOf(this) ?? -1; return i > 0 ? this.parentNode!.childNodes[i - 1] : null; }
  get nextSibling() { const i = this.parentNode?.childNodes.indexOf(this) ?? -1; return i >= 0 ? this.parentNode!.childNodes[i + 1] ?? null : null; }
  get isConnected() { for (let c: NodeStub | null = this; c; c = c.parentNode) if (c === this.ownerDocument.documentElement) return true; return false; }
  remove() { const i = this.parentNode?.childNodes.indexOf(this) ?? -1; if (i >= 0) this.parentNode!.childNodes.splice(i, 1); this.parentNode = null; }
  before(...nodes: NodeStub[]) { for (const n of nodes) this.parentNode?.insertBefore(n, this); }
  replaceWith(...nodes: NodeStub[]) {
    const p = this.parentNode; if (!p) return;
    const flat = nodes.flatMap((n) => (n.nodeType === 11 ? n.childNodes.splice(0) : [n]));
    const at = p.childNodes.indexOf(this); if (at < 0) return;
    p.childNodes.splice(at, 1); this.parentNode = null;
    for (let pos = at, i = 0; i < flat.length; i += 1) { const n = flat[i]; if (n.parentNode === p && p.childNodes.indexOf(n) < pos) pos -= 1; n.remove(); n.parentNode = p; p.childNodes.splice(pos++, 0, n); }
  }
  normalize() {
    for (let i = 0; i < this.childNodes.length; ) {
      const c = this.childNodes[i];
      if (c instanceof TextStub) { if (!c.data) { c.remove(); continue; } while (this.childNodes[i + 1] instanceof TextStub) { c.data += (this.childNodes[i + 1] as TextStub).data; this.childNodes[i + 1].remove(); } }
      else c.normalize();
      i += 1;
    }
  }
}

class TextStub extends NodeStub {
  data: string;
  constructor(data: string, doc: DocStub) { super(3, doc); this.data = data; }
  get length() { return this.data.length; }
  get textContent() { return this.data; }
  splitText(offset: number) {
    const tail = new TextStub(this.data.slice(offset), this.ownerDocument);
    this.data = this.data.slice(0, offset);
    if (this.parentNode) { tail.parentNode = this.parentNode; this.parentNode.childNodes.splice(this.parentNode.childNodes.indexOf(this) + 1, 0, tail); }
    return tail;
  }
}

class ElemStub extends NodeStub {
  tagName: string; localName: string; id = ""; className = "";
  attrs = new Map<string, string>();
  style: Record<string, string | ((...a: string[]) => string)> = { setProperty: () => "", getPropertyValue: () => "", removeProperty: () => "" };
  constructor(tag: string, doc: DocStub, type = 1) { super(type, doc); this.localName = tag.toLowerCase(); this.tagName = tag.toUpperCase(); }
  get textContent(): string { return this.childNodes.map((c) => (c instanceof TextStub ? c.data : (c as ElemStub).textContent)).join(""); }
  set textContent(v: string) { for (const c of this.childNodes.splice(0)) c.parentNode = null; if (v) this.append(new TextStub(v, this.ownerDocument)); }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  hasAttribute(k: string) { return this.attrs.has(k); }
  append(...nodes: NodeStub[]) { for (const n of nodes) this.appendChild(n); }
  appendChild(n: NodeStub) { if (n.nodeType === 11) { for (const c of n.childNodes.splice(0)) this.appendChild(c); return n; } n.remove(); n.parentNode = this; this.childNodes.push(n); return n; }
  insertBefore(n: NodeStub, ref: NodeStub | null) { if (!ref) return this.appendChild(n); n.remove(); n.parentNode = this; this.childNodes.splice(this.childNodes.indexOf(ref), 0, n); return n; }
  removeChild(n: NodeStub) { n.remove(); return n; }
  contains(o: NodeStub | null) { for (let c = o; c; c = c.parentNode) if (c === this) return true; return false; }
  matches(sel: string) {
    return sel.split(",").some((part) => { const m = /^([a-z0-9-]*)((?:\[[^\]]+\])*)$/i.exec(part.trim()); return !!m && (!m[1] || this.localName === m[1].toLowerCase()) && (m[2].match(/\[[^\]]+\]/g) ?? []).every((a) => { const am = /^\[([^=\]]+)(?:=["']([^"']*)["'])?\]$/.exec(a); return !!am && this.hasAttribute(am[1]) && (am[2] === undefined || this.getAttribute(am[1]) === am[2]); }); });
  }
  closest(sel: string) { for (let c: ElemStub | null = this; c; c = c.parentElement) if (c.matches(sel)) return c; return null; }
  querySelectorAll(sel: string): ElemStub[] { const out: ElemStub[] = []; const w = (n: NodeStub) => { for (const c of n.childNodes) if (c instanceof ElemStub) { if (c.matches(sel)) out.push(c); w(c); } }; w(this); return out; }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  compareDocumentPosition(other: ElemStub) { const all: NodeStub[] = []; const w = (n: NodeStub) => { all.push(n); for (const c of n.childNodes) w(c); }; w(this.ownerDocument.documentElement); return all.indexOf(this) < all.indexOf(other) ? 4 : 2; }
}

class DocStub {
  documentElement: ElemStub; head: ElemStub; body: ElemStub;
  constructor(text: string) {
    this.documentElement = new ElemStub("html", this);
    this.head = this.documentElement.appendChild(new ElemStub("head", this)) as ElemStub;
    this.body = this.documentElement.appendChild(new ElemStub("body", this)) as ElemStub;
    (this.body.appendChild(new ElemStub("p", this)) as ElemStub).append(new TextStub(text, this));
  }
  createElement(tag: string) { return new ElemStub(tag, this); }
  createDocumentFragment() { return new ElemStub("#frag", this, 11); }
  getElementById(id: string) { return this.documentElement.querySelectorAll("style").find((e) => e.id === id) ?? null; }
  querySelectorAll(sel: string) { return this.documentElement.querySelectorAll(sel); }
  querySelector(sel: string) { return this.documentElement.querySelector(sel); }
  createTreeWalker(root: NodeStub, _what: number, filter?: { acceptNode(n: NodeStub): number }) {
    const list: TextStub[] = [];
    const w = (n: NodeStub) => { for (const c of n.childNodes) if (c instanceof TextStub) { if (!filter || filter.acceptNode(c) === 1) list.push(c); } else w(c); };
    w(root); let i = -1; return { nextNode: () => list[++i] ?? null };
  }
}

function rangeOf(doc: DocStub, word: string): Range | null {
  const texts: { node: TextStub; start: number; end: number }[] = []; let pos = 0;
  for (let w = doc.createTreeWalker(doc.body, 4), n = w.nextNode(); n; n = w.nextNode()) { texts.push({ node: n, start: pos, end: pos + n.length }); pos += n.length; }
  const at = texts.map((t) => t.node.data).join("").indexOf(word);
  const hit = at < 0 ? null : texts.find((t) => at >= t.start && at + word.length <= t.end);
  if (!hit) return null;
  let sc = hit.node, so = at - hit.start, eo = so + word.length;
  return {
    get collapsed() { return so === eo; }, get startContainer() { return sc; }, get endContainer() { return sc; }, get startOffset() { return so; }, get endOffset() { return eo; },
    extractContents() { const f = doc.createDocumentFragment(); f.append(new TextStub(sc.data.slice(so, eo), doc)); sc.data = sc.data.slice(0, so) + sc.data.slice(eo); eo = so; return f; },
    insertNode(node: NodeStub) { const tail = sc.splitText(so); tail.parentNode!.insertBefore(node, tail); },
  } as unknown as Range;
}

const html = (n: NodeStub): string => n instanceof TextStub ? n.data : `<${(n as ElemStub).localName}${[...(n as ElemStub).attrs].sort().map(([k, v]) => ` ${k}="${v}"`).join("")}>${n.childNodes.map(html).join("")}</${(n as ElemStub).localName}>`;
if (!(globalThis as Record<string, unknown>).Node) (globalThis as Record<string, unknown>).Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
if (!(globalThis as Record<string, unknown>).NodeFilter) (globalThis as Record<string, unknown>).NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };

test("whole reinstall and incremental update keep nowrap spans identical around punctuation", () => {
  const s = "guided by reason; and, in my opinion", inc = new DocStub(s), whole = new DocStub(s);
  const gloss: PassiveVocabDomAnnotation[] = [{ cfi: "cfi:reason", label: "理由", stage: "definition" }];
  installPassiveVocabAnnotations({ doc: inc as unknown as Document, annotations: gloss, resolveRange: () => rangeOf(inc, "reason"), style: "ruby" });
  installPassiveVocabAnnotations({ doc: whole as unknown as Document, annotations: gloss, resolveRange: () => rangeOf(whole, "reason"), style: "ruby" });
  installPassiveVocabAnnotations({ doc: whole as unknown as Document, annotations: gloss, resolveRange: () => rangeOf(whole, "reason"), style: "ruby" });
  assert.equal(whole.querySelectorAll(`[${PASSIVE_VOCAB_NOWRAP_ATTRIBUTE}]`).length, 1);
  assert.equal(html(inc.body), html(whole.body));
  assert.equal(updatePassiveVocabAnnotations({ doc: inc as unknown as Document, annotations: [], resolveRange: () => null, style: "ruby" }), true);
  cleanupPassiveVocabAnnotations(whole as unknown as Document);
  assert.equal(inc.querySelectorAll(`[${PASSIVE_VOCAB_NOWRAP_ATTRIBUTE}]`).length, 0);
  assert.equal(html(inc.body), html(whole.body));
});

test("ruby + word-mark nesting, detached-ruby orphan sweep, and shared punctuation stay deterministic", () => {
  const s = 'guided by reason; alpha"beta.', inc = new DocStub(s), whole = new DocStub(s);
  const res = (d: DocStub) => (cfi: string) => rangeOf(d, cfi.slice(4));
  const items: PassiveVocabDomAnnotation[] = [{ cfi: "cfi:reason", label: "理由", stage: "definition" }, { cfi: "cfi:beta", label: "乙", stage: "definition" }];
  installPassiveVocabAnnotations({ doc: inc as unknown as Document, annotations: items, resolveRange: res(inc), style: "ruby" });
  syncWordMarks(inc as unknown as Document, ["reason"], "lantern-word-marks", { css: "color:red" });
  updatePassiveVocabAnnotations({ doc: inc as unknown as Document, annotations: [...items, { cfi: "cfi:alpha", label: "甲", stage: "definition" }], resolveRange: res(inc), style: "ruby" });
  syncWordMarks(whole as unknown as Document, ["reason"], "lantern-word-marks", { css: "color:red", full: true });
  installPassiveVocabAnnotations({ doc: whole as unknown as Document, annotations: [items[1], { cfi: "cfi:alpha", label: "甲", stage: "definition" }, items[0]], resolveRange: res(whole), style: "ruby" });
  assert.equal(html(inc.body), html(whole.body));
  inc.querySelector(`ruby[${PASSIVE_VOCAB_ROOT_ATTRIBUTE}]`)!.remove();
  updatePassiveVocabAnnotations({ doc: inc as unknown as Document, annotations: [], resolveRange: res(inc), style: "ruby" });
  assert.equal(inc.querySelectorAll(`[${PASSIVE_VOCAB_NOWRAP_ATTRIBUTE}]`).length, 0);
});
