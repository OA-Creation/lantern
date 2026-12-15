import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import React, {
  Profiler,
  act,
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";

import { progressReadoutSettingKey } from "../src/pages/reader/progress-readout.ts";
import {
  createReaderLiveStore,
  useReaderChromeOpen,
  useReaderLiveSelector,
  type ReaderLiveStore,
} from "../src/pages/reader/reader-live-store.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// Minimal DOM shim so real React 19 `createRoot` + `<Profiler>` can run
// synchronously inside `node:test` with zero external dependencies.
// ---------------------------------------------------------------------------

class FakeNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  style: Record<string, string> = {};
  ownerDocument: FakeDocument | null = null;
  nodeValue: string | null = null;
  private attrs = new Map<string, string>();

  constructor(nodeType: number, tag = "") {
    this.nodeType = nodeType;
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    const idx = this.childNodes.indexOf(ref);
    this.childNodes.splice(idx >= 0 ? idx : this.childNodes.length, 0, child);
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? "";
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this.childNodes = [];
    this.nodeValue = String(value);
  }
}

class FakeIFrameElement extends FakeNode {
  constructor() {
    super(1, "iframe");
  }
}

class FakeDocument extends FakeNode {
  defaultView: unknown;
  documentElement: FakeNode;
  body: FakeNode;

  constructor(view: unknown) {
    super(9, "#document");
    this.ownerDocument = this;
    this.defaultView = view;
    this.documentElement = this.createElement("html");
    this.body = this.createElement("body");
  }

  createElement(tag: string): FakeNode {
    const node = new FakeNode(1, tag);
    node.ownerDocument = this;
    return node;
  }

  createElementNS(_ns: string, tag: string): FakeNode {
    return this.createElement(tag);
  }

  createTextNode(text: string): FakeNode {
    const node = new FakeNode(3, "#text");
    node.nodeValue = String(text);
    node.ownerDocument = this;
    return node;
  }

  createComment(text: string): FakeNode {
    const node = new FakeNode(8, "#comment");
    node.nodeValue = String(text);
    node.ownerDocument = this;
    return node;
  }
}

function installFakeDom(): { doc: FakeDocument; restore: () => void } {
  const g = globalThis as Record<string, unknown>;
  const prev = {
    window: g.window,
    document: g.document,
    HTMLElement: g.HTMLElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    Node: g.Node,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  const doc = new FakeDocument(globalThis);
  g.window = globalThis;
  g.document = doc;
  g.HTMLElement = FakeNode;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.Node = FakeNode;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    doc,
    restore: () => {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete g[key];
        else g[key] = value;
      }
    },
  };
}

interface ProgressReadoutStoreLike {
  restore(bookSettings: Record<string, string>): void;
  recordPace(input: {
    supportsScrubber: boolean;
    bookReady: boolean;
    pacePosition: { fraction: number; sectionEnd: number; screen: number } | null;
    isCjk: boolean;
    totalChars?: number;
    sampleText?: string;
    now?: number;
    silent?: boolean;
  }): boolean;
}

// Bundle `useProgressReadout.ts` with mocked Tauri + i18next so we test the
// real `createProgressReadoutStore`, `useLiveProgressReadout`, and
// `useProgressReadout` hooks directly under React 19 `<Profiler>`.
async function loadProgressReadoutModule() {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/pages/reader/useProgressReadout.ts")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    define: { "import.meta.env.DEV": "false" },
    external: ["react", "react-i18next", "@tauri-apps/api/core"],
  });
  const mod = {
    exports: {} as {
      createProgressReadoutStore: (initialIsCjk?: boolean) => ProgressReadoutStoreLike;
      useLiveProgressReadout: (options: {
        liveStore: ReaderLiveStore;
        readoutStore: ProgressReadoutStoreLike;
        readerSettings: {
          showChapterProgress: boolean;
          showBookProgress: boolean;
          showPageNumbers: boolean;
        };
        totalChars?: number;
        enabled?: boolean;
      }) => {
        progressReadoutText: string | null;
      };
    },
  };
  const fakeT = (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key;
  runInNewContext(result.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    console,
    Date,
    Math,
    Number,
    JSON,
    Set,
    Map,
    Promise,
    queueMicrotask,
    require: (id: string) => {
      if (id === "react") return React;
      if (id === "react-i18next") return { useTranslation: () => ({ t: fakeT }) };
      if (id === "@tauri-apps/api/core") return { invoke: async () => null };
      throw new Error(`Unexpected require in useProgressReadout bundle: ${id}`);
    },
  });
  return mod.exports;
}

