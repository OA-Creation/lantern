import assert from "node:assert/strict";
import test from "node:test";

import type { TextBookBlock } from "../src/components/text-book-location.ts";
import {
  buildTextBookSegments,
  chapterSegmentRange,
  desiredTextBookWindow,
  needsTailColumn,
  nextTextBookWindow,
  paginatedSpreads,
  segmentIndexAtOffset,
  unindentedBlockStarts,
} from "../src/components/text-book-window.ts";

function block(kind: "heading" | "paragraph", start: number, length: number, startsPage = false): TextBookBlock {
  return {
    kind,
    text: "x".repeat(length),
    source_start: start,
    source_end: start + length,
    source_spans: [{ rendered_start: 0, source_start: start, length }],
    ...(kind === "heading" ? { depth: 0, starts_page: startsPage } : {}),
  };
}

/** `chapters` chapters, each a page-starting heading and `paragraphs` paragraphs of `size` characters. */
function book(chapters: number, paragraphs: number, size: number): TextBookBlock[] {
  const blocks: TextBookBlock[] = [];
  let offset = 0;
  for (let chapter = 0; chapter < chapters; chapter += 1) {
    blocks.push(block("heading", offset, 10, true));
    offset += 11;
    for (let paragraph = 0; paragraph < paragraphs; paragraph += 1) {
      blocks.push(block("paragraph", offset, size));
      offset += size + 1;
    }
  }
  return blocks;
}

test("segments start at page-starting headings, which is where the paginated layout already breaks", () => {
  const blocks = book(3, 4, 100);
  const segments = buildTextBookSegments(blocks);
  assert.equal(segments.length, 3);
  assert.deepEqual(segments.map((segment) => segment.firstBlock), [0, 5, 10]);
  assert.deepEqual(segments.map((segment) => segment.chapter), [0, 1, 2]);
  assert.ok(segments.every((segment) => segment.hard));
  assert.equal(segments[2].endBlock, blocks.length);
  assert.equal(segments[2].end, blocks[blocks.length - 1].source_end);
  // A heading that does not start a page does not start a segment.
  const nested = [block("heading", 0, 5, true), block("paragraph", 6, 50), block("heading", 57, 5, false), block("paragraph", 63, 50)];
  assert.equal(buildTextBookSegments(nested).length, 1);
});

test("a chapter longer than the soft limit is cut at paragraph boundaries within the same chapter", () => {
  const blocks = book(2, 10, 1000);
  const segments = buildTextBookSegments(blocks, 3000);
  assert.ok(segments.length > 2);
  assert.ok(segments.every((segment) => segment.end - segment.start <= 3000 + 1001));
  const soft = segments.filter((segment) => !segment.hard);
  assert.ok(soft.length > 0);
  assert.ok(soft.every((segment) => blocks[segment.firstBlock].kind === "paragraph"));
  // Every soft segment stays in its chapter's page count.
  const chapters = new Set(segments.map((segment) => segment.chapter));
  assert.deepEqual([...chapters], [0, 1]);
  const range = chapterSegmentRange(segments, segments.findIndex((segment) => segment.chapter === 1) + 1);
  assert.equal(segments[range.first].chapter, 1);
  assert.equal(segments[range.first].hard, true);
  assert.equal(range.last, segments.length - 1);
  // A headingless book is one chapter of soft segments.
  const plain = Array.from({ length: 50 }, (_, index) => block("paragraph", index * 101, 100));
  const plainSegments = buildTextBookSegments(plain, 1000);
  assert.equal(plainSegments.length, 5);
  assert.deepEqual(chapterSegmentRange(plainSegments, 3), { first: 0, last: 4 });
});

test("the window holds the reader's segment and a margin of text on each side", () => {
  const segments = buildTextBookSegments(book(100, 10, 200));
  const middle = segments[50].start + 500;
  const window = desiredTextBookWindow(segments, middle, 3000);
  assert.ok(window.lo < 50 && window.hi > 50);
  assert.ok(middle - segments[window.lo].start >= 3000);
  assert.ok(segments[window.hi].end - middle >= 3000);
  assert.ok(middle - segments[window.lo + 1].start < 3000);
  assert.ok(segments[window.hi - 1].end - middle < 3000);
  assert.deepEqual(desiredTextBookWindow(segments, 0, 3000).lo, 0);
  assert.equal(desiredTextBookWindow(segments, segments[99].end, 3000).hi, 99);
  assert.equal(segmentIndexAtOffset(segments, segments[7].start), 7);
  assert.equal(segmentIndexAtOffset(segments, segments[7].start - 1), 6);
});

