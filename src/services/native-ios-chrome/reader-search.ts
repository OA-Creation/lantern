/** Native iOS & iPadOS in-book search sheet transport & payload builder. */

import {
  addNativeChromeListener,
  invokeNativeChrome,
  isNativeChromeActive,
  type ReaderSearchActionEvent,
} from "./core.ts";
import { normalizeExcerpt, type BookSearchScope, type SearchChapterGroup } from "../../pages/reader/book-search.ts";

export interface ReaderSearchHitPayload {
  cfi: string;
  chapter: string;
  pre: string;
  matchText: string;
  post: string;
}

export interface SyncReaderSearchSheetPayload {
  open: boolean;
  focusToken: number;
  title: string;
  placeholder: string;
  closeLabel: string;
  query: string;
  scope: BookSearchScope;
  scopeBookLabel: string;
  scopeHighlightsLabel: string;
  scopeVocabLabel: string;
  statusText: string;
  isSearching: boolean;
  progress: number;
  emptyText: string;
  noResultsText: string;
  activeCfi: string;
  hits: ReaderSearchHitPayload[];
}

export type BuildNativeSearchPayloadInput = Omit<SyncReaderSearchSheetPayload, "hits"> & {
  groups: readonly SearchChapterGroup[];
};

export function shouldUseNativeReaderSearch(nativeChromeActive = isNativeChromeActive()): boolean {
  return nativeChromeActive;
}

export function buildNativeSearchHits(groups: readonly SearchChapterGroup[]): ReaderSearchHitPayload[] {
  return groups.flatMap((group) =>
    group.hits.map((hit) => {
      const parts = normalizeExcerpt(hit.excerpt);
      return { cfi: hit.cfi, chapter: group.label, pre: parts.pre, matchText: parts.match, post: parts.post };
    }),
  );
}

export function buildNativeSearchSheetPayload(input: BuildNativeSearchPayloadInput): SyncReaderSearchSheetPayload {
  const { groups, progress, open, ...rest } = input;
  const clamped = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
  return {
    ...rest,
    open: Boolean(open),
    isSearching: Boolean(input.isSearching),
    progress: Math.round(clamped * 1000) / 1000,
    hits: open ? buildNativeSearchHits(groups) : [],
  };
}

let lastSearchKey: string | null = null;
type SearchTransport = (command: "sync_reader_search_sheet", payload: unknown) => Promise<void>;
let transportOverride: SearchTransport | null = null;

async function invokeSearch(payload: unknown): Promise<void> {
  if (transportOverride) {
    await transportOverride("sync_reader_search_sheet", payload);
    return;
  }
  if (!isNativeChromeActive()) return;
  await invokeNativeChrome<void>("sync_reader_search_sheet", { payload }).catch(() => {});
}

export async function syncNativeReaderSearchSheet(payload: SyncReaderSearchSheetPayload): Promise<void> {
  if (!transportOverride && !isNativeChromeActive()) return;
  const key = JSON.stringify(payload);
  if (key === lastSearchKey) return;
  lastSearchKey = key;
  await invokeSearch(payload);
}

export function closeNativeReaderSearchSheetImmediate(): void {
  if (!transportOverride && !isNativeChromeActive()) return;
  lastSearchKey = null;
  void invokeSearch({ open: false });
}

export function subscribeNativeReaderSearchAction(
  handler: (event: ReaderSearchActionEvent) => void,
): Promise<() => void> {
  return addNativeChromeListener("readerSearchAction", handler);
}

export const __nativeReaderSearchTestHooks = {
  setTransportOverride(fn: SearchTransport | null) {
    transportOverride = fn;
  },
  reset() {
    transportOverride = null;
    lastSearchKey = null;
  },
};
