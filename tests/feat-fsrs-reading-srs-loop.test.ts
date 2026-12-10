import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import type { DictionaryWord } from "../src/hooks/useDictionary.ts";
import { mergeVocabWords, type MergedVocabEntry } from "../src/components/vocab/merge.ts";

interface FlashcardLoopHelpers {
  REVIEW_BATCH_SIZE: number;
  AGAIN_REINSERT_OFFSET: number;
  MAX_AGAIN_REINSERTS_PER_WORD: number;
  prioritizeDueEntries: (entries: MergedVocabEntry[]) => MergedVocabEntry[];
  splitReviewBatch: (
    entries: MergedVocabEntry[],
    batchSize?: number,
  ) => { batch: MergedVocabEntry[]; remaining: MergedVocabEntry[] };
  reinsertAgainCard: (
    queue: MergedVocabEntry[],
    currentIndex: number,
    reinsertCounts: Readonly<Record<string, number>>,
  ) => {
    nextQueue: MergedVocabEntry[];
    nextReinsertCounts: Record<string, number>;
    reinserted: boolean;
  };
  flashcardLoopCopy: (
    isZh: boolean,
    remainingCount: number,
    nextBatchSize: number,
  ) => {
    backlogHint: string;
    batchDoneTitle: string;
    batchDoneSub: string;
    continueNextBatch: string;
  };
}

const FLASHCARD_FILE = "src/pages/FlashcardReview.tsx";

