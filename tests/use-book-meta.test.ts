import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { groupByBook } from "../src/components/book-page-list/group-by-book.ts";

const bundle = await build({
  entryPoints: ["src/components/book-page-list/useBookMeta.ts"], bundle: true, write: false,
  format: "cjs", platform: "node",
  plugins: [{ name: "boundaries", setup(builder) {
    builder.onResolve({ filter: /^react$|^@tauri-apps\/api\/core$/ }, ({ path }) => ({ path, namespace: "mock" }));
    builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
      contents: path === "react"
        ? "export const {useState,useEffect} = globalThis.host;"
        : "export const invoke = globalThis.host.invoke; export const convertFileSrc = (path) => path;",
    }));
  } }],
});

test("100 grouped book headings share one metadata call", async () => {
  const calls: { command: string; args: { ids: string[] } }[] = [];
  const timers: (() => void)[] = [];
  const effects: (() => void)[] = [];
  const slots: unknown[] = [];
  let cursor = 0;
  const host = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (value: unknown) => { slots[index] = value; }];
    },
    useEffect(effect: () => void) { effects.push(effect); },
    invoke(command: string, args: { ids: string[] }) {
      calls.push({ command, args });
      return Promise.resolve(args.ids.map((id) => ({ id, title: id, author: "", cover_thumb: null })));
    },
  };
  const module = { exports: {} as { useBookMeta: (id: string | null) => unknown } };
  runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, host,
    window: { setTimeout(callback: () => void) { timers.push(callback); return timers.length; } } });

  const ids = Array.from({ length: 100 }, (_, i) => `book-${i}`);
  const groups = groupByBook([...ids, ids[0], null], (id) => ({ id, title: id }));
  for (const group of groups) module.exports.useBookMeta(group.bookId);
  effects.splice(0).forEach((effect) => effect());
  assert.equal(calls.length, 0, "the batch waits until all heading effects have queued");
  timers.splice(0).forEach((callback) => callback());
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "get_books_metadata");
  assert.deepEqual(Array.from(calls[0].args.ids), ids);
  assert.equal(slots.filter(Boolean).length, ids.length);
});
