import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { Search, SearchX } from "./icons.ts";
import { useHighlights } from "../hooks/useBookmarks";
import { useDictionary } from "../hooks/useDictionary";
import { logIgnoredError } from "../utils/logIgnoredError";
import {
  countHits,
  filterGroupsByScope,
  isSearchableQuery,
  normalizeExcerpt,
  type BookSearchScope,
  type CfiModule,
  type SearchChapterGroup,
} from "../pages/reader/book-search";
import type { FoliateSearchYield, FoliateView } from "../pages/reader/foliate-types";
import { loadFoliateModules } from "../pages/reader/foliate-modules";
import { parseTextLocation } from "./text-book-location";
import type { TextBookSearchSource } from "./TextBookReader";
import ProgressBar from "./ui/ProgressBar";

interface BookSearchPanelProps {
  open: boolean;
  onClose: () => void;
  bookId: string;
  viewRef: MutableRefObject<FoliateView | null>;
  /** Search source for TXT/Markdown books (which do not mount a FoliateView). */
  textSearchRef?: MutableRefObject<TextBookSearchSource | null>;
  /** Bumped by the reader on every ⌘F, even while already open, so the input re-focuses/re-selects. */
  focusToken: number;
  onNavigateToCfi: (cfi: string) => void;
  /** `card`: inside the reader's 「浮笺」 card, which draws the surface and the title. See `TableOfContents`. */
  variant?: "column" | "card";
}

/** How long typing pauses before a query actually runs — searching a whole book is expensive. */
const SEARCH_DEBOUNCE_MS = 400;

const SCOPES: BookSearchScope[] = ["book", "highlights", "vocab"];

export interface CancellableBookSearchCallbacks {
  onProgress: (progress: number) => void;
  onGroup: (group: SearchChapterGroup) => void;
  onDone: () => void;
  onError: (error: unknown) => void;
}

function abortSearchIterator(iterator: AsyncIterator<FoliateSearchYield> | null): void {
  if (!iterator) return;
  try {
    void Promise.resolve(iterator.return?.()).catch(() => {});
  } catch {
    // Ignore synchronous teardown failures on a superseded search generator.
  }
}

/**
 * Consumes a `view.search()` async generator and returns a cancel handle that
 * marks the run cancelled and immediately invokes `iterator.return?.()` so the
 * engine stops walking remaining chapters instead of burning CPU/battery.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function startCancellableBookSearch(
  iterator: AsyncIterator<FoliateSearchYield>,
  callbacks: CancellableBookSearchCallbacks,
): () => void {
  let cancelled = false;
  let returned = false;
  const stopIterator = () => {
    if (returned) return;
    returned = true;
    abortSearchIterator(iterator);
  };

  (async () => {
    try {
      while (!cancelled) {
        const step = await iterator.next();
        if (cancelled) {
          stopIterator();
          return;
        }
        if (step.done) {
          callbacks.onDone();
          return;
        }
        const result = step.value;
        if (result === "done") {
          callbacks.onDone();
          stopIterator();
          return;
        }
        if ("progress" in result) {
          callbacks.onProgress(result.progress);
        } else {
          callbacks.onGroup({ label: result.label, hits: result.subitems });
        }
      }
    } catch (error: unknown) {
      if (!cancelled) {
        callbacks.onError(error);
      }
    }
  })();

  return () => {
    if (cancelled) return;
    cancelled = true;
    stopIterator();
  };
}

/** Whether a TXT search hit (`textloc:v2:...`) overlaps a vocab location. */
// eslint-disable-next-line react-refresh/only-export-components
export function textLocationFallsWithin(hitLocation: string, scopeLocation: string): boolean {
  const hit = parseTextLocation(hitLocation);
  const scope = parseTextLocation(scopeLocation);
  if (!hit || !scope) return false;
  if (scope.start === scope.end) {
    return scope.start >= hit.start && scope.start <= hit.end;
  }
  return hit.start <= scope.end && hit.end >= scope.start;
}

/** Filters TXT/Markdown search result groups to hits matching highlight or vocab `textloc` spans. */
// eslint-disable-next-line react-refresh/only-export-components
export function filterTextGroupsByScope(
  groups: readonly SearchChapterGroup[],
  scopeLocations: readonly string[],
  scope: Exclude<BookSearchScope, "book"> = "vocab",
): SearchChapterGroup[] {
  if (!scopeLocations.length || !groups.length) return [];
  const highlights = scope === "highlights"
    ? scopeLocations.map(parseTextLocation).filter((location) => location !== null)
    : null;
  return groups
    .map((group) => ({
      label: group.label,
      hits: group.hits.filter(({ cfi }) => {
        if (!highlights) return scopeLocations.some((location) => textLocationFallsWithin(cfi, location));
        const hit = parseTextLocation(cfi);
        return hit && highlights.some((mark) => mark.start <= hit.start && hit.end <= mark.end);
      }),
    }))
    .filter((group) => group.hits.length > 0);
}

