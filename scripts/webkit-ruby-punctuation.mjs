/**
 * Verify in Playwright WebKit that pregloss/saved `<ruby>` annotations stay on
 * the same line as their touching punctuation when wrapped by
 * `bindPunctuationToRuby` (Group A), alongside an unwrapped control (Group B)
 * that demonstrates WebKit's inline-block line-break behaviour.
 *
 * Run:
 *   node scripts/webkit-ruby-punctuation.mjs
 *   NODE_PATH=/path/to/node_modules node scripts/webkit-ruby-punctuation.mjs
 *   SHOT=/tmp/webkit-ruby-260.png node scripts/webkit-ruby-punctuation.mjs
 *
 * Requires `playwright` or `playwright-core` to be resolvable via `require()`
 * (set `NODE_PATH` if Playwright is installed outside this workspace).
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pw = (() => {
  try {
    return require("playwright");
  } catch {
    return require("playwright-core");
  }
})();

const WIDTH_MIN = 240;
const WIDTH_MAX = 420;
const WIDTH_STEP = 4;
const SHOT_WIDTH = 260;
const TOP_TOLERANCE_PX = 1;

// Mirrors `passiveVocabRubyCss()` in src/components/passive-vocab.ts verbatim.
const PASSIVE_VOCAB_RUBY_CSS = `
  ruby[data-passive-vocab-root] {
    display: inline-block;
    position: relative;
    margin-top: max(0.72em, 13px);
    line-height: 1;
    text-indent: 0;
    ruby-position: over;
  }
  ruby[data-passive-vocab-root]::before {
    content: attr(data-passive-vocab-ruby-text);
    position: absolute;
    bottom: calc(100% + 0.1em);
    left: 50%;
    transform: translateX(calc(-50% + var(--lantern-passive-vocab-shift, 0px)));
    white-space: nowrap;
    text-indent: 0;
    color: inherit;
    opacity: .55;
    font: 400 max(10.5px, 0.5em)/1.1 system-ui, sans-serif;
    pointer-events: none;
    -webkit-user-select: none;
    user-select: none;
  }
  [data-passive-vocab-nowrap] > ruby[data-passive-vocab-root] {
    white-space: normal;
  }
  ruby[data-passive-vocab-kind="saved"] {
    border-bottom: 1px dotted currentColor;
    border-bottom-color: color-mix(in srgb, currentColor 45%, transparent);
  }
  ruby[data-passive-vocab-kind="pregloss"]::before {
    opacity: .38;
  }
`;

function rubyTag(word, gloss, kind = "pregloss") {
  return `<ruby class="lantern-passive-vocab-ruby" data-passive-vocab-root="" data-cfi-transparent="" data-passive-vocab-ruby-text="${gloss}" data-passive-vocab-kind="${kind}">${word}</ruby>`;
}

// English prose with multiple pregloss (and one saved) rubies covering trailing
// `.`, `,`, `"`, `”`, `)`, `;`, `!`, `?`, `.”`, `),` and leading `“`, `"`, `(`.
const FIXTURE_PARAGRAPHS = `
  <p>
    At dusk the harbour looked strangely ${rubyTag("clandestine", "隐秘的")}.
    Even the fog felt ${rubyTag("ephemeral", "短暂的")}, drifting past lamps
    that left the whole quay softly ${rubyTag("melancholy", "忧郁的", "saved")}.
  </p>
  <p>
    Our guide remained “${rubyTag("taciturn", "寡言的")}” whenever asked about
    the old "${rubyTag("resilient", "有韧性的")}" bridge winding through the
    stone ${rubyTag("labyrinth", "迷宫")}.”
  </p>
  <p>
    By sheer (${rubyTag("serendipity", "巧合")}) we found a narrow passage that
    seemed ${rubyTag("ubiquitous", "无处不在的")}; the inscription above it was
    surprisingly ${rubyTag("eloquent", "雄辩的")}! Could any map be more
    ${rubyTag("pragmatic", "务实的")}?
  </p>
  <p>
    “${rubyTag("nostalgia", "怀旧")} is rarely tidy,” she wrote in her
    (${rubyTag("ambivalent", "矛盾的")} notes that grew increasingly
    ${rubyTag("fastidious", "挑剔的")}), warning that haste proves
    ${rubyTag("pernicious", "有害的")}.
  </p>
`;

function buildHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <style>
    body {
      margin: 0;
      padding: 0;
      background: #F2E9D8;
      color: #3B3325;
      font-family: Georgia, "Times New Roman", serif;
      font-size: 18px;
      line-height: 1.6;
    }
    #stage {
      display: inline-block;
      padding: 20px 16px;
      background: #F2E9D8;
    }
    #content {
      box-sizing: content-box;
      width: ${WIDTH_MIN}px;
    }
    #content p {
      margin: 0 0 1em 0;
    }
    #content p:last-child {
      margin-bottom: 0;
    }
    ${PASSIVE_VOCAB_RUBY_CSS}
  </style>
</head>
<body>
  <div id="stage">
    <main id="content">${FIXTURE_PARAGRAPHS}</main>
  </div>
</body>
</html>`;
}

/**
 * Runs inside the WebKit page: wraps every `<ruby>` and its touching
 * punctuation in a `white-space: nowrap` span using the exact algorithm from
 * `bindPunctuationToRuby` in src/components/passive-vocab.ts.
 */
