// The rehype half of the streaming "ink" reveal (`.ai-ink` in index.css).
//
// While an answer streams, every text run is cut into the units a reader
// sees arrive — one Han character, or one Latin word with its trailing space —
// and each unit is wrapped in a span that blurs into focus on mount. React
// keeps the spans it already rendered, so a unit animates once, when it first
// appears; the units of one chunk are staggered so the chunk lands as a wave.
//
// Each unit's delay and the moment it was first seen are remembered by
// position in `memory`, which the caller keeps across renders: a unit gets its
// delay the first time it is seen and keeps it, so a re-render while it is
// still animating never moves its start. Once its reveal has had time to end,
// the unit renders without the class: if anything ever remounts the element
// it sits in (a paragraph that becomes a list item as its marker arrives, a
// component that changes type), the word stays in focus instead of blurring
// in a second time. Mounting alone must never replay a finished reveal. Like the other
// plugins this only adds `span` elements around existing text, so it cannot
// introduce markup. Written against a minimal structural node type for the
// same reason as `plugins.ts`.

interface HNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HNode[];
}

/** Gap between neighbouring units of one chunk. */
export const INK_STAGGER_MS = 18;
/** A long chunk does not get a long tail: everything past this starts together. */
export const INK_STAGGER_MAX_MS = 180;

// Code is shown whole — a monospace token sharpening letter by letter reads
// as a glitch, not ink. Links are rendered as chips by AiMarkdown.
const SKIP = new Set(["code", "pre", "a"]);

// One CJK character or full-width mark; or a run of anything else up to and
// including the whitespace after it; or leading whitespace on its own.
const CJK = "\\u2E80-\\u9FFF\\uF900-\\uFAFF\\u3000-\\u303F\\uFF00-\\uFFEF";
const UNIT = new RegExp(`[${CJK}]|[^\\s${CJK}]+\\s*|\\s+`, "g");

/**
 * How long one unit's reveal runs: `--motion-base` in index.css, which
 * `.ai-ink` animates over, plus a frame of slack. Past its delay and this, a
 * unit is settled and is rendered still.
 */
export const INK_REVEAL_MS = 360 + 40;

/** What the reveal remembers across the renders of one streaming answer. */
export interface InkMemory {
  /** Stagger delay of each unit, by position. */
  delays: number[];
  /** When each unit was first rendered (`performance.now()` clock), by position. */
  seenAt: number[];
}

export function newInkMemory(): InkMemory {
  return { delays: [], seenAt: [] };
}

const clock = (): number =>
  typeof performance !== "undefined" ? performance.now() : Date.now();

export function inkUnits(text: string): string[] {
  return text.match(UNIT) ?? [];
}

export function rehypeInkReveal(options: { memory: InkMemory; now?: () => number }) {
  const { memory, now = clock } = options;
  const { delays, seenAt } = memory;
  return (tree: HNode) => {
    const seenBefore = delays.length;
    const renderedAt = now();
    let index = 0;

    /** The unit's delay while its reveal may still be running; null once settled. */
    const revealFor = (at: number): number | null => {
      if (at >= delays.length) {
        delays.push(Math.min((at - seenBefore) * INK_STAGGER_MS, INK_STAGGER_MAX_MS));
        seenAt.push(renderedAt);
      }
      return renderedAt - seenAt[at] >= delays[at] + INK_REVEAL_MS ? null : delays[at];
    };

    const walk = (node: HNode) => {
      if (!node.children) return;
      const next: HNode[] = [];
      for (const child of node.children) {
        if (child.type === "text" && child.value) {
          for (const unit of inkUnits(child.value)) {
            // Whitespace alone has nothing to ink; it stays a plain text node
            // so the spans around it keep their positions.
            if (!unit.trim()) {
              next.push({ type: "text", value: unit });
              continue;
            }
            const delay = revealFor(index++);
            // A settled unit keeps its span, so the element in its slot does
            // not change type, but loses the class that animates it.
            next.push({
              type: "element",
              tagName: "span",
              properties: delay === null
                ? {}
                : delay
                  ? { className: ["ai-ink"], style: `animation-delay:${delay}ms` }
                  : { className: ["ai-ink"] },
              children: [{ type: "text", value: unit }],
            });
          }
          continue;
        }
        if (child.type === "element" && child.tagName && SKIP.has(child.tagName)) {
          next.push(child);
          continue;
        }
        walk(child);
        next.push(child);
      }
      node.children = next;
    };

    walk(tree);
  };
}

/** Blocks that arrive one at a time inside another block. */
const NESTED_BLOCKS = new Set(["li"]);

/**
 * The block half of the reveal (`.ai-block-in` in index.css): while an answer
 * streams, each block — every top-level element, and each list item — carries
 * the class that fades it up into place. The animation runs when the element
 * mounts; React keeps the blocks it already rendered, so only the block that
 * just started plays, once. Not used once the answer is complete, so history
 * and a finished answer render still.
 */
export function rehypeBlockReveal() {
  const mark = (node: HNode) => {
    const props = (node.properties ??= {});
    const existing = props.className;
    const classes = Array.isArray(existing) ? existing : typeof existing === "string" ? [existing] : [];
    props.className = [...classes, "ai-block-in"];
  };
  const walk = (node: HNode) => {
    for (const child of node.children ?? []) {
      if (child.type !== "element") continue;
      if (child.tagName && NESTED_BLOCKS.has(child.tagName)) mark(child);
      if (child.tagName && !SKIP.has(child.tagName)) walk(child);
    }
  };
  return (tree: HNode) => {
    for (const child of tree.children ?? []) {
      if (child.type === "element") mark(child);
    }
    walk(tree);
  };
}