const progressReadoutMod = await loadProgressReadoutModule();

// ---------------------------------------------------------------------------
// 1. ReaderLiveStore & ProgressReadoutStore batching & isolation
// ---------------------------------------------------------------------------

describe("A-09: ReaderLiveStore batching and slice isolation", () => {
  it("coalesces Foliate's 7 relocate setters + flushRelocate into exactly 1 location notification and 0 chrome notifications", async () => {
    const store = createReaderLiveStore();
    let locationNotifies = 0;
    let chromeNotifies = 0;
    let beforeEmitCalls = 0;

    store.subscribeLocation(() => { locationNotifies += 1; });
    store.subscribeChrome(() => { chromeNotifies += 1; });
    store.setBeforeRelocateEmit(() => { beforeEmitCalls += 1; });

    // Mirrors the exact 7 calls in `useFoliateView.ts`'s `relocate` listener.
    store.stageProgress(24);
    store.stageCurrentSectionIndex(2);
    store.stageChapterProgress(50);
    store.stagePacePosition({ fraction: 0.24, sectionEnd: 0.34, screen: 0.01 });
    store.stagePageInfo({ current: 5, total: 10 });
    store.stageCurrentChapterIndex(1);
    store.stageLiveLocation("epubcfi(/6/6!/4/2/10)");

    assert.equal(locationNotifies, 0, "staging must not notify before flushRelocate");
    assert.equal(beforeEmitCalls, 0);

    store.flushRelocate();

    assert.equal(locationNotifies, 1, "flushRelocate must fire exactly 1 location notification");
    assert.equal(beforeEmitCalls, 1, "beforeRelocateEmit must run once per relocate");
    assert.equal(chromeNotifies, 0, "relocate must never notify chromeOpen listeners");

    // Trailing microtask fallback must be a complete no-op after synchronous flush.
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(locationNotifies, 1);

    const state = store.getState();
    assert.equal(state.progress, 24);
    assert.equal(state.chapterProgress, 50);
    assert.deepEqual(state.pageInfo, { current: 5, total: 10 });
    assert.equal(state.currentChapterIndex, 1);
    assert.equal(state.currentSectionIndex, 2);
    assert.equal(state.liveLocation, "epubcfi(/6/6!/4/2/10)");
    assert.equal(state.relocateRevision, 1);
  });

  it("commits TextBookReader's progress atomically in 1 notification with 0 chrome notifications", () => {
    const store = createReaderLiveStore();
    let locationNotifies = 0;
    let chromeNotifies = 0;
    store.subscribeLocation(() => { locationNotifies += 1; });
    store.subscribeChrome(() => { chromeNotifies += 1; });

    store.commitRelocate({
      progress: 42,
      chapterProgress: 60,
      pageInfo: { current: 6, total: 10 },
      pacePosition: { fraction: 0.42, sectionEnd: 0.5, screen: 0.01 },
      currentChapterIndex: 3,
      currentSectionIndex: 3,
      liveLocation: "textloc:1200",
    });

    assert.equal(locationNotifies, 1);
    assert.equal(chromeNotifies, 0);
    assert.equal(store.getState().progress, 42);
    assert.equal(store.getState().liveLocation, "textloc:1200");
  });

  it("isolates chromeOpen toggles from location listeners and skips no-op writes", () => {
    const refSync: boolean[] = [];
    const store = createReaderLiveStore({
      onChromeOpenChange: (open) => refSync.push(open),
    });
    let locationNotifies = 0;
    let chromeNotifies = 0;
    store.subscribeLocation(() => { locationNotifies += 1; });
    store.subscribeChrome(() => { chromeNotifies += 1; });

    store.setChromeOpen(false); // no-op
    assert.equal(chromeNotifies, 0);

    store.setChromeOpen(true);
    store.setChromeOpen((open) => !open);

    assert.equal(chromeNotifies, 2);
    assert.equal(locationNotifies, 0, "chromeOpen toggles must never notify location listeners");
    assert.deepEqual(refSync, [true, false]);
  });

  it("keeps structural object identity for unchanged pageInfo/pacePosition while still advancing relocateRevision", () => {
    const store = createReaderLiveStore();
    store.commitRelocate({
      progress: 10,
      chapterProgress: 20,
      pageInfo: { current: 2, total: 10 },
      pacePosition: { fraction: 0.1, sectionEnd: 0.2, screen: 0.01 },
    });
    const first = store.getState();

    store.commitRelocate({
      progress: 10,
      chapterProgress: 20,
      pageInfo: { current: 2, total: 10 },
      pacePosition: { fraction: 0.1, sectionEnd: 0.2, screen: 0.01 },
    });
    const second = store.getState();

    assert.equal(second.pageInfo, first.pageInfo, "structurally equal pageInfo preserves reference");
    assert.equal(second.pacePosition, first.pacePosition, "structurally equal pacePosition preserves reference");
    assert.equal(second.relocateRevision, first.relocateRevision + 1, "relocateRevision still advances for curl marginal hold release");
  });

  it("flushes non-relocate staged updates (e.g. reopen section reset) via microtask without firing beforeRelocateEmit", async () => {
    const store = createReaderLiveStore();
    let locationNotifies = 0;
    let beforeEmitCalls = 0;
    store.subscribeLocation(() => { locationNotifies += 1; });
    store.setBeforeRelocateEmit(() => { beforeEmitCalls += 1; });

    store.commitRelocate({ currentSectionIndex: 4 });
    locationNotifies = 0;
    beforeEmitCalls = 0;
    const revBefore = store.getState().relocateRevision;

    store.stageCurrentSectionIndex(-1);
    assert.equal(locationNotifies, 0);
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    assert.equal(locationNotifies, 1);
    assert.equal(beforeEmitCalls, 0);
    assert.equal(store.getState().currentSectionIndex, -1);
    assert.equal(store.getState().relocateRevision, revBefore);
  });
});

