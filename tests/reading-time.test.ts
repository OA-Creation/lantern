import test from "node:test";
import assert from "node:assert/strict";
import { countReadingUnits, readingMinutes } from "../src/utils/reading-time.ts";

test("counts Latin words", () => {
  assert.equal(countReadingUnits("a field guide to lichens").words, 5);
});

test("a short text still takes a minute", () => {
  assert.equal(readingMinutes("Hello there."), 1);
});

test("a long English text is measured in words", () => {
  const text = Array.from({ length: 2300 }, () => "word").join(" ");
  assert.equal(readingMinutes(text), 10);
});
