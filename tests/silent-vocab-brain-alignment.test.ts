import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = path.join(import.meta.dirname, "..");

function readRepo(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

test("B1: Reader.tsx feeds unglossed English lookups and dictionary glances back to pregloss_feedback", () => {
  const reader = readRepo("src/pages/Reader.tsx");

  // Imports PREGLOSS_DATA_ATTRIBUTE so both EPUB and TextBook can check displayed pregloss wrappers.
  assert.match(reader, /PREGLOSS_DATA_ATTRIBUTE/);

  // Helper filters to plain English words, excludes Weave swaps, and checks displayed [data-pregloss] items.
  const helperMatch = reader.match(
    /const reportUnglossedWordLookup = useCallback\([\s\S]*?\n  \}, \[bookId, isTextBook, preglossEnabled\]\);/,
  );
  assert.ok(helperMatch, "expected reportUnglossedWordLookup callback in Reader.tsx");
  const helper = helperMatch[0];
  assert.match(helper, /interaction\.kind !== "word" \|\| interaction\.weaveQuote/);
  assert.match(helper, /\/\^\[a-z\]\+\(\?:\['-\]\[a-z\]\+\)\*\$\//);
  assert.match(helper, /PREGLOSS_DATA_ATTRIBUTE/);
  assert.match(helper, /invoke\("pregloss_feedback",\s*\{[\s\S]*?kind:\s*"new_word"[\s\S]*?known:\s*false[\s\S]*?source:\s*"lookup"/);
  assert.match(helper, /if \(preglossEnabled\) window\.dispatchEvent\(new Event\(PREGLOSS_CHANGED_EVENT\)\)/);
  assert.match(helper, /\.catch\(\(\) => \{\}\)/);

  // Wired into handleLookupSuccess BEFORE the `!autoHighlightLookupsRef.current` early return.
  const lookupMatch = reader.match(
    /const handleLookupSuccess = useCallback\([\s\S]*?autoHighlightLookupsRef\.current/,
  );
  assert.ok(lookupMatch, "expected handleLookupSuccess before autoHighlightLookupsRef guard");
  assert.match(
    lookupMatch[0],
    /recordReadingOperation\("lookup",\s*interaction\.normalizedText \|\| undefined\);\s*reportUnglossedWordLookup\(interaction\);/,
  );

  // Wired into handleDictionaryGlance alongside recordReadingOperation.
  const glanceMatch = reader.match(
    /const handleDictionaryGlance = useCallback\([\s\S]*?record_dictionary_glance/,
  );
  assert.ok(glanceMatch, "expected handleDictionaryGlance in Reader.tsx");
  assert.match(
    glanceMatch[0],
    /recordReadingOperation\("lookup",\s*interaction\.normalizedText \|\| undefined\);\s*reportUnglossedWordLookup\(interaction\);/,
  );
});

test("B4: weave_select.rs excludes watchlist and mastered words from Priority 0 and tiers gentle hints", () => {
  const weaveSelect = readRepo("src-tauri/src/commands/weave_select.rs");

  assert.match(weaveSelect, /WHERE list_status = 'confirmed'/);
  assert.match(weaveSelect, /if mastery == "mastered" \{\s*continue;\s*\}/);
  assert.match(weaveSelect, /review_count == 0/);
  assert.match(weaveSelect, /last_review_rating == Some\("again"\)/);
  assert.match(weaveSelect, /WEAVE_VOCAB_LOW_STABILITY_DAYS:\s*f64\s*=\s*3\.0/);
  assert.match(weaveSelect, /let hinted = is_new \|\| vocab_hint;/);
});

test("B2: pregloss_select.rs merges vocab_words mastery for NewWord only and review_piles.rs excludes mastered", () => {
  const preglossSelect = readRepo("src-tauri/src/commands/pregloss_select.rs");
  const reviewPiles = readRepo("src-tauri/src/commands/review_piles.rs");

  // Only PreglossKind::NewWord consults vocab_words, keeping RareSense and Idiom untouched.
  assert.match(preglossSelect, /item\.kind == PreglossKind::NewWord/);
  assert.match(preglossSelect, /VocabSignal::Mastered/);
  assert.match(preglossSelect, /VocabSignal::NeedsGloss/);
  assert.match(preglossSelect, /FROM vocab_words/);

  // RepeatLookupsInBook excludes already-mastered words.
  assert.match(
    reviewPiles,
    /WHERE v\.list_status = 'confirmed' AND v\.mastery != 'mastered'/,
  );
});
