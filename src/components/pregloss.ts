/**
 * English-book pregloss (中英参杂, step one): placing the backend's chosen
 * candidates in a section document.
 *
 * The backend (`pregloss_visible`) returns, per section, the words this reader
 * probably does not know, each with the exact text the model quoted from the
 * chapter. There is no CFI: the model only saw plain text. So a candidate is
 * found by its quote, and remembered as "the n-th occurrence of this quote in
 * the section's text". That ordinal survives the gloss install, because every
 * gloss wrapper keeps the book's own text nodes and draws the gloss itself as
 * a pseudo-element (or on a margin rail, which is skipped here).
 */

export type PreglossKind = "new_word" | "rare_sense" | "idiom";

export interface VisiblePregloss {
  quote: string;
  lemma: string;
  kind: PreglossKind;
  level: string;
  gloss: string;
  key: boolean;
  /** Looked up through the card's 详细讲讲: drawn like a saved word. */
  lookedUp?: boolean;
  chunkCharStart?: number | null;
}

/** A candidate pinned to one occurrence of its quote in a section document. */
export interface PlacedPregloss {
  item: VisiblePregloss;
  /** Which occurrence of `item.quote` (0-based) in the document's text. */
  ordinal: number;
  /**
   * In the vocabulary book or looked up: drawn as a "查过的" gloss (dotted
   * line, full strength). Where the saved-word gloss already wraps the same
   * word, that one stays and this one is skipped at install.
   */
  saved: boolean;
}

/** Fired when pregloss feedback changes what should be drawn. */
export const PREGLOSS_CHANGED_EVENT = "pregloss-changed";

/** 英文书「标注多少」, read by the backend (`pregloss_select::density_threshold`). */
export type PreglossDensity = "fewer" | "standard" | "more";

export function parsePreglossDensity(value: string | undefined): PreglossDensity {
  return value === "fewer" || value === "more" ? value : "standard";
}

/** Attribute on a pregloss wrapper carrying what its card shows. */
export const PREGLOSS_DATA_ATTRIBUTE = "data-pregloss";

/** How many pregloss glosses one screen may carry at most. */
export const PREGLOSS_PER_SCREEN = 12;

/** Annotation ids for pregloss glosses; saved words use their CFI instead. */
export const PREGLOSS_ANNOTATION_PREFIX = "pregloss:";

// Text Lantern itself put in the document (margin rails, popovers, the
// chapter-end line) is not the book's and must not shift the ordinals.
const INJECTED_SELECTOR = [
  "[data-passive-vocab-margin-rail]",
  "[data-passive-vocab-popover]",
  "[data-lantern-chapter-end]",
  "[data-lantern-book-finished]",
  "[data-weave-en]",
  "[data-cfi-ignore]",
  "script",
  "style",
  "noscript",
].join(",");

export interface TextIndex {
  text: string;
  nodes: Text[];
  starts: number[];
}

