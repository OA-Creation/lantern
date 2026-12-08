import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import {
  appendComposerQuote,
  deriveBookIdentity,
  extractLastSectionContext,
  isOverviewReady,
  quoteTextReaderTarget,
  sourceReaderTarget,
} from "../src/components/chat-detail-helpers.ts";

// Normalize objects created inside `node:vm`'s realm before strict deepEqual.
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type VNode = { type: unknown; props?: Record<string, unknown> };

interface HookSlot {
  value?: unknown;
  deps?: unknown[];
  cleanup?: unknown;
}

interface RefSlot {
  current: unknown;
}

interface HarnessOptions {
  chat?: {
    id: string;
    book_id: string;
    title: string;
    model: string | null;
    pinned: boolean;
    metadata: string | null;
    created_at: number;
    updated_at: number;
    book_title: string | null;
    message_count: number | null;
    last_message: string | null;
  };
  bookMeta?: { title: string; author: string; cover: string | null } | null;
  messages?: Array<Record<string, unknown>>;
  bookAiState?: { indexStatus: string; hasSummaries: boolean; summariesStale: boolean } | null;
  getBookImpl?: (id: string) => Promise<unknown>;
}

const chatDetailEntry = fileURLToPath(
  new URL("../src/components/ChatDetailView.tsx", import.meta.url),
);

async function buildChatDetailBundle() {
  const result = await build({
    entryPoints: [chatDetailEntry],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    plugins: [{
      name: "chat-detail-test-boundaries",
      setup(builder) {
        builder.onResolve({
          filter: /^(react|react\/jsx-runtime|react-i18next|react-router|@tauri-apps\/api\/(core|event|webviewWindow|window))$|^\.\.\/hooks\/(useAiChat|useBooks|usePinnedQuestionScroll|useCoarsePointer)$|^\.\/(MessageBubble|icons\.ts|ui\/(Button|Dialog|Spinner)|composer\/(ChatComposer|useJumpToLatest)|book-page-list\/useBookMeta|chat-input-keys|command-palette\/palette-model)$|^\.\.\/(services\/platform|utils\/top-inset|utils\/openReaderWindow)$/,
        }, ({ path }) => ({ path, namespace: "mock" }));

        builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => {
          if (path === "react") {
            return {
              contents: `
                export const {
                  useState, useEffect, useRef, useCallback, useMemo, useLayoutEffect,
                } = globalThis.reactHost;
                export default globalThis.reactHost;
              `,
            };
          }
          if (path === "react/jsx-runtime") {
            return {
              contents: `
                export const Fragment = Symbol.for("test.fragment");
                export const jsx = (type, props) => ({ type, props });
                export const jsxs = (type, props) => ({ type, props });
              `,
            };
          }
          if (path === "react-i18next") {
            return { contents: "export const useTranslation = () => ({ t: (key) => key });" };
          }
          if (path === "react-router") {
            return { contents: "export const useNavigate = () => globalThis.testEnv.navigate;" };
          }
          if (path === "@tauri-apps/api/webviewWindow") {
            return {
              contents: `
                export const getCurrentWebviewWindow = () => ({ label: "main" });
                export const getAllWebviewWindows = async () => [];
                export class WebviewWindow {}
              `,
            };
          }
          if (path === "@tauri-apps/api/window" || path === "@tauri-apps/api/event" || path === "@tauri-apps/api/core") {
            return { contents: "export const invoke = async () => null; export const listen = async () => () => {}; export const emitTo = async () => {};" };
          }
          if (path === "../hooks/useAiChat") {
            return { contents: "export const useAiChat = (bookId, bookContext) => globalThis.testEnv.useAiChat(bookId, bookContext);" };
          }
          if (path === "../hooks/useBooks") {
            return { contents: "export const getBook = (id) => globalThis.testEnv.getBook(id);" };
          }
          if (path === "../hooks/usePinnedQuestionScroll") {
            return {
              contents: `
                export const usePinnedQuestionScroll = () => ({
                  scrollerRef: { current: null },
                  listRef: { current: null },
                  questionAnchorRef: { current: null },
                  tailSpacerRef: { current: null },
                  lastQuestionIndex: -1,
                  pinLatestQuestion: () => {},
                });
              `,
            };
          }
          if (path === "../hooks/useCoarsePointer") {
            return { contents: "export const useCoarsePointer = () => false;" };
          }
          if (path === "./composer/useJumpToLatest") {
            return { contents: "export const useJumpToLatest = () => ({ far: false, jump: () => {} });" };
          }
          if (path === "./book-page-list/useBookMeta") {
            return { contents: "export const useBookMeta = (bookId) => globalThis.testEnv.useBookMeta(bookId);" };
          }
          if (path === "./MessageBubble") {
            return { contents: "const MessageBubble = globalThis.sentinels.MessageBubble; export default MessageBubble;" };
          }
          if (path === "./composer/ChatComposer") {
            return { contents: "const ChatComposer = globalThis.sentinels.ChatComposer; export default ChatComposer;" };
          }
          if (path === "./ui/Button" || path === "./ui/Dialog" || path === "./ui/Spinner") {
            return { contents: `export default function Stub(props) { return { type: ${JSON.stringify(path)}, props }; }` };
          }
          if (path === "./icons.ts") {
            return {
              contents: `
                const icon = (name) => (props) => ({ type: name, props });
                export const ArrowLeft = icon("ArrowLeft");
                export const ArrowRight = icon("ArrowRight");
                export const Pencil = icon("Pencil");
                export const Trash2 = icon("Trash2");
                export const AiMark = icon("AiMark");
                export const X = icon("X");
              `,
            };
          }
          if (path === "../services/platform") {
            return { contents: 'export const platform = { id: "macos", hasWindow: true };' };
          }
          if (path === "../utils/top-inset") {
            return { contents: 'export const TOP_INSET = "pt-4";' };
          }
          if (path === "./chat-input-keys") {
            return { contents: "export const isSendKey = (e) => e.key === 'Enter' && !e.shiftKey;" };
          }
          if (path === "./command-palette/palette-model") {
            return { contents: "export const isPaletteRowActivation = (e) => e.key === 'Enter';" };
          }
          if (path === "../utils/openReaderWindow") {
            return {
              contents: `
                export function readerUrl(bookId, target) {
                  const params = new URLSearchParams();
                  if (target?.openVocab) params.set("openVocab", "true");
                  if (target?.openChat) params.set("openChat", "true");
                  if (target?.chatId) params.set("chatId", target.chatId);
                  if (target?.cfi) params.set("cfi", target.cfi);
                  if (Number.isInteger(target?.page) && target.page >= 0) params.set("page", String(target.page));
                  const query = params.toString();
                  return query ? \`/reader/\${bookId}?\${query}\` : \`/reader/\${bookId}\`;
                }
                export const openReaderWindow = async () => {};
              `,
            };
          }
          return { contents: "export {};" };
        });
      },
    }],
  });
  return result.outputFiles[0].text;
}