test("reading on keeps the window until a margin runs low, and grows it on that side only", () => {
  const segments = buildTextBookSegments(book(100, 10, 200));
  const options = { margin: 3000, minMargin: 1500, trim: 9000 };
  const start = segments[50].start + 500;
  const window = desiredTextBookWindow(segments, start, options.margin);
  assert.equal(nextTextBookWindow(segments, window, start, options), null);
  assert.equal(nextTextBookWindow(segments, window, start + 600, options), null);
  // Near the end of the window: it grows forward and keeps its front.
  const late = segments[window.hi].end - 1000;
  const grown = nextTextBookWindow(segments, window, late, options);
  assert.ok(grown);
  assert.equal(grown.lo, window.lo);
  assert.ok(grown.hi > window.hi);
  // Far past the front: the front is trimmed.
  let current = window;
  let offset = start;
  for (let step = 0; step < 40; step += 1) {
    offset += 500;
    current = nextTextBookWindow(segments, current, offset, options) ?? current;
    assert.ok(segmentIndexAtOffset(segments, offset) >= current.lo);
    assert.ok(segmentIndexAtOffset(segments, offset) <= current.hi);
    assert.ok(offset - segments[current.lo].end < options.trim + 2210);
  }
  // A jump far away moves the whole window.
  const jumped = nextTextBookWindow(segments, current, segments[5].start, options);
  assert.ok(jumped);
  assert.ok(jumped.hi < current.lo);
  assert.equal(jumped.lead, current.lead);
});

test("first-line indents are decided exactly as the whole-book renderer decided them", () => {
  const chunks = [
    { blocks: [block("heading", 0, 5, true), block("paragraph", 6, 10), block("paragraph", 17, 10)] },
    { blocks: [block("paragraph", 28, 10), block("heading", 39, 5, true), block("paragraph", 45, 10)] },
    { blocks: [block("paragraph", 56, 10)] },
  ];
  assert.deepEqual([...unindentedBlockStarts(chunks)].sort((a, b) => a - b), [6, 45]);
  const noHeading = [{ blocks: [block("paragraph", 0, 10), block("paragraph", 11, 10)] }];
  assert.deepEqual([...unindentedBlockStarts(noHeading)], [0]);
});

/**
 * A two-page paginated scroller as WebKit lays it out (measured in the Tart
 * VM: 42 columns of 720px scroll 30211px wide): the scroll width stops at the
 * last column's text, a padding short of its page, rounded down to a whole
 * pixel, and `scrollTo` clamps. Turns and the settle snap run as
 * `TextBookReader` runs them. `tail` is the fix: the block that closes the
 * book starts a column of its own when `needsTailColumn` says so.
 */
function twoPageScroller(contentColumns: number, tail: boolean, clientWidth = 1440) {
  const slot = clientWidth / 2;
  const padding = 29;
  let tailShown = false;
  let scrollLeft = 0;
  const scrollWidth = () => Math.floor((contentColumns + (tailShown ? 1 : 0)) * slot - padding);
  const scrollTo = (left: number) => {
    scrollLeft = Math.min(Math.max(0, left), Math.max(0, scrollWidth() - clientWidth));
  };
  const fit = () => {
    if (tail) tailShown = needsTailColumn(scrollWidth(), clientWidth, 2, tailShown);
  };
  const scrollToSpread = (spread: number) => {
    const maximum = Math.max(0, Math.ceil(scrollWidth() / clientWidth) - 1);
    scrollTo(Math.min(maximum, Math.max(0, spread)) * clientWidth);
  };
  const turn = (direction: -1 | 1) => {
    fit();
    scrollToSpread(Math.round(scrollLeft / clientWidth) + direction);
    // The 140 ms settle snap.
    fit();
    scrollToSpread(Math.round(scrollLeft / clientWidth));
  };
  /** The content columns whose text is wholly on screen. */
  const visible = () => {
    const out: number[] = [];
    for (let column = 0; column < contentColumns; column += 1) {
      const left = column * slot + padding - scrollLeft;
      if (left >= -1 && left + slot - 2 * padding <= clientWidth + 1) out.push(column);
    }
    return out;
  };
  return { turn, visible, scrollLeft: () => scrollLeft, clientWidth, padding };
}