// ---------------------------------------------------------------------------
// 2. React 19 <Profiler> before-vs-after render & commit count proof
// ---------------------------------------------------------------------------

describe("A-09: React 19 Profiler before-vs-after proof", () => {
  it("proves <= 1 React commit per page turn (even in time-left mode) and 0 body renders on chromeOpen toggle", async () => {
    const { doc, restore } = installFakeDom();
    try {
      const settingsFlags = {
        showChapterProgress: true,
        showBookProgress: true,
        showPageNumbers: true,
      };
      const sampleText = "The lantern glowed steadily across the quiet harbor as page after page turned without hesitation.";

      // --- BEFORE architecture: 7 useStates + chromeOpen in root + post-render pace effect ---
      const beforeCommits: Array<{ phase: string }> = [];
      const beforeCounts = { session: 0, body: 0, closedAi: 0, closedChrome: 0, readout: 0 };
      let triggerBeforeRelocate!: (page: number, fraction: number, chapter: number) => void;
      let toggleBeforeChrome!: () => void;

      // Un-memoized `<main>` body inside `ReaderSession`, matching the real old `Reader.tsx`.
      function BeforeBody({ label }: { label: string }) {
        beforeCounts.body += 1;
        return React.createElement("main", null, label);
      }

      function BeforeReader() {
        beforeCounts.session += 1;
        const [chromeOpen, setChromeOpen] = useState(false);
        const [progress, setProgress] = useState(10);
        const [chapterProgress, setChapterProgress] = useState(10);
        const [pageInfo, setPageInfo] = useState<{ current: number; total: number } | null>({ current: 1, total: 10 });
        const [pacePosition, setPacePosition] = useState<{ fraction: number; sectionEnd: number; screen: number } | null>({
          fraction: 0.1,
          sectionEnd: 0.3,
          screen: 0.02,
        });
        const [liveLocation, setLiveLocation] = useState<string | null>("cfi-1");
        const [currentChapterIndex, setCurrentChapterIndex] = useState(0);
        const [currentSectionIndex, setCurrentSectionIndex] = useState(0);
        // Legacy useProgressReadout: runs a post-render useEffect that calls
        // setSampleInfo / setPaceWindow when in chapterTime/bookTime mode.
        const [sampleChars, setSampleChars] = useState<number | undefined>(undefined);
        const [paceSamples, setPaceSamples] = useState(0);

        useEffect(() => {
          if (!pacePosition) return;
          setSampleChars(sampleText.length + Math.round(pacePosition.fraction * 100));
          setPaceSamples((n) => n + 1);
        }, [pacePosition]);

        triggerBeforeRelocate = (page, fraction, chapter) => {
          setProgress(Math.round(fraction * 100));
          setCurrentSectionIndex(chapter);
          setChapterProgress(page * 10);
          setPacePosition({ fraction, sectionEnd: 0.3, screen: 0.02 });
          setPageInfo({ current: page, total: 10 });
          setCurrentChapterIndex(chapter);
          setLiveLocation(`cfi-${page}`);
        };
        toggleBeforeChrome = () => setChromeOpen((v) => !v);

        beforeCounts.closedAi += 1;
        beforeCounts.closedChrome += 1;
        beforeCounts.readout += 1;

        return React.createElement(
          "div",
          { "data-chapter": `${currentChapterIndex}:${currentSectionIndex}:${liveLocation}:${chapterProgress}:${pageInfo?.current}` },
          React.createElement(BeforeBody, { label: `body:${chromeOpen}:${progress}` }),
          React.createElement("footer", null, `${progress}%/${paceSamples}/${sampleChars}`),
        );
      }

      const beforeContainer = doc.createElement("div");
      const beforeRoot = createRoot(beforeContainer as unknown as Element);
      await act(async () => {
        beforeRoot.render(
          React.createElement(
            Profiler,
            { id: "before-reader", onRender: (_id, phase) => beforeCommits.push({ phase }) },
            React.createElement(BeforeReader),
          ),
        );
      });

      // Reset after mount & initial effect settle.
      beforeCommits.length = 0;
      beforeCounts.session = 0;
      beforeCounts.body = 0;
      beforeCounts.closedAi = 0;
      beforeCounts.closedChrome = 0;
      beforeCounts.readout = 0;

      // 1 in-chapter page turn on BEFORE architecture:
      await act(async () => {
        triggerBeforeRelocate(2, 0.12, 0);
      });
      const beforeTurnCommits = beforeCommits.length;
      const beforeTurnBodyRenders = beforeCounts.body;
      const beforeTurnSessionRenders = beforeCounts.session;

      // Reset and toggle chromeOpen twice (open + close) on BEFORE architecture:
      beforeCommits.length = 0;
      beforeCounts.session = 0;
      beforeCounts.body = 0;
      await act(async () => { toggleBeforeChrome(); });
      await act(async () => { toggleBeforeChrome(); });
      const beforeChromeBodyRenders = beforeCounts.body;
      const beforeChromeSessionRenders = beforeCounts.session;

      await act(async () => { beforeRoot.unmount(); });

      // --- AFTER architecture: ReaderLiveStore + ProgressReadoutStore + leaf subscribers ---
      const afterCommits: Array<{ phase: string }> = [];
      const afterCounts = {
        session: 0,
        body: 0,
        closedAi: 0,
        closedChrome: 0,
        silentHeader: 0,
        readout: 0,
      };
      let afterStore!: ReaderLiveStore;
      let fakeNow = 10_000;
      let lastReadoutText: string | null = null;
      let lastChromeProgress = -1;

      const AfterBody = memo(function AfterBody() {
        afterCounts.body += 1;
        return React.createElement("main", null, "book-body");
      });

      const AfterClosedAiSlot = memo(function AfterClosedAiSlot({
        store,
        active,
      }: {
        store: ReaderLiveStore;
        active: boolean;
      }) {
        afterCounts.closedAi += 1;
        const cfi = useReaderLiveSelector(store, (s) => s.liveLocation, active);
        return React.createElement("aside", null, cfi ?? "");
      });

      const AfterSilentHeader = memo(function AfterSilentHeader({
        store,
      }: {
        store: ReaderLiveStore;
      }) {
        afterCounts.silentHeader += 1;
        const chromeOpen = useReaderChromeOpen(store);
        return React.createElement("header", { "data-hidden": String(chromeOpen) });
      });

      const AfterNarrowChrome = memo(function AfterNarrowChrome({
        store,
      }: {
        store: ReaderLiveStore;
      }) {
        afterCounts.closedChrome += 1;
        const chromeOpen = useReaderChromeOpen(store);
        const progress = useReaderLiveSelector(store, (s) => s.progress, chromeOpen);
        lastChromeProgress = progress;
        return React.createElement("div", { "data-open": String(chromeOpen) }, String(progress));
      });

      const AfterReadoutLeaf = memo(function AfterReadoutLeaf({
        store,
        readoutStore,
      }: {
        store: ReaderLiveStore;
        readoutStore: ReturnType<typeof progressReadoutMod.createProgressReadoutStore>;
      }) {
        afterCounts.readout += 1;
        const { progressReadoutText } = progressReadoutMod.useLiveProgressReadout({
          liveStore: store,
          readoutStore,
          readerSettings: settingsFlags,
        });
        lastReadoutText = progressReadoutText;
        return React.createElement("footer", null, progressReadoutText ?? "");
      });

      function AfterReader() {
        afterCounts.session += 1;
        const [store] = useState(() => createReaderLiveStore());
        const [readoutStore] = useState(() => {
          const rs = progressReadoutMod.createProgressReadoutStore(false);
          // Switch straight into `chapterTime` (the worst-case mode that used to
          // trigger 3 extra `setState`s in a post-render `useEffect` on every turn).
          rs.restore({ [progressReadoutSettingKey]: "chapterTime" });
          return rs;
        });
        const currentChapterIndex = useReaderLiveSelector(store, (s) => s.currentChapterIndex);
        const currentSectionIndex = useReaderLiveSelector(store, (s) => s.currentSectionIndex);
        const clockRef = useRef(() => fakeNow);

        useLayoutEffect(() => {
          afterStore = store;
          store.setBeforeRelocateEmit((nextState) => {
            readoutStore.recordPace({
              supportsScrubber: true,
              bookReady: true,
              pacePosition: nextState.pacePosition,
              isCjk: false,
              sampleText,
              now: clockRef.current(),
              silent: true,
            });
          });
          return () => store.setBeforeRelocateEmit(null);
        }, [store, readoutStore]);

        return React.createElement(
          "div",
          { "data-chapter": `${currentChapterIndex}:${currentSectionIndex}` },
          React.createElement(AfterSilentHeader, { store }),
          React.createElement(AfterBody),
          React.createElement(AfterReadoutLeaf, { store, readoutStore }),
          React.createElement(AfterClosedAiSlot, { store, active: false }),
          React.createElement(AfterNarrowChrome, { store }),
        );
      }

      const afterContainer = doc.createElement("div");
      const afterRoot = createRoot(afterContainer as unknown as Element);
      await act(async () => {
        afterRoot.render(
          React.createElement(
            Profiler,
            { id: "after-reader", onRender: (_id, phase) => afterCommits.push({ phase }) },
            React.createElement(AfterReader),
          ),
        );
      });

      // Seed initial location (page 1, chapter 0) and 3 warm-up turns so
      // `chapterTime` is actively recalculating live minutes on every turn.
      const fireFoliateRelocate = (page: number, fraction: number, chapter: number, stepMs: number) => {
        fakeNow += stepMs;
        afterStore.stageProgress(Math.round(fraction * 100));
        afterStore.stageCurrentSectionIndex(chapter);
        afterStore.stageChapterProgress(page * 10);
        afterStore.stagePacePosition({ fraction, sectionEnd: 0.3, screen: 0.02 });
        afterStore.stagePageInfo({ current: page, total: 10 });
        afterStore.stageCurrentChapterIndex(chapter);
        afterStore.stageLiveLocation(`cfi-${page}`);
        afterStore.flushRelocate();
      };

      await act(async () => { fireFoliateRelocate(1, 0.10, 0, 0); });
      await act(async () => { fireFoliateRelocate(2, 0.12, 0, 20_000); });
      await act(async () => { fireFoliateRelocate(3, 0.14, 0, 20_000); });
      await act(async () => { fireFoliateRelocate(4, 0.16, 0, 20_000); });

      // Reset counters before measuring a steady-state in-chapter page turn!
      afterCommits.length = 0;
      afterCounts.session = 0;
      afterCounts.body = 0;
      afterCounts.closedAi = 0;
      afterCounts.closedChrome = 0;
      afterCounts.silentHeader = 0;
      afterCounts.readout = 0;

      // 1 in-chapter page turn in `chapterTime` mode (7 Foliate setters + pace update):
      await act(async () => {
        fireFoliateRelocate(5, 0.18, 0, 20_000);
      });

      assert.equal(beforeTurnCommits, 2, "baseline: old architecture caused 2 React commits per turn in time-left mode");
      assert.equal(beforeTurnSessionRenders, 2, "baseline: old architecture re-rendered entire ReaderSession twice");
      assert.equal(beforeTurnBodyRenders, 2, "baseline: old architecture re-rendered reading body twice");

      assert.equal(afterCommits.length, 1, "after: 1 page turn must commit at most ONCE (even in chapterTime mode)");
      assert.equal(afterCounts.session, 0, "after: in-chapter page turn must NOT re-render ReaderSession");
      assert.equal(afterCounts.body, 0, "after: in-chapter page turn must NOT re-render reading body");
      assert.equal(afterCounts.closedAi, 0, "after: in-chapter page turn must NOT re-render closed AI panel");
      assert.equal(afterCounts.closedChrome, 0, "after: in-chapter page turn must NOT re-render closed narrow chrome");
      assert.equal(afterCounts.silentHeader, 0, "after: in-chapter page turn must NOT re-render EPUB silent header");
      assert.equal(afterCounts.readout, 1, "after: only the leaf readout renders once with the live time-left estimate");
      assert.match(
        lastReadoutText ?? "",
        /reader\.progressReadout\.chapterMinutesLeft/,
        "time-left estimate is computed synchronously in the same single commit",
      );

      // Measure a chapter-boundary page turn (chapterIndex & sectionIndex both change):
      afterCommits.length = 0;
      afterCounts.session = 0;
      afterCounts.body = 0;
      afterCounts.readout = 0;
      await act(async () => {
        fireFoliateRelocate(1, 0.30, 1, 20_000);
      });
      assert.equal(afterCommits.length, 1, "after: chapter-boundary turn must still commit at most ONCE");
      assert.equal(afterCounts.session, 1, "after: ReaderSession renders once on chapter change");
      assert.equal(afterCounts.body, 0, "after: memoized reading body stays at 0 renders on chapter change");

      // Measure chromeOpen toggle (open + close):
      afterCommits.length = 0;
      afterCounts.session = 0;
      afterCounts.body = 0;
      afterCounts.closedAi = 0;
      afterCounts.closedChrome = 0;
      afterCounts.silentHeader = 0;
      afterCounts.readout = 0;

      await act(async () => { afterStore.setChromeOpen(true); });
      assert.equal(lastChromeProgress, 30, "opening narrow chrome immediately sees latest progress on frame 0");
      await act(async () => { afterStore.setChromeOpen(false); });

      assert.equal(beforeChromeSessionRenders, 2, "baseline: old chromeOpen toggle re-rendered ReaderSession every time");
      assert.equal(beforeChromeBodyRenders, 2, "baseline: old chromeOpen toggle re-rendered reading body every time");

      assert.equal(afterCounts.session, 0, "after: toggling chromeOpen must NOT re-render ReaderSession");
      assert.equal(afterCounts.body, 0, "after: toggling chromeOpen must NOT re-render reading body");
      assert.equal(afterCounts.closedAi, 0, "after: toggling chromeOpen must NOT re-render AI panel");
      assert.equal(afterCounts.readout, 0, "after: toggling chromeOpen must NOT re-render standalone readout leaf");
      assert.equal(afterCounts.silentHeader, 2, "after: silent header updates on open and close");
      assert.equal(afterCounts.closedChrome, 2, "after: narrow chrome updates on open and close");

      await act(async () => { afterRoot.unmount(); });
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Static architecture invariants in Reader.tsx & useProgressReadout.ts
// ---------------------------------------------------------------------------

describe("A-09: Reader.tsx & useProgressReadout.ts wiring invariants", () => {
  it("routes relocate and chromeOpen through ReaderLiveStore instead of root useState in ReaderSession", () => {
    const readerSrc = readFileSync(path.join(REPO_ROOT, "src/pages/Reader.tsx"), "utf8");

    // Root ReaderSession must not hold relocate/chromeOpen in React useState.
    assert.doesNotMatch(readerSrc, /const \[chromeOpen,\s*setChromeOpen\]\s*=\s*useState/);
    assert.doesNotMatch(readerSrc, /const \[progress,\s*setProgress\]\s*=\s*useState/);
    assert.doesNotMatch(readerSrc, /const \[chapterProgress,\s*setChapterProgress\]\s*=\s*useState/);
    assert.doesNotMatch(readerSrc, /const \[pageInfo,\s*setPageInfo\]\s*=\s*useState/);
    assert.doesNotMatch(readerSrc, /const \[pacePosition,\s*setPacePosition\]\s*=\s*useState/);
    assert.doesNotMatch(readerSrc, /const \[liveLocation,\s*setLiveLocation\]\s*=\s*useState/);
    assert.doesNotMatch(readerSrc, /const \[currentChapterIndex,\s*setCurrentChapterIndex\]\s*=\s*useState/);
    assert.doesNotMatch(readerSrc, /const \[currentSectionIndex,\s*setCurrentSectionIndex\]\s*=\s*useState/);

    // External store + atomic relocate flush wiring.
    assert.match(readerSrc, /createReaderLiveStore\(/);
    assert.match(readerSrc, /createProgressReadoutStore\(/);
    assert.match(readerSrc, /liveStore\.setBeforeRelocateEmit\(/);
    assert.match(readerSrc, /liveStore\.flushRelocate\(\)/);
    assert.match(readerSrc, /liveStore\.commitRelocate\(/);
    assert.match(readerSrc, /setProgress:\s*liveStore\.stageProgress/);
    assert.match(readerSrc, /setPageInfo:\s*liveStore\.stagePageInfo/);
    assert.match(readerSrc, /setPacePosition:\s*liveStore\.stagePacePosition/);

    // Isolated leaf subscribers keep chromeOpen and per-page progress off <ReaderSession> and <main>.
    assert.match(readerSrc, /const NarrowSilentHeader = memo\(/);
    assert.match(readerSrc, /const NarrowSilentFooterContent = memo\(/);
    assert.match(readerSrc, /const NarrowRaisedChrome = memo\(/);
    assert.match(readerSrc, /const ReaderProgressReadoutControl = memo\(/);
    assert.match(readerSrc, /const ReaderLeftSideWithSpine = memo\(/);
    assert.match(readerSrc, /const TocPositionCard = memo\(/);
    assert.match(readerSrc, /const ReaderAiPanelSlot = memo\(/);
    assert.match(readerSrc, /const ReaderTracesPanelSlot = memo\(/);
    assert.match(readerSrc, /const FullscreenCurlMarginalsBridge = memo\(/);
    assert.match(readerSrc, /const ReaderMainReadAloudAndJumpOverlays = memo\(/);
  });

  it("exposes synchronous store-backed pace recording in useProgressReadout.ts", () => {
    const readoutSrc = readFileSync(path.join(REPO_ROOT, "src/pages/reader/useProgressReadout.ts"), "utf8");
    assert.match(readoutSrc, /export function createProgressReadoutStore\(/);
    assert.match(readoutSrc, /export function useLiveProgressReadout\(/);
    assert.match(readoutSrc, /recordPace:/);
  });
});