function collectByType(node: unknown, target: unknown, out: VNode[] = []): VNode[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) collectByType(item, target, out);
    return out;
  }
  const vnode = node as VNode;
  if (vnode.type === target) out.push(vnode);
  if (vnode.props && "children" in vnode.props) {
    collectByType(vnode.props.children, target, out);
  }
  if (vnode.props && "above" in vnode.props) {
    collectByType(vnode.props.above, target, out);
  }
  return out;
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

async function createHarness(options: HarnessOptions = {}) {
  const code = await buildChatDetailBundle();
  const slots: unknown[] = [];
  const pending: (() => void)[] = [];
  const effects: (() => void)[] = [];
  let cursor = 0;

  const memo = (value: unknown, deps?: unknown[]) => {
    const index = cursor++;
    const previous = slots[index] as HookSlot | undefined;
    const changed = !previous || !deps || !previous.deps || deps.some((dep, i) => !Object.is(dep, previous.deps?.[i]));
    if (changed) slots[index] = { ...previous, value, deps } satisfies HookSlot;
    return { index, changed, value: (slots[index] as HookSlot).value };
  };

  const effect = (callback: () => unknown, deps?: unknown[]) => {
    const { index, changed } = memo(callback, deps);
    if (changed) {
      effects.push(() => {
        const slot = slots[index] as HookSlot;
        if (typeof slot.cleanup === "function") (slot.cleanup as () => void)();
        slot.cleanup = callback();
      });
    }
  };

  const reactHost = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) {
        slots[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      return [
        slots[index],
        (value: unknown) => {
          pending.push(() => {
            slots[index] = typeof value === "function" ? (value as (prev: unknown) => unknown)(slots[index]) : value;
          });
        },
      ];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial } satisfies RefSlot;
      return slots[index] as RefSlot;
    },
    useCallback: (callback: unknown, deps?: unknown[]) => memo(callback, deps).value,
    useMemo: (factory: () => unknown, deps?: unknown[]) => {
      const index = cursor++;
      const previous = slots[index] as HookSlot | undefined;
      const changed = !previous || !deps || !previous.deps || deps.some((dep, i) => !Object.is(dep, previous.deps?.[i]));
      if (changed) slots[index] = { value: factory(), deps } satisfies HookSlot;
      return (slots[index] as HookSlot).value;
    },
    useEffect: effect,
    useLayoutEffect: effect,
  };

  const sentinels = {
    MessageBubble: Symbol("MessageBubble"),
    ChatComposer: Symbol("ChatComposer"),
  };

  const aiChatCalls: Array<{ bookId: string | undefined; bookContext: Record<string, unknown> | undefined }> = [];
  const navigateCalls: Array<{ to: string; options?: Record<string, unknown> }> = [];
  const retryCalls: string[] = [];
  const retryWholeBookCalls: string[] = [];
  const reanswerOverviewCalls: string[] = [];
  const sendCalls: Array<unknown[]> = [];
  const getBookCalls: string[] = [];

  const state = {
    messages: options.messages ?? [
      { id: "u-1", role: "user", content: "What happened here?", context: "A passage", contextCfi: "epubcfi(/6/4!/4/2)", sectionIndex: 5 },
      { id: "a-1", role: "assistant", content: "AI_RATE_LIMIT", dbId: "db-a-1", sectionIndex: 5, sources: [{ marker: "S1", chunkId: "c1", sectionIndex: 5, sectionTitle: "Chapter 5", sectionHref: "ch5.xhtml", snippet: "excerpt" }] },
    ],
    bookMeta: options.bookMeta === undefined
      ? { title: "Pride and Prejudice", author: "Jane Austen", cover: null }
      : options.bookMeta,
    bookAiState: options.bookAiState === undefined
      ? { indexStatus: "ready", hasSummaries: true, summariesStale: false }
      : options.bookAiState,
  };

  const testEnv = {
    navigate: (to: string, navOptions?: Record<string, unknown>) => {
      navigateCalls.push({ to, options: navOptions });
    },
    useBookMeta: () => state.bookMeta,
    getBook: async (id: string) => {
      getBookCalls.push(id);
      if (options.getBookImpl) return options.getBookImpl(id);
      return { id, title: "Other Book", author: "Other Author" };
    },
    useAiChat: (bookId: string | undefined, bookContext: Record<string, unknown> | undefined) => {
      aiChatCalls.push({ bookId, bookContext });
      return {
        messages: state.messages,
        streaming: false,
        send: async (...args: unknown[]) => {
          sendCalls.push(args);
          return true;
        },
        retryFailed: (id: string) => retryCalls.push(id),
        retryWithWholeBook: (id: string) => retryWholeBookCalls.push(id),
        reanswerWithOverview: (id: string) => reanswerOverviewCalls.push(id),
        continueAnswer: () => {},
        swapAlias: () => {},
        cancel: () => {},
        initialize: async () => {},
        loadChat: async () => {},
        deleteChat: async () => true,
        renameChat: async () => {},
        chatId: options.chat?.id ?? "chat-1",
        chats: [{ id: options.chat?.id ?? "chat-1", title: options.chat?.title ?? "Old chat" }],
        titling: false,
        initializing: false,
        bookAiState: state.bookAiState,
      };
    },
  };

  const chat = options.chat ?? {
    id: "chat-1",
    book_id: "book-1",
    title: "Old chat",
    model: null,
    pinned: false,
    metadata: null,
    created_at: 1,
    updated_at: 2,
    book_title: "Pride and Prejudice",
    message_count: 2,
    last_message: "AI_RATE_LIMIT",
  };

  const mod = { exports: {} as { default: (props: Record<string, unknown>) => VNode } };
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    reactHost,
    sentinels,
    testEnv,
    URLSearchParams,
    console,
  });

  const render = () => {
    let tree!: VNode;
    for (let pass = 0; pass < 4; pass += 1) {
      pending.splice(0).forEach((apply) => apply());
      cursor = 0;
      tree = mod.exports.default({
        chat,
        onBack: () => {},
        onChatDeleted: () => {},
      });
      effects.splice(0).forEach((run) => run());
      if (pending.length === 0) break;
    }
    return {
      tree,
      bubbles: collectByType(tree, sentinels.MessageBubble),
      composer: collectByType(tree, sentinels.ChatComposer)[0],
    };
  };

  return {
    render,
    state,
    aiChatCalls,
    navigateCalls,
    retryCalls,
    retryWholeBookCalls,
    reanswerOverviewCalls,
    sendCalls,
    getBookCalls,
  };
}

