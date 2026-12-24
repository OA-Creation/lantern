import assert from "node:assert/strict";
import { test } from "node:test";
import { personNow, tieWords, toGraph, type SavedRelation } from "../src/components/people-graph/saved-relations.ts";
import { layoutAround } from "../src/components/people-graph/ego-layout.ts";
import en from "../src/i18n/en.json" with { type: "json" };

const t = ((key: string, values?: { word?: string }) =>
  (en as Record<string, string>)[key].replace("{{word}}", values?.word ?? "")) as never;

const tie = (id: string, a: string, type: string, b: string, more: Partial<SavedRelation> = {}): SavedRelation => ({
  id, a, b, type, tieWord: "", kind: "stated", speaker: null, note: null, quote: "q", chunkId: "c", sectionIndex: 0, chunkIndex: 0,
  charStart: null, charEnd: null, sectionTitle: null, sectionHref: null, change: null, ...more,
});
const person = (id: string, ...names: string[]) => ({ id, name: id, names: [id, ...names] });
const change = (status: "doubted" | "false" | "ended" | "changed") => ({ change: { status, quote: "q", speaker: null } });

test("each side reads what the other one is to them", () => {
  const { relations } = toGraph(t, { people: [person("Mr. Bennet"), person("Lizzy")], relations: [tie("1", "Mr. Bennet", "parent", "Lizzy")] });
  // Seen from the father, she is the child.
  assert.equal(relations[0].wordFromA, "Child");
  assert.equal(relations[0].wordFromB, "Parent");
});

test("every type the backend collects has words", () => {
  for (const type of ["parent", "grandparent", "spouse", "sibling", "relative", "love", "friend", "teacher", "master", "enemy"]) {
    assert.ok(tieWords(t, type)?.a && tieWords(t, type)?.b, type);
  }
  assert.equal(tieWords(t, "something_new"), null);
});

test("what the story took back is not drawn, and nobody stands there without a line", () => {
  const graph = toGraph(t, {
    people: ["A", "B", "C", "D", "E"].map((id) => person(id)),
    relations: [
      tie("1", "A", "friend", "B", change("ended")),
      tie("2", "A", "enemy", "B", change("doubted")),
      tie("3", "A", "spouse", "C", change("false")),
      tie("4", "A", "love", "D", change("changed")),
      tie("5", "A", "something_new", "E"),
    ],
  });
  assert.deepEqual(graph.people, [{ id: "A", name: "A" }, { id: "B", name: "B" }]);
  assert.deepEqual(graph.relations.map((relation) => [relation.id, relation.wordFromA, relation.kind]), [
    ["2", "Enemy", "inferred"],
    ["1", "Once · Friend", "stated"],
  ]);
  // On a line with one word for both ends as well.
  assert.deepEqual(graph.relations.map(({ past }) => past), [undefined, true]);
});

test("the line between two people is the tie that holds now, not the one that is over", () => {
  const { people, relations } = toGraph(t, {
    people: [person("A"), person("B")],
    relations: [tie("1", "A", "friend", "B", change("ended")), tie("3", "A", "relative", "B", { kind: "inferred" }), tie("2", "A", "enemy", "B")],
  });
  const layout = layoutAround("A", people, relations, { width: 800, height: 600 });
  assert.deepEqual(layout.near.map(({ relation }) => relation.id), ["2"]);
});

test("around somebody, those the book tells of most often come first", () => {
  const { people, relations } = toGraph(t, {
    people: ["A", "B", "C"].map((id) => person(id)),
    relations: [tie("1", "A", "relative", "B"), tie("2", "A", "friend", "C", { kind: "inferred" }), tie("3", "C", "friend", "A", { kind: "said" })],
  });
  assert.deepEqual(layoutAround("A", people, relations, { width: 800, height: 600 }).near.map(({ relation }) => relation.id), ["3", "1"]);
});

test("an id from before two people became one still finds the person", () => {
  const people = [person("Jane"), person("Elizabeth Bennet", "Lizzy")];
  assert.equal(personNow(people, "Lizzy")?.id, "Elizabeth Bennet");
  assert.equal(personNow(people, "Mr. Collins"), undefined);
});
