import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import AiMarkdown from "../src/components/ai-markdown/AiMarkdown.ts";

// The review card's sentence meaning comes from `context_explanation`, which the
// AI writes in Markdown (the vocab detail view already renders it with
// AiMarkdown). Shown as plain text, `**tolerable**` reached the reader with its
// asterisks.

const source = readFileSync(
  path.join(fileURLToPath(new URL(".", import.meta.url)), "../src/pages/FlashcardReview.tsx"),
  "utf8",
);

test("flashcard review renders the sentence meaning as Markdown, never as a plain paragraph", () => {
  assert.doesNotMatch(source, /<p[^>]*>\{reviewMeaning\}<\/p>/);
  const rendered = source.match(/<AiMarkdown[^>]*>\{reviewMeaning\}<\/AiMarkdown>/g) ?? [];
  assert.equal(rendered.length, 2, "both the hint under the question and the answer use AiMarkdown");
});

test("AiMarkdown turns the AI's **bold** into <strong> instead of showing asterisks", () => {
  const html = renderToStaticMarkup(
    createElement(AiMarkdown, { size: "compact", highlightTerm: "tolerable", children: "杀伤力全在 **tolerable** 上。" }),
  );
  assert.match(html, /<strong>(<mark>)?tolerable/);
  assert.doesNotMatch(html, /\*\*/);
});
