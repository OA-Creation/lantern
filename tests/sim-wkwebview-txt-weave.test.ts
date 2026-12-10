import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";

import {
  WEAVE_DATA_ATTRIBUTE,
  WEAVE_EN_ATTRIBUTE,
  WEAVE_HIDDEN_ATTRIBUTE,
  installWeave,
  planWeaveInBlocks,
  weaveCss,
  type VisibleWeave,
} from "../src/components/weave.ts";
import { sentenceGlossCss } from "../src/components/sentence-gloss.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function readSource(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

/**
 * Extracts a top-level function declaration by name from TypeScript/TSX source
 * and compiles it via esbuild so tests execute the real repository logic rather
 * than a hand-copied mirror.
 */
function extractFunctionFromSource<T extends (...args: never[]) => unknown>(
  relPath: string,
  fnName: string,
): T {
  const source = readSource(relPath);
  const startMatch = new RegExp(`(?:export\\s+)?function\\s+${fnName}\\s*\\(`).exec(source);
  assert.ok(startMatch, `Expected function ${fnName} in ${relPath}`);
  const startIndex = startMatch.index;
  const openParen = source.indexOf("(", startIndex);
  assert.ok(openParen !== -1, `Expected parameter list for ${fnName}`);
  let parenDepth = 0;
  let closeParen = -1;
  for (let i = openParen; i < source.length; i += 1) {
    if (source[i] === "(") parenDepth += 1;
    else if (source[i] === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        closeParen = i;
        break;
      }
    }
  }
  assert.ok(closeParen !== -1, `Expected closing paren for ${fnName}`);
  const openBrace = source.indexOf("{", closeParen);
  assert.ok(openBrace !== -1, `Expected body brace for ${fnName}`);

  let depth = 0;
  let endIndex = -1;
  for (let i = openBrace; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        endIndex = i + 1;
        break;
      }
    }
  }
  assert.ok(endIndex !== -1, `Could not locate closing brace for ${fnName}`);

  const snippet = source.slice(startIndex, endIndex).replace(/^export\s+/, "");
  const compiled = transformSync(snippet, { loader: "ts", target: "es2022" }).code;
  return new Function(`${compiled}\nreturn ${fnName};`)() as T;
}

