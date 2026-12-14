/**
 * Click-cycle modes for the bottom-right progress readout (P1.5). Persisted
 * per book, the same way `toc-state.ts` persists TOC UI state — see
 * `progressReadoutSettingKey` below and its use with `getBookSettings`/
 * `set_book_settings_bulk` in `Reader.tsx`.
 */
export type ProgressReadoutMode = "page" | "chapterTime" | "bookTime" | "hidden" | "bookProgress";

/** Click order: book progress → local pages → local time left → book time left → hidden. */
export const PROGRESS_READOUT_MODES: readonly ProgressReadoutMode[] = [
  "bookProgress",
  "page",
  "chapterTime",
  "bookTime",
  "hidden",
];

export const progressReadoutSettingKey = "progress_readout_mode";

/** Falls back to "page" for an unrecognized saved value. Books without a
 * saved mode use `defaultProgressReadoutMode` until the user clicks. */
export function parseProgressReadoutMode(value: string | undefined): ProgressReadoutMode {
  return (PROGRESS_READOUT_MODES as readonly string[]).includes(value ?? "")
    ? (value as ProgressReadoutMode)
    : "page";
}

/**
 * Which mode a book with no saved preference starts in. The three global
 * "progress display" toggles keep their authority over the new click-cycle:
 * with all of them off the reader asked for no progress metrics at all, so the
 * readout starts hidden. It stays clickable, so one click brings it back
 * without a trip to settings.
 */
export function defaultProgressReadoutMode(metrics: {
  showChapterProgress: boolean;
  showBookProgress: boolean;
  showPageNumbers: boolean;
}): ProgressReadoutMode {
  return metrics.showChapterProgress || metrics.showBookProgress || metrics.showPageNumbers
    ? "bookProgress"
    : "hidden";
}

export function nextProgressReadoutMode(mode: ProgressReadoutMode): ProgressReadoutMode {
  const index = PROGRESS_READOUT_MODES.indexOf(mode);
  return PROGRESS_READOUT_MODES[(index + 1) % PROGRESS_READOUT_MODES.length];
}

/**
 * Pages still ahead in the current section, counting the whole spread as read:
 * on a two-page spread the reader is looking at `current` and `visibleEnd`
 * both. Zero on the section's last page, or when the paginator gives no count.
 */
export function pagesLeftInSection(
  pageInfo: { current: number; total: number; visibleEnd?: number } | null | undefined,
): number {
  if (!pageInfo) return 0;
  return Math.max(0, pageInfo.total - Math.max(pageInfo.current, pageInfo.visibleEnd ?? 0));
}

/**
 * Clamps a whole-book or chapter percentage to a finite integer in [0, 100].
 * Guards against NaN, ±Infinity, and -0 ever reaching UI text or persisted state.
 */
export function sanitizeProgressPercent(value: unknown, fallback = 0): number {
  const safeFallback = typeof fallback === "number" && Number.isFinite(fallback)
    ? Math.max(0, Math.min(100, Math.round(fallback)))
    : 0;
  if (typeof value !== "number" || !Number.isFinite(value)) return safeFallback;
  const percent = Math.round(value);
  if (percent <= 0) return 0;
  return Math.min(100, percent);
}

/** Converts a 0–1 reading fraction into a finite integer percentage in [0, 100]. */
export function fractionToProgressPercent(fraction: unknown, fallback = 0): number {
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) {
    return sanitizeProgressPercent(fallback, 0);
  }
  return sanitizeProgressPercent(fraction * 100, fallback);
}

export interface AdjacentProgressInput {
  progress: number;
  pageInfo: { current: number; total: number; visibleEnd?: number } | null | undefined;
  pacePosition: { fraction: number; sectionEnd: number; screen: number } | null | undefined;
}

export interface AdjacentProgressStep {
  progress: number;
  fraction: number | null;
  pagesLeft: number;
  page: number | null;
}

/**
 * Projects the resting progress readout inputs one page forward (`delta = 1`)
 * or backward (`delta = -1`) from the current page so the curl sheet's
 * under-page and incoming top-sheet footers show that page's own whole-book
 * percentage and remaining-page count before the turn lands.
 */
export function stepProgressForAdjacentPage(
  { progress, pageInfo, pacePosition }: AdjacentProgressInput,
  delta: 1 | -1,
): AdjacentProgressStep {
  const safeProgress = sanitizeProgressPercent(progress);
  const hasPace = Boolean(
    pacePosition
      && Number.isFinite(pacePosition.fraction)
      && Number.isFinite(pacePosition.sectionEnd)
      && Number.isFinite(pacePosition.screen)
      && pacePosition.screen > 0,
  );
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

  if (!pageInfo || pageInfo.total < 1) {
    return {
      progress: safeProgress,
      fraction: hasPace ? clamp01(pacePosition!.fraction) : null,
      pagesLeft: 0,
      page: null,
    };
  }

  const curEnd = Math.max(pageInfo.current, pageInfo.visibleEnd ?? 0);
  if (delta > 0) {
    const staysInSection = curEnd < pageInfo.total;
    const pagesLeft = Math.max(0, pageInfo.total - (curEnd + 1));
    const page = Math.min(pageInfo.total, pageInfo.current + 1);
    const fraction = hasPace
      ? clamp01(staysInSection ? pacePosition!.fraction + pacePosition!.screen : pacePosition!.fraction)
      : null;
    return {
      progress: fraction !== null ? fractionToProgressPercent(fraction, safeProgress) : safeProgress,
      fraction,
      pagesLeft,
      page,
    };
  }

  const staysInSection = pageInfo.current > 1;
  const pagesLeft = staysInSection ? Math.max(0, pageInfo.total - (pageInfo.current - 1)) : 0;
  const page = Math.max(1, pageInfo.current - 1);
  const fraction = hasPace
    ? clamp01(pacePosition!.fraction - pacePosition!.screen)
    : null;
  return {
    progress: fraction !== null ? fractionToProgressPercent(fraction, safeProgress) : safeProgress,
    fraction,
    pagesLeft,
    page,
  };
}