test("ChatDetailView passes author and previous conversation section context to useAiChat", async () => {
  const h = await createHarness();
  h.render();

  const latestCall = h.aiChatCalls.at(-1);
  assert.ok(latestCall, "useAiChat must be called");
  assert.equal(latestCall.bookId, "book-1");
  assert.equal(latestCall.bookContext?.title, "Pride and Prejudice");
  assert.equal(latestCall.bookContext?.author, "Jane Austen");
  assert.equal(latestCall.bookContext?.sectionIndex, 5);
  assert.equal(latestCall.bookContext?.chapter, "Chapter 5");
});

test("ChatDetailView omits sectionIndex when conversation history has none", async () => {
  const h = await createHarness({
    messages: [
      { id: "u-1", role: "user", content: "Whole book question" },
      { id: "a-1", role: "assistant", content: "Whole book answer" },
    ],
  });
  h.render();

  const latestCall = h.aiChatCalls.at(-1);
  assert.equal(latestCall?.bookContext?.author, "Jane Austen");
  assert.equal(latestCall?.bookContext?.sectionIndex, undefined);
  assert.equal(latestCall?.bookContext?.chapter, undefined);
});

test("ChatDetailView wires retry, whole-book retry, overview reanswer, quote reply, and navigation callbacks on MessageBubble", async () => {
  const h = await createHarness();
  const { bubbles } = h.render();

  assert.equal(bubbles.length, 2);
  const assistantProps = bubbles[1].props!;
  assert.equal(typeof assistantProps.onRetry, "function");
  assert.equal(typeof assistantProps.onRetryWithWholeBook, "function");
  assert.equal(typeof assistantProps.onReanswerWithOverview, "function");
  assert.equal(assistantProps.overviewReady, true);
  assert.equal(typeof assistantProps.onQuoteReply, "function");
  assert.equal(typeof assistantProps.onNavigateToCfi, "function");
  assert.equal(typeof assistantProps.onNavigateToSource, "function");
  assert.equal(typeof assistantProps.onNavigateToQuote, "function");

  (assistantProps.onRetry as (id: string) => void)("a-1");
  assert.deepEqual(h.retryCalls, ["a-1"]);

  (assistantProps.onRetryWithWholeBook as (id: string) => void)("a-1");
  assert.deepEqual(h.retryWholeBookCalls, ["a-1"]);

  (assistantProps.onReanswerWithOverview as (id: string) => void)("a-1");
  assert.deepEqual(h.reanswerOverviewCalls, ["a-1"]);
});

