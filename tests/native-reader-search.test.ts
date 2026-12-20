import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  __nativeReaderSearchTestHooks,
  buildNativeSearchHits,
  buildNativeSearchSheetPayload,
  closeNativeReaderSearchSheetImmediate,
  shouldUseNativeReaderSearch,
  syncNativeReaderSearchSheet,
  syncNativeReaderSearchUpdate,
} from "../src/services/native-ios-chrome/reader-search.ts";

const ROOT = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

describe("native-reader-search routing, payload builder & transport", () => {
  it("routes to native sheet only on iOS native chrome and stays Web/inert outside iOS", async () => {
    assert.equal(shouldUseNativeReaderSearch(true), true);
    assert.equal(shouldUseNativeReaderSearch(false), false);
    // In Node (non-iOS), default check is false and sync/close are strict no-ops.
    assert.equal(shouldUseNativeReaderSearch(), false);
    __nativeReaderSearchTestHooks.reset();
    await syncNativeReaderSearchSheet(buildNativeSearchSheetPayload({
      open: true,
      focusToken: 1,
      title: "搜索",
      placeholder: "在书中搜索…",
      closeLabel: "关闭",
      query: "pride",
      scope: "book",
      scopeBookLabel: "全书",
      scopeHighlightsLabel: "我的划线",
      scopeVocabLabel: "生词",
      statusText: "1 个结果",
      isSearching: false,
      progress: 1,
      emptyText: "输入内容以搜索本书。",
      noResultsText: "未找到“pride”的结果。",
      activeCfi: "",
      groups: [],
    }));
    closeNativeReaderSearchSheetImmediate();
  });

  it("flattens chapter groups into hit payloads with normalized excerpts and chapter locations", () => {
    const hits = buildNativeSearchHits([
      {
        label: "Chapter I.",
        hits: [
          { cfi: "epubcfi(/6/4!/4/2:1)", excerpt: { pre: "Mr. ", match: "Bennet", post: " replied" } },
          { cfi: "epubcfi(/6/4!/4/4:2)", excerpt: { match: "Bennet" } as { pre: string; match: string; post: string } },
        ],
      },
      {
        label: "Chapter II.",
        hits: [
          { cfi: "epubcfi(/6/6!/4/2:0)", excerpt: { pre: "Mrs. ", match: "Bennet", post: "." } },
        ],
      },
    ]);

    assert.deepEqual(hits, [
      { cfi: "epubcfi(/6/4!/4/2:1)", chapter: "Chapter I.", pre: "Mr. ", matchText: "Bennet", post: " replied" },
      { cfi: "epubcfi(/6/4!/4/4:2)", chapter: "Chapter I.", pre: "", matchText: "Bennet", post: "" },
      { cfi: "epubcfi(/6/6!/4/2:0)", chapter: "Chapter II.", pre: "Mrs. ", matchText: "Bennet", post: "." },
    ]);
  });

  it("clamps progress, drops hits while closed, deduplicates identical syncs, and resets on immediate close", async () => {
    const sent: Array<{ command: string; payload: unknown }> = [];
    __nativeReaderSearchTestHooks.reset();
    __nativeReaderSearchTestHooks.setTransportOverride(async (command, payload) => {
      sent.push({ command, payload });
    });

    try {
      const sampleGroups = [
        {
          label: "Chapter I.",
          hits: [{ cfi: "epubcfi(/6/4!/4/2:1)", excerpt: { pre: "Mr. ", match: "Bennet", post: "" } }],
        },
      ];
      const baseInput = {
        focusToken: 1,
        title: "搜索",
        placeholder: "在书中搜索…",
        closeLabel: "关闭",
        query: "Bennet",
        scope: "book" as const,
        scopeBookLabel: "全书",
        scopeHighlightsLabel: "我的划线",
        scopeVocabLabel: "生词",
        statusText: "1 个结果",
        isSearching: false,
        emptyText: "输入内容以搜索本书。",
        noResultsText: "未找到“Bennet”的结果。",
        activeCfi: "",
        groups: sampleGroups,
      };

      const closed = buildNativeSearchSheetPayload({ ...baseInput, open: false, progress: 1.8 });
      assert.equal(closed.progress, 1);
      assert.deepEqual(closed.hits, []);

      const badProgress = buildNativeSearchSheetPayload({ ...baseInput, open: true, progress: Number.NaN });
      assert.equal(badProgress.progress, 0);
      assert.equal(badProgress.hits.length, 1);

      const negProgress = buildNativeSearchSheetPayload({ ...baseInput, open: true, progress: -0.5 });
      assert.equal(negProgress.progress, 0);

      await syncNativeReaderSearchSheet(closed);
      await syncNativeReaderSearchSheet(closed);
      assert.equal(sent.length, 1);

      await syncNativeReaderSearchSheet(badProgress);
      assert.equal(sent.length, 2);

      closeNativeReaderSearchSheetImmediate();
      assert.equal(sent.length, 3);
      assert.deepEqual(sent[2], { command: "sync_reader_search_sheet", payload: { open: false } });

      // Closing clears the dedup cache so reopening with the same payload forwards cleanly.
      await syncNativeReaderSearchSheet(badProgress);
      assert.equal(sent.length, 4);
    } finally {
      __nativeReaderSearchTestHooks.reset();
    }
  });

  it("sends a generation reset once, appends only new groups, and keeps controls separate", async () => {
    const sent: Array<{ command: string; payload: any }> = [];
    __nativeReaderSearchTestHooks.reset();
    __nativeReaderSearchTestHooks.setTransportOverride(async (command, payload) => {
      sent.push({ command, payload: payload as any });
    });
    const input = (groups: Array<{ label: string; hits: Array<{ cfi: string; excerpt: any }> }>, progress = 0) =>
      buildNativeSearchSheetPayload({
        open: true, focusToken: 1, title: "Search", placeholder: "Search", closeLabel: "Close",
        query: "x", scope: "book", scopeBookLabel: "Book", scopeHighlightsLabel: "Highlights",
        scopeVocabLabel: "Vocabulary", statusText: "Searching", isSearching: true, progress,
        emptyText: "Empty", noResultsText: "None", activeCfi: "", groups,
      });
    try {
      const groups = Array.from({ length: 3 }, (_, i) => ({
        label: `Chapter ${i}`,
        hits: Array.from({ length: 50 }, (_, j) => ({ cfi: `cfi-${i}-${j}`, excerpt: { match: "x" } })),
      }));
      const full = input(groups);
      await syncNativeReaderSearchUpdate(full, "x\u0000book", 3);
      await syncNativeReaderSearchUpdate(input(groups, 0.5), "x\u0000book", 3);
      assert.equal(sent.length, 2);
      assert.equal(sent[0].payload.operation, "reset");
      assert.equal(sent[0].payload.sequence, 3);
      assert.equal(sent[0].payload.hits.length, 150);
      assert.equal(sent[1].payload.operation, "control");
      assert.equal("hits" in sent[1].payload, false);

      const appended = input(groups.concat([{ label: "Chapter 3", hits: [{ cfi: "cfi-3", excerpt: { match: "x" } }] }]), 0.6);
      await syncNativeReaderSearchUpdate(appended, "x\u0000book", 4);
      assert.equal(sent[2].payload.operation, "append");
      assert.equal(sent[2].payload.hits.length, 1);
      assert.equal(sent[2].payload.baseSequence, 3);

      await syncNativeReaderSearchUpdate(input(groups, 0), "y\u0000book", 3);
      assert.equal(sent[4].payload.operation, "reset");
      assert.equal(sent[4].payload.generation, sent[2].payload.generation + 1);

      __nativeReaderSearchTestHooks.reset();
      sent.length = 0;
      __nativeReaderSearchTestHooks.setTransportOverride(async (command, payload) => {
        sent.push({ command, payload: payload as any });
      });
      const manyGroups = Array.from({ length: 100 }, (_, i) => ({
        label: `Chapter ${i}`,
        hits: Array.from({ length: 50 }, (_, j) => ({
          cfi: `epubcfi(/6/${i + 2}/4/${j + 2}:0)`,
          excerpt: { pre: "before ", match: "searchword", post: " after" },
        })),
      }));
      for (let i = 1; i <= manyGroups.length; i += 1) {
        await syncNativeReaderSearchUpdate(input(manyGroups.slice(0, i)), "fixture\u0000book", i);
      }
      const oldPayloadBytes = manyGroups.reduce((bytes, _, i) =>
        bytes + JSON.stringify(input(manyGroups.slice(0, i + 1))).length, 0);
      const incrementalBytes = sent.reduce((bytes, item) => bytes + JSON.stringify(item.payload).length, 0);
      const receivedHits = sent.reduce((all: any[], item) => {
        if (item.payload.operation === "reset" || item.payload.operation === "append") {
          all.push(...item.payload.hits);
        }
        return all;
      }, []);
      assert.deepEqual(receivedHits, input(manyGroups).hits);
      assert.ok(incrementalBytes < oldPayloadBytes / 20);
    } finally {
      __nativeReaderSearchTestHooks.reset();
    }
  });

  it("retries a full reset after a failed generation transport", async () => {
    const sent: any[] = [];
    __nativeReaderSearchTestHooks.reset();
    __nativeReaderSearchTestHooks.setTransportOverride(async () => { throw new Error("missed reset"); });
    const payload = buildNativeSearchSheetPayload({
      open: true, focusToken: 1, title: "Search", placeholder: "Search", closeLabel: "Close",
      query: "x", scope: "book", scopeBookLabel: "Book", scopeHighlightsLabel: "Highlights",
      scopeVocabLabel: "Vocabulary", statusText: "Searching", isSearching: true, progress: 0,
      emptyText: "Empty", noResultsText: "None", activeCfi: "", groups: [
        { label: "Chapter", hits: [{ cfi: "cfi-1", excerpt: { match: "x" } as any }] },
      ],
    });
    try {
      await syncNativeReaderSearchUpdate(payload, "x\u0000book", 1);
      __nativeReaderSearchTestHooks.setTransportOverride(async (_command, sentPayload) => {
        sent.push(sentPayload);
      });
      await syncNativeReaderSearchUpdate(payload, "x\u0000book", 1);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].operation, "reset");
      assert.equal(sent[0].hits.length, 1);
    } finally {
      __nativeReaderSearchTestHooks.reset();
    }
  });

  it("resets when scoped hits change before the previously sent prefix ends", async () => {
    const sent: any[] = [];
    __nativeReaderSearchTestHooks.reset();
    __nativeReaderSearchTestHooks.setTransportOverride(async (_command, payload) => {
      sent.push(payload);
    });
    const makePayload = (cfis: string[]) => buildNativeSearchSheetPayload({
      open: true, focusToken: 1, title: "Search", placeholder: "Search", closeLabel: "Close",
      query: "x", scope: "highlights", scopeBookLabel: "Book", scopeHighlightsLabel: "Highlights",
      scopeVocabLabel: "Vocabulary", statusText: "Searching", isSearching: true, progress: 0,
      emptyText: "Empty", noResultsText: "None", activeCfi: "", groups: [{
        label: "Chapter",
        hits: cfis.map((cfi) => ({
          cfi,
          excerpt: { match: "x" } as { pre: string; match: string; post: string },
        })),
      }],
    });
    try {
      await syncNativeReaderSearchUpdate(makePayload(["first", "last"]), "x\u0000highlights", 1);
      await syncNativeReaderSearchUpdate(makePayload(["first", "inserted", "last", "new"]), "x\u0000highlights", 1);
      assert.equal(sent.length, 2);
      assert.equal(sent[0].operation, "reset");
      assert.equal(sent[1].operation, "reset");
      assert.deepEqual(sent[1].hits.map((hit: { cfi: string }) => hit.cfi), ["first", "inserted", "last", "new"]);
    } finally {
      __nativeReaderSearchTestHooks.reset();
    }
  });
});

