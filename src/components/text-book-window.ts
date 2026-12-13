import type { TextBookBlock } from "./text-book-location";

/**
 * A plain-text book is rendered a window at a time, never whole: a 5 MB TXT
 * laid out as one multi-column flow froze the window for 16 s, a 20 MB one
 * for over a minute (see docs/impls/text-book-window.md).
 *
 * The window is a run of consecutive segments. A segment starts where the
 * paginated layout already starts a new column — a chapter heading that
 * `starts_page` — so a segment lays out the same whatever is rendered before
 * it, and the window can grow and shrink at its edges without moving a single
 * line of what is on screen. A chapter longer than `SEGMENT_SOFT_CHARS` is cut
 * at a paragraph boundary as well, and that cut starts a new column too.
 */
export interface TextBookSegment {
  /** Index of the segment's first block in the flattened block list. */
  firstBlock: number;
  /** One past the segment's last block. */
  endBlock: number;
  /** `source_start` of the first block. */
  start: number;
  /** `source_end` of the last block. */
  end: number;
  /** The run of segments between two page-starting headings: the paginated "chapter" pages are counted in. */
  chapter: number;
  /** Starts with a page-starting heading (or the book): the break before it is the book's own. */
  hard: boolean;
}

export interface TextBookWindow {
  /** First rendered segment. */
  lo: number;
  /** Last rendered segment (inclusive). */
  hi: number;
  /**
   * An empty column before the window, so that on a two-page spread a page
   * keeps the side it was laid out on when the window's start moves. Always 0
   * outside a two-column spread.
   */
  lead: 0 | 1;
}

/** A chapter past this many characters is cut at a paragraph boundary. */
export const SEGMENT_SOFT_CHARS = 40_000;
/** How much text the window keeps rendered on each side of the reader. */
export const WINDOW_MARGIN_CHARS = 16_000;
/** Below this much text on a side, the window grows before the reader runs out of pages. */
export const WINDOW_MIN_MARGIN_CHARS = 8_000;
/** A segment wholly this far from the reader is dropped. */
export const WINDOW_TRIM_CHARS = 48_000;

export function buildTextBookSegments(
  blocks: readonly TextBookBlock[],
  softChars = SEGMENT_SOFT_CHARS,
): TextBookSegment[] {
  const segments: TextBookSegment[] = [];
  let chapter = 0;
  let current: TextBookSegment | null = null;
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    const hard = index > 0 && block.kind === "heading" && block.starts_page === true;
    const soft = !hard
      && current !== null
      && block.source_start - current.start >= softChars;
    if (current === null || hard || soft) {
      if (current) segments.push(current);
      if (hard) chapter += 1;
      current = {
        firstBlock: index,
        endBlock: index + 1,
        start: block.source_start,
        end: block.source_end,
        chapter,
        hard: hard || index === 0,
      };
      continue;
    }
    current.endBlock = index + 1;
    current.end = block.source_end;
  }
  if (current) segments.push(current);
  return segments;
}

