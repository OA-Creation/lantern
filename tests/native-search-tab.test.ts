import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";

import { buildCommandSpecs, GROUP_LIMIT, GROUP_ORDER } from "../src/components/command-palette/palette-model.ts";
import {
  activateNativeSearchTab,
  buildNativeSearchResultsPayload,
  buildPaletteRows,
  clearNativeSearchResultsCache,
  computeUtf16MatchRange,
  groupPaletteRows,
  PALETTE_ICON_SF_SYMBOLS,
  QUERY_DELAY_MS,
  resetNativeSearchTabStateForTests,
  syncNativeSearchResults,
  type AnnotationHit,
  type PaletteExecutionActions,
} from "../src/services/native-ios-chrome/search-tab.ts";
import type { Book } from "../src/hooks/useBooks.ts";
import type { DictionaryWord } from "../src/hooks/useDictionary.ts";

const DICT: Record<string, string> = {
  "palette.group.words": "单词",
  "palette.group.books": "书",
  "palette.group.notes": "笔记",
  "palette.group.commands": "命令",
  "palette.empty": "没有找到",
  "palette.localOnly": "只在本地搜索，不发给 AI",
  "home.importBook": "导入书",
  "palette.cmd.review": "开始复习",
  "palette.cmd.reviewDue": "开始复习：今天到期 {{count}} 个词",
  "palette.cmd.goto": "前往{{name}}",
  "palette.cmd.themeDark": "切换到深色外观",
  "palette.cmd.themeLight": "切换到浅色外观",
  "palette.cmd.settings": "打开{{path}}",
  "nav.library": "首页",
  "nav.learn": "生词本",
  "sidebar.notes": "笔记",
  "sidebar.qa": "讨论",
  "sidebar.readingStats": "阅读记录",
};

function t(key: string, params?: Record<string, string | number>): string {
  let out = DICT[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      out = out.replaceAll(`{{${k}}}`, String(v));
    }
  }
  return out;
}

const SETTINGS_SECTIONS = ["general", "reading", "learning", "services", "mcp", "about"];
const formatSettingsPath = (section: string) => `设置 › ${section}`;

function makeBook(id: string, title: string, author = "Jane Austen", progress = 42.4): Book {
  return {
    id,
    title,
    author,
    file_path: `/books/${id}.epub`,
    cover_path: null,
    status: "reading",
    progress,
    current_cfi: null,
    total_pages: 300,
    file_type: "epub",
    last_read_at: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    sort_order: 0,
    finished_at: null,
    language: "en",
  } as unknown as Book;
}

function makeWord(id: string, word: string, definition = "respect deeply"): DictionaryWord {
  return {
    id,
    word,
    definition,
    list_status: "active",
  } as unknown as DictionaryWord;
}

function makeActionsRecorder() {
  const events: Array<{ kind: string; detail?: unknown }> = [];
  const actions: PaletteExecutionActions = {
    importBook: () => events.push({ kind: "import" }),
    startReview: () => events.push({ kind: "review" }),
    openWorkspace: (filter) => events.push({ kind: "workspace", detail: filter }),
    setTheme: (to) => events.push({ kind: "theme", detail: to }),
    openSettingsSection: (section) => events.push({ kind: "settings", detail: section }),
    openWord: (word) => events.push({ kind: "word", detail: word }),
    openBook: (book, options) => events.push({ kind: "book", detail: { id: book.id, newWindow: Boolean(options?.newWindow) } }),
    openNoteInReader: (bookId, cfi) => events.push({ kind: "note-reader", detail: { bookId, cfi } }),
    openNotesWorkspace: () => events.push({ kind: "note-workspace" }),
  };
  return { events, actions };
}

