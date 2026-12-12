import assert from "node:assert/strict";
import test from "node:test";

import type { TextBookBlock } from "../src/components/text-book-location.ts";
import {
  buildTextBookSegments,
  chapterSegmentRange,
  desiredTextBookWindow,
  nextTextBookWindow,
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
