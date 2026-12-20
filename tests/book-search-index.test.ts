import assert from "node:assert/strict";
import test from "node:test";
import * as cfi from "../public/foliate-js/epubcfi.js";
import { parseTextLocation, textLocation } from "../src/components/text-book-location.ts";
import {
  createSearchFilter,
  filterGroupsByScope,
  filterTextGroupsByScope,
  type SearchChapterGroup,
} from "../src/pages/reader/book-search.ts";

type Scope = "highlights" | "vocab";
const range = (a: number, b: number, section = 14) =>
  `epubcfi(/6/${section}[a^,b]!/4/2,/1:${a},/1:${b})`;
const point = (a: number, section = 14) => `epubcfi(/6/${section}!/4/2/1:${a})`;
const chapter = (label: string, values: string[]): SearchChapterGroup => ({
  label, hits: values.map((value) => ({ cfi: value, excerpt: { pre: "", match: "x", post: "" } })),
});

// Independent B23 scan. In EPUB vocab scope compare the entire hit to each
// collapsed endpoint. TXT vocab uses inclusive overlap instead.
function scan(groups: SearchChapterGroup[], marks: string[], scope: Scope, text: boolean) {
  function matches(value: string, location: string) {
    if (text) {
      const a = parseTextLocation(value);
      const b = parseTextLocation(location);
      return a && b && (scope === "highlights"
        ? b.start <= a.start && a.end <= b.end
        : b.start <= a.end && a.start <= b.end);
    }
    try {
      const start = scope === "highlights" ? cfi.collapse(value) : value;
      const end = scope === "highlights" ? cfi.collapse(value, true) : value;
      return cfi.compare(cfi.collapse(location), start) <= 0 &&
        cfi.compare(end, cfi.collapse(location, true)) <= 0;
    } catch {
      return false;
    }
  }
  return groups.map(({ label, hits }) => ({
    label, hits: hits.filter((h) => marks.some((m) => matches(h.cfi, m))),
  })).filter((g) => g.hits.length);
}

function check(groups: SearchChapterGroup[], marks: string[], text: boolean) {
  for (const scope of ["highlights", "vocab"] as const) {
    const expected = scan(groups, marks, scope, text);
    const actual = text ? filterTextGroupsByScope(groups, marks, scope)
      : filterGroupsByScope(groups, scope, marks, cfi);
    assert.deepEqual(actual, expected);
    assert.deepEqual(createSearchFilter(scope, marks, cfi)(groups), expected);
  }
}

test("indexed search agrees with B23 across random sections, points, ranges and duplicate starts", () => {
  let seed = 440;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  for (const text of [false, true]) {
    const location = () => {
      const section = 14 + 2 * random(3);
      const start = random(31);
      const end = start + random(12);
      const isPoint = random(5) === 0;
      if (text) return textLocation(start, isPoint ? start : end);
      return isPoint ? point(start, section) : range(start, end, section);
    };
    for (let i = 0; i < 40; i++) {
      const marks = Array.from({ length: random(18) }, location);
      const groups = ["A", "B", "C"].map((label) =>
        chapter(label, Array.from({ length: random(10) }, location)));
      check(groups, marks, text);
    }
  }
});

test("nested marks, split coverage, unordered offsets and malformed values preserve scan results", () => {
  const unusual = ["bad", "epubcfi(:2)", "epubcfi(/6/14!/4/2,/1:3)", "epubcfi(/6/14!/4/2/1)",
    "epubcfi(/6/14!/4/2:7)", "epubcfi(/6/14!/4/2/1:)", "epubcfi(/6/14!/4/2/)"];
  const groups = [chapter("A", [range(1, 9), range(3, 8), point(5), range(5, 6), ...unusual])];
  for (const mark of unusual) check(groups, [range(1, 5), mark, range(4, 9)], false);
  check(groups, [range(1, 5), range(4, 9)], false);
  check(groups, [range(1, 9), range(3, 4), range(3, 5)], false);
  check([chapter("T", ["textloc:v2:4:1", textLocation(2, 7), textLocation(5, 5)])],
    ["bad", textLocation(1, 5), textLocation(5, 9)], true);
});

test("malformed singleton marks and hits preserve Foliate string collapse in both scopes", () => {
  for (const [hit, mark] of [
    ["epubcfi(/1:1)", "epubcfi(/:0)"],
    ["epubcfi(/1:1)", "epubcfi(/1:1000000000000000000000)"],
    ["epubcfi(/1:0)", "epubcfi(/1:0[;s=^]/2])"],
    ["epubcfi(/6/2!/4/2,/1:1,/1:3)", "epubcfi(/6/2!/4/2,/1:0,/:0)"],
  ]) {
    check([chapter("A", [hit])], [mark], false);
    check([chapter("A", [mark])], [hit], false);
  }
});

test("streaming indexes marks once and visits only new hits with logarithmic comparisons", () => {
  let parses = 0, collapses = 0, comparisons = 0;
  const counted = {
    parse(value: string) { parses++; return cfi.parse(value); },
    collapse(value: unknown, end?: boolean) {
      assert.notEqual(typeof value, "string");
      collapses++;
      return cfi.collapse(value, end);
    },
    compare(a: unknown, b: unknown) {
      assert.notEqual(typeof a, "string");
      assert.notEqual(typeof b, "string");
      comparisons++;
      return cfi.compare(a, b);
    },
  };
  const marks = Array.from({ length: 500 }, (_, i) => range(i * 7, i * 7 + 5));
  const first = chapter("A", marks.map((_, i) => range(10000 + i, 10005 + i)));
  const next = chapter("B", [marks[1]]);
  const filter = createSearchFilter("highlights", marks, counted);
  assert.deepEqual(filter([first]), []);
  assert.ok(comparisons < 10_000);
  assert.deepEqual(filter([first, next]), [next]);
  assert.equal(parses, 1001);
  assert.equal(collapses, 2 * parses);
  assert.deepEqual(filter([]), []);
  assert.deepEqual(filter([next]), [next]);
  assert.deepEqual(createSearchFilter("highlights", [point(99)], counted)([next]), []);
});
