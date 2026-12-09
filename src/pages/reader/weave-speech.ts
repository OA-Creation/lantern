/**
 * Reading a Chinese book aloud with 中文替换 on (maple, 2026-12-09, 3A): a
 * sentence the page shows wholly in English is read in English, by an English
 * voice. A sentence with only a word or two swapped keeps the original
 * Chinese — a Chinese voice stumbling over one English word helps nobody.
 */

export interface WeaveSentenceSwap {
  /** The original Chinese sentence the swap hides. */
  quote: string;
  /** The English the page shows in its place. */
  english: string;
}

/** Quotation marks and spaces differ between a sentence and its swap's quote (the swap leaves the outer pair out). */
function core(value: string): string {
  return value.replace(/[\s“”「」『』"'‘’]/gu, "");
}

/**
 * What to say for `text` (a sentence of the book's own text): the English of
 * the whole-sentence swap that covers it, or null to read it as it is. A swap
 * covers a sentence when it is the sentence, or all of it but the punctuation
 * and a few characters around it.
 */
export function weaveSpeechFor(
  text: string,
  swaps: readonly WeaveSentenceSwap[],
): { text: string; language: "en" } | null {
  const target = core(text);
  if (!target) return null;
  for (const swap of swaps) {
    const quote = core(swap.quote);
    const english = swap.english.trim();
    if (!quote || !english) continue;
    if (target === quote || (target.includes(quote) && quote.length >= target.length * 0.8)) {
      return { text: english, language: "en" };
    }
  }
  return null;
}

/** The whole-sentence swaps a rendered chapter shows. */
export function weaveSentenceSwapsIn(doc: Document | undefined | null): WeaveSentenceSwap[] {
  if (!doc) return [];
  return Array.from(doc.querySelectorAll("[data-weave-sentence]")).map((wrapper) => ({
    quote: wrapper.querySelector("[data-weave-hidden]")?.textContent ?? "",
    english: wrapper.querySelector("[data-weave-en]")?.textContent ?? "",
  }));
}