// ---------------------------------------------------------------------------
// 1. [B-P1-4] WKWebView Node.contains TypeError on non-Node event targets
// ---------------------------------------------------------------------------
test("[B-P1-4] nodeContainsEventTarget guards against Window, non-Node, and cross-iframe Nodes without throwing WebKit TypeError", () => {
  const nodeContainsEventTarget = extractFunctionFromSource<
    (container: unknown, target: unknown) => boolean
  >("src/pages/reader/usePageTurnInput.ts", "nodeContainsEventTarget");

  class MainNode {
    nodeType = 1;
    ownerDocument: { defaultView: { Node: typeof MainNode } };
    private children = new Set<MainNode>();
    constructor(view: { Node: typeof MainNode }) {
      this.ownerDocument = { defaultView: view };
    }
    append(child: MainNode) {
      this.children.add(child);
    }
    // Strict Apple WebKit WebIDL behavior: throws TypeError for any non-MainNode argument.
    contains(other: unknown): boolean {
      if (!(other instanceof MainNode)) {
        throw new TypeError("Argument 1 ('other') to Node.contains must be an instance of Node");
      }
      return other === this || this.children.has(other);
    }
  }

  class IframeNode {
    nodeType = 1;
  }

  const mainView = { Node: MainNode };
  const panel = new MainNode(mainView);
  const insideButton = new MainNode(mainView);
  const outsideDiv = new MainNode(mainView);
  panel.append(insideButton);

  const fakeWindow = { document: {}, addEventListener() {} };
  const crossIframeBody = new IframeNode();

  assert.equal(nodeContainsEventTarget(panel, fakeWindow), false);
  assert.equal(nodeContainsEventTarget(panel, {}), false);
  assert.equal(nodeContainsEventTarget(panel, null), false);
  assert.equal(nodeContainsEventTarget(panel, undefined), false);
  assert.equal(nodeContainsEventTarget(panel, crossIframeBody), false);
  assert.equal(nodeContainsEventTarget(panel, outsideDiv), false);
  assert.equal(nodeContainsEventTarget(panel, insideButton), true);
  assert.equal(nodeContainsEventTarget(null, insideButton), false);

  const source = readSource("src/pages/reader/usePageTurnInput.ts");
  assert.match(source, /if \(nodeContainsEventTarget\(panelRef\.current, target\)\)/);
  assert.doesNotMatch(source, /panelRef\.current\?\.contains\(/);
});

// ---------------------------------------------------------------------------
// 2. [B-P1-3] TXT two-column restore does not regress right-column progress
// ---------------------------------------------------------------------------
test("[B-P1-3] resolvePaginatedScrollOffset preserves saved right-column offset on restore and updates after leaving the spread", () => {
  type PinnedAnchor = { spread: number; offset: number; settlingUntil?: number };
  type Resolution = {
    offset: number;
    nextPinned: PinnedAnchor | null;
    preservedPinned: boolean;
    skipReport: boolean;
  };
  const resolvePaginatedScrollOffset = extractFunctionFromSource<
    (input: {
      sampledOffset: number;
      currentSpread: number;
      pinned: PinnedAnchor | null;
      pinnedInVisibleSpread: boolean;
      now?: number;
    }) => Resolution
  >("src/components/TextBookReader.tsx", "resolvePaginatedScrollOffset");

  // Case 1: Reopen restores right-column offset 3053 (45%) in spread 2;
  // left-column sampling returns 2598 (38%). Must keep 3053.
  const restored = resolvePaginatedScrollOffset({
    sampledOffset: 2598,
    currentSpread: 2,
    pinned: { spread: 2, offset: 3053 },
    pinnedInVisibleSpread: true,
    now: 1000,
  });
  assert.equal(restored.offset, 3053);
  assert.equal(restored.preservedPinned, true);
  assert.equal(restored.skipReport, false);
  assert.deepEqual(restored.nextPinned, { spread: 2, offset: 3053 });

  // Case 2: Smooth TOC jump still travelling through spread 1 toward spread 2.
  const midFlight = resolvePaginatedScrollOffset({
    sampledOffset: 1200,
    currentSpread: 1,
    pinned: { spread: 2, offset: 3053, settlingUntil: 2000 },
    pinnedInVisibleSpread: false,
    now: 1500,
  });
  assert.equal(midFlight.skipReport, true);
  assert.equal(midFlight.offset, 3053);
  assert.deepEqual(midFlight.nextPinned, { spread: 2, offset: 3053, settlingUntil: 2000 });

  // Case 3: Reader turns page to spread 3 -> clears pin and reports new offset.
  const turnedNext = resolvePaginatedScrollOffset({
    sampledOffset: 3610,
    currentSpread: 3,
    pinned: restored.nextPinned,
    pinnedInVisibleSpread: false,
    now: 2500,
  });
  assert.equal(turnedNext.offset, 3610);
  assert.equal(turnedNext.preservedPinned, false);
  assert.equal(turnedNext.skipReport, false);
  assert.equal(turnedNext.nextPinned, null);

  // Case 4: Layout changed so pinned offset is no longer inside current spread -> release pin.
  const outOfSpread = resolvePaginatedScrollOffset({
    sampledOffset: 3400,
    currentSpread: 2,
    pinned: { spread: 2, offset: 3053 },
    pinnedInVisibleSpread: false,
    now: 2500,
  });
  assert.equal(outOfSpread.offset, 3400);
  assert.equal(outOfSpread.preservedPinned, false);
  assert.equal(outOfSpread.nextPinned, null);

  // Source wiring checks in TextBookReader.tsx.
  const source = readSource("src/components/TextBookReader.tsx");
  assert.match(source, /pinnedSpreadAnchorRef\.current = landedSpread !== null/);
  assert.match(source, /const navigateByPage = useCallback\([\s\S]*?pinnedSpreadAnchorRef\.current = null;/);
  assert.match(source, /const resolution = resolvePaginatedScrollOffset\(/);
  assert.match(source, /atEnd && !preservedPinned/);
});

// ---------------------------------------------------------------------------
// 3 & 4. [B-P1-5 & B-P2-3] Weave hidden anchor width collapse, skip h1-h6, ruby gap
// ---------------------------------------------------------------------------
test("[B-P1-5] weaveCss collapses span[data-weave-hidden] to 0x0 inline-block box while preserving CFI text node", () => {
  const css = weaveCss();
  const hiddenRule = /span\[data-weave-hidden\]\s*\{([\s\S]*?)\}/.exec(css);
  assert.ok(hiddenRule, "Expected span[data-weave-hidden] CSS rule");
  const body = hiddenRule[1];
  assert.match(body, /display:\s*inline-block\s*;/);
  assert.match(body, /width:\s*0\s*;/);
  assert.match(body, /height:\s*0\s*;/);
  assert.match(body, /overflow:\s*hidden\s*;/);
  assert.match(body, /vertical-align:\s*baseline\s*;/);
  assert.match(body, /pointer-events:\s*none\s*;/);
  assert.match(body, /user-select:\s*none\s*;/);
  assert.doesNotMatch(body, /display:\s*none/);
});

test("[B-P2-3] weave skips h1-h6 headings in EPUB and heading blocks in TXT, and adjusts gloss clearance", () => {
  // Minimal DOM supporting headings + paragraphs for installWeave.
  class FakeNode {
    parentNode: FakeElement | null = null;
    get parentElement() {
      return this.parentNode instanceof FakeElement ? this.parentNode : null;
    }
  }
  class FakeText extends FakeNode {
    nodeType = 3;
    data: string;
    constructor(data: string) {
      super();
      this.data = data;
    }
    get textContent() {
      return this.data;
    }
    splitText(offset: number) {
      const tail = new FakeText(this.data.slice(offset));
      this.data = this.data.slice(0, offset);
      const parent = this.parentNode!;
      parent.childNodes.splice(parent.childNodes.indexOf(this) + 1, 0, tail);
      tail.parentNode = parent;
      return tail;
    }
  }
  const matchesSelector = (el: FakeElement, selector: string) => selector.split(",").some((part) => {
    const match = /^([a-z0-9]*)(?:\[([a-z-]+)(?:="([^"]*)")?\])?$/.exec(part.trim());
    if (!match) return false;
    const [, tag, attr, value] = match;
    if (tag && el.tagName !== tag) return false;
    if (attr && !el.attributes.has(attr)) return false;
    return value === undefined || el.attributes.get(attr) === value;
  });
  class FakeElement extends FakeNode {
    nodeType = 1;
    tagName: string;
    attributes = new Map<string, string>();
    childNodes: Array<FakeElement | FakeText> = [];
    textContent = "";
    constructor(tagName: string) {
      super();
      this.tagName = tagName;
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
    append(...nodes: Array<FakeElement | FakeText>) {
      for (const node of nodes) {
        node.parentNode?.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1);
        node.parentNode = this;
        this.childNodes.push(node);
      }
    }
    insertBefore(node: FakeElement | FakeText, before: FakeElement | FakeText) {
      node.parentNode?.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1);
      node.parentNode = this;
      this.childNodes.splice(this.childNodes.indexOf(before), 0, node);
    }
    closest(selector: string): FakeElement | null {
      return matchesSelector(this, selector) ? this : this.parentElement?.closest(selector) ?? null;
    }
    descendants(): Array<FakeElement | FakeText> {
      return this.childNodes.flatMap((n) => (n instanceof FakeElement ? [n, ...n.descendants()] : [n]));
    }
    querySelectorAll(selector: string): FakeElement[] {
      return this.descendants().filter((n): n is FakeElement => n instanceof FakeElement && matchesSelector(n, selector));
    }
  }

  const html = new FakeElement("html");
  const head = new FakeElement("head");
  const body = new FakeElement("body");
  html.append(head, body);

  const h1 = new FakeElement("h1");
  h1.append(new FakeText("第一回 御前传旨"));
  const h2 = new FakeElement("h2");
  h2.append(new FakeText("御前议事"));
  const p = new FakeElement("p");
  p.append(new FakeText(`大臣在御前跪下，神色凝重。${"天".repeat(300)}`));
  body.append(h1, h2, p);

  const doc = {
    head,
    body,
    documentElement: html,
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (data: string) => new FakeText(data),
    querySelectorAll: (selector: string) => html.querySelectorAll(selector),
    createTreeWalker: (root: FakeElement, _show: number, filter: { acceptNode(node: FakeText): number }) => {
      const nodes = root.descendants().filter((n): n is FakeText => n instanceof FakeText && filter.acceptNode(n) === 1);
      let at = -1;
      return { nextNode: () => nodes[++at] ?? null };
    },
  } as unknown as Document;

  const item: VisibleWeave = {
    quote: "御前",
    english: "throne",
    lemma: "throne",
    level: "B2",
    priority: 1,
    guess: 2,
    inVocab: false,
    glossOrdinal: null,
    needsAnchor: true,
  };

  installWeave(doc, [item], { uniformLineHeight: 1.8 });

  // Headings remain completely untouched in original Chinese.
  assert.equal(h1.querySelectorAll(`[${WEAVE_DATA_ATTRIBUTE}]`).length, 0);
  assert.equal(h2.querySelectorAll(`[${WEAVE_DATA_ATTRIBUTE}]`).length, 0);
  assert.equal(h1.childNodes.length, 1);
  assert.equal((h1.childNodes[0] as FakeText).data, "第一回 御前传旨");

  // Body paragraph still gets swapped and retains hidden Chinese anchor + visible English sibling.
  const bodyWrappers = p.querySelectorAll(`[${WEAVE_DATA_ATTRIBUTE}]`);
  assert.equal(bodyWrappers.length, 1);
  assert.equal(bodyWrappers[0].querySelectorAll(`[${WEAVE_HIDDEN_ATTRIBUTE}]`).length, 1);
  assert.equal(bodyWrappers[0].querySelectorAll(`[${WEAVE_EN_ATTRIBUTE}]`).length, 1);

  // Uniform line-height style does not override headings and grants extra room above ruby gloss.
  const sheet = head.childNodes[0] as FakeElement;
  assert.doesNotMatch(sheet.textContent, /html :is\([^)]*h1/);
  assert.match(sheet.textContent, /line-height:\s*max\(1\.8em,\s*calc\(1\.45em \+ 14px\)\)/);

  // Gloss ::after sits slightly closer to its own English word to widen clearance below previous line.
  const css = weaveCss();
  assert.match(css, /span\[data-weave-gloss\]::after[\s\S]*bottom:\s*calc\(100% - 0\.08em\)/);

  // TXT blocks: heading blocks are skipped while paragraph blocks are woven.
  const txtPlan = planWeaveInBlocks(
    [
      { start: 0, text: "第一回 御前传旨", heading: true },
      { start: 10, text: `大臣在御前跪下。${"天".repeat(300)}`, heading: false },
    ],
    [item],
  );
  assert.equal(txtPlan.placed.length, 1);
  assert.equal(txtPlan.placed[0].block, 10);

  const weaveSource = readSource("src/components/weave.ts");
  assert.doesNotMatch(weaveSource, /WEAVE_BLOCK_SELECTOR\s*=\s*"[^"]*h1/);
  const txtSource = readSource("src/components/TextBookReader.tsx");
  assert.match(txtSource, /heading:\s*block\.kind === "heading"/);
});

// ---------------------------------------------------------------------------
// 5. [B-P1-6] Sentence Gloss multi-column anti-split rules
// ---------------------------------------------------------------------------
test("[B-P1-6] sentenceGlossCss prevents splitting Chinese gloss from following English sentence across columns", () => {
  const css = sentenceGlossCss();
  const hostRule = /\[data-sentence-gloss\]\s*\{([\s\S]*?)\}/.exec(css);
  const beforeRule = /\[data-sentence-gloss\]::before\s*\{([\s\S]*?)\}/.exec(css);
  assert.ok(hostRule, "Expected [data-sentence-gloss] CSS rule");
  assert.ok(beforeRule, "Expected [data-sentence-gloss]::before CSS rule");

  assert.match(hostRule[1], /break-inside:\s*avoid\s*;/);
  assert.match(hostRule[1], /-webkit-column-break-inside:\s*avoid\s*;/);
  assert.match(hostRule[1], /page-break-inside:\s*avoid\s*;/);
  assert.match(hostRule[1], /break-after:\s*avoid\s*;/);
  assert.match(hostRule[1], /-webkit-column-break-after:\s*avoid\s*;/);
  assert.match(hostRule[1], /page-break-after:\s*avoid\s*;/);

  assert.match(beforeRule[1], /break-after:\s*avoid\s*;/);
  assert.match(beforeRule[1], /-webkit-column-break-after:\s*avoid\s*;/);
  assert.match(beforeRule[1], /page-break-after:\s*avoid\s*;/);
});

// ---------------------------------------------------------------------------
// 6. [B-P1-11] Dismiss pixel-anchored lookup popovers on orientation / major resize
// ---------------------------------------------------------------------------
test("[B-P1-11] shouldDismissAnchoredOverlaysOnResize closes popovers on rotation or major resize but ignores jitter", () => {
  const shouldDismissAnchoredOverlaysOnResize = extractFunctionFromSource<
    (prev: { width: number; height: number } | null, next: { width: number; height: number }) => boolean
  >("src/pages/Reader.tsx", "shouldDismissAnchoredOverlaysOnResize");

  // Initial measurement or tiny jitter -> keep open.
  assert.equal(shouldDismissAnchoredOverlaysOnResize(null, { width: 393, height: 852 }), false);
  assert.equal(shouldDismissAnchoredOverlaysOnResize({ width: 1280, height: 800 }, { width: 1272, height: 796 }), false);
  assert.equal(shouldDismissAnchoredOverlaysOnResize({ width: 393, height: 852 }, { width: 393, height: 820 }), false);

  // Phone portrait -> landscape rotation -> dismiss.
  assert.equal(shouldDismissAnchoredOverlaysOnResize({ width: 393, height: 852 }, { width: 852, height: 393 }), true);
  // Desktop major width change (reflow / column count change) -> dismiss.
  assert.equal(shouldDismissAnchoredOverlaysOnResize({ width: 1280, height: 800 }, { width: 1200, height: 800 }), true);
  // Major height change -> dismiss.
  assert.equal(shouldDismissAnchoredOverlaysOnResize({ width: 1280, height: 800 }, { width: 1280, height: 700 }), true);

  // Source wiring in Reader.tsx.
  const source = readSource("src/pages/Reader.tsx");
  assert.match(source, /shouldDismissAnchoredOverlaysOnResize\(anchorViewportSizeRef\.current, nextSize\)/);
  assert.match(source, /window\.addEventListener\("orientationchange", update\)/);
  assert.match(
    source,
    /shouldDismissAnchoredOverlaysOnResize\(anchorViewportSizeRef\.current, nextSize\)[\s\S]*setContextMenu\(null\)[\s\S]*setSentenceGlossCard\(null\)[\s\S]*setTranslation\(null\)[\s\S]*setCustomAction\(null\)[\s\S]*setFootnote\(null\)/,
  );
});

// ---------------------------------------------------------------------------
// 7. [B-P2-5] Nested TOC header chapter count reflects navigable leaf chapters
// ---------------------------------------------------------------------------
test("[B-P2-5] countTocChapters counts navigable leaf chapters across nested Part/Chapter/Section TOCs", () => {
  const countTocChapters = extractFunctionFromSource<
    (chapters: ReadonlyArray<{ depth: number; href?: string; targetHref?: string }>) => number
  >("src/pages/Reader.tsx", "countTocChapters");

  assert.equal(countTocChapters([]), 0);

  // Flat TOC: 5 top-level chapters -> 5.
  assert.equal(
    countTocChapters([
      { depth: 0, targetHref: "c1.xhtml" },
      { depth: 0, targetHref: "c2.xhtml" },
      { depth: 0, targetHref: "c3.xhtml" },
      { depth: 0, targetHref: "c4.xhtml" },
      { depth: 0, targetHref: "c5.xhtml" },
    ]),
    5,
  );

  // 2 Parts containing 6 Chapters -> 6 (previously misreported as 2).
  assert.equal(
    countTocChapters([
      { depth: 0, targetHref: "p1.xhtml" },
      { depth: 1, targetHref: "c1.xhtml" },
      { depth: 1, targetHref: "c2.xhtml" },
      { depth: 1, targetHref: "c3.xhtml" },
      { depth: 0, targetHref: "p2.xhtml" },
      { depth: 1, targetHref: "c4.xhtml" },
      { depth: 1, targetHref: "c5.xhtml" },
      { depth: 1, targetHref: "c6.xhtml" },
    ]),
    6,
  );

  // 3-level nested TOC (normal-novel.epub: 2 Parts -> Ch1, Ch2, Ch3 -> Sec 3.1) -> 3 navigable leaves.
  assert.equal(
    countTocChapters([
      { depth: 0, targetHref: "c1.xhtml" },
      { depth: 1, targetHref: "c1.xhtml" },
      { depth: 1, targetHref: "c2.xhtml" },
      { depth: 0, targetHref: "c3.xhtml" },
      { depth: 1, targetHref: "c3.xhtml" },
      { depth: 2, targetHref: "c3.xhtml#s3-1" },
    ]),
    3,
  );

  // Mixed: Part container with 2 chapters + top-level Appendix leaf -> 3.
  assert.equal(
    countTocChapters([
      { depth: 0 },
      { depth: 1, targetHref: "c1.xhtml" },
      { depth: 1, targetHref: "c2.xhtml" },
      { depth: 0, targetHref: "appendix.xhtml" },
    ]),
    3,
  );

  // Source wiring in Reader.tsx replaces depth === 0 filter with countTocChapters.
  const source = readSource("src/pages/Reader.tsx");
  assert.match(source, /const tocChapterCount = useMemo\(\(\) => countTocChapters\(chapters\), \[chapters\]\);/);
  assert.match(source, /chapterCount=\{tocChapterCount\}/);
  assert.doesNotMatch(source, /chapters\.filter\(\(chapter\) => chapter\.depth === 0\)\.length/);
});