describe("native-reader-search Swift, Rust, and Reader wiring invariants", () => {
  it("registers NativeReaderSearchModule with native search bar, segments, accessory toolbar, and ContentUnavailable", () => {
    const swift = read("src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeReaderSearchModule.swift");
    const coordinator = read("src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeChromeCoordinator.swift");

    assert.match(coordinator, /"NativeReaderSearchModule"/);
    assert.match(coordinator, /readerSearchSheetVisibleProvider/);
    assert.match(swift, /@objc\(NativeReaderSearchModule\)/);
    assert.match(swift, /UISearchBar/);
    assert.match(swift, /UISegmentedControl/);
    assert.match(swift, /inputAccessoryView = accessoryToolbar/);
    assert.match(swift, /UIContentUnavailableConfiguration/);
    assert.match(swift, /UISheetPresentationControllerDelegate/);
    assert.match(swift, /@objc public func syncReaderSearchSheet\(_ invoke: Invoke\)/);
    assert.match(swift, /trigger\("readerSearchAction"/);
    assert.match(swift, /operation == "append"/);
    assert.match(swift, /args.baseSequence == searchSequence/);
  });

  it("wires Rust plugin, permissions, and Reader.tsx gating (iOS native vs Web fallback)", () => {
    const buildRs = read("src-tauri/plugins/tauri-plugin-lantern-ios/build.rs");
    const perms = read("src-tauri/plugins/tauri-plugin-lantern-ios/permissions/default.toml");
    const libRs = read("src-tauri/plugins/tauri-plugin-lantern-ios/src/lib.rs");
    const readerTsx = read("src/pages/Reader.tsx");

    assert.match(buildRs, /"sync_reader_search_sheet"/);
    assert.match(perms, /"allow-sync-reader-search-sheet"/);
    assert.match(libRs, /commands::sync_reader_search_sheet/);

    assert.match(readerTsx, /<NativeReaderSearchBridge/);
    assert.match(readerTsx, /!useNativeReaderChrome && supportsSearch && bookId/);
    assert.match(readerTsx, /closeNativeReaderSearchSheetImmediate\(\);/);
  });
});