describe("computeUtf16MatchRange", () => {
  test("computes UTF-16 indices accurately for ASCII, case folding, Chinese, and surrogate-pair emoji", () => {
    assert.deepEqual(computeUtf16MatchRange("Pride and Prejudice", "prej"), {
      matchStart: 10,
      matchLen: 4,
    });
    assert.deepEqual(computeUtf16MatchRange("傲慢与偏见", "偏见"), {
      matchStart: 3,
      matchLen: 2,
    });
    // Surrogate pair '📚' occupies 2 UTF-16 code units, matching NSString / NSRange in Swift.
    const emojiTitle = "📚 傲慢与偏见";
    const range = computeUtf16MatchRange(emojiTitle, "傲慢");
    assert.deepEqual(range, { matchStart: 3, matchLen: 2 });
    assert.equal(emojiTitle.slice(range!.matchStart, range!.matchStart + range!.matchLen), "傲慢");

    // Non-matching or blank queries produce null.
    assert.equal(computeUtf16MatchRange("Pride and Prejudice", "   "), null);
    assert.equal(computeUtf16MatchRange("Pride and Prejudice", "gatsby"), null);
    assert.equal(computeUtf16MatchRange("", "a"), null);
  });
});

describe("buildPaletteRows & groupPaletteRows", () => {
  test("empty query defaults to recent books + first 5 commands (omits words and notes)", () => {
    const { actions } = makeActionsRecorder();
    const books = Array.from({ length: 7 }, (_, i) => makeBook(`b${i}`, `Book ${i}`, "Author", i * 10));
    const words = [makeWord("w1", "reverent"), makeWord("w2", "revere")];
    const notes: AnnotationHit[] = [
      { id: "n1", book_id: "b0", book_title: "Book 0", location: "epubcfi(/6/2)", selected_text: "hello", content: "note" },
    ];
    const commandSpecs = buildCommandSpecs({ isDark: false, hasMcp: false, settingsSections: SETTINGS_SECTIONS });

    const rows = buildPaletteRows({
      query: "   ",
      words,
      books,
      notes,
      commandSpecs,
      dueCount: 6,
      hasWindow: false,
      translate: t,
      formatSettingsPath,
      actions,
    });

    const sections = groupPaletteRows(rows, t);
    assert.deepEqual(
      sections.map((s) => s.id),
      ["books", "commands"],
    );
    assert.equal(sections[0].rows.length, GROUP_LIMIT);
    assert.equal(sections[1].rows.length, GROUP_LIMIT);
    // Due review count is embedded in the review command title.
    assert.equal(sections[1].rows[1].id, "cmd:review");
    assert.equal(sections[1].rows[1].title, "开始复习：今天到期 6 个词");
    // No new-window action on iOS (hasWindow = false).
    assert.equal(sections[0].rows[0].runInNewWindow, undefined);
    // Book with 0% progress omits percentage from subtitle.
    assert.equal(sections[0].rows[0].subtitle, "Author");
    assert.equal(sections[0].rows[1].subtitle, "Author · 10%");
  });

  test("query produces all 4 sections in GROUP_ORDER with ranking, highlight ranges, and MCP gating", () => {
    const { actions } = makeActionsRecorder();
    const words = [
      makeWord("w1", "irreverent", "lacking respect"),
      makeWord("w2", "revere", "regard with deep respect"),
      makeWord("w3", "Reverent", "feeling deep respect"),
    ];
    const books = [makeBook("b1", "The Reverend's Pride", "Jane Austen", 63.6)];
    const notes: AnnotationHit[] = [
      {
        id: "n1",
        book_id: "b1",
        book_title: "The Reverend's Pride",
        location: "epubcfi(/6/4!/4/2)",
        selected_text: "A reverent silence",
        content: "Reverent passage note",
      },
      {
        id: "n2",
        book_id: null,
        book_title: "Deleted Book",
        location: null,
        selected_text: null,
        content: null,
      },
    ];
    const commandSpecsNoMcp = buildCommandSpecs({ isDark: true, hasMcp: false, settingsSections: SETTINGS_SECTIONS });
    assert.ok(!commandSpecsNoMcp.some((spec) => spec.id === "cmd:settings:mcp"));

    const rows = buildPaletteRows({
      query: "rev",
      words,
      books,
      notes,
      commandSpecs: commandSpecsNoMcp,
      dueCount: 0,
      hasWindow: true,
      translate: t,
      formatSettingsPath,
      actions,
    });
    const sections = groupPaletteRows(rows, t);

    // Words rank exact/prefix before substring: revere -> Reverent -> irreverent.
    const wordSection = sections.find((s) => s.id === "words");
    assert.deepEqual(
      wordSection?.rows.map((r) => r.title),
      ["revere", "Reverent", "irreverent"],
    );

    // Notes fallback title uses book_title when both content and selected_text are empty.
    const noteSection = sections.find((s) => s.id === "notes");
    assert.equal(noteSection?.rows[0].title, "Reverent passage note");
    assert.equal(noteSection?.rows[0].subtitle, "The Reverend's Pride");
    assert.equal(noteSection?.rows[1].title, "Deleted Book");
    assert.equal(noteSection?.rows[1].subtitle, undefined);

    // Payload carries UTF-16 match ranges only for highlightable rows (never commands).
    const rowsWithCommands = buildPaletteRows({
      query: "设",
      words: [makeWord("w-zh", "设定", "setting")],
      books: [makeBook("b-zh", "设计心理学", "唐·诺曼", 20)],
      notes: [
        {
          id: "n-zh",
          book_id: "b-zh",
          book_title: "设计心理学",
          location: "epubcfi(/6/2)",
          selected_text: "好设计",
          content: "关于设计的笔记",
        },
      ],
      commandSpecs: commandSpecsNoMcp,
      dueCount: 0,
      hasWindow: false,
      translate: t,
      formatSettingsPath,
      actions,
    });
    const allFour = groupPaletteRows(rowsWithCommands, t);
    assert.deepEqual(
      allFour.map((s) => s.id),
      [...GROUP_ORDER],
    );

    const payload = buildNativeSearchResultsPayload({
      query: "设",
      sections: allFour,
      emptyText: t("palette.empty"),
      footerText: t("palette.localOnly"),
    });
    assert.equal(payload.query, "设");
    assert.equal(payload.emptyText, "没有找到");
    assert.equal(payload.footerText, "只在本地搜索，不发给 AI");
    assert.equal(payload.sections.length, 4);

    const [pWords, pBooks, pNotes, pCommands] = payload.sections;
    assert.equal(pWords.rows[0].sfSymbol, PALETTE_ICON_SF_SYMBOLS.word);
    assert.equal(pWords.rows[0].isSerif, true);
    assert.deepEqual([pWords.rows[0].matchStart, pWords.rows[0].matchLen], [0, 1]);

    assert.equal(pBooks.rows[0].sfSymbol, PALETTE_ICON_SF_SYMBOLS.book);
    assert.equal(pBooks.rows[0].isSerif, true);
    assert.deepEqual([pBooks.rows[0].matchStart, pBooks.rows[0].matchLen], [0, 1]);

    assert.equal(pNotes.rows[0].sfSymbol, PALETTE_ICON_SF_SYMBOLS.note);
    assert.equal(pNotes.rows[0].isSerif, false);
    assert.deepEqual([pNotes.rows[0].matchStart, pNotes.rows[0].matchLen], [2, 1]);

    // Commands match the query but deliberately omit highlight spans (matching Web CommandPalette).
    assert.ok(pCommands.rows.length > 0);
    assert.equal(pCommands.rows[0].sfSymbol, PALETTE_ICON_SF_SYMBOLS.settings);
    assert.equal(pCommands.rows[0].isSerif, false);
    assert.equal(pCommands.rows[0].matchStart, undefined);
    assert.equal(pCommands.rows[0].matchLen, undefined);
  });

  test("executes every row action route: words, books, notes (reader vs fallback), and all command kinds", () => {
    const { events, actions } = makeActionsRecorder();
    const commandSpecs = buildCommandSpecs({ isDark: false, hasMcp: true, settingsSections: SETTINGS_SECTIONS });
    const rows = buildPaletteRows({
      query: "a",
      words: [makeWord("w1", "apple", "fruit")],
      books: [makeBook("b1", "Alice", "Carroll", 12)],
      notes: [
        { id: "n1", book_id: "b1", book_title: "Alice", location: "epubcfi(/6/8)", selected_text: "a", content: "a note" },
        { id: "n2", book_id: null, book_title: "Alice", location: null, selected_text: "a", content: "orphan" },
      ],
      commandSpecs,
      dueCount: 2,
      hasWindow: true,
      translate: t,
      formatSettingsPath,
      actions,
    });

    // Build unfiltered commands too so we can invoke every command kind directly.
    const emptyRows = buildPaletteRows({
      query: "",
      words: [],
      books: [],
      notes: [],
      commandSpecs,
      dueCount: 2,
      hasWindow: false,
      translate: t,
      formatSettingsPath,
      actions,
    });
    const byId = new Map([...rows, ...emptyRows].map((r) => [r.id, r]));

    // Trigger all command specs via full-command search (settings + theme + workspace).
    const allCmdRows = buildPaletteRows({
      query: "e",
      words: [],
      books: [],
      notes: [],
      commandSpecs,
      dueCount: 0,
      hasWindow: false,
      translate: (key, params) => {
        if (key === "palette.cmd.themeDark") return "theme dark";
        if (key === "palette.cmd.settings") return `settings ${params?.path ?? ""}`;
        return t(key, params);
      },
      formatSettingsPath,
      actions,
    });
    for (const r of allCmdRows) byId.set(r.id, r);

    byId.get("word:w1")?.run();
    byId.get("book:b1")?.run();
    byId.get("book:b1")?.runInNewWindow?.();
    byId.get("note:n1")?.run();
    byId.get("note:n2")?.run();
    byId.get("cmd:import")?.run();
    byId.get("cmd:review")?.run();
    byId.get("cmd:go:vocab")?.run();
    byId.get("cmd:theme")?.run();
    byId.get("cmd:settings:reading")?.run();
    byId.get("cmd:settings:mcp")?.run();

    assert.deepEqual(events, [
      { kind: "word", detail: "apple" },
      { kind: "book", detail: { id: "b1", newWindow: false } },
      { kind: "book", detail: { id: "b1", newWindow: true } },
      { kind: "note-reader", detail: { bookId: "b1", cfi: "epubcfi(/6/8)" } },
      { kind: "note-workspace" },
      { kind: "import" },
      { kind: "review" },
      { kind: "workspace", detail: "vocab" },
      { kind: "theme", detail: "dark" },
      { kind: "settings", detail: "reading" },
      { kind: "settings", detail: "mcp" },
    ]);
  });
});

