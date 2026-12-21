import assert from "node:assert/strict";
import test from "node:test";
import { attachListenerUnlessCancelled } from "../src/services/aiStreamListener.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("a listener that resolves after switching from A to B is removed without invoking A", async () => {
  const pendingA = deferred<() => void>();
  const pendingB = deferred<() => void>();
  const events: string[] = [];
  const requests: string[] = [];
  let cancelledA = false;
  let cancelledB = false;
  let currentUnlisten: (() => void) | null = null;

  const runA = async () => {
    const ready = await attachListenerUnlessCancelled(
      pendingA.promise,
      () => cancelledA,
      (unlisten) => { currentUnlisten = unlisten; events.push("A attached"); },
    );
    if (ready) requests.push("A");
  };
  const runB = async () => {
    const ready = await attachListenerUnlessCancelled(
      pendingB.promise,
      () => cancelledB,
      (unlisten) => { currentUnlisten = unlisten; events.push("B attached"); },
    );
    if (ready) requests.push("B");
  };

  const a = runA();
  cancelledA = true;
  const b = runB();
  pendingB.resolve(() => { events.push("B unlistened"); });
  await b;
  const bUnlisten = currentUnlisten;
  pendingA.resolve(() => { events.push("A unlistened"); });
  await a;

  assert.deepEqual(events, ["B attached", "A unlistened"]);
  assert.deepEqual(requests, ["B"]);
  assert.equal(currentUnlisten, bUnlisten);
});
