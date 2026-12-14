// Incremental block split for a streaming answer.
//
// While an answer streams, only its last block is still changing: everything
// before the last safe block boundary is final. This cuts the text at those
// boundaries so AiMarkdown can parse and render each finished block once and
// re-parse only the tail on every streamed frame, instead of re-parsing the
// whole answer from the top each time it grows.
//
// A boundary is "safe" only where splitting cannot change how either side
// parses: a blank line outside any fenced code, followed by a line that
// starts at column 0 (so it cannot be an indented continuation or indented
// code), and not a list marker continuing a list the previous block ended in
// (that would cut one loose list into two). An answer that uses reference or
// footnote definitions — which reach across blocks — is never split from the
// point they appear. Anything unsure stays in the tail: the cost of being
// conservative is only a larger tail to re-parse.
//
// The scan resumes from where the previous call stopped, so each frame only
// looks at the tail, as long as the new text extends the old one.

export interface StreamBlocks {
  /** Finished blocks, in order, without the blank lines between them. */
  blocks: string[];
  /** Text after the last committed boundary: still arriving. */
  tail: string;
}

export interface StreamBlockCache {
  /** The text the scan state below describes (as of the last call). */
  text: string;
  blocks: string[];
  /** Offset in `text` where the uncommitted tail starts. */
  tailStart: number;
  /** A reference or footnote definition was seen: keep the answer unsplit. */
  frozen: boolean;
}

export function newStreamBlockCache(): StreamBlockCache {
  return { text: "", blocks: [], tailStart: 0, frozen: false };
}

const LIST_MARKER = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const PARTIAL_ORDERED_MARKER = /^\d{1,9}[.)]?$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const DEFINITION = /^ {0,3}\[[^\]\n]+\]:/;

function isBlank(line: string): boolean {
  return !/\S/.test(line);
}

/**
 * Advances `cache` to `text` and returns the finished blocks and the tail.
 * Text that does not extend the cached text (a replaced or shortened answer)
 * restarts the scan from the top.
 */
export function splitStreamBlocks(cache: StreamBlockCache, text: string): StreamBlocks {
  if (!text.startsWith(cache.text)) Object.assign(cache, newStreamBlockCache());
  cache.text = text;
  if (cache.frozen) return { blocks: cache.blocks, tail: text.slice(cache.tailStart) };

  // Rescan the uncommitted tail. It is short: whenever a boundary is found
  // the tail moves past it. `tailStart` is always 0 or a column-0 non-blank
  // line, so `endsInList` is re-established by the first line we scan.
  let fence: { char: string; length: number } | null = null;
  let endsInList = false;
  let blockStart = cache.tailStart;
  let lastBlankEnd = -1; // end of the blank-line run just seen, if any
  let blockEnd = -1; // where the block before that blank run ends
  let at = cache.tailStart;

  while (at < text.length) {
    const newline = text.indexOf("\n", at);
    // The last line has not finished arriving; it is still enough to judge
    // its first character, which is all a boundary decision needs (except a
    // partial ordered-list prefix like "2" after a list, handled below).
    const rawEnd = newline === -1 ? text.length : newline;
    const lineEnd = rawEnd > at && text[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
    const line = text.slice(at, lineEnd);
    const next = newline === -1 ? text.length : newline + 1;

    if (fence) {
      const close = FENCE.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length && isBlank(line.slice(close[0].length))) {
        fence = null;
      }
      at = next;
      continue;
    }

    if (isBlank(line)) {
      // A blank line only counts once the newline after it has arrived.
      if (newline !== -1) {
        if (lastBlankEnd === -1) {
          blockEnd = at > 0 && text[at - 1] === "\n"
            ? (at > 1 && text[at - 2] === "\r" ? at - 2 : at - 1)
            : at;
        }
        lastBlankEnd = next;
      }
      at = next;
      continue;
    }

    if (DEFINITION.test(line)) {
      // Reference/footnote definitions reach across earlier blocks too, so
      // collapse back to a single pass for the rest of the stream.
      cache.blocks = [];
      cache.tailStart = 0;
      cache.frozen = true;
      break;
    }

    const column0 = !/^[ \t]/.test(line);
    const listItem = LIST_MARKER.test(line);
    const maybeListItem = listItem || (newline === -1 && column0 && PARTIAL_ORDERED_MARKER.test(line));
    if (lastBlankEnd !== -1 && blockEnd > blockStart && column0 && !(maybeListItem && endsInList)) {
      cache.blocks = [...cache.blocks, text.slice(blockStart, blockEnd)];
      blockStart = at;
      cache.tailStart = at;
    }
    lastBlankEnd = -1;

    const open = FENCE.exec(line);
    if (open && !(open[1][0] === "`" && line.slice(open[0].length).includes("`"))) {
      fence = { char: open[1][0], length: open[1].length };
    }
    if (listItem) endsInList = true;
    else if (column0) endsInList = false;
    at = next;
  }

  return { blocks: cache.blocks, tail: text.slice(cache.tailStart) };
}