describe("syncNativeSearchResults & activateNativeSearchTab", () => {
  test("deduplicates payloads, clears cache on dismiss, and stays inert outside iOS", async () => {
    resetNativeSearchTabStateForTests();
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const fakeInvoke = async (command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args });
    };

    const payload = buildNativeSearchResultsPayload({
      query: "pride",
      sections: [],
      emptyText: "没有找到",
      footerText: "只在本地搜索，不发给 AI",
    });

    // Non-iOS: zero plugin invocations.
    assert.equal(await syncNativeSearchResults(payload, fakeInvoke, () => false), false);
    assert.equal(await activateNativeSearchTab("pride", fakeInvoke, () => false), false);
    assert.equal(calls.length, 0);

    // First iOS sync sends `sync_search_results`.
    assert.equal(await syncNativeSearchResults(payload, fakeInvoke, () => true), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "sync_search_results");
    assert.equal(calls[0].args?.query, "pride");
    assert.equal(calls[0].args?.emptyText, "没有找到");

    // Identical payload is deduplicated.
    assert.equal(await syncNativeSearchResults({ ...payload }, fakeInvoke, () => true), false);
    assert.equal(calls.length, 1);

    // Clearing cache on search dismiss ensures reopening pushes fresh results.
    clearNativeSearchResultsCache();
    assert.equal(await syncNativeSearchResults({ ...payload }, fakeInvoke, () => true), true);
    assert.equal(calls.length, 2);

    // Hardware keyboard ⌘K invokes `activate_search_tab`.
    assert.equal(await activateNativeSearchTab(undefined, fakeInvoke, () => true), true);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].command, "activate_search_tab");
    assert.equal(calls[2].args?.initialQuery, null);

    assert.equal(await activateNativeSearchTab("austen", fakeInvoke, () => true), true);
    assert.equal(calls.length, 4);
    assert.equal(calls[3].args?.initialQuery, "austen");
  });
});

