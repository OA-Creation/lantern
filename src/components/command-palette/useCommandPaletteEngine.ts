/**
 * Headless shared engine for `CommandPalette` (desktop/Android Web modal) and
 * native iOS 26 `UISearchTab` (`NativeSearchResultsModule.swift`).
 *
 * Owns local SQLite querying (100 ms debounce for books & notes, lazy
 * vocabulary search, session-open due review count), 4-group ranking/filtering, MCP
 * capability gating, theme toggling, and action routing.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import type { Book } from "../../hooks/useBooks";
import { useOpenBook } from "../../hooks/useOpenBook";
import { saveSetting } from "../../hooks/useSettings";
import { useBookOpenGate } from "../BookOpenGateProvider";
import { openSettings } from "../settings-open";
import { applyThemePreference } from "../settings/theme-preference";
import { SETTINGS_SECTION_ORDER } from "../settings/settings-sections";
import { settingsPath } from "../settings/settings-paths";
import type { SettingsSection } from "../settings-destination";
import { platform } from "../../services/platform";
import { isNativeChromeActive, setChromeMode } from "../../services/native-ios-chrome/core.ts";
import {
  GROUP_LABEL_KEYS,
  QUERY_DELAY_MS,
  WORKSPACE_LABEL_KEYS,
  buildPaletteRows,
  groupPaletteRows,
  type AnnotationHit,
  type PaletteEngineRow,
  type PaletteEngineSection,
  type PaletteExecutionActions,
  type PaletteRowIcon,
  type PaletteWord,
} from "../../services/native-ios-chrome/search-tab.ts";
import { requestLibraryAction } from "../library-actions";
import { GROUP_LIMIT, buildCommandSpecs, type CommandSpec } from "./palette-model";

export {
  GROUP_LABEL_KEYS,
  QUERY_DELAY_MS,
  WORKSPACE_LABEL_KEYS,
  buildPaletteRows,
  groupPaletteRows,
  type AnnotationHit,
  type PaletteEngineRow,
  type PaletteEngineSection,
  type PaletteExecutionActions,
  type PaletteRowIcon,
};

export interface UseCommandPaletteEngineOptions {
  /** Whether the search surface (Web modal or native `UISearchTab`) is active. */
  active: boolean;
  /** Raw query string from Web `<input>` or native `UISearchBar`. */
  query: string;
  /** Optional command executor supplied by `CommandPalette`. */
  runCommand?: (spec: CommandSpec) => void;
}

export interface CommandPaletteEngineResult {
  rows: PaletteEngineRow[];
  sections: PaletteEngineSection[];
  rowsById: Map<string, PaletteEngineRow>;
  queryTrimmed: string;
  isDark: boolean;
  dueCount: number;
  runRow: (row: PaletteEngineRow | undefined, newWindow?: boolean) => boolean;
  runRowById: (id: string, newWindow?: boolean) => boolean;
}

