import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

import {
  PROBE_COALESCE_WINDOW_MS,
  pushEntryCoalesced,
  shouldCoalesceJump,
  type JumpHistoryEntry,
  type useJumpHistory,
} from "../src/pages/reader/useJumpHistory.ts";
import type { ReadingProgressWriter } from "../src/pages/reader/reading-progress-writer.ts";

const bundles = await Promise.all([
  "src/pages/reader/useJumpHistory.ts",
  "src/pages/reader/reading-progress-writer.ts",
].map((entry) => build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  plugins: [{
    name: "boundaries",
    setup(builder) {
      builder.onResolve({ filter: /^react$|useBooks$/ }, ({ path }) => ({ path, namespace: "mock" }));
      builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
        contents: path === "react"
          ? "export const {useState,useRef,useCallback,useEffect} = globalThis.host;"
          : "export const updateReadingProgress = (...args) => globalThis.host.write(...args);",
      }));
    },
  }],
})));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function jumpHistoryHost(initialNow = 10_000) {
  let now = initialNow;
  const slots: any[] = [];
  const pending: (() => void)[] = [];
  const effects: (() => void)[] = [];
  let cursor = 0;

  function memo(value: any, deps: any[]) {
    const index = cursor++;
    const old = slots[index];
    const changed = !old || deps.some((dep, i) => !Object.is(dep, old.deps[i]));
    if (changed) slots[index] = { ...old, value, deps };
    return { index, changed, value: slots[index].value };
  }

  const host = {
    useState(initial: any) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value: any) => pending.push(() => {
        slots[index] = typeof value === "function" ? value(slots[index]) : value;
      })];
    },
    useRef(initial: any) {
      const index = cursor++;
      return slots[index] ??= { current: initial };
    },
    useCallback: (fn: any, deps: any[]) => memo(fn, deps).value,
    useEffect(fn: () => any, deps: any[]) {
      const { index, changed } = memo(fn, deps);
      if (changed) effects.push(() => { slots[index].cleanup?.(); slots[index].cleanup = fn(); });
    },
  };

  class FakeDate extends Date {
    static override now() { return now; }
  }

  const module = { exports: {} as { useJumpHistory: typeof useJumpHistory } };
  runInNewContext(bundles[0].outputFiles[0].text, {
    module,
    exports: module.exports,
    host,
    Date: FakeDate,
  });

  const render = (bookId: string | undefined = "book-1") => {
    pending.splice(0).forEach((update) => update());
    cursor = 0;
    const value = module.exports.useJumpHistory(bookId);
    effects.splice(0).forEach((effect) => effect());
    pending.splice(0).forEach((update) => update());
    return value;
  };

  return {
    render,
    advanceTime(ms: number) { now += ms; },
  };
}

function writerHost() {
  const writes: any[][] = [];
  const timers = new Map<number, () => void>();
  let timerId = 0;
  const host = { write: async (...args: any[]) => { writes.push(args); return false; } };
  const module = { exports: {} as { ReadingProgressWriter: typeof ReadingProgressWriter } };
  runInNewContext(bundles[1].outputFiles[0].text, {
    module,
    exports: module.exports,
    host,
    window: {
      setTimeout(fn: () => void) { timers.set(++timerId, fn); return timerId; },
      clearTimeout(id: number) { timers.delete(id); },
    },
  });
  return {
    writer: new module.exports.ReadingProgressWriter(),
    createWriter: (autoSave = false) => new module.exports.ReadingProgressWriter(undefined, autoSave),
    host,
    writes,
    timers,
    tick() {
      const entries = [...timers];
      timers.clear();
      entries.forEach(([, callback]) => callback());
    },
  };
}

const entry = (n: number): JumpHistoryEntry => ({ location: `cfi-${n}`, label: `Chapter ${n}` });

// ---------------------------------------------------------------------------
// S8-1: useJumpHistory coalescing for continuous scrubbing / probing jumps
// ---------------------------------------------------------------------------

test("S8-1: shouldCoalesceJump collapses exploratory hops when turnsSincePush is 0", () => {
  const stack = [entry(1)];
  assert.equal(
    shouldCoalesceJump(stack, entry(5), { exploratoryActive: true, turnsSincePush: 0 }),
    true,
  );
  const { stack: next, coalesced } = pushEntryCoalesced(stack, entry(5), {
    exploratoryActive: true,
    turnsSincePush: 0,
    msSinceLastPush: 30_000,
  });
  assert.equal(coalesced, true);
  assert.deepEqual(next, [entry(1)]);
});

