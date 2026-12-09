import type { LearningCardResult, LearningModuleContent } from "./types.ts";

const PHONETIC_RE = /\/[^/\s][^/]*\/|\[[^\]\s][^\]]*\]/;
const LABELED_PRONUNCIATION_RE = /^(?:发音|读音|音标|pronunciation)\s*[:：]\s*(.+)$/i;

function cleanLine(value: string | undefined): string {
  return value ? value.replace(/\s+/g, " ").trim() : "";
}

function extractPronunciation(wordInfo: LearningModuleContent | undefined): string {
  if (!wordInfo) return "";
  for (const entry of wordInfo.meta ?? []) {
    const cleaned = cleanLine(entry);
    const match = cleaned.match(PHONETIC_RE);
    if (match) return match[0];
  }
  for (const detail of wordInfo.details ?? []) {
    const cleaned = cleanLine(detail);
    const phonetic = cleaned.match(PHONETIC_RE);
    if (phonetic) return phonetic[0];
    const labeled = cleaned.match(LABELED_PRONUNCIATION_RE);
    if (labeled) return cleanLine(labeled[1]);
  }
  return "";
}

function moduleHeadline(content: LearningModuleContent | undefined): string {
  if (!content) return "";
  return cleanLine(content.summary) || cleanLine(content.heading) || cleanLine(content.details?.[0]);
}

function extractMeaning(result: LearningCardResult): string {
  const { modules } = result;
  const primary =
    moduleHeadline(modules.context_meaning)
    || moduleHeadline(modules.target_translation)
    || moduleHeadline(modules.sentence_gist);
  if (primary) return primary;

  const firstSense = modules.common_senses?.items?.[0];
  if (firstSense) {
    const title = cleanLine(firstSense.title);
    const text = cleanLine(firstSense.text);
    if (title && text && title !== text) return `${title} — ${text}`;
    if (title || text) return title || text;
  }
  const sensesHeadline = moduleHeadline(modules.common_senses);
  if (sensesHeadline) return sensesHeadline;

  for (const [id, content] of Object.entries(modules)) {
    if (id === "word_info" || id === "source_excerpt") continue;
    const candidate = moduleHeadline(content) || cleanLine(content?.items?.[0]?.title);
    if (candidate) return candidate;
  }
  return "";
}

function firstExampleFrom(content: LearningModuleContent | undefined): string {
  for (const item of content?.items ?? []) {
    for (const example of item.examples ?? []) {
      const source = cleanLine(example.source);
      if (!source) continue;
      const target = cleanLine(example.target);
      return target ? `${source} (${target})` : source;
    }
  }
  return "";
}

function extractExample(result: LearningCardResult): string {
  const preferred = firstExampleFrom(result.modules.common_senses);
  if (preferred) return preferred;
  for (const [id, content] of Object.entries(result.modules)) {
    if (id === "common_senses") continue;
    const found = firstExampleFrom(content);
    if (found) return found;
  }
  return "";
}

/**
 * Formats a finished learning-card lookup into a compact, plain-text summary
 * for AI follow-up chat: one line each for the term, pronunciation, concise
 * meaning, and example sentence, omitting empty and internal fields.
 */
export function formatLearningCardAnalysis(result: LearningCardResult): string | undefined {
  const word =
    cleanLine(result.sourceText)
    || cleanLine(result.modules.word_info?.heading)
    || cleanLine(result.modules.word_info?.summary);
  const pronunciation = extractPronunciation(result.modules.word_info);
  const meaning = extractMeaning(result);
  const example = extractExample(result);

  const lines: string[] = [];
  if (word) lines.push(`Word: ${word}`);
  if (pronunciation) lines.push(`Pronunciation: ${pronunciation}`);
  if (meaning) lines.push(`Meaning: ${meaning}`);
  if (example) lines.push(`Example: ${example}`);
  return lines.length > 0 ? lines.join("\n") : undefined;
}
