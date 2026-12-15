import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { ArrowLeft, ArrowRight, Pencil, Trash2, AiMark, X } from "./icons.ts";
import ChatComposer from "./composer/ChatComposer";
import { useJumpToLatest } from "./composer/useJumpToLatest";
import { useAiChat, type CitedSource, type QuotedSource } from "../hooks/useAiChat";
import { usePinnedQuestionScroll } from "../hooks/usePinnedQuestionScroll";
import { useOpenBook } from "../hooks/useOpenBook";
import { getBook } from "../hooks/useBooks";
import { useBookMeta } from "./book-page-list/useBookMeta";
import {
  appendComposerQuote,
  buildQuoteCrossBookJump,
  cfiReaderTarget,
  deriveBookIdentity,
  isOverviewReady,
  quoteIdentity,
  quoteTextReaderTarget,
  removeComposerQuote,
  sourceReaderTarget,
  type ComposerQuote,
} from "./chat-detail-helpers";
import type { ChatSummary } from "../hooks/useChats";
import Button from "./ui/Button";
import Dialog from "./ui/Dialog";
import MessageBubble from "./MessageBubble";
import { TOP_INSET } from "../utils/top-inset";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import { isSendKey } from "./chat-input-keys";
import { isPaletteRowActivation } from "./command-palette/palette-model";
import { platform } from "../services/platform";
import Spinner from "./ui/Spinner";

interface ChatDetailViewProps {
  chat: ChatSummary;
  onBack: () => void;
  onChatDeleted: (id: string) => void;
}

