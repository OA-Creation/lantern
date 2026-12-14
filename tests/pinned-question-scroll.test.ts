import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

interface FakeElement {
  isConnected: boolean;
  clientHeight: number;
  scrollTop: number;
  style: { height: string };
  top: number;
  bottom: number;
  rectReads: number;
  getBoundingClientRect: () => { top: number; bottom: number };
}

function makeElement(opts: { clientHeight?: number; top?: number; bottom?: number; isConnected?: boolean } = {}): FakeElement {
  const el: FakeElement = {
    isConnected: opts.isConnected ?? true,
    clientHeight: opts.clientHeight ?? 600,
    scrollTop: 0,
    style: { height: "" },
    top: opts.top ?? 0,
    bottom: opts.bottom ?? 200,
    rectReads: 0,
    getBoundingClientRect() {
      el.rectReads += 1;
      return { top: el.top, bottom: el.bottom };
    },
  };
  return el;
}

interface MockObserverRecord {
  callback: () => void;
  targets: FakeElement[];
  disconnected: boolean;
}

async function createPinnedScrollHarness(options: { withResizeObserver?: boolean } = {}) {
  const bundled = await build({
    entryPoints: [path.join(repoRoot, "src/hooks/usePinnedQuestionScroll.ts")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    plugins: [{
      name: "pinned-scroll-test",
      setup(builder) {
        builder.onResolve({ filter: /^react$/ }, ({ path: p }) => ({ path: p, namespace: "mock" }));
        builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
          contents: "export const { useCallback, useEffect, useLayoutEffect, useRef } = globalThis.host;",
        }));
      },
    }],
  });

  type EffectSlot = { deps?: unknown[]; cleanup?: () => void };
  const slots: unknown[] = [];
  let cursor = 0;
  let pendingLayout: (() => void)[] = [];
  let pendingPassive: (() => void)[] = [];
  const observers: MockObserverRecord[] = [];

  const registerEffect = (
    queue: (() => void)[],
    callback: () => void | (() => void),
    deps?: unknown[],
  ) => {
    const idx = cursor++;
    const prev = slots[idx] as EffectSlot | undefined;
    const changed = !prev || deps === undefined || !prev.deps || deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (!prev) slots[idx] = { deps };
    else prev.deps = deps;
    if (changed) {
      queue.push(() => {
        const slot = slots[idx] as EffectSlot;
        slot.cleanup?.();
        slot.cleanup = callback() ?? undefined;
      });
    }
  };

  const host = {
    useRef: (initial: unknown) => {
      const idx = cursor++;
      return slots[idx] ??= { current: initial };
    },
    useCallback: (fn: unknown, deps: unknown[]) => {
      const idx = cursor++;
      const prev = slots[idx] as { fn: unknown; deps: unknown[] } | undefined;
      if (!prev || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        slots[idx] = { fn, deps };
      }
      return (slots[idx] as { fn: unknown }).fn;
    },
    useLayoutEffect: (cb: () => void | (() => void), deps?: unknown[]) => registerEffect(pendingLayout, cb, deps),
    useEffect: (cb: () => void | (() => void), deps?: unknown[]) => registerEffect(pendingPassive, cb, deps),
  };

  class MockResizeObserver {
    record: MockObserverRecord;
    constructor(callback: () => void) {
      this.record = { callback, targets: [], disconnected: false };
      observers.push(this.record);
    }
    observe(target: FakeElement) {
      this.record.targets.push(target);
    }
    disconnect() {
      this.record.disconnected = true;
    }
  }

  type HookResult = {
    scrollerRef: { current: FakeElement | null };
    listRef: { current: FakeElement | null };
    questionAnchorRef: { current: FakeElement | null };
    tailSpacerRef: { current: FakeElement | null };
    lastQuestionIndex: number;
    pinLatestQuestion: () => void;
  };

  const mod = {
    exports: {} as {
      usePinnedQuestionScroll: (
        chatId: string | null | undefined,
        messages: readonly { role: string }[],
      ) => HookResult;
    },
  };

  runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    host,
    ResizeObserver: options.withResizeObserver === false ? undefined : MockResizeObserver,
  });

  let latest!: HookResult;

  const render = (
    chatId: string | null,
    messages: readonly { role: string }[],
    commitRefs?: (refs: HookResult) => void,
  ) => {
    cursor = 0;
    pendingLayout = [];
    pendingPassive = [];
    latest = mod.exports.usePinnedQuestionScroll(chatId, messages);
    // React attaches refs after render and before layout effects run.
    commitRefs?.(latest);
    for (const run of pendingLayout) run();
    for (const run of pendingPassive) run();
    return latest;
  };

  const unmount = () => {
    for (const slot of slots) {
      if (slot && typeof slot === "object" && "cleanup" in slot) {
        (slot as EffectSlot).cleanup?.();
      }
    }
  };

  const activeObserversFor = (target: FakeElement) =>
    observers.filter((o) => !o.disconnected && o.targets.includes(target));

  return { render, unmount, observers, activeObserversFor };
}

