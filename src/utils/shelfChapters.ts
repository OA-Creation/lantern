import type { ShelfChapters } from "../hooks/useShelfAutoStatus.ts";

type Run = [number, number];
type Translator = (key: string, options?: Record<string, unknown>) => string;

/** 「接着往后」 goes this far. */
export const NEXT_CHAPTERS = 20;

/** 「章」, or 「页」 for a PDF. */
export function chapterUnit(chapters: Pick<ShelfChapters, "pages">, t: Translator): string {
  return t(chapters.pages ? "shelfAuto.range.page" : "shelfAuto.range.chapter");
}

/** 「130–149、160」. */
export function formatRuns(runs: Run[], t: Translator): string {
  return runs
    .map(([first, last]) => (first === last ? String(first) : `${first}–${last}`))
    .join(t("shelfAuto.range.and"));
}

/** 「第 130–149 章」. */
export function chapterRunsLabel(chapters: Pick<ShelfChapters, "pages">, runs: Run[], t: Translator): string {
  return t(chapters.pages ? "shelfAuto.range.pages" : "shelfAuto.range.chapters", { ranges: formatRuns(runs, t) });
}

/** What of the last order is ready. */
export function readyOfOrder({ askedRanges, readyRanges }: ShelfChapters): Run[] {
  return askedRanges.flatMap(([first, last]) =>
    readyRanges
      .map(([from, to]): Run => [Math.max(first, from), Math.min(last, to)])
      .filter(([from, to]) => from <= to));
}

/** The chapters 「接着往后」 asks for, or `null` when none is left. */
export function nextRun({ next, count }: Pick<ShelfChapters, "next" | "count">, howMany = NEXT_CHAPTERS): Run | null {
  return next ? [next, Math.min(count, next + howMany - 1)] : null;
}
