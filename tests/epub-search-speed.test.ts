import assert from "node:assert/strict";
import test from "node:test";
import { search } from "../public/foliate-js/search.js";

const options = { locales: "en", granularity: "grapheme", sensitivity: "base" };
const hits = (strs: string[], query: string, locales = "en") =>
  [...search(strs, query, { ...options, locales })].map(({ range }) => [
    range.startIndex,
    range.startOffset,
    range.endIndex,
    range.endOffset,
  ]);

// Positions recorded from the character-by-character search this replaces.
const cases: [string, string[], string, number[][], string?][] = [
  ["ignores case and accents", ["A café, a CAFE\u0301"], "cafe", [[0, 2, 0, 6], [0, 10, 0, 15]]],
  ["crosses text nodes", ["the wo", "", "rst of"], "worst", [[0, 4, 2, 3]]],
  ["folds runs of whitespace", ["best  \r\n\t of"], "best of", [[0, 0, 0, 12]]],
  ["folds whitespace across nodes", ["best ", " of"], "best of", [[0, 0, 1, 3]]],
  ["skips soft hyphens and zero-width marks", ["wo\u00adr\u200bst"], "worst", [[0, 0, 0, 7]]],
  ["overlapping hits", ["aaaa"], "aa", [[0, 0, 0, 2], [0, 1, 0, 3], [0, 2, 0, 4]]],
  ["a letter joined to a prefix mark", ["\u0600a a"], "a", [[0, 0, 0, 2], [0, 3, 0, 4]]],
  ["keeps an emoji family whole", ["x👩‍👩‍👧y 👩"], "👩", [[0, 11, 0, 13]]],
  ["expands an ellipsis", ["so… so..."], "…", [[0, 2, 0, 3]]],
  ["Chinese text", ["被讨厌的勇气。勇气！"], "勇气", [[0, 4, 0, 6], [0, 7, 0, 9]], "zh"],
  ["Czech ch", ["Chata cHata"], "chata", [[0, 0, 0, 5], [0, 6, 0, 11]], "cs"],
  ["an empty document", [], "a", []],
];
for (const [name, strs, query, expected, locale] of cases)
  test(`EPUB search: ${name}`, () => assert.deepEqual(hits(strs, query, locale), expected));

test("EPUB search compares only the places that could match", (t) => {
  const getter = Object.getOwnPropertyDescriptor(Intl.Collator.prototype, "compare")!;
  let compared = 0;
  Object.defineProperty(Intl.Collator.prototype, "compare", {
    configurable: true,
    get() {
      const compare = getter.get!.call(this);
      return (a: string, b: string) => (compared++, compare(a, b));
    },
  });
  t.after(() => Object.defineProperty(Intl.Collator.prototype, "compare", getter));

  const text = ["“It was the best—of times,” he said, the worst of times. ".repeat(200)];
  assert.equal(hits(text, "worst of").length, 200);
  // 11,400 characters; only 'w', quotes and dashes (five per
  // sentence) need a real comparison.
  assert.ok(compared < 1200, `${compared} comparisons`);
});
