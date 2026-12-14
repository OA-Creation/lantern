import type { ReadingStatsQuery, ReadingStatsRange } from "./types";

export type BackendQuery = {
  periodStart: number;
  periodEnd: number;
  scopeBookId: string | null;
  timezoneOffsetMinutes: number;
};

function rangeBounds(range: ReadingStatsRange, now = new Date()): [number, number] {
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  if (range === "last30Days") return [new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29).getTime(), end];
  if (range === "year") return [new Date(now.getFullYear(), 0, 1).getTime(), end];
  return [Date.UTC(2000, 0, 1), end];
}

export function toBackendQuery(query: ReadingStatsQuery): BackendQuery {
  const [periodStart, periodEnd] = rangeBounds(query.range);
  return {
    periodStart,
    periodEnd,
    scopeBookId: query.bookId,
    timezoneOffsetMinutes: new Date().getTimezoneOffset(),
  };
}
