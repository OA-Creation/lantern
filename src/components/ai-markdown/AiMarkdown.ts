// The one renderer every AI-output surface goes through: chat answers, the
// lookup popover, saved explanations, vocab details, and learning-card text
// fields. The model marks semantics (this is the book's words, this is a
// warning, this is the key form); what each of those looks like is decided
// here, once.
//
// Model output is untrusted data. Everything renders through react-markdown's
// sanitising pipeline — raw HTML is never parsed, URL schemes go through the
// same transform the chat pipeline already used — and the remark plugins only
// rearrange mdast nodes, so no marker can smuggle markup in.
import { createContext, createElement as h, memo, useContext, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Info } from "../icons.ts";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { CitedSource, QuotedSource } from "../../hooks/useAiChat.ts";
import {
  citationMarkerFromHref,
  citationUrlTransform,
  markdownWithCitationLinks,
  markdownWithQuoteLinks,
  quoteMarkerFromHref,
} from "../citation-markers.ts";
import CitationChip from "./CitationChip.ts";
import QuoteChip from "./QuoteChip.ts";
import {
  remarkLanternAlerts,
  remarkLanternMarks,
  type AlertTag,
  type LanternMarksOptions,
} from "./plugins.ts";
import { AI_PROSE_CHAT, AI_PROSE_COMPACT, ANSWER_LEAD_CLASS } from "./prose.ts";
import { newInkMemory, rehypeBlockReveal, rehypeInkReveal, type InkMemory } from "./ink-reveal.ts";
import { newStreamBlockCache, splitStreamBlocks, type StreamBlockCache } from "./stream-blocks.ts";
import { settleStreamingTail } from "./streaming-tail.ts";

export type AiProseSize = "chat" | "compact";

/**
 * The easy-to-miss / uncertain callout. Exported for surfaces that carry the
 * tag inline (a learning-card `details` entry) rather than on a blockquote.
 */
export function AlertStrip({ tag, children }: { tag: AlertTag; children?: ReactNode }) {
  const { t } = useTranslation();
  const warning = tag === "warning" || tag === "caution";
  const accent = warning ? "text-warning" : "text-accent-text";
  return h(
    "div",
    {
      role: "note",
      className: `my-2 flex gap-2 rounded-md border px-2.5 py-2 ${
        warning ? "border-warning/35 bg-warning/10" : "border-accent/30 bg-accent-bg/60"
      }`,
    },
    h(warning ? AlertTriangle : Info, { size: 14, className: `mt-[3px] shrink-0 ${accent}` }),
    h(
      "div",
      { className: "ai-alert-body flex min-w-0 flex-1 flex-col gap-0.5" },
      h(
        "p",
        { className: `text-micro font-semibold uppercase tracking-[0.5px] ${accent}` },
        t(`ai.markdown.alert.${tag}`),
      ),
      children,
    ),
  );
}

/** True for `**Heading**` on a line of its own — one bold child, nothing else. */
function isLeadParagraph(node: ExtraProps["node"]): boolean {
  const children = node?.children;
  return children?.length === 1
    && children[0]?.type === "element"
    && children[0]?.tagName === "strong";
}

// The subset of elements a single card field may produce. Everything else is
// unwrapped to its text: a model that answers a one-line field with a list or
// a table degrades to plain prose instead of exploding the card, and links
// lose their anchor (a card is not a navigation surface).
const INLINE_ELEMENTS = ["p", "strong", "em", "code", "mark", "del", "br"];

// What the overridden elements need from the call site. It reaches them
// through context rather than through closures because react-markdown uses
// each override as the element's component type: a function made fresh on
// every render is a new type, so React would unmount and remount that element
// — and everything inside it — on every streamed chunk. Mid-stream that
// restarted the ink reveal of every word already shown, over and over, so
// whole paragraphs sat blurred or invisible until the answer ended. The
// overrides below are made once, at module level, and never change identity.
interface RenderContext {
  size: AiProseSize;
  sources?: CitedSource[];
  onNavigateToSource?: (source: CitedSource) => void;
  quotes?: QuotedSource[];
  onNavigateToQuote?: (quote: QuotedSource) => void;
  quoteLabel?: (quote: QuotedSource) => string;
}