test("two pages a screen, an odd number of columns: the last page is reached and turning back retraces", () => {
  for (const clientWidth of [1440, 1185]) {
    for (const columns of [3, 7, 9, 15, 23, 43]) {
      // The bug: the scroller ends half a spread short, the snap rounds it
      // back to the spread before, and the last column never shows.
      const before = twoPageScroller(columns, false, clientWidth);
      for (let step = 0; step < columns; step += 1) before.turn(1);
      assert.ok(!before.visible().includes(columns - 1), `${columns} columns: the bug model reproduces`);
      assert.equal(before.scrollLeft(), ((columns - 3) / 2) * clientWidth);

      const scroller = twoPageScroller(columns, true, clientWidth);
      const forward: number[][] = [scroller.visible()];
      for (let step = 0; step < columns; step += 1) {
        scroller.turn(1);
        forward.push(scroller.visible());
      }
      const spreads = (columns + 1) / 2;
      assert.deepEqual(forward[spreads - 1], [columns - 1], `${columns} columns: the last page shows, alone on its spread`);
      // Where an even book's last spread lands too: a padding short of whole.
      assert.ok(Math.abs(scroller.scrollLeft() - (spreads - 1) * clientWidth) <= scroller.padding + 1);
      // Turning on at the end stays there.
      assert.deepEqual(forward[forward.length - 1], [columns - 1]);
      // Back to the start through the same spreads, each page on its side.
      for (let spread = spreads - 2; spread >= 0; spread -= 1) {
        scroller.turn(-1);
        assert.deepEqual(scroller.visible(), [spread * 2, spread * 2 + 1], `${columns} columns: back to spread ${spread}`);
        assert.equal(scroller.scrollLeft(), spread * clientWidth);
      }
    }
  }
});

test("an even number of columns, or one page a screen, adds no empty page", () => {
  for (const columns of [2, 4, 12, 42]) {
    const before = twoPageScroller(columns, false);
    const after = twoPageScroller(columns, true);
    for (let step = 0; step < columns; step += 1) {
      before.turn(1);
      after.turn(1);
      assert.equal(after.scrollLeft(), before.scrollLeft(), `${columns} columns: turns land where they did`);
    }
    assert.deepEqual(after.visible(), [columns - 2, columns - 1]);
  }
  assert.equal(needsTailColumn(9 * 800 - 29, 800, 1, false), false);
  // Once shown, the empty column is counted out again: no flip-flop.
  assert.equal(needsTailColumn(44 * 720 - 29, 1440, 2, true), true);
  assert.equal(needsTailColumn(44 * 720 - 29, 1440, 2, false), false);
  assert.equal(needsTailColumn(43 * 720 - 29, 1440, 2, false), true);
});

test("mid-book, a turn onto a spread the scroller cannot show whole grows the window first", () => {
  // Measured in the Tart VM: 43 columns of 720px scroll 30931px wide.
  assert.deepEqual(paginatedSpreads(43 * 720 - 29, 1440, 2), { columns: 43, lastReachable: 20 });
  // Even, but a padding short: spread 20 cannot be shown whole either.
  assert.deepEqual(paginatedSpreads(42 * 720 - 29, 1440, 2), { columns: 42, lastReachable: 19 });
  assert.deepEqual(paginatedSpreads(42 * 720, 1440, 2), { columns: 42, lastReachable: 20 });
  assert.deepEqual(paginatedSpreads(Math.floor(9 * (1185 / 2)), 1185, 2), { columns: 9, lastReachable: 3 });
  // Narrower than a screen still holds one spread.
  assert.deepEqual(paginatedSpreads(1185, 1185, 2), { columns: 2, lastReachable: 0 });
  assert.deepEqual(paginatedSpreads(7 * 800 - 29, 800, 1), { columns: 7, lastReachable: 5 });
});