test("empty -> non-empty mounts list observer and avoids synchronous layout reads on streamed frames", async () => {
  const { render, unmount, activeObserversFor } = await createPinnedScrollHarness();
  const scroller = makeElement({ clientHeight: 600, top: 0 });
  const list = makeElement({ top: 0, bottom: 220 });
  const anchor = makeElement({ top: 100 });
  const spacer = makeElement();

  // Initial mount with empty chat: list is not rendered yet.
  render("c1", [], (refs) => {
    refs.scrollerRef.current = scroller;
    refs.listRef.current = null;
    refs.questionAnchorRef.current = null;
    refs.tailSpacerRef.current = null;
  });
  assert.equal(activeObserversFor(list).length, 0);

  // First message arrives: list mounts, observer attaches, pin runs once before paint.
  render("c1", [{ role: "user" }, { role: "assistant" }], (refs) => {
    refs.listRef.current = list;
    refs.questionAnchorRef.current = anchor;
    refs.tailSpacerRef.current = spacer;
  });
  assert.equal(activeObserversFor(list).length, 1);
  assert.equal(list.rectReads, 1);
  assert.equal(spacer.style.height, "464px"); // 600 - 16 - (220 - 100)

  // Streaming frame arrives: useLayoutEffect must NOT force synchronous layout reads.
  list.rectReads = 0;
  scroller.rectReads = 0;
  anchor.rectReads = 0;
  list.bottom = 320;
  render("c1", [{ role: "user" }, { role: "assistant" }]);
  assert.equal(list.rectReads, 0);
  assert.equal(scroller.rectReads, 0);
  assert.equal(anchor.rectReads, 0);

  // ResizeObserver fires after layout and updates the reservation height.
  activeObserversFor(list)[0].callback();
  assert.equal(list.rectReads, 1);
  assert.equal(spacer.style.height, "364px"); // 600 - 16 - (320 - 100)

  unmount();
  assert.equal(activeObserversFor(list).length, 0);
});

test("list replacement (non-empty -> empty -> non-empty) disconnects old observer and binds to new list", async () => {
  const { render, unmount, activeObserversFor } = await createPinnedScrollHarness();
  const scroller = makeElement({ clientHeight: 600, top: 0 });
  const list1 = makeElement({ top: 0, bottom: 200 });
  const anchor1 = makeElement({ top: 100 });
  const spacer1 = makeElement();

  render("c1", [{ role: "user" }, { role: "assistant" }], (refs) => {
    refs.scrollerRef.current = scroller;
    refs.listRef.current = list1;
    refs.questionAnchorRef.current = anchor1;
    refs.tailSpacerRef.current = spacer1;
  });
  assert.equal(activeObserversFor(list1).length, 1);

  // Chat empties (e.g. empty state rendered instead of list).
  render("c2", [], (refs) => {
    refs.listRef.current = null;
    refs.questionAnchorRef.current = null;
    refs.tailSpacerRef.current = null;
  });
  assert.equal(activeObserversFor(list1).length, 0, "stale list observer must disconnect when list unmounts");

  // New message mounts a fresh list element.
  const list2 = makeElement({ top: 0, bottom: 250 });
  const anchor2 = makeElement({ top: 50 });
  const spacer2 = makeElement();
  render("c2", [{ role: "user" }, { role: "assistant" }], (refs) => {
    refs.listRef.current = list2;
    refs.questionAnchorRef.current = anchor2;
    refs.tailSpacerRef.current = spacer2;
  });
  assert.equal(activeObserversFor(list1).length, 0);
  assert.equal(activeObserversFor(list2).length, 1, "new list element must be observed");
  assert.equal(spacer2.style.height, "384px"); // 600 - 16 - (250 - 50)

  // Streaming growth on the replacement list updates reservation via its observer.
  list2.rectReads = 0;
  list2.bottom = 400;
  render("c2", [{ role: "user" }, { role: "assistant" }]);
  assert.equal(list2.rectReads, 0);
  activeObserversFor(list2)[0].callback();
  assert.equal(spacer2.style.height, "234px"); // 600 - 16 - (400 - 50)

  unmount();
  assert.equal(activeObserversFor(list2).length, 0);
});

test("a detached list element (isConnected === false) drops its observer and falls back", async () => {
  const { render, unmount, activeObserversFor } = await createPinnedScrollHarness();
  const scroller = makeElement({ clientHeight: 600, top: 0 });
  const list = makeElement({ top: 0, bottom: 200 });
  const anchor = makeElement({ top: 100 });
  const spacer = makeElement();

  render("c1", [{ role: "user" }], (refs) => {
    refs.scrollerRef.current = scroller;
    refs.listRef.current = list;
    refs.questionAnchorRef.current = anchor;
    refs.tailSpacerRef.current = spacer;
  });
  assert.equal(activeObserversFor(list).length, 1);

  list.isConnected = false;
  render("c1", [{ role: "user" }]);
  assert.equal(activeObserversFor(list).length, 0);

  unmount();
});

test("falls back to measuring in useLayoutEffect when ResizeObserver is unavailable", async () => {
  const { render, unmount } = await createPinnedScrollHarness({ withResizeObserver: false });
  const scroller = makeElement({ clientHeight: 600, top: 0 });
  const list = makeElement({ top: 0, bottom: 200 });
  const anchor = makeElement({ top: 100 });
  const spacer = makeElement();

  render("c1", [{ role: "user" }, { role: "assistant" }], (refs) => {
    refs.scrollerRef.current = scroller;
    refs.listRef.current = list;
    refs.questionAnchorRef.current = anchor;
    refs.tailSpacerRef.current = spacer;
  });
  assert.equal(spacer.style.height, "484px");

  list.bottom = 350;
  render("c1", [{ role: "user" }, { role: "assistant" }]);
  assert.equal(spacer.style.height, "334px");

  unmount();
});