test("N7 wiring contracts across CommandPalette, useCommandPaletteEngine, and NativeSearchResultsModule", () => {
  assert.equal(QUERY_DELAY_MS, 100);

  const paletteSrc = readFileSync("src/components/command-palette/CommandPalette.tsx", "utf8");
  const engineSrc = readFileSync("src/components/command-palette/useCommandPaletteEngine.ts", "utf8");
  const swiftSrc = readFileSync(
    "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeSearchResultsModule.swift",
    "utf8",
  );

  // CommandPalette keeps Web modal on desktop/Android and runs headlessly on iOS native chrome.
  assert.match(paletteSrc, /useCommandPaletteEngine/);
  assert.match(paletteSrc, /isNativeChromeActive\(\)/);
  assert.match(paletteSrc, /subscribeNativeSearchState/);
  assert.match(paletteSrc, /subscribeNativeSearchRowSelect/);
  assert.match(paletteSrc, /syncNativeSearchResults/);
  assert.match(paletteSrc, /activateNativeSearchTab/);
  assert.match(paletteSrc, /lastActiveRowsRef/);
  assert.match(paletteSrc, /if \(nativeChrome \|\| !presence\.mounted\) return null;/);

  // Headless engine enforces reader zero-glass switch and local-only SQLite queries.
  assert.match(engineSrc, /list_all_vocab_words/);
  assert.match(engineSrc, /get_vocab_stats/);
  assert.match(engineSrc, /list_books/);
  assert.match(engineSrc, /list_annotations/);
  assert.match(engineSrc, /setChromeMode\("reader", false\)/);

  // Swift module wires into N1/N2 cleanly with DiffableDataSource, insetGrouped, iPad 680pt,
  // hardware keyboard navigation, IME guard, dismiss-before-select, and reader zero-glass guard.
  assert.match(swiftSrc, /@objc\(NativeSearchResultsModule\)/);
  assert.match(swiftSrc, /ChromeOverlayModule/);
  assert.match(swiftSrc, /installSearchResultsViewController/);
  assert.match(swiftSrc, /UICollectionViewDiffableDataSource/);
  assert.match(swiftSrc, /appearance:\s*\.insetGrouped/);
  assert.match(swiftSrc, /maxCardWidth:\s*CGFloat\s*=\s*680/);
  assert.match(swiftSrc, /UIKeyCommand\.inputDownArrow/);
  assert.match(swiftSrc, /UIKeyCommand\.inputUpArrow/);
  assert.match(swiftSrc, /UIKeyCommand\.inputEscape/);
  assert.match(swiftSrc, /markedTextRange != nil/);
  assert.match(swiftSrc, /dismissSearchAndRestoreWorkspace/);
  assert.match(swiftSrc, /searchRowSelect/);
  assert.match(swiftSrc, /!coordinator\.isReaderMode/);
  assert.match(swiftSrc, /@objc public func syncSearchResults\(_ invoke: Invoke\)/);
  assert.match(swiftSrc, /@objc public func activateSearchTab\(_ invoke: Invoke\)/);
});
