import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";

const readRepo = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

async function loadAiChatHook() {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL("../src/hooks/useAiChat.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    plugins: [{
      name: "chat-current-cfi-test-boundaries",
      setup(builder) {
        builder.onResolve(
          { filter: /^(react|@tauri-apps\/api\/(core|event))$|^\.\/useSettings$/ },
          ({ path }) => ({ path, namespace: "mock" }),
        );
        builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
          contents: path === "react"
            ? "export const { useState, useRef, useCallback, useEffect, useLayoutEffect } = globalThis.host;"
            : path === "./useSettings"
              ? 'export const useSettings = () => ({ settings: { ai_summaries_auto: "false" }, save: async () => {} });'
              : "export const { invoke, listen } = globalThis.host;",
        }));
      },
    }],
  });

  type Args = Record<string, unknown>;
  const slots: unknown[] = [];
  const pending: (() => void)[] = [];
  const effects: (() => void)[] = [];
  const calls: { command: string; args: Args }[] = [];
  let cursor = 0;
  let nextUuid = 0;

  const memo = (value: unknown, deps: unknown[]) => {
    const index = cursor++;
    const previous = slots[index] as { value: unknown; deps: unknown[]; cleanup?: () => void } | undefined;
    const changed = !previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]));
    if (changed) slots[index] = { ...previous, value, deps };
    return { index, changed, value: (slots[index] as { value: unknown }).value };
  };
  const effect = (callback: () => unknown, deps: unknown[]) => {
    const { index, changed } = memo(callback, deps);
    if (changed) {
      effects.push(() => {
        const slot = slots[index] as { cleanup?: () => void };
        slot.cleanup?.();
        slot.cleanup = callback() as (() => void) | undefined;
      });
    }
  };
  const host = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (value: unknown) => pending.push(() => {
        slots[index] = typeof value === "function"
          ? (value as (prev: unknown) => unknown)(slots[index])
          : value;
      })];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      return slots[index] ??= { current: initial };
    },
    useCallback: (callback: unknown, deps: unknown[]) => memo(callback, deps).value,
    useEffect: effect,
    useLayoutEffect: effect,
    async invoke(command: string, args: Args = {}) {
      calls.push({ command, args });
      if (command === "list_chats") return [];
      if (command === "list_chat_messages") return [];
      if (command === "get_book_ai_state") return null;
      if (command === "create_chat") return { id: "chat-1", title: "New chat" };
      if (command === "get_chat") return { id: "chat-1", title: "Already named" };
      if (command === "save_chat_message") {
        return {
          id: "msg-1",
          chat_id: String(args.chatId ?? "chat-1"),
          role: String(args.role ?? "user"),
          content: String(args.content ?? ""),
          context: (args.context as string | null) ?? null,
          metadata: (args.metadata as string | null) ?? null,
          created_at: Date.now(),
          updated_at: Date.now(),
        };
      }
      if (command === "ai_chat") return { route: "generic_retrieval" };
      return null;
    },
    async listen() {
      return () => {};
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    host,
    crypto: { randomUUID: () => `req-${++nextUuid}` },
    console: { error() {} },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    window: { addEventListener() {}, removeEventListener() {} },
  });

  const useAiChat = mod.exports.useAiChat as (
    bookId?: string,
    bookContext?: { currentCfi?: string },
  ) => {
    initialize: () => Promise<void>;
    send: (...args: unknown[]) => Promise<boolean>;
  };

  const render = (currentCfi?: string) => {
    pending.splice(0).forEach((fn) => fn());
    cursor = 0;
    const value = useAiChat("book-1", currentCfi ? { currentCfi } : {});
    effects.splice(0).forEach((fn) => fn());
    return value;
  };

  return {
    render,
    requests: () => calls.filter((call) => call.command === "ai_chat"),
  };
}

test("useAiChat forwards bookContext.currentCfi to ai_chat and sends null when absent", async () => {
  const hook = await loadAiChatHook();
  let api = hook.render("epubcfi(/6/10!/4/2:0)");
  await api.initialize();
  api = hook.render("epubcfi(/6/10!/4/2:0)");

  await api.send("谁是主角？");
  assert.equal(hook.requests().length, 1);
  assert.equal(hook.requests()[0].args.currentCfi, "epubcfi(/6/10!/4/2:0)");

  const hookWithoutCfi = await loadAiChatHook();
  let apiWithoutCfi = hookWithoutCfi.render(undefined);
  await apiWithoutCfi.initialize();
  apiWithoutCfi = hookWithoutCfi.render(undefined);

  await apiWithoutCfi.send("谁是主角？");
  assert.equal(hookWithoutCfi.requests().length, 1);
  assert.equal(hookWithoutCfi.requests()[0].args.currentCfi, null);
});

test("Reader passes live currentCfi to AiPanel and AiPanel forwards it to useAiChat", async () => {
  const [readerSource, aiPanelSource] = await Promise.all([
    readRepo("src/pages/Reader.tsx"),
    readRepo("src/components/AiPanel.tsx"),
  ]);

  const aiPanelJsxMatch = readerSource.match(/<AiPanel[\s\S]*?\/>/);
  assert.ok(aiPanelJsxMatch, "Reader.tsx must render <AiPanel />");
  assert.match(
    aiPanelJsxMatch[0],
    /currentCfi=\{liveLocation\s*\?\?\s*book\.current_cfi\s*\?\?\s*undefined\}/,
    "Reader.tsx must pass the live reader CFI (falling back to book.current_cfi) to AiPanel",
  );

  const useAiChatCallMatch = aiPanelSource.match(/useAiChat\(bookId,\s*\{[\s\S]*?\}\)/);
  assert.ok(useAiChatCallMatch, "AiPanel.tsx must call useAiChat(bookId, { ... })");
  assert.match(
    useAiChatCallMatch[0],
    /\bcurrentCfi\b/,
    "AiPanel.tsx must forward currentCfi to useAiChat",
  );
});
