/**
 * The 3px spine down the reader's left edge (design §11, 「书脊」): one segment
 * per top-level chapter, sized by where the chapter starts in the book, and
 * filled by how far into the book the reader is.
 *
 * Filled from book progress, not reading history: a chapter behind the reader
 * counts as reached. Where a format gives no section fractions, the spine is a
 * single segment for the whole book.
 */
export interface SpineChapter {
  title: string;
  depth: number;
  sectionIndex?: number;
}

export interface SpineSegment {
  /** Where the segment starts and ends, as fractions of the whole book. */
  start: number;
  end: number;
  /** 0–1: how much of the segment the reader has passed. */
  fill: number;
  current: boolean;
  /** The chapter's title, or empty for the single whole-book segment. */
  title: string;
}

/** Below this, a chapter would be a hairline the eye cannot separate from its neighbours. */
const MIN_SEGMENT = 0.004;

export function spineSegments(
  chapters: readonly SpineChapter[],
  sectionFractions: readonly number[],
  /** Book progress, 0–100, as the reader keeps it. */
  progress: number,
): SpineSegment[] {
  const at = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress / 100 : 0));
  const starts: { start: number; title: string }[] = [];
  for (const chapter of chapters) {
    if (chapter.depth !== 0 || chapter.sectionIndex === undefined) continue;
    const start = sectionFractions[chapter.sectionIndex];
    if (!Number.isFinite(start) || start < 0 || start >= 1) continue;
    const previous = starts[starts.length - 1];
    // Out of order or too close to the last: the TOC and the spine disagree
    // about order, or two entries share a section. Keep the first.
    if (previous && start - previous.start < MIN_SEGMENT) continue;
    starts.push({ start, title: chapter.title });
  }
  if (starts.length === 0) {
    return [{ start: 0, end: 1, fill: at, current: true, title: "" }];
  }
  // Front matter before the first chapter belongs to it.
  starts[0] = { ...starts[0], start: 0 };
  return starts.map(({ start, title }, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].start : 1;
    const fill = Math.round(Math.min(1, Math.max(0, (at - start) / (end - start))) * 1000) / 1000;
    const current = at >= start && (at < end || (end === 1 && at === 1));
    return { start, end, fill, current, title };
  });
}

export interface SpineLayoutRect {
  top: number;
  bottom: number;
  height: number;
}

export interface SpineLayoutInput {
  /** Reader body container hosting both the left edge zone and the text column. */
  container: SpineLayoutRect;
  /** Book viewport (`<main>`). May extend behind an absolutely positioned curl footer. */
  text: SpineLayoutRect;
  /** Bottom progress footer (`<footer>`), if mounted. */
  footer: SpineLayoutRect | null;
  /** Desired top and bottom margin inside the text block (48px paginated, 16px scroll). */
  margin: number;
  /** Optional text-block height cap (1440px in paginated EPUB). */
  maxHeight?: number;
}

export interface SpineLayout {
  /** Bottom inset of the edge hit zone inside the container (`>= footer height`). */
  edgeBottom: number;
  /** Top offset of the 3px spine inside the edge hit zone. */
  spineTop: number;
  /** Bottom offset of the 3px spine inside the edge hit zone. */
  spineBottom: number;
  /** False when there is not enough vertical room above the footer to paint the spine. */
  visible: boolean;
}

const MIN_SPINE_HEIGHT = 24;
const MIN_SPINE_MARGIN = 4;

/**
 * Compute vertical bounds for both the left edge hit zone and the 3px spine so
 * neither can overlap the bottom progress footer — including when full-screen
 * curl mode takes the footer out of flex flow or when the window is very short.
 */
export function computeSpineLayout({
  container,
  text,
  footer,
  margin,
  maxHeight,
}: SpineLayoutInput): SpineLayout {
  const containerHeight = Math.max(0, container.height);
  const rawFooterHeight = footer && footer.height > 0
    ? Math.max(0, container.bottom - footer.top)
    : 0;
  // Ceil fractional heights (zoom / DPR) so the edge zone stays strictly above footer.top.
  const edgeBottom = Math.min(containerHeight, rawFooterHeight > 0 ? Math.ceil(rawFooterHeight) : 0);
  const edgeBottomY = container.bottom - edgeBottom;
  const edgeHeight = Math.max(0, containerHeight - edgeBottom);

  const clampedTopY = Math.max(container.top, text.top);
  const clampedBottomY = Math.min(edgeBottomY, text.bottom);
  const contentHeight = Math.max(0, clampedBottomY - clampedTopY);

  if (edgeHeight <= 0 || contentHeight < MIN_SPINE_HEIGHT + MIN_SPINE_MARGIN * 2) {
    return { edgeBottom, spineTop: 0, spineBottom: 0, visible: false };
  }

  const nominalInset = Math.max(
    margin,
    maxHeight && contentHeight > maxHeight ? (contentHeight - maxHeight) / 2 : 0,
  );
  const maxInset = Math.floor((contentHeight - MIN_SPINE_HEIGHT) / 2);
  const inset = Math.max(MIN_SPINE_MARGIN, Math.min(nominalInset, maxInset));

  const spineTop = Math.max(0, clampedTopY - container.top + inset);
  const spineBottom = Math.max(0, edgeBottomY - clampedBottomY + inset);

  return {
    edgeBottom,
    spineTop,
    spineBottom,
    visible: edgeHeight - spineTop - spineBottom >= MIN_SPINE_HEIGHT,
  };
}

export function sameSpineLayout(a: SpineLayout | null, b: SpineLayout | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.edgeBottom === b.edgeBottom
    && a.spineTop === b.spineTop
    && a.spineBottom === b.spineBottom
    && a.visible === b.visible;
}
