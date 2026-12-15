import { useSyncExternalStore } from "react";
import type { ReaderPageInfo } from "./foliate-types";
import type { PacePosition } from "./reading-pace";

export type StoreSetStateAction<T> = T | ((prev: T) => T);

/**
 * High-frequency reading state (`relocate` outputs + mobile `chromeOpen`).
 *
 * Kept outside `ReaderSession`'s React state so:
 * 1. The 6–7 setters Foliate invokes during a single `relocate` event stage
 *    into one atomic commit (<= 1 React commit per page turn).
 * 2. Leaf controls (footer readout, spine, scrubber, narrow chrome, open AI /
 *    traces panels) subscribe to the narrow slice they actually render instead
 *    of re-rendering the entire `<Reader>` tree and book body.
 * 3. Toggling `chromeOpen` on mobile only notifies chrome-aware controls and
 *    never re-renders `<main>`, `<TextBookReader>`, or the Foliate viewer host.
 */
export interface ReaderLiveState {
  progress: number;
  chapterProgress: number;
  pageInfo: ReaderPageInfo | null;
  pacePosition: PacePosition | null;
  liveLocation: string | null;
  currentChapterIndex: number;
  currentSectionIndex: number;
  /**
   * Monotonic counter bumped on every relocate flush so fullscreen curl
   * marginals release `#curlMarginalHold` even when the formatted readout
   * string did not change.
   */
  relocateRevision: number;
  chromeOpen: boolean;
}

export type ReaderLocationPatch = Partial<
  Omit<ReaderLiveState, "chromeOpen" | "relocateRevision">
>;

export interface ReaderLiveStoreOptions {
  /** Called synchronously whenever `chromeOpen` changes (e.g. to keep a ref in sync). */
  onChromeOpenChange?: (open: boolean) => void;
}

export interface ReaderLiveStore {
  getState(): ReaderLiveState;
  getChromeOpen(): boolean;
  setChromeOpen(action: StoreSetStateAction<boolean>): void;
  subscribeLocation(listener: () => void): () => void;
  subscribeChrome(listener: () => void): () => void;
  subscribe(listener: () => void): () => void;
  /**
   * Runs synchronously right before location listeners are notified on a
   * relocate flush, allowing reading-pace updates and activity events to land
   * in the same single React commit.
   */
  setBeforeRelocateEmit(hook: ((state: ReaderLiveState) => void) | null): void;
  stageProgress(action: StoreSetStateAction<number>): void;
  stageChapterProgress(action: StoreSetStateAction<number>): void;
  stagePageInfo(action: StoreSetStateAction<ReaderPageInfo | null>): void;
  stagePacePosition(action: StoreSetStateAction<PacePosition | null>): void;
  stageLiveLocation(action: StoreSetStateAction<string | null>): void;
  stageCurrentChapterIndex(action: StoreSetStateAction<number>): void;
  stageCurrentSectionIndex(action: StoreSetStateAction<number>): void;
  flushRelocate(): void;
  commitRelocate(patch: ReaderLocationPatch): void;
  commitLocationPatch(patch: ReaderLocationPatch): void;
  resetLocation(): void;
}

const INITIAL_LOCATION_STATE = {
  progress: 0,
  chapterProgress: 0,
  pageInfo: null as ReaderPageInfo | null,
  pacePosition: null as PacePosition | null,
  liveLocation: null as string | null,
  currentChapterIndex: -1,
  currentSectionIndex: -1,
};

function resolveAction<T>(current: T, action: StoreSetStateAction<T>): T {
  return typeof action === "function"
    ? (action as (prev: T) => T)(current)
    : action;
}

function samePageInfo(a: ReaderPageInfo | null, b: ReaderPageInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.current === b.current && a.total === b.total && a.visibleEnd === b.visibleEnd;
}

function samePacePosition(a: PacePosition | null, b: PacePosition | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.fraction === b.fraction && a.sectionEnd === b.sectionEnd && a.screen === b.screen;
}

function stabilizeLocationFields(
  prev: ReaderLiveState,
  draft: ReaderLiveState,
): { next: ReaderLiveState; changed: boolean } {
  const pageInfo = samePageInfo(prev.pageInfo, draft.pageInfo) ? prev.pageInfo : draft.pageInfo;
  const pacePosition = samePacePosition(prev.pacePosition, draft.pacePosition)
    ? prev.pacePosition
    : draft.pacePosition;

  const changed = (
    draft.progress !== prev.progress
    || draft.chapterProgress !== prev.chapterProgress
    || pageInfo !== prev.pageInfo
    || pacePosition !== prev.pacePosition
    || draft.liveLocation !== prev.liveLocation
    || draft.currentChapterIndex !== prev.currentChapterIndex
    || draft.currentSectionIndex !== prev.currentSectionIndex
  );

  if (!changed) {
    return { next: prev, changed: false };
  }

  return {
    changed: true,
    next: {
      progress: draft.progress,
      chapterProgress: draft.chapterProgress,
      pageInfo,
      pacePosition,
      liveLocation: draft.liveLocation,
      currentChapterIndex: draft.currentChapterIndex,
      currentSectionIndex: draft.currentSectionIndex,
      relocateRevision: prev.relocateRevision,
      chromeOpen: prev.chromeOpen,
    },
  };
}

