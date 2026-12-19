/** Headless React bridge driving Swift's `NativeReaderSearchSheetVC` on iOS/iPadOS. */

import { memo, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { filterTextGroupsByScope, startCancellableBookSearch } from "../../components/BookSearchPanel";
import type { TextBookSearchSource } from "../../components/TextBookReader";
import { useHighlights } from "../../hooks/useBookmarks";
import { useDictionary } from "../../hooks/useDictionary";
import {
  buildNativeSearchSheetPayload,
  subscribeNativeReaderSearchAction,
  syncNativeReaderSearchSheet,
} from "../../services/native-ios-chrome/reader-search.ts";
import { logIgnoredError } from "../../utils/logIgnoredError";
import {
  countHits,
  filterGroupsByScope,
  isSearchableQuery,
  type BookSearchScope,
  type CfiModule,
  type SearchChapterGroup,
} from "./book-search";
import { loadFoliateModules } from "./foliate-modules";
import type { FoliateSearchYield, FoliateView } from "./foliate-types";

const SEARCH_DEBOUNCE_MS = 400;

export interface NativeReaderSearchBridgeProps {
  open: boolean;
  onClose: () => void;
  bookId: string;
  viewRef: MutableRefObject<FoliateView | null>;
  textSearchRef?: MutableRefObject<TextBookSearchSource | null>;
  focusToken: number;
  onNavigateToCfi: (cfi: string, close: boolean) => void;
}

export const NativeReaderSearchBridge = memo(function NativeReaderSearchBridge({
  open, onClose, bookId, viewRef, textSearchRef, focusToken, onNavigateToCfi,
}: NativeReaderSearchBridgeProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [scope, setScope] = useState<BookSearchScope>("book");
  const [rawGroups, setRawGroups] = useState<SearchChapterGroup[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState<number | null>(null);
  const [cfiModule, setCfiModule] = useState<CfiModule | null>(null);
  const [activeCfi, setActiveCfi] = useState("");
  const genRef = useRef(0);
  const iterRef = useRef<AsyncIterator<FoliateSearchYield> | null>(null);

  const { highlights } = useHighlights(bookId);
  const { words } = useDictionary(bookId);

  useEffect(() => {
    setQuery("");
    setActiveQuery("");
    setRawGroups([]);
    setActiveCfi("");
  }, [bookId]);

  useEffect(() => {
    let cancelled = false;
    loadFoliateModules()
      .then((modules) => {
        if (!cancelled) setCfiModule(modules.epubcfi);
      })
      .catch((error: unknown) => logIgnoredError("reader.native-search-cfi", error));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => setActiveQuery(query), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, open]);

  useEffect(() => {
    const engine = viewRef.current ?? textSearchRef?.current ?? null;
    const gen = ++genRef.current;
    const prev = iterRef.current;
    iterRef.current = null;
    try {
      void Promise.resolve(prev?.return?.()).catch(() => {});
    } catch {
      /* ignore */
    }
    setRawGroups([]);
    setActiveCfi("");
    setSearchProgress(null);
    setIsSearching(false);
    if (!open || !engine) return;
    if (!isSearchableQuery(activeQuery)) {
      engine.clearSearch();
      return;
    }
    setIsSearching(true);
    const iter = engine.search({ query: activeQuery });
    iterRef.current = iter;
    const finish = () => {
      if (iterRef.current === iter) iterRef.current = null;
      if (genRef.current === gen) {
        setIsSearching(false);
        setSearchProgress(null);
      }
    };
    const cancel = startCancellableBookSearch(iter, {
      onProgress: (p) => {
        if (genRef.current === gen) setSearchProgress(p);
      },
      onGroup: (g) => {
        if (genRef.current === gen) setRawGroups((prevG) => [...prevG, g]);
      },
      onDone: finish,
      onError: (error) => {
        finish();
        logIgnoredError("reader.native-book-search", error);
      },
    });
    return () => {
      if (iterRef.current === iter) iterRef.current = null;
      cancel();
    };
  }, [activeQuery, open, textSearchRef, viewRef]);

  const scopeLocations = useMemo(() => {
    if (scope === "highlights") return highlights.map((h) => h.cfi_range);
    if (scope === "vocab") return words.map((w) => w.cfi).filter((c): c is string => Boolean(c));
    return [];
  }, [scope, highlights, words]);

  const displayGroups = useMemo(() => {
    if (scope === "book") return rawGroups;
    if (rawGroups.some((g) => g.hits.some((h) => h.cfi.startsWith("textloc:")))) {
      return filterTextGroupsByScope(rawGroups, scopeLocations, scope);
    }
    return cfiModule ? filterGroupsByScope(rawGroups, scope, scopeLocations, cfiModule) : [];
  }, [rawGroups, scope, scopeLocations, cfiModule]);

  const handlersRef = useRef({ onClose, onNavigateToCfi, viewRef, textSearchRef });
  useEffect(() => { handlersRef.current = { onClose, onNavigateToCfi, viewRef, textSearchRef }; });

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void subscribeNativeReaderSearchAction((event) => {
      if (disposed) return;
      const h = handlersRef.current;
      if (event.kind === "setQuery") { setQuery(event.value ?? ""); return; }
      if (event.kind === "setScope" && (event.value === "book" || event.value === "highlights" || event.value === "vocab")) {
        setScope(event.value);
        return;
      }
      if ((event.kind === "select" || event.kind === "preview") && event.value) {
        setActiveCfi(event.value);
        (h.viewRef.current ?? h.textSearchRef?.current)?.setActiveSearch(event.value);
        h.onNavigateToCfi(event.value, event.kind === "select");
        return;
      }
      if (event.kind === "dismiss") h.onClose();
    }).then((unlisten) => { if (disposed) unlisten(); else stop = unlisten; });
    return () => { disposed = true; stop?.(); };
  }, []);

  const hasQuery = isSearchableQuery(query);
  const effectiveSearching = isSearching || (hasQuery && query !== activeQuery);
  const resultCount = countHits(displayGroups);

  useEffect(() => {
    const statusText = hasQuery
      ? effectiveSearching
        ? t("reader.search.progress", { percent: Math.round((searchProgress ?? 0) * 100) })
        : t("reader.search.resultCount", { count: resultCount })
      : "";
    void syncNativeReaderSearchSheet(buildNativeSearchSheetPayload({
      open,
      focusToken,
      query,
      scope,
      statusText,
      isSearching: effectiveSearching,
      activeCfi,
      title: t("reader.search.title"),
      placeholder: t("reader.search.placeholder"),
      closeLabel: t("common.close"),
      scopeBookLabel: t("reader.search.scope.book"),
      scopeHighlightsLabel: t("reader.search.scope.highlights"),
      scopeVocabLabel: t("reader.search.scope.vocab"),
      progress: searchProgress ?? 0,
      emptyText: t("reader.search.empty"),
      noResultsText: t("reader.search.noResults", { query: activeQuery || query }),
      groups: displayGroups,
    }));
  }, [activeCfi, activeQuery, displayGroups, effectiveSearching, focusToken, hasQuery, open, query, resultCount, scope, searchProgress, t]);

  return null;
});