function loadHelpersFromFlashcardReview(): FlashcardLoopHelpers {
  const source = readFileSync(FLASHCARD_FILE, "utf8");
  const tree = ts.createSourceFile(FLASHCARD_FILE, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const wantedVars = new Set([
    "REVIEW_BATCH_SIZE",
    "AGAIN_REINSERT_OFFSET",
    "MAX_AGAIN_REINSERTS_PER_WORD",
  ]);
  const wantedFns = new Set([
    "prioritizeDueEntries",
    "splitReviewBatch",
    "reinsertAgainCard",
    "flashcardLoopCopy",
  ]);
  const chunks: string[] = [];

  for (const stmt of tree.statements) {
    if (ts.isVariableStatement(stmt)) {
      const names = stmt.declarationList.declarations.map((d) => d.name.getText(tree));
      if (names.some((name) => wantedVars.has(name))) {
        chunks.push(stmt.getText(tree));
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name && wantedFns.has(stmt.name.text)) {
      chunks.push(stmt.getText(tree));
    }
  }

  assert.equal(chunks.length, wantedVars.size + wantedFns.size, "expected all flashcard loop helpers to exist");
  const script = `${chunks.join("\n\n")}\n({ REVIEW_BATCH_SIZE, AGAIN_REINSERT_OFFSET, MAX_AGAIN_REINSERTS_PER_WORD, prioritizeDueEntries, splitReviewBatch, reinsertAgainCard, flashcardLoopCopy })`;
  const transpiled = ts.transpile(script, { target: ts.ScriptTarget.ES2022 });
  return runInNewContext(transpiled, { Math, Number }) as FlashcardLoopHelpers;
}

function makeWord(index: number, overrides: Partial<DictionaryWord> = {}): DictionaryWord {
  const base = 1_750_000_000_000;
  return {
    id: `w-${index}`,
    book_id: "book-1",
    word: `word${index}`,
    definition: `definition ${index}`,
    context_sentence: `Here is word${index} in a real sentence.`,
    context_explanation: null,
    cfi: `epubcfi(/6/4!/4/2/${index})`,
    mastery: "learning",
    mastery_source: "manual",
    mastery_reason: null,
    list_status: "confirmed",
    source: "book",
    source_label: null,
    review_count: 1,
    next_review_at: base - (100 - index) * 60_000,
    review_interval_days: 3,
    last_reviewed_at: base - 4 * 86_400_000,
    last_review_rating: "good",
    created_at: base - index * 1_000,
    updated_at: base - index * 1_000,
    book_title: "Quiet Book",
    chapter: "Chapter 1",
    ...overrides,
  };
}

function makeEntries(count: number, mapOverrides?: (i: number) => Partial<DictionaryWord>): MergedVocabEntry[] {
  const rows: DictionaryWord[] = [];
  for (let i = 0; i < count; i += 1) {
    rows.push(makeWord(i, mapOverrides?.(i)));
  }
  return mergeVocabWords(rows);
}

const helpers = loadHelpersFromFlashcardReview();

describe("I3-2: Again dynamic reinsertion within the active round", () => {
  it("reinserts a lapsed card at min(index + 4, queue.length) as a cloned instance", () => {
    const queue = makeEntries(10);
    const first = helpers.reinsertAgainCard(queue, 0, {});

    assert.equal(first.reinserted, true);
    assert.equal(first.nextQueue.length, 11);
    assert.equal(first.nextQueue[4].key, queue[0].key);
    assert.notEqual(first.nextQueue[4], queue[0], "must clone entry so same-card resets cleanly");
    assert.deepEqual(
      Array.from(first.nextQueue.slice(1, 4), (e) => e.key),
      ["word1", "word2", "word3"],
      "3 cards sit between the lapsed card and its retest",
    );
    assert.equal(first.nextReinsertCounts[queue[0].key], 1);
  });

  it("clamps reinsertion to the end of the queue when fewer than 4 cards remain", () => {
    const queue = makeEntries(3);
    const result = helpers.reinsertAgainCard(queue, 2, {});

    assert.equal(result.reinserted, true);
    assert.equal(result.nextQueue.length, 4);
    assert.equal(result.nextQueue[3].key, "word2");
    assert.notEqual(result.nextQueue[3], queue[2]);
  });

  it("caps reinserts to 2 per word in a single round to prevent infinite loops", () => {
    const queue = makeEntries(1);
    const r1 = helpers.reinsertAgainCard(queue, 0, {});
    assert.equal(r1.reinserted, true);
    assert.equal(r1.nextQueue.length, 2);

    const r2 = helpers.reinsertAgainCard(r1.nextQueue, 1, r1.nextReinsertCounts);
    assert.equal(r2.reinserted, true);
    assert.equal(r2.nextQueue.length, 3);
    assert.equal(r2.nextReinsertCounts.word0, 2);

    const r3 = helpers.reinsertAgainCard(r2.nextQueue, 2, r2.nextReinsertCounts);
    assert.equal(r3.reinserted, false);
    assert.equal(r3.nextQueue.length, 3);
    assert.equal(r3.nextReinsertCounts.word0, 2);
  });

  it("tracks per-word reinsert caps independently across different words", () => {
    const queue = makeEntries(5);
    let currentQueue = queue;
    let counts: Record<string, number> = {};

    for (let step = 0; step < 2; step += 1) {
      const res = helpers.reinsertAgainCard(currentQueue, 0, counts);
      assert.equal(res.reinserted, true);
      currentQueue = res.nextQueue;
      counts = res.nextReinsertCounts;
    }

    const otherWord = helpers.reinsertAgainCard(currentQueue, 1, counts);
    assert.equal(otherWord.reinserted, true);
    assert.equal(otherWord.nextReinsertCounts.word0, 2);
    assert.equal(otherWord.nextReinsertCounts.word1, 1);
  });
});

describe("I3-3: Backlog batching (20 cards per gentle round)", () => {
  it("prioritizes the most overdue entries first without mutating input", () => {
    const base = 1_750_000_000_000;
    const entries = makeEntries(3, (i) => ({
      next_review_at: i === 0 ? base - 1_000 : i === 1 ? base - 10_000 : base - 5_000,
    }));
    const prioritized = helpers.prioritizeDueEntries(entries);

    assert.deepEqual(
      Array.from(prioritized, (e) => e.key),
      ["word1", "word2", "word0"],
    );
    assert.deepEqual(
      Array.from(entries, (e) => e.key),
      ["word0", "word1", "word2"],
      "input array stays untouched",
    );
  });

  it("splits a 248-card backlog into a 20-card active batch and 228 remaining", () => {
    const due = makeEntries(248);
    const { batch, remaining } = helpers.splitReviewBatch(due);

    assert.equal(helpers.REVIEW_BATCH_SIZE, 20);
    assert.equal(batch.length, 20);
    assert.equal(remaining.length, 228);
    assert.equal(batch[0].key, "word0");
    assert.equal(remaining[0].key, "word20");
  });

  it("leaves queues of 20 or fewer cards unsplit", () => {
    const due = makeEntries(20);
    const { batch, remaining } = helpers.splitReviewBatch(due);

    assert.equal(batch.length, 20);
    assert.equal(remaining.length, 0);
  });

  it("drains multi-batch queues cleanly in sequential 20-card rounds", () => {
    let remaining = makeEntries(45);
    const sizes: number[] = [];
    while (remaining.length > 0) {
      const split = helpers.splitReviewBatch(remaining);
      sizes.push(split.batch.length);
      remaining = split.remaining;
    }
    assert.deepEqual(sizes, [20, 20, 5]);
  });

  it("formats Chinese and English batch copy clearly", () => {
    const zh = helpers.flashcardLoopCopy(true, 228, 20);
    assert.equal(zh.backlogHint, "还有 228 词待复习");
    assert.equal(zh.continueNextBatch, "继续下一组（20 词）");

    const en = helpers.flashcardLoopCopy(false, 12, 12);
    assert.equal(en.backlogHint, "12 more waiting");
    assert.equal(en.continueNextBatch, "Continue next batch (12)");
  });
});

describe("I3-1 & FlashcardReview.tsx wiring invariants", () => {
  const source = readFileSync(FLASHCARD_FILE, "utf8");

  it("jumps back to the source book and CFI through the standard useOpenBook hook", () => {
    assert.match(source, /import\s+\{\s*useOpenBook\s*\}\s+from\s+"\.\.\/hooks\/useOpenBook"/);
    assert.match(source, /openInReader\(reviewRow\.book_id,\s*\{\s*cfi:\s*reviewRow\.cfi\s*\?\?\s*undefined\s*\}\)/);
    assert.match(source, /title=\{sourceJumpLabel\}/);
    assert.match(source, /aria-label=\{sourceJumpLabel\}/);
  });

  it("includes reviewIndex in the card-reset effect so a reinserted tail card resets to question face", () => {
    assert.match(source, /\},\s*\[reviewComplete,\s*reviewing,\s*reviewIndex\]\);/);
  });

  it("wires Again reinsertion and next-batch continuation into FlashcardReview", () => {
    assert.match(source, /if\s*\(rating === "again"\)\s*\{[\s\S]*?reinsertAgainCard\(/);
    assert.match(source, /onClick=\{startNextBatch\}/);
  });
});