test("S8-1: shouldCoalesceJump collapses a single-relocate rapid probe within window, but pushes after reading", () => {
  const stack = [entry(1)];
  assert.equal(
    shouldCoalesceJump(stack, entry(5), {
      exploratoryActive: true,
      turnsSincePush: 1,
      msSinceLastPush: PROBE_COALESCE_WINDOW_MS - 1,
    }),
    true,
  );
  assert.equal(
    shouldCoalesceJump(stack, entry(5), {
      exploratoryActive: true,
      turnsSincePush: 1,
      msSinceLastPush: PROBE_COALESCE_WINDOW_MS,
    }),
    false,
  );
  assert.equal(
    shouldCoalesceJump(stack, entry(5), {
      exploratoryActive: true,
      turnsSincePush: 2,
      msSinceLastPush: 100,
    }),
    false,
  );
});

test("S8-1: duplicate top location is never pushed twice even after a return pop", () => {
  const stack = [entry(1)];
  assert.equal(
    shouldCoalesceJump(stack, entry(1), { exploratoryActive: false, turnsSincePush: 5 }),
    true,
  );
});

test("S8-1: useJumpHistory keeps original reading origin across consecutive scrubber drags and search hops", () => {
  const h = jumpHistoryHost();
  let hook = h.render("book-1");

  // Reader is at Chapter 1, scrubs to Chapter 4.
  hook.pushJump("cfi-ch1", "Chapter 1");
  hook = h.render("book-1");
  assert.equal(hook.visible, true);
  assert.equal(hook.label, "Chapter 1");
  hook.notifyLocationChanged(); // suppressed relocate for landing on Chapter 4

  // Linger 20s without turning pages, then scrub again to Chapter 7 and Chapter 10.
  h.advanceTime(20_000);
  hook.pushJump("cfi-ch4", "Chapter 4");
  hook = h.render("book-1");
  assert.equal(hook.label, "Chapter 1", "original reading label must be preserved");
  hook.notifyLocationChanged(); // suppressed relocate for Chapter 7

  h.advanceTime(200);
  hook.pushJump("cfi-ch7", "Chapter 7");
  hook = h.render("book-1");
  assert.equal(hook.label, "Chapter 1");

  // One click on Return lands straight back at Chapter 1, and empties the stack.
  const returned = hook.popJump();
  hook = h.render("book-1");
  assert.deepEqual(returned && { ...returned }, { location: "cfi-ch1", label: "Chapter 1" });
  assert.equal(hook.visible, false);
  assert.equal(hook.label, null);
  assert.equal(hook.popJump(), undefined);
});

test("S8-1: useJumpHistory preserves multi-level stack after genuine reading and after popJump", () => {
  const h = jumpHistoryHost();
  let hook = h.render("book-1");

  // Jump from Chapter 1 -> Chapter 5.
  hook.pushJump("cfi-ch1", "Chapter 1");
  hook = h.render("book-1");
  hook.notifyLocationChanged(); // landing relocate (suppressed)

  // Read Chapter 5 for 10s and turn a real page.
  h.advanceTime(10_000);
  hook.notifyLocationChanged(); // 1st real page turn at Chapter 5

  // Now jump from Chapter 5 page 2 -> Appendix.
  hook.pushJump("cfi-ch5-p2", "Chapter 5");
  hook = h.render("book-1");
  assert.equal(hook.visible, true);
  assert.equal(hook.label, "Chapter 5");

  // First Return goes back to Chapter 5 page 2.
  const firstReturn = hook.popJump();
  assert.deepEqual(firstReturn && { ...firstReturn }, { location: "cfi-ch5-p2", label: "Chapter 5" });
  hook = h.render("book-1");
  assert.equal(hook.visible, true);
  assert.equal(hook.label, "Chapter 1");

  // After returning to Chapter 5 page 2, immediately jumping to Chapter 8 must
  // push Chapter 5 page 2 (not coalesce into Chapter 1), because exploratory
  // state was cleared by popJump.
  hook.pushJump("cfi-ch5-p2", "Chapter 5");
  hook = h.render("book-1");
  assert.equal(hook.label, "Chapter 5");
  const secondReturn = hook.popJump();
  const thirdReturn = hook.popJump();
  assert.deepEqual(secondReturn && { ...secondReturn }, { location: "cfi-ch5-p2", label: "Chapter 5" });
  assert.deepEqual(thirdReturn && { ...thirdReturn }, { location: "cfi-ch1", label: "Chapter 1" });
});

// ---------------------------------------------------------------------------
// S8-2: ReadingProgressWriter idempotency & stale wake/resize write guard
// ---------------------------------------------------------------------------

test("S8-2: identical relocate after persist (wake from sleep or resize) emits zero writes", async () => {
  const h = writerHost();
  h.writer.queue("A", 25, "epubcfi(/6/10!/4/2)");
  h.tick();
  await settle();
  assert.deepEqual(h.writes, [["A", 25, "epubcfi(/6/10!/4/2)"]]);

  // Simulate sleep -> wake -> window resize firing the exact same position repeatedly.
  h.writer.queue("A", 25, "epubcfi(/6/10!/4/2)");
  h.writer.queue("A", 25, "epubcfi(/6/10!/4/2)");
  assert.equal(h.writer.hasPending(), false);
  assert.equal(h.timers.size, 0);
  h.tick();
  await h.writer.flush();
  assert.equal(h.writes.length, 1, "must not re-emit update_reading_progress for unchanged position");
});

