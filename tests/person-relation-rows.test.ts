import assert from "node:assert/strict";
import { test } from "node:test";
import { keepRowOrder, relationRows, rowsHeight, tieSource } from "../src/components/person-card/relation-rows.ts";
import type { SavedPeopleRelations, SavedRelation } from "../src/components/people-graph/saved-relations.ts";
import en from "../src/i18n/en.json" with { type: "json" };

const t = ((key: string, values?: { word?: string }) =>
  (en as Record<string, string>)[key].replace("{{word}}", values?.word ?? "")) as never;

const tie = (id: string, a: string, type: string, b: string, chunkIndex: number, more: Partial<SavedRelation> = {}): SavedRelation => ({
  id, a, b, type, tieWord: "", kind: "stated", speaker: null, note: null, quote: `quote ${id}`, chunkId: `c${chunkIndex}`, sectionIndex: 0,
  chunkIndex, charStart: null, charEnd: null, sectionTitle: null, sectionHref: null, change: null, ...more,
});
const known = (picked: string | null, relations: SavedRelation[]): SavedPeopleRelations => ({
  people: [...new Set(relations.flatMap(({ a, b }) => [a, b]))].map((name) => ({ id: name, name, names: [name] })),
  relations, picked, scope: "safe", unread: false, collecting: true,
});
const shown = (saved: SavedPeopleRelations) =>
  relationRows(t, saved).map(({ person, ties }) => `${person.id}: ${ties.map(({ saved: { id } }) => id).join()}`);
const change = (status: "false" | "ended" | "changed") => ({ change: { status, quote: "q", speaker: null } });

test("one row for each person, what the story states before what is said or only seems", () => {
  assert.deepEqual(shown(known("Wickham", [
    tie("seems", "Wickham", "love", "Elizabeth", 1, { kind: "inferred" }),
    tie("said", "Darcy", "enemy", "Wickham", 2, { kind: "said", speaker: "Wickham" }),
    tie("grew up", "Darcy", "friend", "Wickham", 3, { kind: "said", speaker: "Wickham" }),
    tie("stated", "Denny", "friend", "Wickham", 4),
    tie("others", "Darcy", "sibling", "Georgiana", 5),
  ])), ["Denny: stated", "Darcy: grew up,said", "Elizabeth: seems"]);
});

test("the same tie found twice is shown once, by its best-founded and earliest line", () => {
  assert.deepEqual(shown(known("Jane", [
    tie("1", "Jane", "sibling", "Lizzy", 1, { kind: "said" }),
    tie("2", "Lizzy", "sibling", "Jane", 2),
    tie("3", "Jane", "sibling", "Lizzy", 3),
  ])), ["Lizzy: 2"]);
  // Loving somebody and being loved by them are two things.
  assert.deepEqual(shown(known("A", [tie("1", "A", "love", "B", 1), tie("2", "B", "love", "A", 2)])), ["B: 2,1"]);
});

test("what the story took back is left out, and what is over comes last", () => {
  assert.deepEqual(shown(known("A", [
    tie("1", "A", "friend", "B", 1, change("false")),
    tie("2", "A", "friend", "C", 2, change("ended")),
    tie("3", "A", "enemy", "C", 3),
    tie("4", "A", "spouse", "D", 4, change("changed")),
  ])), ["C: 3,2"]);
});

test("nobody picked, or nobody the book relates to anybody, has no rows", () => {
  assert.deepEqual(shown(known(null, [tie("1", "A", "friend", "B", 1)])), []);
  assert.deepEqual(shown(known("C", [tie("1", "A", "friend", "B", 1)])), []);
});

test("rows on screen keep their order while more arrive, also when two people turn out to be one", () => {
  const rows = relationRows(t, known("A", [tie("1", "A", "friend", "New", 1), tie("2", "A", "friend", "George", 2), tie("3", "A", "friend", "C", 3)]));
  const joined = rows.map((row) => (row.person.id === "George" ? { ...row, person: { ...row.person, names: ["George", "Mr. George"] } } : row));
  assert.deepEqual(keepRowOrder(["C", "Mr. George"], joined).map(({ person }) => person.id), ["C", "George", "New"]);
});

test("the place held for rows is what they will take", () => {
  assert.equal(rowsHeight(3), 156);
  assert.equal(rowsHeight(9), 5 * 52 + 36);
});

test("a row jumps to its own words", () => {
  const source = tieSource(tie("1", "A", "friend", "B", 7, { charStart: 3, charEnd: 9, sectionHref: "x.html" }));
  assert.deepEqual([source.chunkId, source.snippet, source.charStart, source.charEnd, source.sectionHref], ["c7", "quote 1", 3, 9, "x.html"]);
});
