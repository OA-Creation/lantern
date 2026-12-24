import assert from "node:assert/strict";
import test from "node:test";
import {
  cameraOn,
  cameraOnAll,
  layoutBook,
  movedBy,
  onScreen,
  viewBook,
  wordsOnLines,
  zoomedAt,
} from "../src/components/people-graph/book-layout.ts";
import { layoutSelection, PILL_HEIGHT, type GraphRelation, type Spot } from "../src/components/people-graph/ego-layout.ts";

const MAC = { width: 870, height: 560 };
const PHONE = { width: 390, height: 440 };
const relation = (a: string, b: string, word = "朋友", back = word): GraphRelation =>
  ({ id: `${a}-${b}`, a, b, wordFromA: word, wordFromB: back, kind: "stated", sectionTitle: "Chapter 1" });
const people = (...ids: string[]) => ids.map((id) => ({ id, name: id }));
const crowd = (count: number) => {
  const ids = Array.from({ length: count }, (_, index) => `p${index}`);
  return layoutBook(people(...ids), ids.slice(1).flatMap((id, index) =>
    [relation(id, `p${Math.floor(index / 3)}`), relation(id, `p${(index * 7) % (index + 1)}`)]));
};

function assertNoTouch(spots: Iterable<Spot>) {
  const all = [...spots];
  all.forEach((p, i) => all.slice(i + 1).forEach((q) =>
    assert.ok(Math.abs(p.x - q.x) >= 150 || Math.abs(p.y - q.y) >= PILL_HEIGHT)));
}

test("names never touch at any zoom, and coming closer never takes a name away", () => {
  const book = crowd(80);
  let before = new Set<string>();
  for (const zoom of [0.2, 0.35, 0.5, 0.8, 1, 1.2, 1.8, 2.5]) {
    const { named, dots } = viewBook(book, { x: 0, y: 0, zoom }, { width: 9000, height: 9000 }, null);
    assertNoTouch(named.values());
    assert.equal(named.size + dots.size, 80);
    for (const id of before) assert.ok(named.has(id), `${id} at ${zoom}`);
    before = new Set(named.keys());
  }
  assert.ok(before.size >= 78);
});

test("everyone fits when the whole sheet is shown", () => {
  for (const size of [MAC, PHONE]) {
    for (const count of [2, 16, 150]) {
      const book = crowd(count);
      const camera = cameraOnAll(book, size);
      for (const spot of book.people.values()) {
        const { x, y } = onScreen(spot, camera, size);
        assert.ok(x >= 75 && x <= size.width - 75 && y >= PILL_HEIGHT / 2 && y <= size.height - PILL_HEIGHT / 2);
      }
    }
  }
});

test("nobody is drawn who was not passed in, and people without ties are counted", () => {
  const book = layoutBook(people("Jane", "Darcy", "Denny"), [relation("Jane", "Darcy"), relation("Jane", "Secret"), relation("Denny", "Denny")]);
  assert.deepEqual([...book.people.keys()].sort(), ["Darcy", "Jane"]);
  assert.deepEqual([book.relations.length, book.alone], [1, 1]);
  const empty = layoutBook([], []);
  assert.equal(viewBook(empty, movedBy(cameraOnAll(empty, MAC), 50, 50, empty), MAC, null).named.size, 0);
});

test("the same people always land in the same places", () => {
  assert.deepEqual([...crowd(40).people], [...crowd(40).people]);
});

test("zooming keeps the point under the fingers, and stops at both ends", () => {
  const camera = { x: 100, y: -40, zoom: 1 };
  const point = { x: 700, y: 90 };
  const under = { x: 100 + 700 - 435, y: -40 + 90 - 280 };
  const closer = zoomedAt(camera, 1.6, point, MAC, 0.3);
  const now = onScreen(under, closer, MAC);
  assert.ok(Math.hypot(now.x - point.x, now.y - point.y) < 1e-6);
  assert.equal(zoomedAt(camera, 100, point, MAC, 0.3).zoom, 2.5);
  assert.equal(zoomedAt(camera, 0.001, point, MAC, 0.3).zoom, 0.3);
});

