import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  WEAVE_DATA_ATTRIBUTE,
  WEAVE_EN_ATTRIBUTE,
  WEAVE_SENTENCE_ATTRIBUTE,
  resolveWeaveTap,
} from "../src/components/weave.ts";

interface FakeRange {
  commonAncestorContainer: object;
  text: string;
  selectNodeContents(node: { textContent: string }): void;
  toString(): string;
}

function makeRange(container: object, text = ""): Range {
  const range: FakeRange = {
    commonAncestorContainer: container,
    text,
    selectNodeContents(node) {
      range.commonAncestorContainer = node;
      range.text = node.textContent;
    },
    toString() {
      return range.text;
    },
  };
  return range as unknown as Range;
}

function makeFixture(english: string, sentence: boolean) {
  const textNode = { data: english };
  const en = {
    textContent: english,
    contains: (node: unknown) => node === en || node === textNode,
  };
  const outer = {
    hasAttribute: (name: string) => (sentence && name === WEAVE_SENTENCE_ATTRIBUTE) || name === WEAVE_DATA_ATTRIBUTE,
  };
  const doc = { createRange: () => makeRange(en) } as unknown as Document;
  return { doc, outer: outer as unknown as Element, en: en as unknown as Element, textNode };
}

test("resolveWeaveTap keeps single-word and phrase swaps unchanged", () => {
  const single = makeFixture("hesitate", false);
  const singleRes = resolveWeaveTap(single.doc, single.outer, single.en, makeRange(single.textNode, "hesitate"));
  assert.equal(singleRes.wholeSentence, false);
  assert.equal(singleRes.sentenceRange, null);
  assert.equal(singleRes.tappedWord, "hesitate");
  assert.equal(singleRes.range.toString(), "hesitate");

  const phrase = makeFixture("look up", false);
  const phraseSpaceRes = resolveWeaveTap(phrase.doc, phrase.outer, phrase.en, null);
  assert.equal(phraseSpaceRes.wholeSentence, false);
  assert.equal(phraseSpaceRes.sentenceRange, null);
  assert.equal(phraseSpaceRes.tappedWord, undefined);
  assert.equal(phraseSpaceRes.range.toString(), "look up");
});

test("resolveWeaveTap targets tapped word inside swapped sentence and carries whole sentenceRange", () => {
  const sentence = makeFixture("The door was locked.", true);
  const tappedWord = makeRange(sentence.textNode, "locked");
  const resolved = resolveWeaveTap(sentence.doc, sentence.outer, sentence.en, tappedWord);
  assert.equal(resolved.wholeSentence, false);
  assert.equal(resolved.range, tappedWord);
  assert.equal(resolved.tappedWord, "locked");
  assert.equal(resolved.sentenceRange?.toString(), "The door was locked.");
});

test("resolveWeaveTap falls back to whole sentence on whitespace, punctuation, or outside word range", () => {
  const sentence = makeFixture("The door was locked.", true);
  const spaceRes = resolveWeaveTap(sentence.doc, sentence.outer, sentence.en, null);
  assert.equal(spaceRes.wholeSentence, true);
  assert.equal(spaceRes.tappedWord, undefined);
  assert.equal(spaceRes.range.toString(), "The door was locked.");
  assert.equal(spaceRes.sentenceRange, spaceRes.range);

  const outsideRes = resolveWeaveTap(sentence.doc, sentence.outer, sentence.en, makeRange({ data: "旁边" }, "旁边"));
  assert.equal(outsideRes.wholeSentence, true);
  assert.equal(outsideRes.tappedWord, undefined);
  assert.equal(outsideRes.range.toString(), "The door was locked.");
});

test("ReaderContextMenu, Reader, EPUB/TXT interactions, and i18n wire swapped-sentence actions and fallback", () => {
  const root = process.cwd();
  const menuSrc = readFileSync(path.join(root, "src/components/ReaderContextMenu.tsx"), "utf8");
  const readerSrc = readFileSync(path.join(root, "src/pages/Reader.tsx"), "utf8");
  const epubSrc = readFileSync(path.join(root, "src/pages/reader/useReaderInteractions.ts"), "utf8");
  const txtSrc = readFileSync(path.join(root, "src/components/TextBookReader.tsx"), "utf8");
  const zh = JSON.parse(readFileSync(path.join(root, "src/i18n/zh.json"), "utf8")) as Record<string, string>;
  const en = JSON.parse(readFileSync(path.join(root, "src/i18n/en.json"), "utf8")) as Record<string, string>;

  assert.match(menuSrc, /!gloss\?\.wholeSentence\s*&&\s*\(kind === "word" \|\| Boolean\(gloss\)\)/);
  assert.match(menuSrc, /data-weave-sentence-explain=""/);
  assert.match(menuSrc, /data-weave-sentence-know=""/);
  assert.match(menuSrc, /t\("contextMenu\.gloss\.explainSentence"\)/);
  assert.match(menuSrc, /t\("contextMenu\.gloss\.knowSentence"\)/);
  assert.match(readerSrc, /sendWeaveSentenceFeedback[\s\S]*?invoke\("sentence_gloss_feedback"/);
  assert.match(readerSrc, /sendWeaveSentenceFeedback[\s\S]*?WEAVE_CHANGED_EVENT/);
  assert.match(readerSrc, /explainSentence:\s*wholeSentence\s*\?\s*undefined\s*:\s*\(\)\s*=>/);
  assert.match(readerSrc, /openLearningCard\(\{\s*\.\.\.sentenceInteraction,\s*trigger:\s*"selection-menu"\s*\}\)/);
  assert.match(epubSrc, new RegExp(`WEAVE_EN_ATTRIBUTE[\\s\\S]*?resolveWeaveTap\\(doc,\\s*weaveTarget,\\s*weaveEnglish,\\s*tapped\\)`));
  assert.match(txtSrc, /resolveWeaveTap\(window\.document,\s*weaveTarget,\s*weaveEnglish,\s*tappedWordRange\)/);
  assert.equal(WEAVE_EN_ATTRIBUTE, "data-weave-en");
  assert.equal(zh["contextMenu.gloss.explainSentence"], "讲整句");
  assert.equal(zh["contextMenu.gloss.knowSentence"], "这句我会了");
  assert.equal(en["contextMenu.gloss.explainSentence"], "Explain sentence");
  assert.equal(en["contextMenu.gloss.knowSentence"], "I know this sentence");
});