/** The section's book text flattened, with the text node each piece came from. */
export function indexText(doc: Document): TextIndex {
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = "";
  const root = doc.body;
  if (!root) return { text, nodes, starts };
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */, {
    acceptNode(node) {
      const parent = node.parentElement;
      return parent && !parent.closest(INJECTED_SELECTOR) ? 1 : 2; // ACCEPT : REJECT
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = (node as Text).data;
    if (!value) continue;
    nodes.push(node as Text);
    starts.push(text.length);
    text += value;
  }
  return { text, nodes, starts };
}

function isWordChar(char: string | undefined) {
  return !!char && /[\p{L}\p{N}'’-]/u.test(char);
}

/** Start offsets of every whole-word occurrence of `quote` in `text`. */
export function quoteOccurrences(text: string, quote: string): number[] {
  const out: number[] = [];
  if (!quote) return out;
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    const before = text[at - 1];
    const after = text[at + quote.length];
    const wordStart = !isWordChar(quote[0]) || !isWordChar(before);
    const wordEnd = !isWordChar(quote[quote.length - 1]) || !isWordChar(after);
    if (wordStart && wordEnd) out.push(at);
  }
  return out;
}

/**
 * Maps each UTF-16 index in `text` to its offset in the whitespace-normalized
 * text stream (matching Rust `extract.rs::block_stream_starts`, where blocks
 * are whitespace-collapsed and separated by a single character).
 */
function normalizedOffsets(text: string): Int32Array {
  const offsets = new Int32Array(text.length);
  let norm = 0;
  let inSpace = true;
  for (let i = 0; i < text.length; i += 1) {
    offsets[i] = norm;
    const code = text.charCodeAt(i);
    const isSpace =
      code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 160
      || (code > 127 && /\s/.test(text[i]));
    if (isSpace) {
      if (!inSpace) {
        norm += 1;
        inSpace = true;
      }
    } else {
      norm += 1;
      inSpace = false;
    }
  }
  return offsets;
}

const CHUNK_WINDOW_MIN_TOLERANCE = 512;

function pickOrdinalForChunk(
  occurrences: number[],
  isUnavailable: (ordinal: number) => boolean,
  normOffsets: Int32Array,
  chunkStart: number,
  sortedChunkStarts: number[],
): number | null {
  const idx = sortedChunkStarts.indexOf(chunkStart);
  const prevStart = idx > 0 ? sortedChunkStarts[idx - 1] : 0;
  const nextStart = idx >= 0 && idx + 1 < sortedChunkStarts.length
    ? sortedChunkStarts[idx + 1]
    : Number.POSITIVE_INFINITY;

  // Prefer the first unclaimed occurrence inside [chunkStart, nextStart).
  for (let ordinal = 0; ordinal < occurrences.length; ordinal += 1) {
    if (isUnavailable(ordinal)) continue;
    const pos = normOffsets[occurrences[ordinal]] ?? occurrences[ordinal];
    if (pos >= chunkStart && pos < nextStart) return ordinal;
  }

  // Otherwise check a bounded tolerance window around the chunk to absorb
  // minor DOM/extraction drift without reaching back into earlier chunks.
  const gapBefore = Math.max(0, chunkStart - prevStart);
  const tolBefore = chunkStart > 0
    ? Math.min(
      Math.max(CHUNK_WINDOW_MIN_TOLERANCE, Math.floor(chunkStart * 0.05)),
      Math.floor(gapBefore * 0.25),
    )
    : 0;
  const tolAfter = Number.isFinite(nextStart)
    ? Math.min(
      Math.max(CHUNK_WINDOW_MIN_TOLERANCE, Math.floor(nextStart * 0.05)),
      Math.floor((nextStart - chunkStart) * 0.25),
    )
    : 0;
  const windowStart = Math.max(0, chunkStart - tolBefore);
  const windowEnd = Number.isFinite(nextStart) ? nextStart + tolAfter : Number.POSITIVE_INFINITY;

  let bestOrdinal: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let ordinal = 0; ordinal < occurrences.length; ordinal += 1) {
    if (isUnavailable(ordinal)) continue;
    const pos = normOffsets[occurrences[ordinal]] ?? occurrences[ordinal];
    if (pos < windowStart || pos > windowEnd) continue;
    const distance = pos < chunkStart ? chunkStart - pos : pos - nextStart;
    if (distance < bestDistance) {
      bestDistance = distance;
      bestOrdinal = ordinal;
    }
  }
  return bestOrdinal;
}

/**
 * Pin each candidate to an unclaimed occurrence of its quote. When the backend
 * provides `chunkCharStart`, prefer an occurrence inside that chunk's window
 * (with tolerance for DOM whitespace differences) so a rare sense late in a
 * chapter never lands on a common sense earlier; without `chunkCharStart` (or
 * if the window misses), fall back smoothly to global document order.
 * Any occurrence whose character span overlaps one already taken is skipped,
 * mirroring `placePreglossInBlocks` so overlapping quotes (e.g. a word and a
 * phrase containing it) never stack or split each other's `<ruby>` wrappers.
 * Words already in the vocabulary book are marked saved: a word that
 * qualifies for both is shown as "查过的".
 */
export function placePregloss(
  doc: Document,
  items: VisiblePregloss[],
  savedWords: Iterable<string> = [],
): PlacedPregloss[] {
  return placePreglossInText(indexText(doc).text, items, savedWords);
}

