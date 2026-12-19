import assert from "node:assert/strict";
import test from "node:test";
import { search } from "../public/foliate-js/search.js";

for (const nodes of [["ice ", "cream", " cone"], ["go", "go"]]) {
  const query = nodes.join("");
  test(`EPUB excerpt retains every inline text node in "${query}"`, () => {
    const [hit] = search(nodes, query, { granularity: "grapheme", sensitivity: "base" });
    assert.equal(hit.excerpt.match, query);
  });
}
