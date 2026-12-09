import assert from "node:assert/strict";
import test from "node:test";
import { weaveSpeechFor } from "../src/pages/reader/weave-speech.ts";

const swaps = [
  { quote: "我今天很累。", english: "I am very tired today." },
  { quote: "他笑了笑", english: "He smiled" },
];

test("a sentence shown wholly in English is read in English", () => {
  assert.deepEqual(weaveSpeechFor("我今天很累。", swaps), { text: "I am very tired today.", language: "en" });
});

test("outer quotation marks and spaces do not keep a swap from matching", () => {
  assert.deepEqual(weaveSpeechFor("“我今天很累。” ", swaps), { text: "I am very tired today.", language: "en" });
});

test("a swap covering most of the sentence still reads in English", () => {
  assert.deepEqual(weaveSpeechFor("他笑了笑。", swaps), { text: "He smiled", language: "en" });
});

test("a sentence with only part of it swapped keeps its Chinese", () => {
  assert.equal(weaveSpeechFor("他笑了笑，转身走出门去，再也没有回来。", swaps), null);
  assert.equal(weaveSpeechFor("门开了。", swaps), null);
});

test("nothing to say for an empty sentence or empty swaps", () => {
  assert.equal(weaveSpeechFor("  ", swaps), null);
  assert.equal(weaveSpeechFor("我今天很累。", [{ quote: "", english: "x" }, { quote: "我今天很累。", english: " " }]), null);
});
