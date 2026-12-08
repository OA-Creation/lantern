import type { CitedSource, ContextKind, QuotedSource } from "../hooks/useAiChat.ts";
import type { CrossBookJump } from "../pages/reader/crossBookJump.ts";
import type { ReaderTarget } from "../utils/openReaderWindow.ts";
import { textLocation } from "./text-book-location.ts";

export interface ComposerQuote {
  text: string;
  /** Absent means a book passage; "reply" quotes the assistant's own words. */
  kind?: ContextKind;
  cfi?: string;
  analysis?: string;
  focusWord?: string;
}

export interface ChatBookIdentity {
  title?: string;
  author?: string;
}

export function quoteIdentity(quote: ComposerQuote): string {
  return quote.cfi ? `passage:${quote.cfi}` : `${quote.kind ?? "passage"}:${quote.text}`;
}

export function appendComposerQuote(current: ComposerQuote[], quote: ComposerQuote): ComposerQuote[] {
  return current.some((item) => quoteIdentity(item) === quoteIdentity(quote))
    ? current
    : [...current, quote];
}

export function removeComposerQuote(current: ComposerQuote[], quote: ComposerQuote): ComposerQuote[] {
  return current.filter((item) => item !== quote);
}

export function isOverviewReady(
  bookAiState: { hasSummaries: boolean; summariesStale: boolean } | null | undefined,
): boolean {
  return Boolean(bookAiState?.hasSummaries && !bookAiState.summariesStale);
}

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function deriveBookIdentity(
  chatBookTitle: string | null | undefined,
  bookMeta: { title?: string | null; author?: string | null } | null | undefined,
): ChatBookIdentity {
  const title = nonEmpty(chatBookTitle) ?? nonEmpty(bookMeta?.title);
  const author = nonEmpty(bookMeta?.author);
  return {
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
  };
}

export function cfiReaderTarget(cfi: string, chatId: string): ReaderTarget {
  return {
    openChat: true,
    chatId,
    cfi,
  };
}

export function sourceReaderTarget(source: CitedSource, chatId: string): ReaderTarget {
  const cfi = source.charStart != null
    ? textLocation(source.charStart, source.charEnd ?? source.charStart)
    : source.sectionHref ?? null;
  return {
    openChat: true,
    chatId,
    cfi,
    page: source.sectionHref ? undefined : source.sectionIndex,
  };
}

export function quoteTextReaderTarget(quote: QuotedSource): ReaderTarget | null {
  if (quote.charStart == null) return null;
  return {
    cfi: textLocation(quote.charStart, quote.charStart + quote.text.length),
  };
}

export function buildQuoteCrossBookJump(
  quote: QuotedSource,
  fromBookId: string,
  fromTitle: string,
): CrossBookJump {
  return {
    quote,
    from: {
      bookId: fromBookId,
      title: fromTitle,
    },
  };
}