export function useCommandPaletteEngine({
  active,
  query,
  runCommand,
}: UseCommandPaletteEngineOptions): CommandPaletteEngineResult {
  const { t } = useTranslation();
  const [books, setBooks] = useState<Book[]>([]);
  const [notes, setNotes] = useState<AnnotationHit[]>([]);
  const [words, setWords] = useState<PaletteWord[]>([]);
  const [dueCount, setDueCount] = useState(0);
  const [isDark, setIsDark] = useState(false);
  const prevActiveRef = useRef(false);
  const requestOpen = useBookOpenGate();
  const openInReader = useOpenBook();

  // Refresh volatile session data each time the palette / UISearchTab opens.
  useEffect(() => {
    if (!active) {
      setNotes([]);
      return;
    }
    let cancelled = false;
    setIsDark(document.documentElement.classList.contains("dark"));
    invoke<{ due_for_review: number }>("get_vocab_stats")
      .then((stats) => {
        if (!cancelled) setDueCount(stats.due_for_review);
      })
      .catch(() => {
        if (!cancelled) setDueCount(0);
      });
    return () => {
      cancelled = true;
    };
  }, [active]);

  // Load on the first nonblank query, then rank locally as the user types.
  const searching = active && query.trim() !== "";
  useEffect(() => {
    if (!searching) {
      setWords([]);
      return;
    }
    let cancelled = false;
    invoke<PaletteWord[]>("list_all_vocab_words", { palette: true })
      .then((rows) => {
        if (!cancelled) setWords(rows);
      })
      .catch(() => {
        if (!cancelled) setWords([]);
      });
    return () => {
      cancelled = true;
    };
  }, [searching]);

  // Books and notes are queried from local SQLite with 100 ms debounce while
  // typing; opening with an empty query fetches recent books immediately.
  useEffect(() => {
    const justOpened = active && !prevActiveRef.current;
    prevActiveRef.current = active;
    if (!active) return;

    let stale = false;
    const q = query.trim();
    const delayMs = justOpened && !q ? 0 : QUERY_DELAY_MS;

    const runQuery = () => {
      invoke<{ books: Book[] }>("list_books", {
        filter: null,
        search: q || null,
        collectionId: null,
        cursor: null,
        limit: GROUP_LIMIT,
        sort: "recent",
      })
        .then((page) => {
          if (!stale) setBooks(page.books.slice(0, GROUP_LIMIT));
        })
        .catch(() => {
          if (!stale) setBooks([]);
        });

      if (!q) {
        setNotes([]);
        return;
      }

      invoke<{ annotations: AnnotationHit[] }>("list_annotations", {
        bookId: null,
        kind: "mark",
        search: q,
        updatedAfter: null,
        updatedBefore: null,
        cursor: null,
        limit: GROUP_LIMIT,
      })
        .then((page) => {
          if (!stale) setNotes(page.annotations.slice(0, GROUP_LIMIT));
        })
        .catch(() => {
          if (!stale) setNotes([]);
        });
    };

    if (delayMs === 0) {
      runQuery();
      return () => {
        stale = true;
      };
    }

    const timer = window.setTimeout(runQuery, delayMs);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [active, query]);

  const commandSpecs = useMemo(
    () =>
      buildCommandSpecs({
        isDark,
        hasMcp: platform.hasMcpIntegration,
        settingsSections: SETTINGS_SECTION_ORDER,
      }),
    [isDark],
  );

  const actions = useMemo<PaletteExecutionActions>(
    () => ({
      importBook: () => requestLibraryAction({ type: "import" }),
      startReview: () => requestLibraryAction({ type: "review" }),
      openWorkspace: (filter) => requestLibraryAction({ type: "filter", filter }),
      setTheme: (to) => {
        // Same three steps as the 通用 → 主题 row: the setting, the local
        // mirror App.tsx boots from, and the document class.
        void saveSetting("theme", to).catch(() => {});
        localStorage.setItem("lantern-theme", to);
        applyThemePreference(to);
      },
      openSettingsSection: (section) => openSettings(section as SettingsSection),
      openWord: (word) => requestLibraryAction({ type: "word", word }),
      openBook: (book, options) => requestOpen(book, options),
      openNoteInReader: (bookId, cfi) => {
        // Ensure zero-glass reader chrome before navigating from native search.
        if (isNativeChromeActive()) {
          void setChromeMode("reader", false);
        }
        openInReader(bookId, { cfi });
      },
      openNotesWorkspace: () => requestLibraryAction({ type: "filter", filter: "notes" }),
    }),
    [requestOpen, openInReader],
  );

  const formatSettingsPath = useCallback(
    (section: string) => settingsPath(t, section as SettingsSection),
    [t],
  );

  const rows = useMemo<PaletteEngineRow[]>(
    () =>
      buildPaletteRows({
        query,
        words,
        books,
        notes,
        commandSpecs,
        dueCount,
        hasWindow: platform.hasWindow,
        translate: t,
        formatSettingsPath,
        actions,
        runCommand,
      }),
    [query, words, books, notes, commandSpecs, dueCount, t, formatSettingsPath, actions, runCommand],
  );

  const sections = useMemo<PaletteEngineSection[]>(
    () => groupPaletteRows(rows, t),
    [rows, t],
  );

  const rowsById = useMemo(() => {
    const map = new Map<string, PaletteEngineRow>();
    for (const row of rows) map.set(row.id, row);
    return map;
  }, [rows]);

  const runRow = useCallback((row: PaletteEngineRow | undefined, newWindow = false): boolean => {
    if (!row) return false;
    if (newWindow && row.runInNewWindow) row.runInNewWindow();
    else row.run();
    return true;
  }, []);

  const runRowById = useCallback(
    (id: string, newWindow = false): boolean => runRow(rowsById.get(id), newWindow),
    [rowsById, runRow],
  );

  return {
    rows,
    sections,
    rowsById,
    queryTrimmed: query.trim(),
    isDark,
    dueCount,
    runRow,
    runRowById,
  };
}