export default function BookSearchPanel({
  open,
  onClose,
  bookId,
  viewRef,
  textSearchRef,
  focusToken,
  onNavigateToCfi,
  variant = "column",
}: BookSearchPanelProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [scope, setScope] = useState<BookSearchScope>("book");
  const [rawGroups, setRawGroups] = useState<SearchChapterGroup[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState<number | null>(null);
  const [cfiModule, setCfiModule] = useState<CfiModule | null>(null);
  const [lastClickedCfi, setLastClickedCfi] = useState<string | null>(null);
  const searchGenerationRef = useRef(0);
  const activeSearchIteratorRef = useRef<AsyncIterator<FoliateSearchYield> | null>(null);

  const { highlights } = useHighlights(bookId);
  const { words } = useDictionary(bookId);

  // Esc closes, same as the other reader panels (AiPanel, FootnotePopover, …).
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // Focus (and select any existing text in) the input whenever the reader
  // asks — on first open, and again on every subsequent ⌘F.
  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open, focusToken]);

  // A fresh book means a fresh query — the last book's results/CFIs mean
  // nothing here.
  useEffect(() => {
    setQuery("");
    setActiveQuery("");
    setRawGroups([]);
    setLastClickedCfi(null);
  }, [bookId]);

  // epubcfi.js lives in /public, so it comes in through the module bridge the
  // reader already uses elsewhere (highlight-ranges.ts) rather than a direct
  // dynamic import, which Vite's dev server refuses to serve.
  useEffect(() => {
    let cancelled = false;
    loadFoliateModules()
      .then((modules) => {
        if (!cancelled) setCfiModule(modules.epubcfi);
      })
      .catch((error: unknown) => logIgnoredError("reader.book-search-cfi", error));
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounce: typing pauses before the (expensive, whole-book) search fires.
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => setActiveQuery(query), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, open]);

  // Runs (and cleanly supersedes) the engine search for `activeQuery`. Both a
  // generation token and the active async iterator are tracked so typing a new
  // query, closing the panel, or unmounting marks the run cancelled and calls
  // `iterator.return?.()` right away, terminating the background chapter walk.
  useEffect(() => {
    const searchEngine = viewRef.current ?? textSearchRef?.current ?? null;
    const generation = ++searchGenerationRef.current;
    const previousIterator = activeSearchIteratorRef.current;
    activeSearchIteratorRef.current = null;
    abortSearchIterator(previousIterator);
    setRawGroups([]);
    setLastClickedCfi(null);
    setSearchProgress(null);
    setIsSearching(false);
    if (!open || !searchEngine) return;
    if (!isSearchableQuery(activeQuery)) {
      // Nothing left to show — and nothing left to show it in, either: drop
      // whatever matches the previous query annotated in the text.
      searchEngine.clearSearch();
      return;
    }
    setIsSearching(true);
    const iterator = searchEngine.search({ query: activeQuery });
    activeSearchIteratorRef.current = iterator;
    const cancel = startCancellableBookSearch(iterator, {
      onProgress: (progress) => {
        if (searchGenerationRef.current !== generation) return;
        setSearchProgress(progress);
      },
      onGroup: (group) => {
        if (searchGenerationRef.current !== generation) return;
        setRawGroups((prev) => [...prev, group]);
      },
      onDone: () => {
        if (activeSearchIteratorRef.current === iterator) {
          activeSearchIteratorRef.current = null;
        }
        if (searchGenerationRef.current !== generation) return;
        setIsSearching(false);
        setSearchProgress(null);
      },
      onError: (error) => {
        if (activeSearchIteratorRef.current === iterator) {
          activeSearchIteratorRef.current = null;
        }
        if (searchGenerationRef.current === generation) {
          setIsSearching(false);
          setSearchProgress(null);
        }
        logIgnoredError("reader.book-search", error);
      },
    });
    return () => {
      if (activeSearchIteratorRef.current === iterator) {
        activeSearchIteratorRef.current = null;
      }
      cancel();
    };
  }, [activeQuery, open, textSearchRef, viewRef]);

  const scopeLocations = useMemo(() => {
    if (scope === "highlights") return highlights.map((highlight) => highlight.cfi_range);
    if (scope === "vocab") {
      return words
        .map((word) => word.cfi)
        .filter((cfi): cfi is string => Boolean(cfi));
    }
    return [];
  }, [scope, highlights, words]);

  const displayGroups = useMemo(() => {
    if (scope === "book") return rawGroups;
    const hasTextHits = rawGroups.some((group) =>
      group.hits.some((hit) => hit.cfi.startsWith("textloc:")));
    if (hasTextHits) {
      return filterTextGroupsByScope(rawGroups, scopeLocations, scope);
    }
    if (!cfiModule) return [];
    return filterGroupsByScope(rawGroups, scope, scopeLocations, cfiModule);
  }, [rawGroups, scope, scopeLocations, cfiModule]);

  const resultCount = countHits(displayGroups);
  const hasQuery = isSearchableQuery(query);

  // Literal `t()` calls so the i18n key-usage scan (tests/i18n-keys.test.ts)
  // can see them — a key built from a template string would be invisible to it.
  const scopeLabels: Record<BookSearchScope, string> = {
    book: t("reader.search.scope.book"),
    highlights: t("reader.search.scope.highlights"),
    vocab: t("reader.search.scope.vocab"),
  };

  if (!open) return null;

  const handleResultClick = (cfi: string) => {
    setLastClickedCfi(cfi);
    (viewRef.current ?? textSearchRef?.current)?.setActiveSearch(cfi);
    onNavigateToCfi(cfi);
  };

  return (
    // Width and docking belong to the reader, not here — see the same note in
    // `TableOfContents`.
    <aside
      aria-label={t("reader.search.title")}
      className={variant === "card"
        ? "flex h-full min-h-0 w-full flex-col"
        : "flex h-full min-h-0 w-full flex-col md:bg-bg-muted md:border-r md:border-border"}
    >
      <div className={variant === "card"
        ? "shrink-0 px-4 pb-2 flex flex-col gap-2"
        : "shrink-0 px-4 pb-2 flex flex-col gap-2 md:border-b md:border-border md:px-5 md:py-3 md:bg-bg-surface"}>
        {/* Below the breakpoint this panel rises in the reader's bottom sheet,
            which already names it — see `narrowSheetProps`. Two identical
            titles stacked one on the other read as a bug. */}
        <h2 className={variant === "card" ? "sr-only" : "hidden md:block text-subhead font-semibold text-text-primary leading-5"}>
          {t("reader.search.title")}
        </h2>
        <div className="flex items-center gap-1.5 h-[30px] touch:h-11 px-2 rounded-lg bg-bg-input border border-border">
          <Search size={14} className="text-text-muted shrink-0" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => event.stopPropagation()}
            placeholder={t("reader.search.placeholder")}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            className="flex-1 min-w-0 text-body text-text-primary bg-transparent outline-none placeholder:text-text-placeholder [&::-webkit-search-cancel-button]:hidden"
          />
        </div>
        <div className="flex gap-1">
          {SCOPES.map((candidate) => (
            <button
              key={candidate}
              type="button"
              onClick={() => setScope(candidate)}
              className={`flex-1 h-[26px] touch:h-9 rounded-full text-caption font-medium cursor-pointer transition-colors ${
                scope === candidate
                  ? "bg-accent-bg text-accent-text"
                  : "text-text-muted hover:bg-bg-input"
              }`}
            >
              {scopeLabels[candidate]}
            </button>
          ))}
        </div>
        {hasQuery && (
          <p className="text-caption text-text-muted leading-4">
            {isSearching
              ? t("reader.search.progress", { percent: Math.round((searchProgress ?? 0) * 100) })
              : t("reader.search.resultCount", { count: resultCount })}
          </p>
        )}
      </div>

      {isSearching && (
        <div className="shrink-0 px-5 pt-2">
          <ProgressBar
            className="w-full"
            value={searchProgress ?? 0}
            label={t("reader.search.progress", { percent: Math.round((searchProgress ?? 0) * 100) })}
          />
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3">
        {!hasQuery ? (
          <div className="empty-state px-4">
            <div className="size-12 rounded-full bg-bg-input flex items-center justify-center mb-3">
              <Search size={20} className="text-text-muted" />
            </div>
            <p className="text-callout text-text-muted">{t("reader.search.empty")}</p>
          </div>
        ) : displayGroups.length === 0 && !isSearching ? (
          <div className="empty-state px-4">
            <div className="size-12 rounded-full bg-bg-input flex items-center justify-center mb-3">
              <SearchX size={20} className="text-text-muted" />
            </div>
            <p className="text-callout text-text-muted">
              {t("reader.search.noResults", { query: activeQuery })}
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {displayGroups.map((group, groupIndex) => (
              <div key={`${group.label}-${groupIndex}`}>
                {group.label && (
                  <h3 className="px-1 pb-1 text-caption font-semibold uppercase tracking-wide text-text-muted">
                    {group.label}
                  </h3>
                )}
                <div className="flex flex-col gap-0.5">
                  {group.hits.map((hit) => {
                    const parts = normalizeExcerpt(hit.excerpt);
                    const isActive = lastClickedCfi === hit.cfi;
                    return (
                      <button
                        key={hit.cfi}
                        type="button"
                        onClick={() => handleResultClick(hit.cfi)}
                        className={`block w-full text-left rounded-[var(--radius-item)] px-2 py-1.5 transition-colors ${
                          isActive ? "bg-accent-bg" : "hover:bg-bg-input"
                        }`}
                      >
                        <span className="text-body leading-5 text-text-secondary break-words">
                          {parts.pre}
                          <mark className="bg-transparent text-accent-text font-semibold">
                            {parts.match}
                          </mark>
                          {parts.post}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
