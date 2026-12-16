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