test("ChatDetailView quote reply attaches a reply quote chip and sends it with the next message", async () => {
  const h = await createHarness();
  let view = h.render();
  const assistantProps = view.bubbles[1].props!;

  (assistantProps.onQuoteReply as (text: string) => void)("Important reply sentence");
  view = h.render();
  assert.ok(view.composer.props?.above, "quoted reply chip should render above the composer");

  (view.composer.props?.onChange as (value: string) => void)("Follow-up question");
  view = h.render();
  (view.composer.props?.onSend as () => void)();
  await settle();

  assert.equal(h.sendCalls.length, 1);
  assert.equal(h.sendCalls[0][0], "Follow-up question");
  assert.equal(h.sendCalls[0][1], "Important reply sentence");
  assert.deepEqual(plain(h.sendCalls[0][4]), {
    contextKind: "reply",
    contexts: [{ text: "Important reply sentence", kind: "reply" }],
  });
});

test("ChatDetailView navigates to reader URL with cfi on citation CFI click", async () => {
  const h = await createHarness();
  const { bubbles } = h.render();

  (bubbles[0].props!.onNavigateToCfi as (cfi: string) => void)("epubcfi(/6/4!/4/2)");
  assert.equal(h.navigateCalls.length, 1);
  const url = h.navigateCalls[0].to;
  assert.match(url, /^\/reader\/book-1\?/);
  const params = new URLSearchParams(url.split("?")[1]);
  assert.equal(params.get("cfi"), "epubcfi(/6/4!/4/2)");
  assert.equal(params.get("openChat"), "true");
  assert.equal(params.get("chatId"), "chat-1");
});