test("the sheet cannot be dragged away from its people", () => {
  const book = crowd(20);
  const far = movedBy(cameraOn({ x: 0, y: 0 }), -1e6, 1e6, book);
  const spots = [...book.people.values()];
  assert.equal(far.x, Math.max(...spots.map((spot) => spot.x)));
  assert.equal(far.y, Math.min(...spots.map((spot) => spot.y)));
});

test("somebody selected is named from any distance, with all their lines", () => {
  const book = crowd(120);
  const camera = cameraOnAll(book, PHONE);
  const last = [...book.people.keys()].at(-1)!;
  const { named, lines } = viewBook(book, camera, PHONE, last);
  assert.ok(named.has(last));
  assertNoTouch(named.values());
  assert.equal(lines.filter(({ relation: { a, b } }) => a === last || b === last).length,
    book.relations.filter(({ a, b }) => a === last || b === last).length);
});

test("a word stands near the person it describes; one that is true both ways goes in the middle", () => {
  const spots = { from: { x: 0, y: 0 }, to: { x: 1000, y: 0 }, quiet: false };
  const view = { named: new Map(), dots: new Map() };
  const words = (item: GraphRelation, seenFrom: string) => (seenFrom === item.a ? item.wordFromA : item.wordFromB);
  const directed = wordsOnLines({ ...view, lines: [{ relation: relation("Jane", "Bennet", "父亲", "女儿"), ...spots }] }, words);
  assert.ok(directed.find(({ word }) => word === "父亲")!.spot.x > 500);
  assert.ok(directed.find(({ word }) => word === "女儿")!.spot.x < 500);
  assert.deepEqual(wordsOnLines({ ...view, lines: [{ relation: relation("Jane", "Kitty", "姐妹"), ...spots }] }, words).map(({ spot }) => spot.x), [500]);
});

test("a selected person's word keeps to the other person's half, or to where the line leaves the panel", () => {
  const size = { width: 800, height: 600 };
  const line = { relation: relation("Jane", "Bennet"), word: "husband" };
  const word = (jane: Spot, bennet: Spot) =>
    layoutSelection({ size, spots: new Map([["Jane", jane], ["Bennet", bennet]]) }, "Jane", [line]).words[0];
  const near = word({ x: 150, y: 300 }, { x: 700, y: 300 })!;
  assert.ok(near.x >= 425);
  // Both at the same edge: there is no room on the line, and the other side of Jane is not an answer.
  assert.equal(word({ x: 20, y: 300 }, { x: -80, y: 500 }), null);
  // Steep and close to the side: the word's width leaves no place far enough from Jane.
  assert.equal(word({ x: 730, y: 300 }, { x: 790, y: -50 }), null);
  // The start of the line is hidden by Jane's own name, so half of what shows is further out.
  const short = word({ x: 700, y: 100 }, { x: 880, y: -100 });
  assert.ok(short === null || short.x >= 757);
  const toDot = (x: number) => layoutSelection({
    size, dots: new Set(["Bennet"]), spots: new Map([["Jane", { x: 300, y: 300 }], ["Bennet", { x, y: 300 }]]),
  }, "Jane", [line]).words[0];
  assert.ok(toDot(600)!.x >= 487);
  assert.equal(toDot(440), null);
  // A name half outside: the line ends at the name, not at the edge of the panel.
  const phone = { size: { width: 390, height: 440 }, spots: new Map([["Jane", { x: 195, y: 220 }], ["Bennet", { x: 391, y: 220 }]]) };
  assert.ok(layoutSelection(phone, "Jane", [{ ...line, word: "父亲" }]).words[0]);
  const leaving = word({ x: 300, y: 300 }, { x: 1600, y: 300 })!;
  assert.ok(leaving.x > 600 && leaving.x < 800);
});