export default function ChatDetailView({ chat, onBack, onChatDeleted }: ChatDetailViewProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const openInReader = useOpenBook();
  const coarsePointer = useCoarsePointer();
  const bookMeta = useBookMeta(chat.book_id);
  // Only the book, never the chapter the chat was last in: the reader is not on
  // that page now, so the question goes to the whole book (spoiler-capped at
  // their progress) instead of being pinned to an old chapter.
  const bookContext = useMemo(
    () => deriveBookIdentity(chat.book_title, bookMeta),
    [chat.book_title, bookMeta],
  );
  const {
    messages, streaming, send, retryWithWholeBook, retryFailed, reanswerWithOverview, reanswerWithIndex,
    cancel, continueAnswer, initialize, swapAlias, bookAiState,
    chatId, chats, titling, initializing, loadChat, deleteChat, renameChat,
  } = useAiChat(chat.book_id, bookContext);

  const [input, setInput] = useState("");
  const [pendingQuotes, setPendingQuotes] = useState<ComposerQuote[]>([]);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  // A cross-book example whose book has since been removed: say so instead of
  // a tap that does nothing.
  const [bookGone, setBookGone] = useState(false);
  useEffect(() => {
    if (!bookGone) return;
    const timer = window.setTimeout(() => setBookGone(false), 3500);
    return () => window.clearTimeout(timer);
  }, [bookGone]);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const {
    scrollerRef, listRef, questionAnchorRef, tailSpacerRef, lastQuestionIndex, pinLatestQuestion,
  } = usePinnedQuestionScroll(chatId, messages);
  const { far: farFromLatest, jump: jumpToLatest } = useJumpToLatest(scrollerRef, listRef, messages.length);

  useEffect(() => { initialize(); }, [initialize]);

  useEffect(() => {
    if (chat.id && chats.length > 0) loadChat(chat.id);
  }, [chat.id, chats.length, loadChat]);

  useEffect(() => {
    setPendingQuotes([]);
  }, [chat.id]);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  const quoteReply = useCallback((text: string) => {
    setPendingQuotes((current) => appendComposerQuote(current, { text, kind: "reply" }));
    composerRef.current?.focus();
  }, []);

  const dismissQuote = useCallback((quote: ComposerQuote) => {
    setPendingQuotes((current) => removeComposerQuote(current, quote));
  }, []);

  const handleNavigateToCfi = useCallback((cfi: string) => {
    openInReader(chat.book_id, cfiReaderTarget(cfi, chat.id));
  }, [chat.book_id, chat.id, openInReader]);

  const handleNavigateToSource = useCallback((source: CitedSource) => {
    openInReader(chat.book_id, sourceReaderTarget(source, chat.id));
  }, [chat.book_id, chat.id, openInReader]);

  const handleNavigateToQuote = useCallback((quote: QuotedSource) => {
    void (async () => {
      try {
        await getBook(quote.bookId);
      } catch {
        setBookGone(true);
        return;
      }
      const textTarget = quoteTextReaderTarget(quote);
      if (textTarget) {
        openInReader(quote.bookId, textTarget);
        return;
      }
      navigate(`/reader/${quote.bookId}`, {
        state: {
          crossBookJump: buildQuoteCrossBookJump(quote, chat.book_id, bookContext.title ?? ""),
        },
      });
    })();
  }, [bookContext.title, chat.book_id, navigate, openInReader]);

  const handleSend = () => {
    if (!input.trim() || streaming || initializing) return;
    pinLatestQuestion();
    const question = input;
    const quotes = pendingQuotes;
    void send(input.trim(), quotes[0]?.text, quotes[0]?.cfi, quotes[0]?.analysis, {
      contextKind: quotes[0]?.kind,
      contexts: quotes.length > 0 ? quotes : undefined,
    }).then((taken) => {
      // Not taken: the discussion is still writing an answer another view
      // started. The question waits in the composer, with its quotes.
      if (taken) return;
      setInput((current) => current || question);
      if (quotes.length > 0) {
        setPendingQuotes((current) => (current.length > 0 ? current : quotes));
      }
    });
    setPendingQuotes([]);
    setInput("");
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isSendKey(e, coarsePointer, platform.id)) {
      e.preventDefault();
      handleSend();
    } else if (e.key === "Escape" && pendingQuotes.length > 0) {
      e.preventDefault();
      dismissQuote(pendingQuotes[pendingQuotes.length - 1]);
    }
  };

  const handleTitleSubmit = () => {
    if (titleDraft.trim() && chatId) {
      renameChat(chatId, titleDraft.trim());
    }
    setEditingTitle(false);
  };

  const handleDelete = async () => {
    // Close the thread only once it is really gone; a failed delete keeps it.
    if (await deleteChat(chat.id)) onChatDeleted(chat.id);
  };

  const currentTitle = chats.find((c) => c.id === chatId)?.title || chat.title;
  const overviewReady = isOverviewReady(bookAiState);
  const quoteChipList = pendingQuotes.length > 0 ? (
    <>
      {pendingQuotes.map((quote) => (
        <div
          key={quoteIdentity(quote)}
          className="flex items-start gap-2 px-2.5 py-2 rounded-item bg-accent-bg border-l-2 border-accent"
        >
          <div className="flex-1 min-w-0">
            {quote.kind === "reply" && (
              <p className="text-caption font-medium text-text-muted tracking-[-0.08px]">
                {t("aiPanel.quoteChip.replyLabel")}
              </p>
            )}
            <p className="text-caption italic text-text-muted line-clamp-2 tracking-[-0.08px]">
              {quote.text}
            </p>
          </div>
          <button
            type="button"
            onClick={() => dismissQuote(quote)}
            title={t("aiPanel.quoteChip.dismiss")}
            aria-label={t("aiPanel.quoteChip.dismiss")}
            className="shrink-0 size-[18px] flex items-center justify-center rounded-sm hover:bg-bg-input cursor-pointer"
          >
            <X size={14} className="text-text-muted" />
          </button>
        </div>
      ))}
    </>
  ) : undefined;

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-bg-muted">
      {/* Header */}
      <div className={`flex items-center justify-between px-6 ${TOP_INSET} pb-3 bg-bg-surface border-b border-border shrink-0`}>
        <div className="flex items-center gap-3 min-w-0">
          <button
            onClick={onBack}
            className="tap-44 size-7 rounded-full flex items-center justify-center hover:bg-bg-input cursor-pointer shrink-0"
          >
            <ArrowLeft size={20} className="text-text-muted" />
          </button>
          <div className="flex flex-col gap-px min-w-0">
            {editingTitle ? (
              <input
                ref={titleInputRef}
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={handleTitleSubmit}
                onKeyDown={(e) => {
                  if (isPaletteRowActivation(e.nativeEvent)) handleTitleSubmit();
                  if (e.key === "Escape") setEditingTitle(false);
                }}
                className="text-subhead font-semibold text-text-primary bg-transparent outline-none border-b border-accent min-w-0"
              />
            ) : (
              <div className="flex items-center gap-1 min-w-0">
                <span
                  className="text-subhead font-semibold text-text-primary tracking-[-0.23px] truncate cursor-default"
                  onDoubleClick={() => {
                    if (titling) return;
                    setTitleDraft(currentTitle);
                    setEditingTitle(true);
                  }}
                >
                  {titling ? (
                    <span className="flex items-center gap-1.5 text-text-muted">
                      <Spinner size="md" />
                      {t("ai.generatingTitle")}
                    </span>
                  ) : (
                    currentTitle
                  )}
                </span>
                {/* This span never gets the double-tap the desktop path relies
                    on: it isn't a `<button>`, so it misses `touch-action:
                    manipulation`, and the page stays user-scalable — a double
                    tap here is claimed by double-tap-to-zoom before it can
                    reach us. A visible pencil is the only reachable rename
                    entry point on a coarse pointer. */}
                {coarsePointer && !titling && (
                  <button
                    type="button"
                    onClick={() => {
                      setTitleDraft(currentTitle);
                      setEditingTitle(true);
                    }}
                    aria-label={t("chats.rename")}
                    className="tap-44 flex size-5 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-bg-input"
                  >
                    <Pencil size={12} />
                  </button>
                )}
              </div>
            )}
            <span className="text-caption text-text-muted">
              {chat.book_title || t("common.unknownBook")}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            onClick={() => openInReader(chat.book_id, { openChat: true, chatId: chat.id })}
            className="flex items-center gap-1 h-7 px-3 rounded-full bg-accent-bg text-caption font-medium text-accent-text tracking-[0.06px] cursor-pointer hover:opacity-70"
          >
            {t("chats.openInReader")}
            <ArrowRight size={12} />
          </button>
          <button
            onClick={() => setDeleteConfirm(true)}
            className="tap-44 size-7 rounded-full flex items-center justify-center hover:bg-bg-input cursor-pointer"
          >
            <Trash2 size={16} className="text-text-muted" />
          </button>
        </div>
      </div>

      {/* Messages */}
      <div ref={scrollerRef} className="flex-1 overflow-auto px-6 py-4">
        {messages.length === 0 ? (
          <div className="empty-state gap-3">
            <div className="size-14 rounded-full bg-bg-input flex items-center justify-center">
              <AiMark size={24} className="text-text-muted" />
            </div>
            <h3 className="text-subhead font-semibold text-text-primary tracking-[-0.31px]">
              {t("chats.detailEmpty")}
            </h3>
            <p className="text-body text-text-muted text-center tracking-[-0.08px] max-w-[260px]">
              {t("chats.detailEmptySub")}
            </p>
          </div>
        ) : (
          <>
            <div ref={listRef} className="flex flex-col gap-3">
              {messages.map((msg, index) => (
                <div key={msg.id} ref={index === lastQuestionIndex ? questionAnchorRef : undefined}>
                  <MessageBubble
                    msg={msg}
                    messages={messages}
                    streaming={streaming}
                    onNavigateToCfi={handleNavigateToCfi}
                    onNavigateToSource={handleNavigateToSource}
                    onNavigateToQuote={handleNavigateToQuote}
                    onRetryWithWholeBook={retryWithWholeBook}
                    onRetry={retryFailed}
                    overviewReady={overviewReady}
                    onReanswerWithOverview={reanswerWithOverview}
                    indexReady={bookAiState?.indexStatus === "ready"}
                    onReanswerWithIndex={reanswerWithIndex}
                    onSwapAlias={swapAlias}
                    onContinue={continueAnswer}
                    onQuoteReply={quoteReply}
                  />
                </div>
              ))}
            </div>
            {/* Room for the answer to stream into without pushing the view. */}
            <div ref={tailSpacerRef} aria-hidden="true" />
          </>
        )}
      </div>

      {/* The same floating capsule as the reader's panel, without the "+":
        * there is no reading position here for "Answer from" to refer to.
        * On a phone the bottom padding clears the floating tab bar (or, without
        * one, the home indicator), so the capsule is never under either. */}
      <ChatComposer
        className="px-6 pb-[calc(max(var(--spacing-safe-bottom),var(--tabbar-clearance,0px))+1rem)] [--edge-color:var(--color-bg-muted)]"
        value={input}
        onChange={setInput}
        onKeyDown={handleKeyDown}
        placeholder={t("ai.placeholder")}
        canSend={Boolean(input.trim()) && !streaming && !initializing}
        streaming={streaming}
        onSend={handleSend}
        onStop={cancel}
        textareaRef={composerRef}
        above={quoteChipList}
        jumpToLatest={{ visible: farFromLatest, onJump: jumpToLatest }}
      />

      {/* Delete confirmation: the shared small dialog, so Escape (and
          Android's back) closes it and not the discussion behind it. */}
      <Dialog
        open={deleteConfirm}
        size="sm"
        title={t("chats.deleteTitle")}
        description={t("chats.deleteMsg", { title: currentTitle })}
        onClose={() => setDeleteConfirm(false)}
        footer={(
          <>
            <Button variant="secondary" size="sm" onClick={() => setDeleteConfirm(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" size="sm" onClick={() => void handleDelete()}>
              {t("common.delete")}
            </Button>
          </>
        )}
      />
      {/* Drawn like the app's toast, without its portal: this view is
          rendered alone in tests and on the phone's push stack. */}
      {bookGone && (
        <div
          role="status"
          className="pointer-events-none fixed top-[calc(var(--spacing-safe-top)+1.25rem)] left-1/2 z-(--layer-toast) max-w-[calc(100vw-2rem)] -translate-x-1/2"
        >
          <div className="motion-drop-in surface-menu rounded-menu px-4 py-2.5 text-body text-text-secondary">
            {t("chats.quoteBookGone")}
          </div>
        </div>
      )}
    </div>
  );
}