export function createReaderLiveStore(options: ReaderLiveStoreOptions = {}): ReaderLiveStore {
  let state: ReaderLiveState = {
    ...INITIAL_LOCATION_STATE,
    relocateRevision: 0,
    chromeOpen: false,
  };
  let draft: ReaderLiveState = { ...state };
  let hasStagedLocation = false;
  let microtaskScheduled = false;
  let beforeRelocateEmit: ((next: ReaderLiveState) => void) | null = null;

  const locationListeners = new Set<() => void>();
  const chromeListeners = new Set<() => void>();

  const emitLocation = () => {
    for (const listener of [...locationListeners]) {
      listener();
    }
  };

  const emitChrome = () => {
    for (const listener of [...chromeListeners]) {
      listener();
    }
  };

  const commitStaged = (isRelocate: boolean) => {
    hasStagedLocation = false;
    const { next, changed } = stabilizeLocationFields(state, draft);
    if (!changed && !isRelocate) return;

    const committed: ReaderLiveState = isRelocate
      ? { ...next, relocateRevision: state.relocateRevision + 1 }
      : next;
    state = committed;
    draft = { ...committed };

    if (isRelocate) {
      beforeRelocateEmit?.(state);
    }
    emitLocation();
  };

  const schedulePendingFlush = () => {
    if (microtaskScheduled) return;
    microtaskScheduled = true;
    queueMicrotask(() => {
      microtaskScheduled = false;
      if (!hasStagedLocation) return;
      commitStaged(false);
    });
  };

  const stage = <K extends keyof ReaderLocationPatch>(
    key: K,
    action: StoreSetStateAction<ReaderLiveState[K]>,
  ) => {
    const nextValue = resolveAction(draft[key], action);
    draft = { ...draft, [key]: nextValue };
    hasStagedLocation = true;
    schedulePendingFlush();
  };

  const subscribeLocation = (listener: () => void) => {
    locationListeners.add(listener);
    return () => {
      locationListeners.delete(listener);
    };
  };

  const subscribeChrome = (listener: () => void) => {
    chromeListeners.add(listener);
    return () => {
      chromeListeners.delete(listener);
    };
  };

  return {
    getState: () => state,
    getChromeOpen: () => state.chromeOpen,
    setChromeOpen: (action) => {
      const nextOpen = resolveAction(state.chromeOpen, action);
      if (nextOpen === state.chromeOpen) return;
      state = { ...state, chromeOpen: nextOpen };
      draft = { ...draft, chromeOpen: nextOpen };
      options.onChromeOpenChange?.(nextOpen);
      emitChrome();
    },
    subscribeLocation,
    subscribeChrome,
    subscribe: (listener) => {
      const unsubLocation = subscribeLocation(listener);
      const unsubChrome = subscribeChrome(listener);
      return () => {
        unsubLocation();
        unsubChrome();
      };
    },
    setBeforeRelocateEmit: (hook) => {
      beforeRelocateEmit = hook;
    },
    stageProgress: (action) => stage("progress", action),
    stageChapterProgress: (action) => stage("chapterProgress", action),
    stagePageInfo: (action) => stage("pageInfo", action),
    stagePacePosition: (action) => stage("pacePosition", action),
    stageLiveLocation: (action) => stage("liveLocation", action),
    stageCurrentChapterIndex: (action) => stage("currentChapterIndex", action),
    stageCurrentSectionIndex: (action) => stage("currentSectionIndex", action),
    flushRelocate: () => {
      commitStaged(true);
    },
    commitRelocate: (patch) => {
      draft = { ...draft, ...patch };
      commitStaged(true);
    },
    commitLocationPatch: (patch) => {
      draft = { ...draft, ...patch };
      commitStaged(false);
    },
    resetLocation: () => {
      draft = {
        ...draft,
        ...INITIAL_LOCATION_STATE,
      };
      commitStaged(false);
    },
  };
}

const NOOP_SUBSCRIBE = () => () => {};

/**
 * Subscribe to the whole location snapshot. Pass `enabled = false` when a
 * surface is hidden (e.g. closed mobile chrome or collapsed AI panel) so page
 * turns skip re-rendering it until it opens.
 */
export function useReaderLiveState(
  store: ReaderLiveStore,
  enabled = true,
): ReaderLiveState {
  return useSyncExternalStore(
    enabled ? store.subscribeLocation : NOOP_SUBSCRIBE,
    store.getState,
    store.getState,
  );
}

/**
 * Subscribe to a single primitive or stable reference derived from location
 * state. The selector must return a value comparable by `Object.is`.
 */
export function useReaderLiveSelector<T>(
  store: ReaderLiveStore,
  selector: (state: ReaderLiveState) => T,
  enabled = true,
): T {
  return useSyncExternalStore(
    enabled ? store.subscribeLocation : NOOP_SUBSCRIBE,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

/** Subscribe only to mobile `chromeOpen` transitions. */
export function useReaderChromeOpen(
  store: ReaderLiveStore,
  enabled = true,
): boolean {
  return useSyncExternalStore(
    enabled ? store.subscribeChrome : NOOP_SUBSCRIBE,
    store.getChromeOpen,
    store.getChromeOpen,
  );
}
