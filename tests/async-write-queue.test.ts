import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

import { enqueueByKey } from "../src/utils/write-queue.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((res) => setImmediate(res));
  }
};

async function bundleWithMocks(entry: string, mocks: Record<string, string>) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    define: { "import.meta.env.DEV": "false" },
    plugins: [
      {
        name: "mocks",
        setup(builder) {
          const patterns = Object.keys(mocks);
          const filter = new RegExp(patterns.join("|"));
          builder.onResolve({ filter }, ({ path }) => ({ path, namespace: "mock" }));
          builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => {
            const key = patterns.find((pattern) => new RegExp(pattern).test(path))!;
            return { contents: mocks[key] };
          });
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}

const REACT_MOCK = `
  const useCallback = (fn) => fn;
  const useEffect = () => {};
  const useRef = (initial) => ({ current: initial });
  const useState = (initial) => [typeof initial === "function" ? initial() : initial, () => {}];
  const useSyncExternalStore = (_sub, snap) => snap();
  module.exports = { useCallback, useEffect, useRef, useState, useSyncExternalStore };
`;

const TAURI_CORE_MOCK = `
  module.exports = {
    invoke: (cmd, args) => globalThis.__mockInvoke(cmd, args),
  };
`;

const TAURI_EVENT_MOCK = `
  module.exports = {
    emit: async () => {},
    listen: async () => () => {},
  };
`;

test("enqueueByKey serializes same-key writes, recovers from rejection, and runs distinct keys concurrently", async () => {
  const first = deferred<void>();
  const second = deferred<void>();
  const started: string[] = [];
  let persisted = "";

  const p1 = enqueueByKey("row:1", async () => {
    started.push("first");
    await first.promise;
    persisted = "v1";
  });
  const p2 = enqueueByKey("row:1", async () => {
    started.push("second");
    await second.promise;
    persisted = "v2";
  });
  const pOther = enqueueByKey("row:2", async () => {
    started.push("other");
  });

  await flushMicrotasks();
  assert.deepEqual(started, ["first", "other"]);

  // Even if second would finish immediately once started, it cannot overtake first.
  second.resolve();
  await flushMicrotasks();
  assert.deepEqual(started, ["first", "other"]);

  first.resolve();
  await Promise.all([p1, p2, pOther]);
  assert.deepEqual(started, ["first", "other", "second"]);
  assert.equal(persisted, "v2");

  // A failed write must not stall the next write on the same key.
  const failing = enqueueByKey("row:1", () => Promise.reject(new Error("boom")));
  const afterFail = enqueueByKey("row:1", async () => {
    persisted = "v3";
  });
  await assert.rejects(() => failing, /boom/);
  await afterFail;
  assert.equal(persisted, "v3");
});

test("useProgressReadout.cycle queues rapid clicks so the later readout mode lands last", async () => {
  const code = await bundleWithMocks("src/pages/reader/useProgressReadout.ts", {
    "^react$": REACT_MOCK,
    "^react-i18next$": "module.exports = { useTranslation: () => ({ t: (k) => k }) };",
    "^@tauri-apps/api/core$": TAURI_CORE_MOCK,
  });

  const firstWrite = deferred<void>();
  const startedModes: string[] = [];
  let storedMode = "";

  const mod = { exports: {} as { createProgressReadoutStore: () => { cycle: (bookId: string, current: string) => void } } };
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    console,
    setTimeout,
    clearTimeout,
    __mockInvoke: async (cmd: string, args: { settings: Record<string, string> }) => {
      assert.equal(cmd, "set_book_settings_bulk");
      const mode = args.settings.progress_readout_mode;
      startedModes.push(mode);
      if (startedModes.length === 1) {
        await firstWrite.promise;
      }
      storedMode = mode;
      return null;
    },
  });

  const store = mod.exports.createProgressReadoutStore();
  // Two rapid clicks: bookProgress -> page, then page -> chapterTime.
  store.cycle("book-1", "bookProgress");
  store.cycle("book-1", "page");

  await flushMicrotasks();
  // Second write must still be queued behind the slow first write.
  assert.deepEqual(startedModes, ["page"]);

  firstWrite.resolve();
  await flushMicrotasks();
  assert.deepEqual(startedModes, ["page", "chapterTime"]);
  assert.equal(storedMode, "chapterTime");
});

