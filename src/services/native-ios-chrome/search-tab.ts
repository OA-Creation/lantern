/**
 * Native iOS 26 `UISearchTab` bridge & pure headless engine builders for
 * `CommandPalette` (M2 N7).
 *
 * Pure and React-free so Node unit tests (`tests/native-search-tab.test.ts`)
 * can exercise the full 4-section engine (words / books / notes / commands),
 * UTF-16 highlight range computation, command routing, and IPC deduplication
 * directly without a DOM or Tauri runtime.
 */

import type { Book } from "../../hooks/useBooks.ts";
import type { DictionaryWord } from "../../hooks/useDictionary.ts";
import {
  GROUP_LIMIT,
  GROUP_ORDER,
  rankByMatch,
  splitMatch,
  type CommandSpec,
  type PaletteGroup,
  type WorkspaceFilter,
} from "../../components/command-palette/palette-model.ts";
import {
  addNativeChromeListener,
  invokeNativeChrome,
  isNativeChromeActive,
  type SearchRowPayload,
  type SearchSectionPayload,
  type SyncSearchResultsPayload,
} from "./core.ts";

export interface AnnotationHit {
  id: string;
  book_id: string | null;
  book_title: string | null;
  location: string | null;
  selected_text: string | null;
  content: string | null;
}

export type PaletteRowIcon =
  | "word"
  | "book"
  | "note"
  | "import"
  | "review"
  | "workspace"
  | "theme-dark"
  | "theme-light"
  | "settings";

export interface PaletteEngineRow {
  id: string;
  group: PaletteGroup;
  icon: PaletteRowIcon;
  title: string;
  /** Rendered with the query highlighted; commands are matched but not marked. */
  highlight: boolean;
  /** Words and book titles use the serif display face in both Web and iOS UI. */
  isSerif: boolean;
  subtitle?: string;
  run: () => void;
  /** ⌘↵ / ⌘-click: open book in a separate window (desktop only). */
  runInNewWindow?: () => void;
}

export interface PaletteEngineSection {
  id: PaletteGroup;
  title: string;
  rows: PaletteEngineRow[];
}

export type PaletteTranslateFn = (key: string, params?: Record<string, string | number>) => string;

export const WORKSPACE_LABEL_KEYS: Readonly<Record<WorkspaceFilter, string>> = Object.freeze({
  all: "nav.library",
  vocab: "nav.learn",
  notes: "sidebar.notes",
  qa: "sidebar.qa",
  stats: "sidebar.readingStats",
});

export const GROUP_LABEL_KEYS: Readonly<Record<PaletteGroup, string>> = Object.freeze({
  words: "palette.group.words",
  books: "palette.group.books",
  notes: "palette.group.notes",
  commands: "palette.group.commands",
});

/** SF Symbols for every `CommandPalette` row kind (all available since iOS 14.0+). */
export const PALETTE_ICON_SF_SYMBOLS: Readonly<Record<PaletteRowIcon, string>> = Object.freeze({
  word: "text.book.closed",
  book: "book",
  note: "note.text",
  import: "square.and.arrow.down",
  review: "graduationcap",
  workspace: "arrow.right",
  "theme-dark": "moon",
  "theme-light": "sun.max",
  settings: "gearshape",
});

/** Search debounce for local SQLite book/annotation queries (100 ms per M2 N7). */
export const QUERY_DELAY_MS = 100;

export interface CommandExecutionActions {
  importBook: () => void;
  startReview: () => void;
  openWorkspace: (filter: WorkspaceFilter) => void;
  setTheme: (to: "light" | "dark") => void;
  openSettingsSection: (section: string) => void;
}

export interface PaletteExecutionActions extends CommandExecutionActions {
  openWord: (word: string) => void;
  openBook: (book: Book, options?: { newWindow?: boolean }) => void;
  openNoteInReader: (bookId: string, cfi: string) => void;
  openNotesWorkspace: () => void;
}

export function commandIconFor(spec: CommandSpec): PaletteRowIcon {
  switch (spec.kind) {
    case "import":
      return "import";
    case "review":
      return "review";
    case "workspace":
      return "workspace";
    case "theme":
      return spec.to === "dark" ? "theme-dark" : "theme-light";
    case "settings":
      return "settings";
  }
}

export function resolveCommandTitle(
  spec: CommandSpec,
  translate: PaletteTranslateFn,
  dueCount: number,
  formatSettingsPath: (section: string) => string,
): string {
  switch (spec.kind) {
    case "import":
      return translate("home.importBook");
    case "review":
      return dueCount > 0
        ? translate("palette.cmd.reviewDue", { count: dueCount })
        : translate("palette.cmd.review");
    case "workspace":
      return translate("palette.cmd.goto", { name: translate(WORKSPACE_LABEL_KEYS[spec.filter]) });
    case "theme":
      return translate(spec.to === "dark" ? "palette.cmd.themeDark" : "palette.cmd.themeLight");
    case "settings":
      return translate("palette.cmd.settings", { path: formatSettingsPath(spec.section) });
  }
}

