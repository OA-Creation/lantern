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
let incrementalKey: string | null = null;
let incrementalGeneration = 0;
let incrementalHitCount = 0;
let incrementalFirstCfi = "";
let incrementalLastCfi = "";
let incrementalSequence = 0;
let incrementalControlKey: string | null = null;
let searchQueue = Promise.resolve();
type SearchTransport = (command: "sync_reader_search_sheet", payload: unknown) => Promise<void>;
let transportOverride: SearchTransport | null = null;

async function invokeSearch(payload: unknown): Promise<boolean> {
  if (transportOverride) {
    try {
      await transportOverride("sync_reader_search_sheet", payload);
      return true;
    } catch {
      return false;
    }
  }
  if (!isNativeChromeActive()) return false;
  try {
    await invokeNativeChrome<void>("sync_reader_search_sheet", { payload });
    return true;
  } catch {
    return false;
  }
}

export async function syncNativeReaderSearchSheet(payload: SyncReaderSearchSheetPayload): Promise<void> {
  if (!transportOverride && !isNativeChromeActive()) return;
  const key = JSON.stringify(payload);
  if (key === lastSearchKey) return;
  lastSearchKey = key;
  await invokeSearch(payload);
}

/** Sends search controls independently and each newly available result range once. */
export function syncNativeReaderSearchUpdate(
  payload: SyncReaderSearchSheetPayload,
  queryScopeKey: string,
  groupCount: number,
): Promise<void> {
  if (!transportOverride && !isNativeChromeActive()) return Promise.resolve();
  const key = `${payload.open ? "open" : "closed"}\u0000${queryScopeKey}`;
  const reset = key !== incrementalKey || payload.hits.length < incrementalHitCount
    || (incrementalHitCount > 0 && (
      payload.hits[0]?.cfi !== incrementalFirstCfi
      || payload.hits[incrementalHitCount - 1]?.cfi !== incrementalLastCfi
    ));
  if (reset) {
    incrementalKey = key;
    incrementalGeneration += 1;
    incrementalHitCount = 0;
    incrementalFirstCfi = "";
    incrementalLastCfi = "";
    incrementalSequence = 0;
    incrementalControlKey = null;
  }
  const generation = incrementalGeneration;
  const control = { ...payload } as Record<string, unknown>;
  delete control.hits;
  const controlKey = JSON.stringify(control);
  const operations: unknown[] = [];
  if (reset) {
    operations.push({ ...control, generation, sequence: groupCount, operation: "reset", hits: payload.hits });
    incrementalHitCount = payload.hits.length;
    incrementalFirstCfi = payload.hits[0]?.cfi ?? "";
    incrementalLastCfi = payload.hits[payload.hits.length - 1]?.cfi ?? "";
    incrementalSequence = groupCount;
    incrementalControlKey = controlKey;
  } else {
    if (payload.hits.length > incrementalHitCount) {
      const baseSequence = incrementalSequence;
      operations.push({
        generation,
        baseSequence,
        sequence: groupCount,
        operation: "append",
        open: true,
        hits: payload.hits.slice(incrementalHitCount),
      });
      incrementalHitCount = payload.hits.length;
      incrementalLastCfi = payload.hits[payload.hits.length - 1]?.cfi ?? "";
      incrementalSequence = groupCount;
    }
    if (controlKey !== incrementalControlKey) {
      operations.push({ ...control, generation, operation: "control" });
      incrementalControlKey = controlKey;
    }
  }
  for (const operation of operations) {
    searchQueue = searchQueue.then(async () => {
      if (incrementalKey !== key || incrementalGeneration !== generation) return;
      if (!await invokeSearch(operation)) {
        incrementalKey = null;
        incrementalHitCount = 0;
        incrementalFirstCfi = "";
        incrementalLastCfi = "";
        incrementalSequence = 0;
        incrementalControlKey = null;
      }
    }).catch(() => {
      incrementalKey = null;
      incrementalHitCount = 0;
      incrementalFirstCfi = "";
      incrementalLastCfi = "";
      incrementalSequence = 0;
      incrementalControlKey = null;
    });
  }
  return searchQueue;
}

export function closeNativeReaderSearchSheetImmediate(): void {
  if (!transportOverride && !isNativeChromeActive()) return;
  lastSearchKey = null;
  incrementalKey = null;
  incrementalControlKey = null;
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
    incrementalKey = null;
    incrementalGeneration = 0;
    incrementalHitCount = 0;
    incrementalFirstCfi = "";
    incrementalLastCfi = "";
    incrementalSequence = 0;
    incrementalControlKey = null;
    searchQueue = Promise.resolve();
  },
};
