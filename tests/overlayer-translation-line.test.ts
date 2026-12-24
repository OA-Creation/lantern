import assert from "node:assert/strict";
import test from "node:test";
import { SENTENCE_GLOSS_ATTRIBUTE } from "../src/components/sentence-gloss.ts";

const { visibleRects } = await import("../public/foliate-js/overlayer.js") as {
  visibleRects: (range: unknown) => Array<{ left: number; top: number; width: number; height: number }>;
};

const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height });

/** A paragraph holding the given inserted lines, and a range over all of it. */
function rangeOver(rects: ReturnType<typeof rect>[], lines: Array<{ box: ReturnType<typeof rect>; covered: boolean }>) {
  const elements = lines.map(({ box, covered }) => ({ covered, getClientRects: () => [box] }));
  const paragraph = {
    nodeType: 1,
    closest: () => null,
    querySelectorAll: (selector: string) => (selector === `[${SENTENCE_GLOSS_ATTRIBUTE}]` ? elements : []),
  };
  return {
    collapsed: false,
    commonAncestorContainer: paragraph,
    startContainer: paragraph,
    startOffset: 0,
    endContainer: paragraph,
    endOffset: 1,
    getClientRects: () => rects,
    intersectsNode: (node: { covered: boolean }) => node.covered,
  };
}

test("a mark on a translated sentence leaves the translation line alone", () => {
  const translation = rect(100, 40, 600, 24);
  const first = rect(100, 70, 540, 20);
  const second = rect(100, 100, 300, 20);
  assert.deepEqual(
    visibleRects(rangeOver([translation, first, second], [{ box: { ...translation, top: 40.2 }, covered: true }])),
    [first, second],
  );
});

test("text of the same size elsewhere is still marked", () => {
  const translation = rect(100, 40, 600, 24);
  const wide = rect(100, 70, 600, 24);
  assert.deepEqual(visibleRects(rangeOver([translation, wide], [{ box: translation, covered: true }])), [wide]);
  // A line outside the range takes nothing away.
  assert.deepEqual(visibleRects(rangeOver([wide], [{ box: wide, covered: false }])), [wide]);
});