export function executeCommandSpec(spec: CommandSpec, actions: CommandExecutionActions): void {
  switch (spec.kind) {
    case "import":
      actions.importBook();
      break;
    case "review":
      actions.startReview();
      break;
    case "workspace":
      actions.openWorkspace(spec.filter);
      break;
    case "theme":
      actions.setTheme(spec.to);
      break;
    case "settings":
      actions.openSettingsSection(spec.section);
      break;
  }
}

export type PaletteWord = Pick<DictionaryWord, "id" | "word" | "definition">;

export interface BuildPaletteRowsOptions {
  query: string;
  words: readonly PaletteWord[];
  books: readonly Book[];
  notes: readonly AnnotationHit[];
  commandSpecs: readonly CommandSpec[];
  dueCount: number;
  hasWindow: boolean;
  translate: PaletteTranslateFn;
  formatSettingsPath: (section: string) => string;
  actions: PaletteExecutionActions;
  /** Optional override for running a command spec (lets `CommandPalette` supply its own `runCommand`). */
  runCommand?: (spec: CommandSpec) => void;
}

/**
 * Builds the flat ordered rows across all 4 groups (`words`, `books`, `notes`,
 * `commands`) with identical ranking, limits, and action routing for both Web
 * `CommandPalette` and native iOS `UISearchTab`.
 */
export function buildPaletteRows(options: BuildPaletteRowsOptions): PaletteEngineRow[] {
  const {
    query,
    words,
    books,
    notes,
    commandSpecs,
    dueCount,
    hasWindow,
    translate,
    formatSettingsPath,
    actions,
    runCommand,
  } = options;
  const q = query.trim();

  const wordRows: PaletteEngineRow[] = q
    ? rankByMatch(words, q, (word) => word.word).map((word) => ({
        id: `word:${word.id}`,
        group: "words",
        icon: "word",
        title: word.word,
        highlight: true,
        isSerif: true,
        subtitle: word.definition || undefined,
        run: () => actions.openWord(word.word),
      }))
    : [];

  const bookRows: PaletteEngineRow[] = books.slice(0, GROUP_LIMIT).map((book) => {
    const subtitle = [book.author, book.progress > 0 ? `${Math.round(book.progress)}%` : null]
      .filter(Boolean)
      .join(" · ");
    return {
      id: `book:${book.id}`,
      group: "books",
      icon: "book",
      title: book.title,
      highlight: true,
      isSerif: true,
      subtitle: subtitle || undefined,
      run: () => actions.openBook(book),
      runInNewWindow: hasWindow ? () => actions.openBook(book, { newWindow: true }) : undefined,
    };
  });

  const noteRows: PaletteEngineRow[] = q
    ? notes.slice(0, GROUP_LIMIT).map((note) => {
        const hasBody = Boolean(note.content?.trim() || note.selected_text?.trim());
        return {
          id: `note:${note.id}`,
          group: "notes",
          icon: "note",
          title: note.content?.trim() || note.selected_text?.trim() || note.book_title || "",
          highlight: true,
          isSerif: false,
          subtitle: hasBody ? (note.book_title ?? undefined) : undefined,
          run: () => {
            if (note.book_id && note.location) {
              actions.openNoteInReader(note.book_id, note.location);
            } else {
              actions.openNotesWorkspace();
            }
          },
        };
      })
    : [];

  const commands = commandSpecs.map((spec) => ({
    spec,
    title: resolveCommandTitle(spec, translate, dueCount, formatSettingsPath),
  }));
  const matchedCommands = q
    ? rankByMatch(commands, q, (entry) => entry.title, commands.length)
    : commands.slice(0, GROUP_LIMIT);
  const commandRows: PaletteEngineRow[] = matchedCommands.map(({ spec, title }) => ({
    id: spec.id,
    group: "commands",
    icon: commandIconFor(spec),
    title,
    highlight: false,
    isSerif: false,
    run: () => (runCommand ? runCommand(spec) : executeCommandSpec(spec, actions)),
  }));

  const byGroup: Record<PaletteGroup, PaletteEngineRow[]> = {
    words: wordRows,
    books: bookRows,
    notes: noteRows,
    commands: commandRows,
  };
  return GROUP_ORDER.flatMap((group) => byGroup[group]);
}

/** Groups non-empty engine rows into ordered sections matching `GROUP_ORDER`. */
export function groupPaletteRows(
  rows: readonly PaletteEngineRow[],
  translate: PaletteTranslateFn,
): PaletteEngineSection[] {
  const buckets: Record<PaletteGroup, PaletteEngineRow[]> = {
    words: [],
    books: [],
    notes: [],
    commands: [],
  };
  for (const row of rows) {
    buckets[row.group].push(row);
  }
  const sections: PaletteEngineSection[] = [];
  for (const group of GROUP_ORDER) {
    if (buckets[group].length > 0) {
      sections.push({
        id: group,
        title: translate(GROUP_LABEL_KEYS[group]),
        rows: buckets[group],
      });
    }
  }
  return sections;
}

