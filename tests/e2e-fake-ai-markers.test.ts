import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// scripts/e2e-fake-ai.mjs tells a weave, pregloss or sentence request apart by
// a phrase from its system prompt. Reword a prompt without it and the stand-in
// answers with plain text, and the real-app checks find nothing drawn.
const fake = readFileSync("scripts/e2e-fake-ai.mjs", "utf8");
// Rust string continuations (`\` + newline + indent) joined back into one line.
const prompt = (path: string) => readFileSync(path, "utf8").replace(/\\\n\s*/g, "");

for (const [name, source] of [
  ["WEAVE_MARK", "src-tauri/src/commands/weave.rs"],
  ["PREGLOSS_MARK", "src-tauri/src/commands/pregloss.rs"],
  ["SENTENCE_MARK", "src-tauri/src/commands/sentence_gloss.rs"],
] as const) {
  test(`fake AI ${name} is still in ${source}'s prompt`, () => {
    const mark = fake.match(new RegExp(`const ${name} = "([^"]+)"`))?.[1];
    assert.ok(mark, `${name} not found in e2e-fake-ai.mjs`);
    assert.ok(prompt(source).includes(mark), `"${mark}" is no longer in ${source}`);
  });
}