/** The segment holding `sourceOffset` (the last one for an offset past the end). */
export function segmentIndexAtOffset(segments: readonly TextBookSegment[], sourceOffset: number): number {
  let low = 0;
  let high = segments.length - 1;
  let result = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (segments[middle].start <= sourceOffset) {
      result = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return result;
}

/** The window the reader at `sourceOffset` wants: its segment and `margin` characters on each side. */
export function desiredTextBookWindow(
  segments: readonly TextBookSegment[],
  sourceOffset: number,
  margin = WINDOW_MARGIN_CHARS,
): TextBookWindow {
  if (segments.length === 0) return { lo: 0, hi: -1, lead: 0 };
  const current = segmentIndexAtOffset(segments, sourceOffset);
  let lo = current;
  while (lo > 0 && sourceOffset - segments[lo].start < margin) lo -= 1;
  let hi = current;
  while (hi < segments.length - 1 && segments[hi].end - sourceOffset < margin) hi += 1;
  return { lo, hi, lead: 0 };
}

/**
 * The window to move to from `window` for a reader at `sourceOffset`, or null
 * to keep it. It is kept while there is at least `minMargin` of text on each
 * side and no segment lies wholly `trim` characters away, so reading on only
 * re-renders the window every few chapters.
 */
export function nextTextBookWindow(
  segments: readonly TextBookSegment[],
  window: TextBookWindow,
  sourceOffset: number,
  options: { margin?: number; minMargin?: number; trim?: number } = {},
): TextBookWindow | null {
  if (segments.length === 0) return null;
  const margin = options.margin ?? WINDOW_MARGIN_CHARS;
  const minMargin = options.minMargin ?? WINDOW_MIN_MARGIN_CHARS;
  const trim = options.trim ?? WINDOW_TRIM_CHARS;
  const last = segments.length - 1;
  const lo = Math.min(Math.max(0, window.lo), last);
  const hi = Math.min(Math.max(lo, window.hi), last);
  const current = segmentIndexAtOffset(segments, sourceOffset);
  const inside = current >= lo && current <= hi;
  const beforeOk = lo === 0 || sourceOffset - segments[lo].start >= minMargin;
  const afterOk = hi === last || segments[hi].end - sourceOffset >= minMargin;
  const notTooFarBefore = sourceOffset - segments[lo].end < trim;
  const notTooFarAfter = segments[hi].start - sourceOffset < trim;
  if (inside && beforeOk && afterOk && notTooFarBefore && notTooFarAfter
    && lo === window.lo && hi === window.hi) {
    return null;
  }
  const desired = desiredTextBookWindow(segments, sourceOffset, margin);
  // Keep what is already rendered and still near: a window that only grows
  // on one side leaves the other side's layout, and its re-render, alone.
  const nextLo = inside && notTooFarBefore && beforeOk ? Math.min(lo, desired.lo) : desired.lo;
  const nextHi = inside && notTooFarAfter && afterOk ? Math.max(hi, desired.hi) : desired.hi;
  if (nextLo === window.lo && nextHi === window.hi) return null;
  return { lo: nextLo, hi: nextHi, lead: window.lead };
}

/** The segments of one chapter (the run between two page-starting headings). */
export function chapterSegmentRange(
  segments: readonly TextBookSegment[],
  segmentIndex: number,
): { first: number; last: number } {
  const chapter = segments[segmentIndex]?.chapter;
  let first = segmentIndex;
  while (first > 0 && segments[first - 1].chapter === chapter) first -= 1;
  let last = segmentIndex;
  while (last < segments.length - 1 && segments[last + 1].chapter === chapter) last += 1;
  return { first, last };
}

/**
 * Which blocks get no first-line indent, exactly as the whole-book renderer
 * decided: the first paragraph of the first chunk, and a paragraph that
 * directly follows a heading within its chunk.
 */
export function unindentedBlockStarts(chunks: ReadonlyArray<{ blocks: readonly TextBookBlock[] }>): Set<number> {
  const out = new Set<number>();
  chunks.forEach((chunk, chunkIndex) => {
    let sawParagraph = chunkIndex > 0;
    chunk.blocks.forEach((block, blockIndex) => {
      if (block.kind === "heading") return;
      const first = !sawParagraph;
      sawParagraph = true;
      if (first || chunk.blocks[blockIndex - 1]?.kind === "heading") out.add(block.source_start);
    });
  });
  return out;
}

/**
 * The columns a paginated scroller holds, and the last spread it can show
 * whole. WebKit's scroll width stops at the last column's text, a padding
 * short of its page, and on a two-page spread an odd number of columns ends
 * half a spread short besides: a turn or the settle snap aimed past the last
 * whole spread lands back on it, or a padding off. The width is a column's
 * multiple only to a pixel or so, hence the rounding.
 */
export function paginatedSpreads(
  scrollWidth: number,
  clientWidth: number,
  pageColumns: number,
): { columns: number; lastReachable: number } {
  const viewport = Math.max(1, clientWidth);
  return {
    columns: Math.max(pageColumns, Math.round(scrollWidth / (viewport / pageColumns))),
    lastReachable: Math.max(0, Math.floor((scrollWidth - viewport + 1) / viewport)),
  };
}

/**
 * Whether the block that closes the book should start a column of its own so
 * the last spread is whole: on a two-page spread, after an odd number of
 * columns. `tailShown` says whether `scrollWidth` already counts that column.
 */
export function needsTailColumn(
  scrollWidth: number,
  clientWidth: number,
  pageColumns: number,
  tailShown: boolean,
): boolean {
  if (pageColumns !== 2) return false;
  const { columns } = paginatedSpreads(scrollWidth, clientWidth, pageColumns);
  return (columns - (tailShown ? 1 : 0)) % 2 === 1;
}