/**
 * Paginated scroller where each column owns its full page slot (`column-gap: 0`
 * and horizontal gutters inside `<section>`), so WebKit's `scrollWidth` reaches
 * the full end of the last column slot (`Math.round(totalColumns * slot)`).
 */
function fullSlotScroller(
  contentColumns: number,
  pageColumns: 1 | 2,
  clientWidth: number,
  padding: number,
) {
  const slot = clientWidth / pageColumns;
  let tailShown = false;
  let scrollLeft = 0;
  const scrollWidth = () => Math.round((contentColumns + (tailShown ? 1 : 0)) * slot);
  const scrollTo = (left: number) => {
    scrollLeft = Math.min(Math.max(0, left), Math.max(0, scrollWidth() - clientWidth));
  };
  const fit = () => {
    tailShown = needsTailColumn(scrollWidth(), clientWidth, pageColumns, tailShown);
  };
  const scrollToSpread = (spread: number) => {
    const { columns } = paginatedSpreads(scrollWidth(), clientWidth, pageColumns);
    const maximum = Math.max(0, Math.ceil(columns / pageColumns) - 1);
    scrollTo(Math.min(maximum, Math.max(0, spread)) * clientWidth);
  };
  const turn = (direction: -1 | 1) => {
    fit();
    scrollToSpread(Math.round(scrollLeft / clientWidth) + direction);
    fit();
    scrollToSpread(Math.round(scrollLeft / clientWidth));
  };
  const leftMarginOfFirstVisibleColumn = () => {
    for (let column = 0; column < contentColumns; column += 1) {
      const left = column * slot + padding - scrollLeft;
      if (left >= -1 && left < slot) return left;
    }
    return null;
  };
  const visible = () => {
    const out: number[] = [];
    for (let column = 0; column < contentColumns; column += 1) {
      const left = column * slot + padding - scrollLeft;
      if (left >= -1 && left + slot - 2 * padding <= clientWidth + 1) out.push(column);
    }
    return out;
  };
  return { turn, visible, leftMarginOfFirstVisibleColumn, scrollLeft: () => scrollLeft, scrollWidth };
}

test("full-slot paginated layout aligns the last spread identically to earlier spreads (1-page and 2-page, odd and even)", () => {
  for (const [clientWidth, pageColumns, padding, counts] of [
    [1440, 2, 28.8, [2, 3, 7, 12, 42, 43]],
    [1185, 2, 23.7, [2, 3, 9, 42, 45]],
    [1440, 1, 346, [1, 2, 7, 15]],
    [393, 1, 15.72, [1, 2, 9, 20]],
  ] as const) {
    for (const columns of counts) {
      const scroller = fullSlotScroller(columns, pageColumns, clientWidth, padding);
      const firstMargin = scroller.leftMarginOfFirstVisibleColumn();
      assert.equal(firstMargin, padding);
      const totalSpreads = Math.ceil(columns / pageColumns);
      for (let step = 0; step < totalSpreads + 2; step += 1) {
        scroller.turn(1);
      }
      assert.equal(scroller.scrollLeft(), (totalSpreads - 1) * clientWidth);
      const lastMargin = scroller.leftMarginOfFirstVisibleColumn();
      assert.ok(lastMargin !== null && Math.abs(lastMargin - firstMargin) < 1e-6);
      const expectedLast = pageColumns === 2 && columns % 2 === 0
        ? [columns - 2, columns - 1]
        : [columns - 1];
      assert.deepEqual(scroller.visible(), expectedLast);
      // Turning back retraces to spread 0 with the same margin on every spread.
      for (let spread = totalSpreads - 2; spread >= 0; spread -= 1) {
        scroller.turn(-1);
        assert.equal(scroller.scrollLeft(), spread * clientWidth);
        const margin = scroller.leftMarginOfFirstVisibleColumn();
        assert.ok(margin !== null && Math.abs(margin - firstMargin) < 1e-6);
      }
    }
  }
});
