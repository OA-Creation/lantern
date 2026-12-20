import assert from "node:assert/strict";
import test from "node:test";
import { cardPosition, spreadSlot } from "../src/components/learning-card/placement.ts";
import { DEFAULT_CARD_DESIGN_CONFIG, getResponsiveLearningCardWidth } from "../src/components/learning-card/config.ts";
import { foldedEar, type FoldableCard } from "../src/pages/reader/answer-fold.ts";

(globalThis as { window?: unknown }).window = { innerWidth: 1600, innerHeight: 900 };

const reader = { left: 300, right: 1500, width: 1200, top: 50, bottom: 900, height: 850 };
const page = { left: 340, right: 1460, width: 1120, top: 95, bottom: 820, height: 725 };
const spread = { ...page, spreadLineHeight: 30 };
const word = (left: number) => ({
  anchorRect: { left, right: left + 40, width: 40, top: 600, bottom: 620, height: 20 },
});

test("the actual spread gutter decides the side even with a docked panel", () => {
  const left = cardPosition(word(890), reader, 480, 0, spread);
  assert.equal(left.left + 240, 620);
  assert.equal(left.top, page.top);
  const right = cardPosition(word(830), reader, 480, 0, spread);
  assert.equal(right.left + 240, 1180);
  assert.equal(right.top, page.top + 120);
});

test("right card leaves four current lines clear and grows only to the bottom margin", () => {
  for (const spreadLineHeight of [20, 31.5, 52]) {
    const pos = cardPosition(word(400), reader, 480, 0, { ...page, spreadLineHeight });
    assert.equal(pos.top, page.top + 4 * spreadLineHeight);
    assert.ok(pos.top + pos.maxHeight <= reader.bottom - 12);
  }
});

test("wide cards shrink inside a page and stacking never crosses the gutter", () => {
  const slot = spreadSlot(spread, reader.width)!;
  const width = getResponsiveLearningCardWidth("word", {
    ...DEFAULT_CARD_DESIGN_CONFIG.cards.word, widthMode: "wide",
  }, slot);
  assert.equal(width, 536);
  for (const index of [0, 1, 4]) {
    const left = cardPosition(word(1000), reader, width, index, spread);
    assert.ok(left.left + width < 900);
    assert.ok(left.left >= page.left);
  }
});

test("narrow readers and actual single pages keep the original placement", () => {
  const narrow = { ...reader, right: 1259, width: 959 };
  assert.equal(spreadSlot(page, reader.width), null);
  assert.equal(spreadSlot(spread, narrow.width), null);
  assert.deepEqual(cardPosition(word(410), narrow, 380, 0, spread),
    cardPosition(word(410), narrow, 380, 0, page));
});

test("the chip follows fold, answer completion, restore and another turn", () => {
  const card: FoldableCard = { id: "a", chip: "pending", loading: true };
  assert.equal(foldedEar([card]).chip, undefined);
  card.folded = true;
  assert.equal(foldedEar([card]).chip, "pending");
  card.loading = false;
  card.chip = "ready";
  assert.equal(foldedEar([card]).chip, "ready");
  card.folded = false;
  assert.equal(foldedEar([card]).chip, undefined);
  card.folded = true;
  assert.equal(foldedEar([card]).chip, "ready");
});

test("all folded answers must finish and failures never look ready", () => {
  const failed: FoldableCard = { id: "b", folded: true, chip: "failed" };
  assert.equal(foldedEar([failed, { id: "a", folded: true, loading: true }]).chip, "pending");
  assert.equal(foldedEar([failed, { id: "a", folded: true, chip: "ready" }]).chip, "failed");
  assert.equal(foldedEar([{ id: "a", folded: true, loading: true }]).chip, undefined);
});
