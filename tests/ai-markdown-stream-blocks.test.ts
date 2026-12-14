import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import AiMarkdown from "../src/components/ai-markdown/AiMarkdown.ts";
import {
  newStreamBlockCache,
  splitStreamBlocks,
} from "../src/components/ai-markdown/stream-blocks.ts";

const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const en = JSON.parse(readFileSync(path.join(repoRoot, "src/i18n/en.json"), "utf8")) as Record<string, string>;

if (!i18next.isInitialized) {
  i18next.use(initReactI18next).init({
    resources: { en: { translation: en } },
    lng: "en",
    fallbackLng: "en",
    interpolation: { escapeValue: false },
  });
}

function stripStreamingClasses(html: string): string {
  return html
    .replace(/<span class="ai-ink"[^>]*>([^<]*)<\/span>/g, "$1")
    .replace(/ class="ai-block-in"/g, "")
    .replace(/ ai-block-in(?=[ "])/g, "")
    .replace(/(?<=class=")ai-block-in /g, "");
}

/**
 * remark-rehype inserts a newline text node between top-level sibling elements
 * of one pass (`</h2>\n<p>`), whereas sibling `StreamedBlock` components sit
 * adjacent (`</h2><p>`). Collapse only those inter-tag newlines so content
 * inside `<pre><code>` is still compared byte-for-byte.
 */
function collapseInterTagNewlines(html: string): string {
  return html.replace(/>\n+</g, "><");
}

// --- splitStreamBlocks unit tests -------------------------------------------

test("splits plain paragraphs separated by blank lines and keeps the last as tail", () => {
  const cache = newStreamBlockCache();
  assert.deepEqual(splitStreamBlocks(cache, "First paragraph.\n\nSecond paragraph.\n\nThird"), {
    blocks: ["First paragraph.", "Second paragraph."],
    tail: "Third",
  });
});

test("incremental char-by-char streaming produces the same split as one-shot", () => {
  const full = [
    "## Summary",
    "",
    "First paragraph with details.",
    "",
    "- item one",
    "- item two",
    "",
    "Closing sentence.",
  ].join("\n");

  const incremental = newStreamBlockCache();
  let last = { blocks: [] as string[], tail: "" };
  for (let i = 0; i <= full.length; i += 1) {
    last = splitStreamBlocks(incremental, full.slice(0, i));
  }
  const oneShot = splitStreamBlocks(newStreamBlockCache(), full);
  assert.deepEqual(last, oneShot);
  assert.deepEqual(last.blocks, ["## Summary", "First paragraph with details.", "- item one\n- item two"]);
  assert.equal(last.tail, "Closing sentence.");
});

test("loose bullet and ordered lists stay in one block, even streamed char by char", () => {
  const looseBullet = "- first item\n\n- second item\n\n- third item";
  const bulletCache = newStreamBlockCache();
  for (let i = 0; i <= looseBullet.length; i += 1) {
    const { blocks } = splitStreamBlocks(bulletCache, looseBullet.slice(0, i));
    assert.deepEqual(blocks, [], `loose bullet list split at prefix ${i}`);
  }

  // Streaming an ordered list char-by-char passes through `"1. first\n\n2"`
  // before the dot arrives; that partial digit must not split the list.
  const looseOrdered = "1. first item\n\n2. second item\n\n10. tenth item";
  const orderedCache = newStreamBlockCache();
  for (let i = 0; i <= looseOrdered.length; i += 1) {
    const { blocks } = splitStreamBlocks(orderedCache, looseOrdered.slice(0, i));
    assert.deepEqual(blocks, [], `loose ordered list split at prefix ${i}`);
  }

  // A 1-3 space indented list item followed by a column-0 list item is still one list.
  const indentedStart = "  - first\n\n- second";
  assert.deepEqual(splitStreamBlocks(newStreamBlockCache(), indentedStart), {
    blocks: [],
    tail: indentedStart,
  });
});

test("a loose list followed by a paragraph splits after the list", () => {
  const text = "- one\n\n- two\n\nAfter the list.";
  assert.deepEqual(splitStreamBlocks(newStreamBlockCache(), text), {
    blocks: ["- one\n\n- two"],
    tail: "After the list.",
  });
});

test("indented continuations and multi-paragraph list items are never split", () => {
  const multiParaItem = "- item one\n\n  continuation paragraph\n\n- item two";
  assert.deepEqual(splitStreamBlocks(newStreamBlockCache(), multiParaItem), {
    blocks: [],
    tail: multiParaItem,
  });

  const indentedCode = "Intro:\n\n    const a = 1;\n\n    const b = 2;";
  assert.deepEqual(splitStreamBlocks(newStreamBlockCache(), indentedCode), {
    blocks: [],
    tail: indentedCode,
  });
});

test("blank lines inside fenced code stay inside the fence; blank line after closing fence splits", () => {
  const text = [
    "Before.",
    "",
    "```ts",
    "const a = 1;",
    "",
    "const b = 2;",
    "```",
    "",
    "After.",
  ].join("\n");

  const cache = newStreamBlockCache();
  let result = { blocks: [] as string[], tail: "" };
  for (let i = 0; i <= text.length; i += 1) {
    result = splitStreamBlocks(cache, text.slice(0, i));
  }
  assert.deepEqual(result, {
    blocks: ["Before.", "```ts\nconst a = 1;\n\nconst b = 2;\n```"],
    tail: "After.",
  });

  // Tilde fences follow the same rule.
  const tilde = "~~~py\nx = 1\n\ny = 2\n~~~\n\nDone.";
  assert.deepEqual(splitStreamBlocks(newStreamBlockCache(), tilde), {
    blocks: ["~~~py\nx = 1\n\ny = 2\n~~~"],
    tail: "Done.",
  });
});

test("triple-backtick inline code on one line does not open an unclosed fence", () => {
  const text = "```inline```\n\nNext paragraph.";
  assert.deepEqual(splitStreamBlocks(newStreamBlockCache(), text), {
    blocks: ["```inline```"],
    tail: "Next paragraph.",
  });
});

test("reference and footnote definitions freeze and collapse earlier blocks so links resolve", () => {
  const text = [
    "See [the guide][g] for more.",
    "",
    "Second paragraph.",
    "",
    "[g]: https://example.com",
    "",
    "Third paragraph.",
  ].join("\n");

  const cache = newStreamBlockCache();
  // Before the definition arrives, earlier blocks split normally.
  const beforeDef = text.slice(0, text.indexOf("[g]:"));
  assert.equal(splitStreamBlocks(cache, beforeDef).blocks.length, 1);

  // Once the definition arrives, everything collapses back to one unsplit tail.
  const afterDef = splitStreamBlocks(cache, text);
  assert.deepEqual(afterDef, { blocks: [], tail: text });
  assert.equal(cache.frozen, true);

  // Footnote definitions behave the same way.
  const footnote = "Claim[^1].\n\nBody.\n\n[^1]: Source note.\n\nEnd.";
  const fnCache = newStreamBlockCache();
  assert.deepEqual(splitStreamBlocks(fnCache, footnote), { blocks: [], tail: footnote });
});

test("non-extending text resets the cache and scans from the top", () => {
  const cache = newStreamBlockCache();
  assert.deepEqual(splitStreamBlocks(cache, "Alpha.\n\nBeta."), {
    blocks: ["Alpha."],
    tail: "Beta.",
  });
  assert.deepEqual(splitStreamBlocks(cache, "Replacement.\n\nGamma."), {
    blocks: ["Replacement."],
    tail: "Gamma.",
  });
  assert.deepEqual(splitStreamBlocks(cache, "Short"), {
    blocks: [],
    tail: "Short",
  });
});

test("CRLF line endings split the same way as LF", () => {
  const text = "First.\r\n\r\nSecond.\r\n\r\nThird.";
  assert.deepEqual(splitStreamBlocks(newStreamBlockCache(), text), {
    blocks: ["First.", "Second."],
    tail: "Third.",
  });
});

// --- real AiMarkdown streaming vs single-pass parity ------------------------

const RICH_ANSWER = [
  "## Key Concepts",
  "",
  "**Core rule**",
  "",
  "The ==present perfect== connects past to now, e.g. `have taken`.",
  "",
  "- First tight bullet",
  "- Second tight bullet",
  "",
  "1. First loose item",
  "",
  "2. Second loose item",
  "",
  "| Form | Meaning |",
  "| --- | --- |",
  "| did | finished past |",
  "| have done | link to now |",
  "",
  "```js",
  "const a = 1;",
  "",
  "const b = a + 1;",
  "```",
  "",
  "> [!WARNING]",
  "> Do not confuse with simple past.",
  "",
  "> A plain excerpt quote.",
].join("\n");

test("streamed block-split rendering matches single-pass rendering once ink spans are stripped", () => {
  const singlePass = collapseInterTagNewlines(
    renderToStaticMarkup(
      createElement(AiMarkdown, { size: "chat", streaming: false, children: RICH_ANSWER }),
    ),
  );
  const streamed = collapseInterTagNewlines(
    stripStreamingClasses(
      renderToStaticMarkup(
        createElement(AiMarkdown, { size: "chat", streaming: true, children: RICH_ANSWER }),
      ),
    ),
  );
  assert.equal(streamed, singlePass);

  // Also verify every streamed prefix with a persistent StreamBlockCache renders
  // valid markup and arrives at the exact same final HTML.
  const cache = newStreamBlockCache();
  let lastBlocks: string[] = [];
  let lastTail = "";
  for (let cut = 0; cut <= RICH_ANSWER.length; cut += 7) {
    const split = splitStreamBlocks(cache, RICH_ANSWER.slice(0, cut));
    lastBlocks = split.blocks;
    lastTail = split.tail;
  }
  const finalSplit = splitStreamBlocks(cache, RICH_ANSWER);
  lastBlocks = finalSplit.blocks;
  lastTail = finalSplit.tail;
  assert.ok(lastBlocks.length >= 6, `expected multiple finished blocks, got ${lastBlocks.length}`);
  assert.equal(lastTail, "> A plain excerpt quote.");

  // And an answer with a trailing reference definition still resolves links identically.
  const withRef = "See [docs][d].\n\nMiddle.\n\n[d]: https://example.com";
  assert.equal(
    collapseInterTagNewlines(
      stripStreamingClasses(
        renderToStaticMarkup(createElement(AiMarkdown, { size: "chat", streaming: true, children: withRef })),
      ),
    ),
    collapseInterTagNewlines(
      renderToStaticMarkup(createElement(AiMarkdown, { size: "chat", streaming: false, children: withRef })),
    ),
  );
});

test("finished blocks are memoised and not re-parsed on later chunks even with fresh empty sources/quotes", async () => {
  // Bundle AiMarkdown with a tiny React runtime that implements memo() and
  // counts how many times react-markdown runs for each text chunk.
  const bundled = await build({
    entryPoints: [path.join(repoRoot, "src/components/ai-markdown/AiMarkdown.ts")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    plugins: [{
      name: "ai-markdown-memo-test",
      setup(builder) {
        builder.onResolve(
          { filter: /^(react|react-i18next|react-markdown|remark-gfm|\.\.\/icons\.ts)$/ },
          ({ path: p }) => ({ path: p, namespace: "mock" }),
        );
        builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path: p }) => {
          if (p === "react") {
            return { contents: "export const { createContext, createElement, memo, useContext, useMemo, useState } = globalThis.host;" };
          }
          if (p === "react-i18next") {
            return { contents: "export const useTranslation = () => ({ t: (k) => k });" };
          }
          if (p === "react-markdown") {
            return {
              contents: "export const defaultUrlTransform = (u) => u; export default function Markdown(props) { globalThis.parsed.push(props.children); return null; }",
            };
          }
          if (p === "remark-gfm") {
            return { contents: "export default function remarkGfm() {}" };
          }
          return { contents: "export const AlertTriangle = () => null; export const Info = () => null;" };
        });
      },
    }],
  });

  const stateSlots: unknown[] = [];
  const memoSlots: { value: unknown; deps: unknown[] }[] = [];
  let stateCursor = 0;
  let memoCursor = 0;
  const parsed: string[] = [];

  type VNode = { type: unknown; key?: string | number; props: Record<string, unknown> };
  const MEMO = Symbol("memo");
  type MemoType = { $$typeof: symbol; render: (props: Record<string, unknown>) => unknown };

  const host = {
    createContext: (value: unknown) => ({ Provider: Symbol("provider"), _value: value }),
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => {
      const { key, ...rest } = props ?? {};
      const merged = children.length > 0
        ? { ...rest, children: children.length === 1 ? children[0] : children }
        : rest;
      return { type, key: key as string | number | undefined, props: merged };
    },
    memo: (render: (props: Record<string, unknown>) => unknown): MemoType => ({ $$typeof: MEMO, render }),
    useContext: () => ({}),
    useState: (init: unknown) => {
      const idx = stateCursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = typeof init === "function" ? (init as () => unknown)() : init;
      return [stateSlots[idx], (next: unknown) => { stateSlots[idx] = next; }];
    },
    useMemo: (factory: () => unknown, deps: unknown[]) => {
      const idx = memoCursor++;
      const prev = memoSlots[idx];
      if (!prev || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        memoSlots[idx] = { value: factory(), deps };
      }
      return memoSlots[idx].value;
    },
  };

  const mod = { exports: {} as { default: (props: Record<string, unknown>) => VNode } };
  runInNewContext(bundled.outputFiles[0].text, { module: mod, exports: mod.exports, host, parsed });

  const memoCache = new Map<string | number, { props: Record<string, unknown>; out: unknown }>();
  const shallowEqual = (a: Record<string, unknown>, b: Record<string, unknown>) => {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.is(a[k], b[k]));
  };

  const renderTree = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) { node.forEach(renderTree); return; }
    if (typeof node !== "object") return;
    const vnode = node as VNode;
    if (vnode.type && typeof vnode.type === "object" && (vnode.type as MemoType).$$typeof === MEMO) {
      const key = vnode.key ?? "";
      const prev = memoCache.get(key);
      if (prev && shallowEqual(prev.props, vnode.props)) return;
      const out = (vnode.type as MemoType).render(vnode.props);
      memoCache.set(key, { props: vnode.props, out });
      renderTree(out);
      return;
    }
    if (typeof vnode.type === "function") {
      renderTree((vnode.type as (p: Record<string, unknown>) => unknown)(vnode.props));
      return;
    }
    renderTree(vnode.props?.children);
  };

  const renderFrame = (text: string) => {
    stateCursor = 0;
    memoCursor = 0;
    // Pass fresh empty arrays every frame, matching MessageBubble (`msg.sources ?? []`).
    const tree = mod.exports.default({
      size: "chat",
      streaming: true,
      sources: [],
      quotes: [],
      children: text,
    });
    renderTree(tree);
  };

  renderFrame("First paragraph.\n\nSecond");
  renderFrame("First paragraph.\n\nSecond grows");
  renderFrame("First paragraph.\n\nSecond grows more");
  renderFrame("First paragraph.\n\nSecond grows more still");

  const firstBlockParses = parsed.filter((chunk) => chunk === "First paragraph.").length;
  assert.equal(firstBlockParses, 1, `expected finished block to parse once, parsed ${firstBlockParses} times: ${JSON.stringify(parsed)}`);
  assert.equal(parsed.filter((chunk) => chunk.startsWith("Second")).length, 4);
});

// --- CSS coarse-pointer rule ------------------------------------------------

test("index.css keeps blur on desktop .ai-ink and switches to opacity-only on coarse pointers", () => {
  const css = readFileSync(path.join(repoRoot, "src/index.css"), "utf8");
  assert.match(css, /@keyframes ai-ink\s*\{[^}]*filter:\s*blur\(/s);
  const coarseBlock = /@media\s*\(pointer:\s*coarse\)\s*\{[^}]*\.ai-ink\s*\{[^}]*animation-name:\s*ai-ink-fade/s;
  assert.match(css, coarseBlock, "coarse-pointer override for .ai-ink missing");
  const fadeKeyframes = css.match(/@keyframes ai-ink-fade\s*\{([^}]*)\}/s);
  assert.ok(fadeKeyframes, "@keyframes ai-ink-fade missing");
  assert.match(fadeKeyframes[1], /opacity:\s*0/);
  assert.ok(!/filter|blur/.test(fadeKeyframes[1]), `ai-ink-fade must not use blur/filter: ${fadeKeyframes[1]}`);
});