test("ChatDetailView navigates to the quoted book for cross-book example quotes", async () => {
  const h = await createHarness();
  const { bubbles } = h.render();

  const quote = {
    marker: "Q1",
    bookId: "other-book-9",
    bookTitle: "Emma",
    sectionIndex: 3,
    sectionHref: "ch3.xhtml",
    text: "An example sentence.",
    prefix: "Before ",
    suffix: " after",
  };
  (bubbles[1].props!.onNavigateToQuote as (q: typeof quote) => void)(quote);
  await settle();

  assert.deepEqual(h.getBookCalls, ["other-book-9"]);
  assert.equal(h.navigateCalls.length, 1);
  assert.equal(h.navigateCalls[0].to, "/reader/other-book-9");
  assert.deepEqual(plain(h.navigateCalls[0].options), {
    state: {
      crossBookJump: {
        quote,
        from: {
          bookId: "book-1",
          title: "Pride and Prejudice",
        },
      },
    },
  });
});

test("ChatDetailView navigates to text-book location cfi for cross-book text quotes", async () => {
  const h = await createHarness();
  const { bubbles } = h.render();

  (bubbles[1].props!.onNavigateToQuote as (q: Record<string, unknown>) => void)({
    marker: "Q2",
    bookId: "txt-book-2",
    bookTitle: "Plain Text Novel",
    sectionIndex: 0,
    text: "Hello world",
    prefix: "",
    suffix: "",
    charStart: 120,
  });
  await settle();

  assert.equal(h.navigateCalls.length, 1);
  const url = h.navigateCalls[0].to;
  assert.match(url, /^\/reader\/txt-book-2\?/);
  const params = new URLSearchParams(url.split("?")[1]);
  assert.equal(params.get("cfi"), "textloc:v2:120:131");
});

test("ChatDetailView skips navigation when a cross-book quote targets a deleted book", async () => {
  const h = await createHarness({
    getBookImpl: () => Promise.reject(new Error("Book not found")),
  });
  const { bubbles } = h.render();

  (bubbles[1].props!.onNavigateToQuote as (q: Record<string, unknown>) => void)({
    marker: "Q1",
    bookId: "deleted-book",
    bookTitle: "Gone",
    sectionIndex: 1,
    text: "Vanished.",
    prefix: "",
    suffix: "",
  });
  await settle();

  assert.equal(h.navigateCalls.length, 0);
});

test("chat-detail-helpers derives identity, section context, quote dedup, and reader targets", () => {
  assert.deepEqual(
    deriveBookIdentity(null, { title: "  Dune  ", author: "  Frank Herbert " }),
    { title: "Dune", author: "Frank Herbert" },
  );

  assert.deepEqual(
    extractLastSectionContext([], JSON.stringify({ sectionIndex: 4, sectionEndIndex: 6, chapter: "Ch 4" })),
    { chapter: "Ch 4", sectionIndex: 4, scopeStartIndex: 4, scopeEndIndex: 6 },
  );

  assert.equal(isOverviewReady({ hasSummaries: true, summariesStale: false }), true);
  assert.equal(isOverviewReady({ hasSummaries: true, summariesStale: true }), false);
  assert.equal(isOverviewReady(null), false);

  const once = appendComposerQuote([], { text: "Line A", kind: "reply" });
  const deduped = appendComposerQuote(once, { text: "Line A", kind: "reply" });
  assert.equal(deduped.length, 1);

  assert.deepEqual(
    sourceReaderTarget(
      { marker: "S1", chunkId: "c1", sectionIndex: 2, sectionHref: "ch2.xhtml", snippet: "s" },
      "chat-1",
    ),
    { openChat: true, chatId: "chat-1", cfi: "ch2.xhtml", page: undefined },
  );
  assert.deepEqual(
    sourceReaderTarget(
      { marker: "S2", chunkId: "c2", sectionIndex: 7, snippet: "pdf page" },
      "chat-1",
    ),
    { openChat: true, chatId: "chat-1", cfi: null, page: 7 },
  );
  assert.deepEqual(
    quoteTextReaderTarget({
      marker: "Q1", bookId: "b2", bookTitle: "B2", sectionIndex: 0, text: "abcde", prefix: "", suffix: "", charStart: 10,
    }),
    { cfi: "textloc:v2:10:15" },
  );
});
