/**
 * Rough minutes-to-read for a book's text, for the "about N min left" line on
 * the shelf card.
 *
 * Latin text is counted in words, Chinese and Japanese in characters (there is
 * no space between words); each has its own reading speed.
 */

/** Words a minute for Latin text, characters a minute for CJK. Common averages. */
export const DEFAULT_SPEED = { words: 230, cjk: 400 };

const CJK = /[぀-ヿ㐀-䶿一-鿿]/;

const cache = new Map<string, number>();

/** Counts words and CJK characters in `text`. */
export function countReadingUnits(text: string): { words: number; cjk: number } {
  const cjk = (text.match(CJK) ?? []).length;
  const latin = text.replace(new RegExp(CJK.source, "g"), " ");
  const words = latin.split(" ").length;
  return { words, cjk };
}

/** Whole minutes to read `text`, at least 1 for any text. */
export function readingMinutes(text: string, speed: { words: number; cjk: number } = DEFAULT_SPEED): number {
  const key = `${speed.words}:${speed.cjk}:${text}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const { words, cjk } = countReadingUnits(text);
  const minutes = Math.max(1, Math.round(words / speed.words + cjk / speed.cjk));
  cache.set(key, minutes);
  return minutes;
}