function applyBindPunctuationInPage() {
  const PASSIVE_VOCAB_NOWRAP_ATTRIBUTE = "data-passive-vocab-nowrap";
  const PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE = "data-cfi-transparent";
  const TRAILING_PUNCTUATION = /^[.,;:!?…”’)\]»"'—–]+/;
  const LEADING_PUNCTUATION = /[“‘([«"']+$/;

  function boundPunctuation(before, after) {
    return {
      lead: LEADING_PUNCTUATION.exec(before)?.[0].length ?? 0,
      trail: TRAILING_PUNCTUATION.exec(after)?.[0].length ?? 0,
    };
  }

  function bindPunctuationToRuby(doc, ruby) {
    const previous = ruby.previousSibling;
    const next = ruby.nextSibling;
    const before = previous?.nodeType === 3 ? previous.data : "";
    const after = next?.nodeType === 3 ? next.data : "";
    const { lead, trail } = boundPunctuation(before, after);
    if (!lead && !trail) return false;
    const span = doc.createElement("span");
    span.setAttribute(PASSIVE_VOCAB_NOWRAP_ATTRIBUTE, "");
    span.setAttribute(PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE, "");
    span.style.whiteSpace = "nowrap";
    ruby.before(span);
    if (lead) span.append(previous.splitText(before.length - lead));
    span.append(ruby);
    if (trail) {
      const text = next;
      if (trail < text.data.length) text.splitText(trail);
      span.append(text);
    }
    return true;
  }

  const rubies = Array.from(document.querySelectorAll("#content ruby[data-passive-vocab-root]"));
  let wrapped = 0;
  for (const ruby of rubies) {
    if (bindPunctuationToRuby(document, ruby)) wrapped += 1;
  }
  return { totalRubies: rubies.length, wrapped };
}

/**
 * Runs inside the WebKit page at a given container width: measures every
 * ruby + touching punctuation pair using Range.getClientRects().
 */
function measurePairsAtWidthInPage({ width, tolerance }) {
  const TRAILING_PUNCTUATION = /^[.,;:!?…”’)\]»"'—–]+/;
  const LEADING_PUNCTUATION = /[“‘([«"']+$/;

  function boundPunctuation(before, after) {
    return {
      lead: LEADING_PUNCTUATION.exec(before)?.[0].length ?? 0,
      trail: TRAILING_PUNCTUATION.exec(after)?.[0].length ?? 0,
    };
  }

  function charRect(textNode, offset, pickLast = false) {
    const range = document.createRange();
    range.setStart(textNode, offset);
    range.setEnd(textNode, offset + 1);
    const rects = Array.from(range.getClientRects()).filter(
      (rect) => Number.isFinite(rect.top) && rect.width > 0 && rect.height > 0,
    );
    return (pickLast ? rects[rects.length - 1] : rects[0]) ?? null;
  }

  function textNodesInside(element) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let current = walker.nextNode();
    while (current) {
      if (current.data.length > 0) nodes.push(current);
      current = walker.nextNode();
    }
    return nodes;
  }

  const content = document.getElementById("content");
  content.style.width = `${width}px`;
  // Force synchronous layout before taking Range rects.
  void content.offsetHeight;

  const rubies = Array.from(content.querySelectorAll("ruby[data-passive-vocab-root]"));
  const breaks = [];
  let pairCount = 0;

  for (const ruby of rubies) {
    const baseNodes = textNodesInside(ruby);
    if (baseNodes.length === 0) continue;
    const firstBaseNode = baseNodes[0];
    const lastBaseNode = baseNodes[baseNodes.length - 1];
    const word = baseNodes.map((n) => n.data).join("");

    const prev = ruby.previousSibling;
    const next = ruby.nextSibling;
    const before = prev?.nodeType === 3 ? prev.data : "";
    const after = next?.nodeType === 3 ? next.data : "";
    const { lead, trail } = boundPunctuation(before, after);

    if (trail > 0) {
      pairCount += 1;
      const baseRect = charRect(lastBaseNode, lastBaseNode.data.length - 1, true);
      const punctRun = after.slice(0, trail);
      for (let i = 0; i < trail; i += 1) {
        const punctRect = charRect(next, i, false);
        const missing = !baseRect || !punctRect;
        const topMismatch = !missing && Math.abs(punctRect.top - baseRect.top) > tolerance;
        const wrappedToNewLine = !missing && punctRect.left < baseRect.right - tolerance;
        if (missing || topMismatch || wrappedToNewLine) {
          breaks.push({
            width,
            word,
            side: "trailing",
            punct: punctRun,
            char: after[i],
            baseTop: baseRect ? baseRect.top : null,
            punctTop: punctRect ? punctRect.top : null,
            baseRight: baseRect ? baseRect.right : null,
            punctLeft: punctRect ? punctRect.left : null,
          });
          break;
        }
      }
    }

    if (lead > 0) {
      pairCount += 1;
      const baseRect = charRect(firstBaseNode, 0, false);
      const leadStart = before.length - lead;
      const punctRun = before.slice(leadStart);
      for (let i = leadStart; i < before.length; i += 1) {
        const punctRect = charRect(prev, i, true);
        const missing = !baseRect || !punctRect;
        const topMismatch = !missing && Math.abs(baseRect.top - punctRect.top) > tolerance;
        const wrappedToNewLine = !missing && baseRect.left < punctRect.right - tolerance;
        if (missing || topMismatch || wrappedToNewLine) {
          breaks.push({
            width,
            word,
            side: "leading",
            punct: punctRun,
            char: before[i],
            baseTop: baseRect ? baseRect.top : null,
            punctTop: punctRect ? punctRect.top : null,
            punctRight: punctRect ? punctRect.right : null,
            baseLeft: baseRect ? baseRect.left : null,
          });
          break;
        }
      }
    }
  }

  return { pairCount, breaks };
}

function formatTop(value) {
  return value === null ? "null" : value.toFixed(2);
}

async function runGroup(page, { name, wrap, widths, shotPath }) {
  await page.setContent(buildHtml(), { waitUntil: "load" });
  if (wrap) {
    const info = await page.evaluate(applyBindPunctuationInPage);
    if (info.totalRubies === 0 || info.wrapped !== info.totalRubies) {
      throw new Error(
        `Group ${name}: expected all ${info.totalRubies} rubies to be wrapped by bindPunctuationToRuby, got ${info.wrapped}`,
      );
    }
  }

  const allBreaks = [];
  let pairsPerWidth = 0;

  for (const width of widths) {
    const result = await page.evaluate(measurePairsAtWidthInPage, {
      width,
      tolerance: TOP_TOLERANCE_PX,
    });
    pairsPerWidth = result.pairCount;
    for (const item of result.breaks) allBreaks.push(item);

    if (shotPath && width === SHOT_WIDTH) {
      fs.mkdirSync(path.dirname(path.resolve(shotPath)), { recursive: true });
      await page.locator("#stage").screenshot({ path: shotPath });
      console.log(`SHOT [A] saved ${SHOT_WIDTH}px capture to ${shotPath}`);
    }
  }

  return { pairsPerWidth, breaks: allBreaks };
}

async function main() {
  const widths = [];
  for (let w = WIDTH_MIN; w <= WIDTH_MAX; w += WIDTH_STEP) widths.push(w);

  const shotPath = process.env.SHOT?.trim() || "";
  const browser = await pw.webkit.launch({ headless: true });

  try {
    const context = await browser.newContext({ viewport: { width: 520, height: 1200 } });
    const page = await context.newPage();

    const groupA = await runGroup(page, {
      name: "A",
      wrap: true,
      widths,
      shotPath,
    });
    const groupB = await runGroup(page, {
      name: "B",
      wrap: false,
      widths,
      shotPath: "",
    });

    if (groupB.breaks.length > 0) {
      console.log(
        `CONTROL [B] (unwrapped): detected ${groupB.breaks.length} punctuation line-break(s) across ${widths.length} widths:`,
      );
      for (const b of groupB.breaks) {
        console.log(
          `  width=${b.width}px word="${b.word}" (${b.side} "${b.punct}") baseTop=${formatTop(b.baseTop)} punctTop=${formatTop(b.punctTop)}`,
        );
      }
    } else {
      console.log(
        `CONTROL [B] (unwrapped): 0 punctuation line-breaks observed across ${widths.length} widths`,
      );
    }

    if (groupA.breaks.length > 0) {
      console.error(
        `FAIL [A] (nowrap): ${groupA.breaks.length} punctuation line-break(s) found:`,
      );
      for (const f of groupA.breaks) {
        console.error(
          `  width=${f.width}px word="${f.word}" (${f.side} "${f.punct}") baseTop=${formatTop(f.baseTop)} punctTop=${formatTop(f.punctTop)}`,
        );
      }
      process.exitCode = 1;
      return;
    }

    const totalChecks = widths.length * groupA.pairsPerWidth;
    console.log(
      `PASS [A] (nowrap): 0 breaks across ${widths.length} widths (${WIDTH_MIN}..${WIDTH_MAX}px step ${WIDTH_STEP}px), ${groupA.pairsPerWidth} pairs/width (${totalChecks} checks total).`,
    );
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
