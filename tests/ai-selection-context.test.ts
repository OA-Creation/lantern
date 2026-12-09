import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";

const readRepo = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

// Stub DOM constants so reader-interaction.ts can be imported under Node.
(globalThis as { Node?: unknown }).Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };

const readerInteraction = await import("../src/components/reader-interaction.ts") as Record<string, unknown>;

async function loadAiChatHook() {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL("../src/hooks/useAiChat.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    plugins: [{
      name: "chat-test-boundaries",
      setup(builder) {
        builder.onResolve({ filter: /^(react|@tauri-apps\/api\/(core|event))$|^\.\/useSettings$/ }, ({ path }) => ({ path, namespace: "mock" }));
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
  let savedMessages: Array<{ id: string; chat_id: string; role: string; content: string; context: string | null; metadata: string | null; created_at: number; updated_at: number }> = [];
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
      if (command === "list_chat_messages") return savedMessages;
      if (command === "get_book_ai_state") return null;
      if (command === "create_chat") return { id: "chat-1", title: "New chat" };
      if (command === "get_chat") return { id: "chat-1", title: "Already named" };
      if (command === "save_chat_message") {
        const record = {
          id: `msg-${savedMessages.length + 1}`,
          chat_id: String(args.chatId ?? "chat-1"),
          role: String(args.role ?? "user"),
          content: String(args.content ?? ""),
          context: (args.context as string | null) ?? null,
          metadata: (args.metadata as string | null) ?? null,
          created_at: Date.now(),
          updated_at: Date.now(),
        };
        savedMessages.push(record);
        return record;
      }
      if (command === "ai_chat") return { route: "selected_context" };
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
  const useAiChat = mod.exports.useAiChat as (bookId?: string) => {
    initialize: () => Promise<void>;
    loadChat: (id: string) => Promise<void>;
    send: (...args: unknown[]) => Promise<boolean>;
  };
  const render = () => {
    pending.splice(0).forEach((fn) => fn());
    cursor = 0;
    const value = useAiChat("book-1");
    effects.splice(0).forEach((fn) => fn());
    return value;
  };
  return {
    render,
    calls,
    setSavedMessages(next: typeof savedMessages) {
      savedMessages = next;
    },
    requests: () => calls.filter((call) => call.command === "ai_chat"),
  };
}

const TEST_PARAGRAPH =
  "The harbor grew quiet at dusk. "
  + "She admired the lantern's resilience against the bitter wind. "
  + "By midnight the storm finally broke.";

test("extractSentenceContext isolates the containing sentence and neighbors for a selected word", () => {
  const extractSentenceContext = readerInteraction.extractSentenceContext as
    | ((selected: string, surrounding: string | undefined, locale?: string) => {
        sentence?: string;
        previousSentence?: string;
        nextSentence?: string;
      } | undefined)
    | undefined;
  assert.equal(typeof extractSentenceContext, "function", "extractSentenceContext must be exported");

  const result = extractSentenceContext!("resilience", TEST_PARAGRAPH, "en");
  assert.deepEqual(result, {
    sentence: "She admired the lantern's resilience against the bitter wind.",
    previousSentence: "The harbor grew quiet at dusk.",
    nextSentence: "By midnight the storm finally broke.",
  });
});

test("extractSentenceContext handles Chinese prose and avoids duplicating a full-sentence selection", () => {
  const extractSentenceContext = readerInteraction.extractSentenceContext as (
    selected: string,
    surrounding: string | undefined,
    locale?: string,
  ) => { sentence?: string; previousSentence?: string; nextSentence?: string } | undefined;

  const paragraph = "暮色渐渐沉了下来。她独自站在渡口，神色里透着一丝彷徨。远处的灯火忽明忽暗。";
  assert.deepEqual(extractSentenceContext("彷徨", paragraph, "zh"), {
    sentence: "她独自站在渡口，神色里透着一丝彷徨。",
    previousSentence: "暮色渐渐沉了下来。",
    nextSentence: "远处的灯火忽明忽暗。",
  });

  // Selecting the whole sentence must not repeat it as `sentence`, while still keeping neighbors.
  const fullSentence = extractSentenceContext("她独自站在渡口，神色里透着一丝彷徨。", paragraph, "zh");
  assert.equal(fullSentence?.sentence, undefined);
  assert.equal(fullSentence?.previousSentence, "暮色渐渐沉了下来。");
  assert.equal(fullSentence?.nextSentence, "远处的灯火忽明忽暗。");
});

test("useAiChat formats selected word with its containing sentence and preserves it across reloads", async () => {
  const h = await loadAiChatHook();
  const chat = h.render();
  await chat.initialize();

  await chat.send("这句话什么意思？", "resilience", "epubcfi(/6/4!/4/2)", undefined, {
    contexts: [{
      text: "resilience",
      cfi: "epubcfi(/6/4!/4/2)",
      sentence: "She admired the lantern's resilience against the bitter wind.",
      previousSentence: "The harbor grew quiet at dusk.",
      nextSentence: "By midnight the storm finally broke.",
    }],
  });

  const firstReq = h.requests()[0]?.args as { messages: Array<{ role: string; content: string }> };
  assert.ok(firstReq, "ai_chat must be called");
  const sent = firstReq.messages[0].content;
  assert.match(sent, /\[Selected passage\]/);
  assert.match(sent, /Selected text: resilience/);
  assert.match(sent, /Sentence containing selection: She admired the lantern's resilience against the bitter wind\./);
  assert.match(sent, /Previous sentence: The harbor grew quiet at dusk\./);
  assert.match(sent, /Next sentence: By midnight the storm finally broke\./);

  // Reload the persisted chat and send a follow-up: the first turn must still
  // include the labeled sentence so backend [Carried passage] carries it.
  const savedCall = h.calls.find((call) => call.command === "save_chat_message");
  assert.ok(savedCall, "user message must be persisted");
  await chat.loadChat("chat-1");
  const reloaded = h.render();
  await reloaded.send("那这里为什么用这个词？");

  const followUpReq = h.requests()[1]?.args as { messages: Array<{ role: string; content: string }> };
  assert.ok(followUpReq, "follow-up ai_chat must be called");
  assert.match(
    followUpReq.messages[0].content,
    /Sentence containing selection: She admired the lantern's resilience against the bitter wind\./,
  );
});

test("every selection-to-AI entry point forwards sentence context instead of bare selected text", async () => {
  const [reader, learningCard, explainPopover, translationPopover, aiPanel] = await Promise.all([
    readRepo("src/pages/Reader.tsx"),
    readRepo("src/components/learning-card/LearningCardController.tsx"),
    readRepo("src/components/ExplainPopover.tsx"),
    readRepo("src/components/TranslationPopover.tsx"),
    readRepo("src/components/AiPanel.tsx"),
  ]);

  // 1. ReaderContextMenu onQuote ("讨论这句")
  assert.match(reader, /onQuote=\{\(\) => \{\s*setAiContext\(\{[\s\S]*?selectionSentenceContextOf\(contextMenu\)/);
  // 2. Keyboard/mouse binding ask_ai
  assert.match(reader, /actionId === "ask_ai"[\s\S]*?setAiContext\(\{[\s\S]*?selectionSentenceContextOf\(interaction\)/);
  // 3. Auto-picked live selection in getSelectionQuote
  assert.match(reader, /const getSelectionQuote = useCallback[\s\S]*?sentenceContextForRange\(/);
  // 4. Learning card "讨论"
  assert.match(learningCard, /action === "ask_ai"[\s\S]*?selectionSentenceContextOf\(interaction\)/);
  // 5. ExplainPopover follow-up
  assert.match(explainPopover, /onAskFollowUp[\s\S]*?sentenceContext/);
  // 6. TranslationPopover follow-up
  assert.match(translationPopover, /onAskFollowUp[\s\S]*?sentenceContext/);
  // 7. AiPanel passes sentence context through to useAiChat.send
  assert.match(aiPanel, /sentence\?: string/);
});