/** `placePregloss` over the document's text, already flattened. */
export function placePreglossInText(
  text: string,
  items: VisiblePregloss[],
  savedWords: Iterable<string> = [],
): PlacedPregloss[] {
  const saved = new Set([...savedWords].map((word) => word.toLowerCase()));
  const claimed = new Map<string, Set<number>>();
  const takenSpans: Array<[number, number]> = [];
  const occurrencesCache = new Map<string, number[]>();
  const sortedChunkStarts = Array.from(
    new Set(
      items
        .map((item) => item.chunkCharStart)
        .filter((start): start is number => typeof start === "number" && Number.isFinite(start) && start >= 0),
    ),
  ).sort((a, b) => a - b);
  const normOffsets = sortedChunkStarts.length > 0 ? normalizedOffsets(text) : null;
  const overlapsTaken = (at: number, length: number) => {
    const end = at + length;
    return takenSpans.some(([start, stop]) => at < stop && end > start);
  };
  const placed: PlacedPregloss[] = [];
  for (const item of items) {
    const isSaved = saved.has(item.lemma.toLowerCase()) || saved.has(item.quote.toLowerCase());
    let occurrences = occurrencesCache.get(item.quote);
    if (!occurrences) {
      occurrences = quoteOccurrences(text, item.quote);
      occurrencesCache.set(item.quote, occurrences);
    }
    if (occurrences.length === 0) continue;
    let used = claimed.get(item.quote);
    if (!used) {
      used = new Set<number>();
      claimed.set(item.quote, used);
    }
    const quoteLength = item.quote.length;
    const isUnavailable = (candidate: number) =>
      used.has(candidate) || overlapsTaken(occurrences[candidate], quoteLength);
    let ordinal: number | null = null;
    if (
      normOffsets
      && typeof item.chunkCharStart === "number"
      && Number.isFinite(item.chunkCharStart)
      && item.chunkCharStart >= 0
    ) {
      ordinal = pickOrdinalForChunk(occurrences, isUnavailable, normOffsets, item.chunkCharStart, sortedChunkStarts);
    }
    if (ordinal === null) {
      for (let i = 0; i < occurrences.length; i += 1) {
        if (!isUnavailable(i)) {
          ordinal = i;
          break;
        }
      }
    }
    if (ordinal === null) continue;
    used.add(ordinal);
    const at = occurrences[ordinal];
    takenSpans.push([at, at + quoteLength]);
    placed.push({ item, ordinal, saved: isSaved || Boolean(item.lookedUp) });
  }
  return placed;
}

/**
 * Which text node (by position) and offset a flat-text offset falls in. The
 * start belongs to the node it begins in, the end to the node it finishes in,
 * so a quote ending exactly at a node boundary does not pull an empty piece of
 * the next node into the range.
 */
export function locateOffset(starts: number[], lengths: number[], offset: number, isEnd: boolean) {
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i];
    const stop = start + lengths[i];
    if (isEnd ? start < offset && offset <= stop : start <= offset && offset < stop) {
      return { node: i, offset: offset - start };
    }
  }
  return null;
}

/** The DOM range of the `ordinal`-th occurrence of `quote`, or null. */
export function preglossRange(doc: Document, quote: string, ordinal: number): Range | null {
  const index = indexText(doc);
  const at = quoteOccurrences(index.text, quote)[ordinal];
  if (at === undefined) return null;
  const end = at + quote.length;
  const lengths = index.nodes.map((node) => node.data.length);
  const startPoint = locateOffset(index.starts, lengths, at, false);
  const endPoint = locateOffset(index.starts, lengths, end, true);
  if (!startPoint || !endPoint) return null;
  const range = doc.createRange();
  range.setStart(index.nodes[startPoint.node], startPoint.offset);
  range.setEnd(index.nodes[endPoint.node], endPoint.offset);
  return range;
}

/**
 * Cap pregloss glosses per screen. Key words (the ones the model flagged as
 * mattering for the passage) go first, then document order.
 */
export function capPreglossPerScreen<T extends { item: VisiblePregloss; screen: number }>(
  placed: T[],
  perScreen = PREGLOSS_PER_SCREEN,
): T[] {
  const byScreen = new Map<number, T[]>();
  placed.forEach((entry) => {
    const list = byScreen.get(entry.screen) ?? [];
    list.push(entry);
    byScreen.set(entry.screen, list);
  });
  const keep = new Set<T>();
  for (const list of byScreen.values()) {
    const ranked = list
      .map((entry, order) => ({ entry, order }))
      .sort((a, b) => Number(b.entry.item.key) - Number(a.entry.item.key) || a.order - b.order);
    ranked.slice(0, perScreen).forEach(({ entry }) => keep.add(entry));
  }
  return placed.filter((entry) => keep.has(entry));
}