const RenderContextValue = createContext<RenderContext>({ size: "chat" });
const RenderContextProvider = RenderContextValue.Provider;

// `className` is passed through on the blocks so the streaming reveal
// (`rehypeBlockReveal`, `.ai-block-in`) reaches them.
const Blockquote: Components["blockquote"] = ({ node, className: cls, children: kids }) => {
  const tag = node?.properties?.dataAlert as AlertTag | undefined;
  return tag ? h(AlertStrip, { tag }, kids) : h("blockquote", { className: cls }, kids);
};

// The answer column is width-capped and table cells will not shrink below
// their content, so a wide table has to scroll on its own rather than widen
// the whole surface.
const Table: Components["table"] = ({ className: cls, children: kids }) => {
  const { size } = useContext(RenderContextValue);
  return h(
    "div",
    { className: `${size === "chat" ? "my-3 overflow-x-auto" : "my-2 overflow-x-auto"}${cls ? ` ${cls}` : ""}` },
    h("table", null, kids),
  );
};

const Anchor: Components["a"] = ({ href, children: kids }) => {
  const { sources, onNavigateToSource, quotes, onNavigateToQuote, quoteLabel } = useContext(RenderContextValue);
  const marker = citationMarkerFromHref(href);
  const source = marker ? sources?.find((candidate) => candidate.marker === marker) : undefined;
  if (source) {
    return h(CitationChip, {
      source,
      onClick: onNavigateToSource ? () => onNavigateToSource(source) : undefined,
    });
  }
  const quoteMarker = quoteMarkerFromHref(href);
  const quote = quoteMarker ? quotes?.find((candidate) => candidate.marker === quoteMarker) : undefined;
  if (quote) {
    return h(QuoteChip, {
      quote,
      label: quoteLabel?.(quote) ?? quote.bookTitle,
      onClick: onNavigateToQuote ? () => onNavigateToQuote(quote) : undefined,
    });
  }
  return h("a", { href }, kids);
};

// Models write section headings as a lone bold line; space it like one.
const ChatParagraph: Components["p"] = ({ node, className: cls, children: kids }) =>
  h("p", { className: [isLeadParagraph(node) ? ANSWER_LEAD_CLASS : "", cls ?? ""].filter(Boolean).join(" ") || undefined }, kids);

export const COMPACT_COMPONENTS: Components = { blockquote: Blockquote, table: Table, a: Anchor };
export const CHAT_COMPONENTS: Components = { ...COMPACT_COMPONENTS, p: ChatParagraph };

export interface AiMarkdownProps {
  children: string;
  size: AiProseSize;
  /** Restrict to inline semantics — for short structured fields. */
  inline?: boolean;
  /** Settle half-arrived markers while the answer is still streaming. */
  streaming?: boolean;
  /** Deterministically highlight this term (the card's looked-up word). */
  highlightTerm?: string;
  /** When present, [S1] markers render as citation chips. */
  sources?: CitedSource[];
  onNavigateToSource?: (source: CitedSource) => void;
  /** When present, [Q1] markers render as example-sentence chips. */
  quotes?: QuotedSource[];
  onNavigateToQuote?: (quote: QuotedSource) => void;
  /** Accessible name for a quote chip, given its book title. */
  quoteLabel?: (quote: QuotedSource) => string;
  /** Extra wrapper classes — the call site's text size and colour. */
  className?: string;
}

const REMARK_PLUGINS_BASE = [remarkGfm, remarkLanternAlerts] as const;

interface MarkdownPassProps {
  text: string;
  size: AiProseSize;
  inline: boolean;
  highlightTerm?: string;
  sources?: CitedSource[];
  quotes?: QuotedSource[];
  /** Ink timing for this text while it streams; absent once settled. */
  ink?: InkMemory;
}

