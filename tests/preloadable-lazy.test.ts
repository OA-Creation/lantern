import assert from "node:assert/strict";
import test from "node:test";
import { createElement, lazy, Suspense, type ComponentType } from "react";
import { renderToReadableStream, renderToString } from "react-dom/server";
import { preloadableLazy } from "../src/utils/preloadable-lazy.ts";

function Screen({ destination }: { destination: string }) {
  return createElement("main", null, destination);
}

function visit(Component: ComponentType<{ destination: string }>, destination: string) {
  return createElement(Suspense, { fallback: "pending" }, createElement(Component, { destination }));
}

async function settled(Component: ComponentType<{ destination: string }>) {
  const stream = await renderToReadableStream(visit(Component, "notes"));
  await stream.allReady;
  return new Response(stream).text();
}

test("a warmed first visit renders the same screen as a repeat lazy visit without suspending", async () => {
  let loads = 0;
  const load = async () => {
    loads++;
    return { default: Screen };
  };
  const original = lazy(load);
  const warmed = preloadableLazy(load);
  assert.equal(loads, 0);
  await settled(original);

  await Promise.all([warmed.preload(), warmed.preload()]);
  for (const destination of ["settings", "notes", "vocabulary"]) {
    const expected = renderToString(visit(original, destination));
    assert.match(expected, new RegExp(`<main>${destination}</main>`));
    assert.equal(renderToString(visit(warmed, destination)), expected);
  }
  assert.equal(loads, 2);
});

test("a failed idle load leaves the normal first visit free to retry", async () => {
  let attempts = 0;
  const retry = preloadableLazy(async () => {
    if (++attempts === 1) throw new Error("offline");
    return { default: Screen };
  });
  await assert.rejects(retry.preload(), /offline/);
  assert.equal(await settled(retry), await settled(lazy(async () => ({ default: Screen }))));
  assert.equal(attempts, 2);
});