test("S8-2: setBaseline suppresses redundant initial relocate on book open without blocking real movement", async () => {
  const h = writerHost();
  h.writer.setBaseline("A", 42, "cfi-42");

  // Initial relocate lands on the exact opened position -> no DB write.
  h.writer.queue("A", 42, "cfi-42");
  assert.equal(h.writer.hasPending(), false);
  assert.equal(h.timers.size, 0);
  await h.writer.flush();
  assert.equal(h.writes.length, 0);

  // Turning a real page writes normally.
  h.writer.queue("A", 43, "cfi-43");
  h.tick();
  await settle();
  assert.deepEqual(h.writes, [["A", 43, "cfi-43"]]);

  // Turning genuinely back to the previous page IS written because lastSaved is now cfi-43.
  h.writer.queue("A", 42, "cfi-42");
  h.tick();
  await settle();
  assert.deepEqual(h.writes, [
    ["A", 43, "cfi-43"],
    ["A", 42, "cfi-42"],
  ]);
});

test("S8-2: moving away and returning to persisted position before debounce cancels pending write", async () => {
  const h = writerHost();
  h.writer.setBaseline("A", 25, "cfi-25");

  // Brief jitter to cfi-26 then immediately back to cfi-25 before the 750ms timer fires.
  h.writer.queue("A", 26, "cfi-26");
  assert.equal(h.writer.hasPending(), true);
  assert.equal(h.timers.size, 1);

  h.writer.queue("A", 25, "cfi-25");
  assert.equal(h.writer.hasPending(), false);
  assert.equal(h.timers.size, 0);
  h.tick();
  await h.writer.flush();
  assert.equal(h.writes.length, 0);
});

test("S8-2: duplicate relocate matching an in-flight write does not queue a redundant follow-up write", async () => {
  const h = writerHost();
  const gate = deferred<boolean>();
  h.host.write = async (...args: any[]) => {
    h.writes.push(args);
    return gate.promise;
  };
  const writer = h.createWriter(false);
  writer.queue("A", 50, "cfi-50");
  const flushing = writer.flush();

  // Resize fires the exact same position while the first write is still in flight.
  writer.queue("A", 50, "cfi-50");
  gate.resolve(false);
  assert.equal(await flushing, true);
  assert.equal(writer.hasPending(), false);
  assert.deepEqual(h.writes, [["A", 50, "cfi-50"]]);
});

test("S8-2: failed write never poisons idempotency cache and remains retryable", async () => {
  const h = writerHost();
  let fail = true;
  h.host.write = async (...args: any[]) => {
    h.writes.push(args);
    if (fail) throw new Error("transient disk error");
    return false;
  };
  const writer = h.createWriter(false);
  writer.queue("A", 60, "cfi-60");
  assert.equal(await writer.flush(), false);

  // Re-queuing the same position after failure must still retry.
  writer.queue("A", 60, "cfi-60");
  fail = false;
  assert.equal(await writer.flush(), true);
  assert.deepEqual(h.writes, [
    ["A", 60, "cfi-60"],
    ["A", 60, "cfi-60"],
  ]);

  // Now that it succeeded, another identical queue is deduplicated.
  writer.queue("A", 60, "cfi-60");
  assert.equal(writer.hasPending(), false);
  assert.equal(await writer.flush(), true);
  assert.equal(h.writes.length, 2);
});

test("S8-2: per-book baselines are isolated and newer session writes invalidate older session cache", async () => {
  const h = writerHost();
  const session1 = h.createWriter(false);
  const session2 = h.createWriter(false);

  session1.queue("A", 20, "cfi-20");
  await session1.flush();
  session1.queue("B", 20, "cfi-20");
  await session1.flush();
  assert.deepEqual(h.writes, [
    ["A", 20, "cfi-20"],
    ["B", 20, "cfi-20"],
  ]);

  // Session 2 advances book A to 80.
  session2.queue("A", 80, "cfi-80");
  await session2.flush();

  // If session 1 later writes (20, "cfi-20") again, its stale sequence no longer
  // matches newestPosition("A"), so it is NOT falsely swallowed by old cache.
  session1.queue("A", 20, "cfi-20");
  await session1.flush();
  assert.deepEqual(h.writes, [
    ["A", 20, "cfi-20"],
    ["B", 20, "cfi-20"],
    ["A", 80, "cfi-80"],
    ["A", 20, "cfi-20"],
  ]);
});