/** One react-markdown pass over `text`: the whole answer, or one streamed block. */
function MarkdownPass({ text, size, inline, highlightTerm, sources, quotes, ink }: MarkdownPassProps) {
  let source = text;
  if (sources?.length) source = markdownWithCitationLinks(source, sources);
  if (quotes?.length) source = markdownWithQuoteLinks(source, quotes);
  const marksOptions: LanternMarksOptions = { highlightTerm };
  return h(Markdown, {
    remarkPlugins: [...REMARK_PLUGINS_BASE, [remarkLanternMarks, marksOptions]],
    rehypePlugins: ink ? [...(inline ? [] : [rehypeBlockReveal]), [rehypeInkReveal, { memory: ink }]] : [],
    urlTransform: citationUrlTransform,
    components: size === "chat" ? CHAT_COMPONENTS : COMPACT_COMPONENTS,
    ...(inline ? { allowedElements: INLINE_ELEMENTS, unwrapDisallowed: true } : {}),
    children: source,
  });
}

// A finished block of a streaming answer. Its props stop changing once it is
// finished, so memo keeps React from re-running its markdown parse on every
// streamed frame; only the tail block is parsed again.
const StreamedBlock = memo(MarkdownPass);

/** What one streaming answer keeps across its renders. */
interface StreamState {
  streaming: boolean;
  /** Ink timing per block, by block position. */
  inks: InkMemory[];
  blocks: StreamBlockCache;
}

function newStreamState(streaming: boolean): StreamState {
  return { streaming, inks: [], blocks: newStreamBlockCache() };
}

export default function AiMarkdown({
  children,
  size,
  inline = false,
  streaming = false,
  highlightTerm,
  sources,
  onNavigateToSource,
  quotes,
  onNavigateToQuote,
  quoteLabel,
  className,
}: AiMarkdownProps) {
  // Per-unit reveal timing and the finished-block split for the answer now
  // streaming; see ink-reveal.ts and stream-blocks.ts. Fresh each time
  // streaming starts, so the next answer through this surface staggers from
  // its own first word.
  const [stream, setStream] = useState(() => newStreamState(streaming));
  if (stream.streaming !== streaming) setStream(newStreamState(streaming));

  // Callers often pass a fresh empty array (`msg.sources ?? []`) on every chunk;
  // normalising empty arrays to `undefined` keeps `StreamedBlock`'s memo from
  // missing on every frame.
  const activeSources = sources?.length ? sources : undefined;
  const activeQuotes = quotes?.length ? quotes : undefined;
  const context = useMemo<RenderContext>(
    () => ({
      size,
      sources: activeSources,
      onNavigateToSource,
      quotes: activeQuotes,
      onNavigateToQuote,
      quoteLabel,
    }),
    [size, activeSources, onNavigateToSource, activeQuotes, onNavigateToQuote, quoteLabel],
  );
  const pass = { size, inline, highlightTerm, sources: activeSources, quotes: activeQuotes };

  let body: ReactNode;
  if (!streaming) {
    body = h(MarkdownPass, { ...pass, text: children });
  } else {
    // While streaming, finished blocks render once each and only the tail is
    // parsed again per frame. Inline fields are short and stay one pass. The
    // blocks are siblings in one fragment, so the DOM is what one pass over
    // the whole text would give.
    const { blocks, tail } = inline
      ? { blocks: [] as string[], tail: children }
      : splitStreamBlocks(stream.blocks, children);
    const inkFor = (index: number) => (stream.inks[index] ??= newInkMemory());
    body = [
      ...blocks.map((block, index) => h(StreamedBlock, { ...pass, key: index, text: block, ink: inkFor(index) })),
      h(StreamedBlock, {
        ...pass,
        key: blocks.length,
        text: settleStreamingTail(tail),
        ink: inkFor(blocks.length),
      }),
    ];
  }

  return h(
    "div",
    {
      className: `${size === "chat" ? AI_PROSE_CHAT : AI_PROSE_COMPACT}${
        className ? ` ${className}` : ""
      }`,
    },
    h(RenderContextProvider, { value: context }, body),
  );
}
