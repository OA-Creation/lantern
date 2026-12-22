import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

import { peerPositionAhead } from "../src/pages/reader/peer-progress.ts";
import type { ReadingProgressWriter } from "../src/pages/reader/reading-progress-writer.ts";

// Continue where another device left off: the stored position a sync tick
// left behind is offered only when it is another device's and further on,
// and while the offer stands the reader's older page is never written.

const own = (cfis: string[]) => (cfi: string) => cfis.includes(cfi);

test("a further position from another device is offered", () => {
  assert.deepEqual(
    peerPositionAhead({ progress: 60, current_cfi: "c60" }, { progress: 20, cfi: "c20" }, own(["c20"])),
    { progress: 60, cfi: "c60" },
  );
});

test("this reader's own position, an earlier one, or none is not offered", () => {
  const here = { progress: 20, cfi: "c20" };
  assert.equal(peerPositionAhead({ progress: 60, current_cfi: "c60" }, here, own(["c60"])), null);
  assert.equal(peerPositionAhead({ progress: 20, current_cfi: "c20" }, here, own([])), null);
  assert.equal(peerPositionAhead({ progress: 10, current_cfi: "c10" }, here, own([])), null);
  assert.equal(peerPositionAhead({ progress: 20, current_cfi: "c20b" }, here, own([])), null);
  assert.equal(peerPositionAhead({ progress: 60, current_cfi: null }, here, own([])), null);
});

const bundle = await build({
  entryPoints: ["src/pages/reader/reading-progress-writer.ts"],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  plugins: [{
    name: "boundaries",
    setup(builder) {
      builder.onResolve({ filter: /useBooks$/ }, ({ path }) => ({ path, namespace: "mock" }));
      builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
        contents: "export const updateReadingProgress = (...args) => globalThis.host.write(...args);",
      }));
    },
  }],
});

function writerHost() {
  const writes: unknown[][] = [];
  const timers = new Map<number, () => void>();
  let timerId = 0;
  const host = { write: async (...args: unknown[]) => { writes.push(args); return false; } };
  const module = { exports: {} as { ReadingProgressWriter: typeof ReadingProgressWriter } };
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    host,
    window: {
      setTimeout(fn: () => void) { timers.set(++timerId, fn); return timerId; },
      clearTimeout(id: number) { timers.delete(id); },
    },
  });
  return { writer: new module.exports.ReadingProgressWriter(), writes };
}

test("a held book writes nothing behind the other device's position, even on exit", async () => {
  const { writer, writes } = writerHost();
  writer.holdBelow("b1", 60);
  writer.queue("b1", 21, "c21");
  assert.equal(await writer.flush(), true);
  assert.deepEqual(writes, []);
  // Leaving with the question open keeps the other device's position.
  writer.releaseHold("b1", false);
  assert.equal(writer.hasPending(), false);
  assert.equal(await writer.flush(), true);
  assert.deepEqual(writes, []);
});

test("reading past the other device's position lifts the hold and saves", async () => {
  const { writer, writes } = writerHost();
  const released: string[] = [];
  writer.onHoldReleased((bookId) => released.push(bookId));
  writer.holdBelow("b1", 60);
  writer.queue("b1", 21, "c21");
  writer.queue("b1", 61, "c61");
  assert.deepEqual(released, ["b1"]);
  assert.equal(writer.isHeld("b1"), false);
  await writer.flush();
  assert.deepEqual(writes, [["b1", 61, "c61"]]);
});

test("staying here saves this page, even one already saved before", async () => {
  const { writer, writes } = writerHost();
  writer.queue("b1", 20, "c20");
  await writer.flush();
  writer.holdBelow("b1", 60);
  writer.releaseHold("b1", true, { progress: 20, cfi: "c20" });
  await writer.flush();
  assert.deepEqual(writes, [["b1", 20, "c20"], ["b1", 20, "c20"]]);
});

test("other books are not held", async () => {
  const { writer, writes } = writerHost();
  writer.holdBelow("b1", 60);
  writer.queue("b2", 5, "x5");
  await writer.flush();
  assert.deepEqual(writes, [["b2", 5, "x5"]]);
});

test("knows the positions it queued or saved", async () => {
  const { writer } = writerHost();
  writer.queue("b1", 20, "c20");
  assert.equal(writer.knows("b1", "c20"), true);
  await writer.flush();
  assert.equal(writer.knows("b1", "c20"), true);
  assert.equal(writer.knows("b1", "c60"), false);
  assert.equal(writer.knows("b2", "c20"), false);
});
