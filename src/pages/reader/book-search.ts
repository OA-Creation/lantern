/**
 * Pure logic for the P1.2 book search panel — kept separate from
 * `BookSearchPanel.tsx` so the scope-filtering and CFI-containment math can
 * be unit tested without a live `view.search()` generator or a mounted
 * component. The engine (`view.search()`) already groups matches by chapter
 * as it streams them (see `FoliateSearchYield` in `foliate-types.ts`), so
 * there is no separate "group by chapter" step here — the interesting logic
 * starts once those groups exist.
 */
import type { FoliateSearchHit } from "./foliate-types";

/** Minimal shape of foliate-js's vendored `epubcfi.js` needed for containment checks. */
export interface CfiModule {
  collapse(cfi: string, toEnd?: boolean): string;
  compare(left: string, right: string): number;
}

export type BookSearchScope = "book" | "highlights" | "vocab";

/** One chapter's worth of search hits, as accumulated from `view.search()`'s yields. */
export interface SearchChapterGroup {
  label: string;
  hits: FoliateSearchHit[];
}

/** An empty/whitespace-only query is a no-op, not a full-book scan. */
export function isSearchableQuery(query: string): boolean {
  return query.trim().length > 0;
}

type CfiBounds = { start: string; end: string };

function cfiBounds(location: string, cfi: CfiModule): CfiBounds | null {
  try {
    return { start: cfi.collapse(location), end: cfi.collapse(location, true) };
  } catch {
    return null;
  }
}

function containsHit(bounds: CfiBounds, hit: CfiBounds, cfi: CfiModule): boolean {
  try {
    return cfi.compare(bounds.start, hit.start) <= 0 && cfi.compare(hit.end, bounds.end) <= 0;
  } catch {
    return false;
  }
}

export function cfiFallsWithin(hitCfi: string, location: string, cfi: CfiModule): boolean {
  const hit = cfiBounds(hitCfi, cfi);
  const bounds = cfiBounds(location, cfi);
  return !!hit && !!bounds && containsHit(bounds, hit, cfi);
}

/**
 * Narrows the raw chapter-grouped result stream to hits that land inside one
 * of `scopeLocations` (highlight ranges for the "highlights" scope, vocab
 * CFIs for "vocab") — "book" scope is the identity. Chapters left with no
 * hits after filtering are dropped so the list only ever shows chapters that
 * actually have something under the active scope.
 */
export function filterGroupsByScope(
  groups: readonly SearchChapterGroup[],
  scope: BookSearchScope,
  scopeLocations: readonly string[],
  cfi: CfiModule,
): SearchChapterGroup[] {
  if (scope === "book") {
    return groups.map((group) => ({ label: group.label, hits: [...group.hits] }));
  }
  if (!scopeLocations.length || !groups.length) return [];
  const locations = scopeLocations.map((location) => cfiBounds(location, cfi)).filter((b) => b !== null);
  return groups
    .map((group) => ({
      label: group.label,
      hits: group.hits.filter(({ cfi: value }) => {
        // Foliate orders whole ranges by start first. Only highlights require both endpoints.
        const hit = scope === "highlights" ? cfiBounds(value, cfi) : { start: value, end: value };
        return hit && locations.some((location) => containsHit(location, hit, cfi));
      }),
    }))
    .filter((group) => group.hits.length > 0);
}

/** Total hit count across every chapter group — the result-count line in the panel. */
export function countHits(groups: readonly SearchChapterGroup[]): number {
  return groups.reduce((total, group) => total + group.hits.length, 0);
}

export interface SearchExcerptParts {
  pre: string;
  match: string;
  post: string;
}

/** Defensive normalization of the engine's excerpt shape — `pre`/`match`/`post` render as plain text with `match` emphasized. */
export function normalizeExcerpt(
  excerpt: { pre?: string; match?: string; post?: string } | null | undefined,
): SearchExcerptParts {
  return {
    pre: excerpt?.pre ?? "",
    match: excerpt?.match ?? "",
    post: excerpt?.post ?? "",
  };
}
