import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  placePreglossInText,
  type VisiblePregloss,
} from "../src/components/pregloss.ts";
import { SectionAidCache } from "../src/pages/reader/section-aids.ts";

function preglossItem(quote: string, extra: Partial<VisiblePregloss> = {}): VisiblePregloss {
  return {
    quote,
    lemma: quote.toLowerCase(),
    kind: "new_word",
    level: "C1",
    gloss: "释义",
    key: false,
    ...extra,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise<void>((yes) => setImmediate(yes));

interface AidItem {
  quote: string;
  gloss: string;
}

function makeBackend() {
  const calls: string[] = [];
  const pending = new Map<string, ReturnType<typeof deferred<AidItem[]>>>();
  const answer = (name: string) => (index: number) => {
    const key = `${name}:${index}`;
    calls.push(key);
    const d = deferred<AidItem[]>();
    pending.set(key, d);
    return d.promise;
  };
  return {
    calls,
    commands: { read: answer("read"), fill: answer("fill") },
    async give(key: string, items: AidItem[]) {
      const d = pending.get(key);
      assert.ok(d, `no pending ${key}`);
      d.resolve(items);
      await settle();
    },
    async fail(key: string) {
      const d = pending.get(key);
      assert.ok(d, `no pending ${key}`);
      d.reject(new Error("AI unavailable"));
      await settle();
    },
  };
}

test("S3: rare sense in a later EPUB chunk anchors to that chunk instead of page 1", () => {
  const page1 = "In the spring the orchard woke under a pale sun. ";
  const filler = "Ordinary narrative prose fills the middle pages of the chapter. ".repeat(40);
  const page8 = "Without warning the hound began to spring at the bird in the hedge.";
  const text = `${page1}${filler}${page8}`;
  const chunk2Start = page1.length + filler.length;

  const placed = placePreglossInText(text, [
    preglossItem("spring", {
      kind: "rare_sense",
      gloss: "猛扑",
      chunkCharStart: chunk2Start,
    }),
  ]);

  assert.equal(placed.length, 1);
  assert.equal(placed[0].ordinal, 1, "must pin to the second 'spring' in chunk 2, not page 1");
});

test("S3: whitespace-indented EPUB DOM text aligns with normalized backend chunkCharStart", () => {
  const block0 = "In the spring the meadow turned green.";
  const block1 = "Many quiet paragraphs followed across the afternoon.".repeat(12);
  const block2 = "At dusk the fox would spring across the narrow ditch.";
  // Pretty-printed XHTML text nodes carry indentation/newlines between blocks.
  const domText = `\n    ${block0}\n      \n    ${block1}\n      \n    ${block2}\n`;
  // Backend normalized stream: block0 (len) + 1 + block1 (len) + 1.
  const backendChunkStart = block0.length + 1 + block1.length + 1;

  const placed = placePreglossInText(domText, [
    preglossItem("spring", {
      kind: "rare_sense",
      gloss: "跃起",
      chunkCharStart: backendChunkStart,
    }),
  ]);

  assert.equal(placed.length, 1);
  assert.equal(placed[0].ordinal, 1);
});

test("S3: tolerance window absorbs slight minified-HTML negative offset drift", () => {
  const blocks = [
    "In the spring the lane was quiet.",
    ...Array.from({ length: 30 }, (_, i) => `Paragraph ${i} carries ordinary narrative text without target words.`),
  ];
  const tail = "spring suddenly from the reeds.";
  // Minified XHTML (`</p><p>`) omits spaces between blocks, shifting DOM text slightly earlier
  // than the backend's +1-per-block stream offset.
  const minifiedDomText = `${blocks.join("")}${tail}`;
  const backendTailStart = blocks.reduce((sum, b) => sum + b.length + 1, 0);

  const placed = placePreglossInText(minifiedDomText, [
    preglossItem("spring", {
      kind: "rare_sense",
      gloss: "猛然跳出",
      chunkCharStart: backendTailStart,
    }),
  ]);

  assert.equal(placed.length, 1);
  assert.equal(placed[0].ordinal, 1);
});

test("S3: multiple chunks with the same quote stay anchored and null chunkCharStart falls back cleanly", () => {
  const chunk0 = "A sheer drop lay beside the trail. ";
  const spacer = "Travelers walked carefully along the ridge. ".repeat(20);
  const chunk1 = "By sheer luck they kept their footing, a sheer miracle.";
  const text = `${chunk0}${spacer}${chunk1}`;
  const chunk1Start = chunk0.length + spacer.length;

  // Even when chunk 1's item arrives before chunk 0's, each lands on its own chunk.
  const anchored = placePreglossInText(text, [
    preglossItem("sheer", { gloss: "纯粹的", chunkCharStart: chunk1Start }),
    preglossItem("sheer", { gloss: "陡峭的", chunkCharStart: 0 }),
    preglossItem("sheer", { gloss: "十足的", chunkCharStart: chunk1Start }),
  ]);
  assert.deepEqual(
    anchored.map((entry) => [entry.item.gloss, entry.ordinal]),
    [
      ["纯粹的", 1],
      ["陡峭的", 0],
      ["十足的", 2],
    ],
  );

  // Legacy items without chunkCharStart fall back smoothly to global sequential matching.
  const legacy = placePreglossInText(text, [
    preglossItem("sheer", { chunkCharStart: null }),
    preglossItem("sheer"),
  ]);
  assert.deepEqual(legacy.map((entry) => entry.ordinal), [0, 1]);

  // Out-of-range chunkCharStart gracefully falls back to an unclaimed global match.
  const fallback = placePreglossInText("Only one sheer cliff stood ahead.", [
    preglossItem("sheer", { chunkCharStart: 50_000 }),
  ]);
  assert.deepEqual(fallback.map((entry) => entry.ordinal), [0]);
});

test("S4-3: successful prefetch stores next section and skips duplicate read/fill on turn", async () => {
  const cache = new SectionAidCache<AidItem>();
  const api = makeBackend();
  let redraws = 0;

  cache.request(4, api.commands, () => { redraws += 1; });
  await api.give("read:4", [{ quote: "alpha", gloss: "甲" }]);
  await api.give("fill:4", [{ quote: "alpha", gloss: "甲" }]);
  assert.deepEqual(api.calls, ["read:4", "fill:4", "fill:5"]);

  await api.give("fill:5", [{ quote: "beta", gloss: "乙" }]);
  assert.deepEqual(cache.get(5), [{ quote: "beta", gloss: "乙" }]);
  assert.equal(redraws, 1, "background prefetch does not redraw the current section");

  // Turning to section 5 uses the cached prefetch without re-running read:5 or fill:5,
  // and starts prefetching section 6 to keep lookahead rolling.
  cache.request(5, api.commands, () => { redraws += 1; });
  assert.deepEqual(api.calls, ["read:4", "fill:4", "fill:5", "fill:6"]);

  // Re-requesting section 5 does not issue any extra IPC.
  cache.request(5, api.commands, () => { redraws += 1; });
  assert.deepEqual(api.calls, ["read:4", "fill:4", "fill:5", "fill:6"]);
});

test("S4-3: failed prefetch does not mark next section requested, and empty prefetch deduplicates", async () => {
  const cache = new SectionAidCache<AidItem>();
  const api = makeBackend();

  cache.request(0, api.commands, () => {});
  await api.give("read:0", []);
  await api.give("fill:0", []);
  await api.fail("fill:1");

  // Since fill:1 failed, visiting section 1 retries read:1 and fill:1 normally.
  cache.request(1, api.commands, () => {});
  await api.give("read:1", []);
  await api.give("fill:1", []);
  assert.deepEqual(api.calls, ["read:0", "fill:0", "fill:1", "read:1", "fill:1", "fill:2"]);

  // An empty section 2 prefetch still marks section 2 requested.
  await api.give("fill:2", []);
  cache.request(2, api.commands, () => {});
  assert.deepEqual(api.calls, ["read:0", "fill:0", "fill:1", "read:1", "fill:1", "fill:2", "fill:3"]);
});

test("S4-3: reset({ keepDrawn: true }) discards stale in-flight prefetch while preserving drawn items", async () => {
  const cache = new SectionAidCache<AidItem>();
  const api = makeBackend();

  cache.request(0, api.commands, () => {});
  await api.give("read:0", [{ quote: "gaunt", gloss: "憔悴的" }]);
  await api.give("fill:0", [{ quote: "gaunt", gloss: "憔悴的" }]);
  assert.deepEqual(api.calls, ["read:0", "fill:0", "fill:1"]);

  cache.reset({ keepDrawn: true });
  // Stale prefetch resolving after reset must not populate section 1 or mark it requested.
  await api.give("fill:1", [{ quote: "stale", gloss: "旧" }]);
  assert.equal(cache.get(1), undefined);
  assert.deepEqual(cache.get(0), [{ quote: "gaunt", gloss: "憔悴的" }]);

  cache.request(1, api.commands, () => {});
  assert.equal(api.calls.at(-1), "read:1");
});

test("S4-3: PREGLOSS_CHANGED_EVENT resets preglossRef with keepDrawn: true", () => {
  const source = readFileSync(
    resolve(process.cwd(), "src/pages/reader/useFoliateAnnotations.ts"),
    "utf8",
  );
  const blockMatch = source.match(
    /window\.addEventListener\(PREGLOSS_CHANGED_EVENT,\s*onChanged\)/,
  );
  assert.ok(blockMatch, "PREGLOSS_CHANGED_EVENT listener must exist");
  const idx = blockMatch.index ?? 0;
  const snippet = source.slice(Math.max(0, idx - 260), idx + 80);
  assert.match(snippet, /preglossRef\.current\.reset\(\{\s*keepDrawn:\s*true\s*\}\)/);
});
