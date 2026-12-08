import type { ChatMessage, CitedSource, ContextKind, QuotedSource } from "../hooks/useAiChat.ts";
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

export interface ChatSectionContext {
  chapter?: string;
  sectionIndex?: number;
  scopeStartIndex?: number;
  scopeEndIndex?: number;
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

function parseNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function parseChatMetadataSection(metadata: string | null | undefined): ChatSectionContext {
  if (!metadata) return {};
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (!parsed || typeof parsed !== "object") return {};
    const record = parsed as Record<string, unknown>;
    const sectionIndex = parseNonNegativeInteger(record.sectionIndex);
    const rawEnd = parseNonNegativeInteger(record.sectionEndIndex);
    const scopeEndIndex = sectionIndex !== undefined && rawEnd !== undefined && rawEnd >= sectionIndex
      ? rawEnd
      : undefined;
    const chapter = typeof record.chapter === "string" ? nonEmpty(record.chapter) : undefined;
    return {
      ...(chapter ? { chapter } : {}),
      ...(sectionIndex !== undefined ? { sectionIndex, scopeStartIndex: sectionIndex } : {}),
      ...(scopeEndIndex !== undefined ? { scopeEndIndex } : {}),
    };
  } catch {
    return {};
  }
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

/**
 * Extracts the most recent section context recorded on a conversation's
 * messages (or chat metadata), returning an empty object when the thread has
 * no recorded section position.
 */
export function extractLastSectionContext(
  messages: readonly ChatMessage[],
  chatMetadata?: string | null,
): ChatSectionContext {
  const metaFallback = parseChatMetadataSection(chatMetadata);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const sectionIndex = parseNonNegativeInteger(message.sectionIndex);
    if (sectionIndex === undefined) continue;
    const rawEnd = parseNonNegativeInteger(message.sectionEndIndex);
    const scopeEndIndex = rawEnd !== undefined && rawEnd >= sectionIndex ? rawEnd : undefined;
    const matchedTitle = message.sources
      ?.find((source) => source.sectionIndex === sectionIndex && nonEmpty(source.sectionTitle))
      ?.sectionTitle;
    const chapter = nonEmpty(matchedTitle) ?? metaFallback.chapter;
    return {
      ...(chapter ? { chapter } : {}),
      sectionIndex,
      scopeStartIndex: sectionIndex,
      ...(scopeEndIndex !== undefined ? { scopeEndIndex } : {}),
    };
  }
  return metaFallback;
}

export function sameSectionContext(a: ChatSectionContext, b: ChatSectionContext): boolean {
  return a.chapter === b.chapter
    && a.sectionIndex === b.sectionIndex
    && a.scopeStartIndex === b.scopeStartIndex
    && a.scopeEndIndex === b.scopeEndIndex;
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