/** One paragraph of a plain-text book, as the text-book reader renders it. */
export interface PreglossTextBlock {
  /** The block's `source_start`, which is also its chunk's `chunkCharStart`. */
  start: number;
  /** The text as rendered; offsets below are into this string. */
  text: string;
}

/** A candidate pinned to a span of one text-book block. */
export interface BlockPregloss {
  item: VisiblePregloss;
  /** The block's `source_start`. */
  block: number;
  /** Rendered offsets into the block's text. */
  start: number;
  end: number;
  /** As in `PlacedPregloss`: drawn as a "查过的" gloss. */
  saved: boolean;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whole-word occurrences of `quote`, letting any run of whitespace in the
 * quote match any run in the text: the backend sent the model the paragraph
 * with its whitespace collapsed, while a text book renders its own line breaks.
 */
export function flexibleQuoteOccurrences(text: string, quote: string) {
  const out: Array<{ at: number; length: number }> = [];
  const trimmed = quote.trim();
  if (!trimmed) return out;
  const pattern = new RegExp(trimmed.split(/\s+/).map(escapeRegExp).join("\\s+"), "gu");
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0;
    const length = match[0].length;
    const wordStart = !isWordChar(trimmed[0]) || !isWordChar(text[at - 1]);
    const wordEnd = !isWordChar(trimmed[trimmed.length - 1]) || !isWordChar(text[at + length]);
    if (wordStart && wordEnd) out.push({ at, length });
  }
  return out;
}

/**
 * The text-book twin of `placePregloss`. A plain-text book knows where each
 * chunk starts (`chunkCharStart` is its first block's `source_start`), so a
 * candidate is looked for from its own chunk onwards rather than from the top
 * of the section, and lands on the first occurrence no earlier candidate took.
 * A candidate that would overlap one already placed is dropped, as the EPUB
 * install drops a range inside an existing gloss.
 */
export function placePreglossInBlocks(
  blocks: PreglossTextBlock[],
  items: VisiblePregloss[],
  savedWords: Iterable<string> = [],
): BlockPregloss[] {
  const saved = new Set([...savedWords].map((word) => word.toLowerCase()));
  const taken = new Map<number, Array<[number, number]>>();
  const placed: BlockPregloss[] = [];
  const cache = new Map<string, Array<{ at: number; length: number }>>();
  const occurrences = (block: PreglossTextBlock, quote: string) => {
    const key = `${block.start}\u0000${quote}`;
    let found = cache.get(key);
    if (!found) {
      found = flexibleQuoteOccurrences(block.text, quote);
      cache.set(key, found);
    }
    return found;
  };
  for (const item of items) {
    const from = item.chunkCharStart ?? Number.NEGATIVE_INFINITY;
    const first = blocks.findIndex((block) => block.start >= from);
    if (first === -1) continue;
    let spot: BlockPregloss | null = null;
    for (let index = first; index < blocks.length && !spot; index += 1) {
      const block = blocks[index];
      const used = taken.get(block.start) ?? [];
      for (const { at, length } of occurrences(block, item.quote)) {
        const end = at + length;
        if (used.some(([start, stop]) => at < stop && end > start)) continue;
        spot = {
          item,
          block: block.start,
          start: at,
          end,
          saved: saved.has(item.lemma.toLowerCase())
            || saved.has(item.quote.toLowerCase())
            || Boolean(item.lookedUp),
        };
        used.push([at, end]);
        taken.set(block.start, used);
        break;
      }
    }
    if (spot) placed.push(spot);
  }
  return placed;
}

/**
 * What a tap on a pregloss word carries besides its payload: whether it is a
 * vocabulary-list word (shown with its saved meaning, no 「我会了」), and the
 * single word under the finger — the dictionary's fallback when an idiom as a
 * whole is not in it.
 */
export interface PreglossTap {
  saved: boolean;
  tappedWord?: string;
}

/** The `data-pregloss` JSON a pregloss wrapper carries (see `preglossPayload`). */
export interface PreglossItemPayload {
  lemma: string;
  kind: PreglossKind;
  level: string;
  gloss: string;
}
