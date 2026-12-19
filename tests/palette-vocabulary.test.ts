import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildPaletteRows,
  groupPaletteRows,
  type PaletteExecutionActions,
  type PaletteWord,
} from "../src/services/native-ios-chrome/search-tab.ts";

test("the shared palette requests its projection only while searching", () => {
  const source = readFileSync("src/components/command-palette/useCommandPaletteEngine.ts", "utf8");
  assert.match(source, /const searching = active && query.trim\(\) !== ""/);
  assert.match(source, /if \(!searching\) \{\s*setWords\(\[\]\);\s*return;\s*\}\s*let cancelled = false;\s*invoke<PaletteWord\[\]>\("list_all_vocab_words", \{ palette: true \}\)/);
  assert.equal(source.match(/list_all_vocab_words/g)?.length, 1);
});

test("projected words preserve full dictionary ranking, cross-book rows and actions", () => {
  const full = ["decafé", "au·café", "caféine", "Café", "CAFÉ", "café-bar", "茶"].map((word, i) => ({
    id: String(i), word, definition: "meaning " + i,
    book_id: i % 2 ? "a" : "b", mastery: i % 2 ? "new" : "mastered",
  }));
  const projected = full.map(({ id, word, definition }) => ({ id, word, definition }));
  const translate = (key: string) => key;
  function results(words: PaletteWord[], query: string) {
    const opened: string[] = [];
    const rows = buildPaletteRows({
      words, query, books: [], notes: [], commandSpecs: [], dueCount: 0,
      translate, formatSettingsPath: translate, hasWindow: true,
      actions: { openWord: (word: string) => { opened.push(word); } } as PaletteExecutionActions,
    });
    for (const row of rows) row.run();
    return {
      opened,
      sections: groupPaletteRows(rows, translate).map(({ id, rows }) => ({
        id, entries: rows.map(({ id, title, subtitle }) => [id, title, subtitle]),
      })),
    };
  }
  for (const query of ["", "   ", " café ", "FÉ", "茶", "missing"]) {
    assert.deepEqual(results(projected, query), results(full, query));
  }
  assert.deepEqual(results(projected, "café").opened, ["Café", "CAFÉ", "caféine", "café-bar", "au·café"]);
});