/**
 * Computes UTF-16 code-unit `matchStart` and `matchLen` for Foundation's
 * `NSRange` / `NSAttributedString` highlighting in Swift.
 *
 * Uses `splitMatch` so Web and native iOS always highlight the exact same
 * substring (including CJK characters and surrogate-pair emoji).
 */
export function computeUtf16MatchRange(
  text: string,
  query: string,
): { matchStart: number; matchLen: number } | null {
  const q = query.trim();
  if (!q || !text) return null;
  const [before, match] = splitMatch(text, q);
  if (!match) return null;
  const matchStart = before.length;
  const matchLen = Math.min(match.length, Math.max(0, text.length - matchStart));
  if (matchLen <= 0) return null;
  return { matchStart, matchLen };
}

export interface BuildNativeSearchResultsOptions {
  query: string;
  sections: readonly PaletteEngineSection[];
  emptyText: string;
  footerText: string;
}

/** Converts grouped engine sections into the frozen N1 `SyncSearchResultsPayload`. */
export function buildNativeSearchResultsPayload(
  options: BuildNativeSearchResultsOptions,
): SyncSearchResultsPayload {
  const sections: SearchSectionPayload[] = options.sections
    .filter((section) => section.rows.length > 0)
    .map((section) => ({
      id: section.id,
      title: section.title,
      rows: section.rows.map((row): SearchRowPayload => {
        const range = row.highlight ? computeUtf16MatchRange(row.title, options.query) : null;
        const payload: SearchRowPayload = {
          id: row.id,
          group: row.group,
          sfSymbol: PALETTE_ICON_SF_SYMBOLS[row.icon],
          title: row.title,
          isSerif: row.isSerif,
        };
        if (range) {
          payload.matchStart = range.matchStart;
          payload.matchLen = range.matchLen;
        }
        if (row.subtitle) {
          payload.subtitle = row.subtitle;
        }
        return payload;
      }),
    }));

  return {
    query: options.query,
    sections,
    emptyText: options.emptyText,
    footerText: options.footerText,
  };
}

// ── Deduplicated Control Commands & Event Listeners ──────────────────────

let lastSearchResultsKey = "";

/** Clears the cached payload signature when native search closes so reopening always syncs. */
export function clearNativeSearchResultsCache(): void {
  lastSearchResultsKey = "";
}

/** Pushes 4-section search results to Swift `NativeSearchResultsModule` when changed. */
export async function syncNativeSearchResults(
  payload: SyncSearchResultsPayload,
  invokeFn: (command: string, args?: Record<string, unknown>) => Promise<unknown> = invokeNativeChrome,
  activeCheck: () => boolean = isNativeChromeActive,
): Promise<boolean> {
  if (!activeCheck()) return false;
  const key = JSON.stringify(payload);
  if (key === lastSearchResultsKey) return false;
  lastSearchResultsKey = key;
  await invokeFn("sync_search_results", {
    query: payload.query,
    sections: payload.sections,
    emptyText: payload.emptyText ?? null,
    footerText: payload.footerText ?? null,
  }).catch(() => {});
  return true;
}

/** Programmatically activates native iOS `UISearchTab` (e.g. hardware keyboard `⌘K`). */
export async function activateNativeSearchTab(
  initialQuery?: string,
  invokeFn: (command: string, args?: Record<string, unknown>) => Promise<unknown> = invokeNativeChrome,
  activeCheck: () => boolean = isNativeChromeActive,
): Promise<boolean> {
  if (!activeCheck()) return false;
  await invokeFn("activate_search_tab", {
    initialQuery: initialQuery ?? null,
  }).catch(() => {});
  return true;
}

/** Subscribes to native `UISearchTab` open/close and query updates (`searchStateChange`). */
export async function subscribeNativeSearchState(
  handler: (state: { active: boolean; query: string }) => void,
): Promise<() => void> {
  return addNativeChromeListener("searchStateChange", (payload) => {
    handler({
      active: Boolean(payload?.active),
      query: typeof payload?.query === "string" ? payload.query : "",
    });
  });
}

/** Subscribes to native result row activations (`searchRowSelect`) from `NativeSearchResultsModule`. */
export async function subscribeNativeSearchRowSelect(
  handler: (rowId: string) => void,
): Promise<() => void> {
  return addNativeChromeListener("searchRowSelect", (payload) => {
    if (typeof payload?.id === "string" && payload.id.length > 0) {
      handler(payload.id);
    }
  });
}

/** Resets cached deduplication state (unit tests only). */
export function resetNativeSearchTabStateForTests(): void {
  lastSearchResultsKey = "";
}
