import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { chatRequestFor } from "../scripts/ai-eval/request-builder.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SCENARIOS_PATH = path.join(REPO_ROOT, "scripts", "ai-eval", "scenarios.json");

const SUPPORTED_RUST_ENTRIES = new Set([
  "chat",
  "learning_card",
  "explain",
  "translation",
  "xray",
  "pregloss",
  "sentence_gloss",
  "weave",
]);

test("every scenario in scenarios.json packs a valid Rust eval request via aiHandoff.ts", () => {
  const suite = JSON.parse(fs.readFileSync(SCENARIOS_PATH, "utf8"));
  assert.ok(Array.isArray(suite.scenarios) && suite.scenarios.length > 0);

  const seenIds = new Set<string>();
  const requestsById = new Map<string, Record<string, any>>();

  for (const scenario of suite.scenarios) {
    assert.equal(seenIds.has(scenario.id), false, `duplicate scenario id: ${scenario.id}`);
    seenIds.add(scenario.id);

    const book = suite.books[scenario.book];
    assert.ok(book, `${scenario.id}: missing book spec "${scenario.book}"`);
    assert.ok(
      fs.existsSync(path.join(REPO_ROOT, book.fixturePath)),
      `${scenario.id}: missing fixture ${book.fixturePath}`,
    );
    if (book.epubPath) {
      assert.ok(
        fs.existsSync(path.join(REPO_ROOT, book.epubPath)),
        `${scenario.id}: missing epub fixture ${book.epubPath}`,
      );
    }

    if (scenario.expectedDefect === true) {
      assert.equal(typeof scenario.defectRef, "string");
      assert.ok(scenario.defectRef.trim().length > 0, `${scenario.id} should carry a non-empty defectRef`);
    }

    const request = chatRequestFor(suite.books, scenario);
    assert.ok(request, `${scenario.id}: chatRequestFor returned null for entry "${scenario.entry}"`);
    assert.equal(request.id, scenario.id);
    assert.ok(
      SUPPORTED_RUST_ENTRIES.has(request.entry),
      `${scenario.id}: unsupported Rust eval entry "${request.entry}"`,
    );
    requestsById.set(scenario.id, request);
  }

  assert.equal(requestsById.size, suite.scenarios.length);

  // Spot-check real `src/services/aiHandoff.ts` packaging across reader entry points.
  const s04 = requestsById.get("S04-word-selected-ask-sentence-contextmenu");
  const s04Latest = s04?.chat?.messages.at(-1)?.content ?? "";
  assert.match(s04Latest, /Selected text: melancholy/);
  assert.match(s04Latest, /Sentence containing selection: .*within view of the melancholy House of Usher/);

  const s05 = requestsById.get("S05-learning-card-followup-ask-sentence");
  const s05Latest = s05?.chat?.messages.at(-1)?.content ?? "";
  assert.equal(s05?.chat?.focusWord, "insufferable");
  assert.match(s05Latest, /unrelieved by any of that half-pleasurable/);
  assert.match(s05Latest, /\[Existing learning-card analysis\]/);
  assert.doesNotMatch(s05Latest, /firstTokenMs|profileId/);

  const s06 = requestsById.get("S06-explain-popover-followup-control");
  const s06Latest = s06?.chat?.messages.at(-1)?.content ?? "";
  assert.equal(s06?.chat?.focusWord, "pervaded");
  assert.match(s06Latest, /Sentence containing selection: I know not how it was/);

  const s20 = requestsById.get("S20-standalone-qa-detail-continue");
  assert.equal(s20?.chat?.currentChapter, null);
  assert.equal(s20?.chat?.currentSectionIndex, null);
  assert.equal(s20?.chat?.viewportText, null);

  const s25 = requestsById.get("S25-weave-swapped-english-ask-ai");
  const s25Latest = s25?.chat?.messages.at(-1)?.content ?? "";
  assert.match(s25Latest, /Selected text: brass lamp/);
  assert.match(s25Latest, /Original Chinese: 铜灯/);
});