test("saveSetting and saveBookSettingsBulk serialize rapid writes so the later value lands last", async () => {
  const code = await bundleWithMocks("src/hooks/useSettings.ts", {
    "^react$": REACT_MOCK,
    "^@tauri-apps/api/core$": TAURI_CORE_MOCK,
    "^@tauri-apps/api/event$": TAURI_EVENT_MOCK,
  });

  const firstGlobal = deferred<void>();
  const firstBook = deferred<void>();
  const globalOrder: string[] = [];
  const bookOrder: string[] = [];
  let storedTheme = "";
  let storedToc = "";

  const mod = {
    exports: {} as {
      saveSetting: (key: string, value: string) => Promise<void>;
      saveBookSettingsBulk: (bookId: string, settings: Record<string, string>) => Promise<void>;
    },
  };
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    console,
    __mockInvoke: async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "set_setting") {
        const value = String(args.value);
        globalOrder.push(value);
        if (globalOrder.length === 1) await firstGlobal.promise;
        storedTheme = value;
      } else if (cmd === "set_book_settings_bulk") {
        const value = String((args.settings as Record<string, string>).toc_expanded);
        bookOrder.push(value);
        if (bookOrder.length === 1) await firstBook.promise;
        storedToc = value;
      }
      return null;
    },
  });

  const g1 = mod.exports.saveSetting("theme", "light");
  const g2 = mod.exports.saveSetting("theme", "dark");
  const b1 = mod.exports.saveBookSettingsBulk("book-1", { toc_expanded: "1" });
  const b2 = mod.exports.saveBookSettingsBulk("book-1", { toc_expanded: "1,2" });

  await flushMicrotasks();
  assert.deepEqual(globalOrder, ["light"]);
  assert.deepEqual(bookOrder, ["1"]);

  firstGlobal.resolve();
  firstBook.resolve();
  await Promise.all([g1, g2, b1, b2]);

  assert.deepEqual(globalOrder, ["light", "dark"]);
  assert.equal(storedTheme, "dark");
  assert.deepEqual(bookOrder, ["1", "1,2"]);
  assert.equal(storedToc, "1,2");
});

test("useHighlights.updateColor queues rapid color changes so the later color lands last", async () => {
  const code = await bundleWithMocks("src/hooks/useBookmarks.ts", {
    "^react$": REACT_MOCK,
    "^@tauri-apps/api/core$": TAURI_CORE_MOCK,
    "mark-store-context$": "module.exports = { useReaderMarkData: () => ({ followed: false, store: null }) };",
    "haptics$": "module.exports = { triggerHaptic: () => {} };",
  });

  const firstWrite = deferred<void>();
  const startedColors: string[] = [];
  let storedColor = "";

  const mod = {
    exports: {} as {
      useHighlights: (bookId: string) => { updateColor: (id: string, color: string) => Promise<void> };
    },
  };
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    console,
    window: { dispatchEvent: () => {}, addEventListener: () => {}, removeEventListener: () => {} },
    CustomEvent: class CustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    __mockInvoke: async (cmd: string, args: { color: string }) => {
      assert.equal(cmd, "update_highlight_color");
      startedColors.push(args.color);
      if (startedColors.length === 1) await firstWrite.promise;
      storedColor = args.color;
      return null;
    },
  });

  const { updateColor } = mod.exports.useHighlights("book-1");
  const c1 = updateColor("h-1", "yellow");
  const c2 = updateColor("h-1", "blue");

  await flushMicrotasks();
  assert.deepEqual(startedColors, ["yellow"]);

  firstWrite.resolve();
  await Promise.all([c1, c2]);
  assert.deepEqual(startedColors, ["yellow", "blue"]);
  assert.equal(storedColor, "blue");
});

test("useAllDictionary.updateMastery queues rapid mastery toggles on the same word", async () => {
  const code = await bundleWithMocks("src/hooks/useDictionary.ts", {
    "^react$": REACT_MOCK,
    "^@tauri-apps/api/core$": TAURI_CORE_MOCK,
    "notifyReaders$": "module.exports = { notifyReaders: () => {} };",
    "vocab/collect$": "module.exports = { saveVocabWord: async () => ({}) };",
    "mark-store-context$": "module.exports = { useReaderMarkData: () => ({ followed: false, store: null }) };",
  });

  const firstWrite = deferred<void>();
  const startedMastery: string[] = [];
  let storedMastery = "";

  const mod = {
    exports: {} as {
      useAllDictionary: () => {
        updateMastery: (id: string, mastery: "learning" | "mastered", nextReviewAt: number | null) => Promise<void>;
      };
    },
  };
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    console,
    Date,
    __mockInvoke: async (cmd: string, args: { mastery: string }) => {
      assert.equal(cmd, "update_vocab_mastery");
      startedMastery.push(args.mastery);
      if (startedMastery.length === 1) await firstWrite.promise;
      storedMastery = args.mastery;
      return null;
    },
  });

  const { updateMastery } = mod.exports.useAllDictionary();
  const m1 = updateMastery("w-1", "learning", 123);
  const m2 = updateMastery("w-1", "mastered", null);

  await flushMicrotasks();
  assert.deepEqual(startedMastery, ["learning"]);

  firstWrite.resolve();
  await Promise.all([m1, m2]);
  assert.deepEqual(startedMastery, ["learning", "mastered"]);
  assert.equal(storedMastery, "mastered");
});
