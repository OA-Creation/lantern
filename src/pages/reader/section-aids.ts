/**
 * Loading one reading aid (pregloss, sentence translations, weave) for one
 * part of a book, the same way for every aid and both readers:
 *
 *   1. read what the backend already has cached (instant, never a model) and
 *      show it;
 *   2. ask the backend to fill what is missing — the `*_section` commands
 *      return the final list, so nothing is read a second time;
 *   3. prepare the next part in the background, so turning into it does not
 *      wait.
 *
 * A result whose content equals what is already held changes nothing: the
 * held array is kept, so the readers' "did the inputs change" checks (by
 * identity in the EPUB reader) see no change and do not rebuild the chapter's
 * gloss layers. Every failure is silent — the page reads without the aid, as
 * it did before.
 *
 * Calls per part: one cache read, one fill, one prefetch fill
 * (scripts/perf/budgets.mjs holds each aid to that).
 */

export interface SectionAidLoad<T> {
  /** The cached list, without generating anything. */
  read: () => Promise<T[]>;
  /** Fill what is missing, then return the final list. */
  fill: () => Promise<T[]>;
  /** Start filling the next part; its result is not shown here. */
  prefetch?: () => Promise<unknown>;
  /** Take a list for this part (it may equal what is already shown). */
  store: (items: T[]) => void;
  /** False once the request is stale (book switched, aid turned off, feedback). */
  live: () => boolean;
}

/** Runs one part's load: cache, fill, prefetch. Never throws. */
export async function loadSectionAid<T>(load: SectionAidLoad<T>): Promise<void> {
  const cached = await load.read().catch(() => [] as T[]);
  if (!load.live()) return;
  load.store(cached);
  let filled: T[];
  try {
    filled = await load.fill();
  } catch {
    return;
  }
  if (!load.live()) return;
  load.store(filled);
  if (load.prefetch) void load.prefetch().catch(() => {});
}

/** What a list of aid items is compared by: its content, not its identity. */
export function aidSignature(items: readonly unknown[]): string {
  return JSON.stringify(items);
}

export const DEFAULT_SECTION_AID_LOOKAHEAD = 2;

export interface SectionAidCommands<T> {
  read: (index: number) => Promise<T[]>;
  fill: (index: number) => Promise<T[]>;
}

export interface SectionAidRequestOptions {
  /** Total spine sections in the book; indices `>= totalSections` are skipped. */
  totalSections?: number;
  /** Override how many upcoming chapters to prefetch sequentially (default 2). */
  lookahead?: number;
}

/**
 * One aid's lists for an EPUB book, per section (spine index), and which
 * sections were already asked for. A section is asked for once per open book
 * until `reset`.
 */
export class SectionAidCache<T> {
  private items = new Map<number, T[]>();
  private signatures = new Map<number, string>();
  private requested = new Set<number>();
  private prefetched = new Set<number>();
  private inFlightPrefetch = new Set<number>();
  private generation = 0;
  private prefetchSeq = 0;
  private activeAnchor: number | null = null;
  private activeCommands: SectionAidCommands<T> | null = null;
  private activeTotalSections: number | undefined = undefined;
  private activeLookahead: number;
  private readonly defaultLookahead: number;

  constructor(lookahead = DEFAULT_SECTION_AID_LOOKAHEAD) {
    this.defaultLookahead = Math.max(0, Math.floor(lookahead));
    this.activeLookahead = this.defaultLookahead;
  }

  /** The section's list as last stored; the same array until its content changes. */
  get(index: number): T[] | undefined {
    return this.items.get(index);
  }

  /**
   * Forget what was asked; requests in flight stop counting. With
   * `keepDrawn`, the lists stay on the page until fresh ones arrive (no flash
   * back to the plain text while the new selection loads).
   */
  reset(options?: { keepDrawn?: boolean }) {
    this.generation += 1;
    this.prefetchSeq += 1;
    this.requested = new Set();
    this.prefetched = new Set();
    this.inFlightPrefetch = new Set();
    this.activeAnchor = null;
    this.activeCommands = null;
    this.activeTotalSections = undefined;
    this.activeLookahead = this.defaultLookahead;
    if (!options?.keepDrawn) {
      this.items = new Map();
      this.signatures = new Map();
    }
  }

  /**
   * Store a section's list. Returns whether its content changed; an equal
   * list leaves the held array in place. An empty list for a section that has
   * none yet is no change either.
   */
  put(index: number, items: T[]): boolean {
    const signature = aidSignature(items);
    if ((this.signatures.get(index) ?? aidSignature([])) === signature) return false;
    this.signatures.set(index, signature);
    this.items.set(index, items);
    return true;
  }

  private hasInFlightWithinWindow(anchor: number, lookahead: number, totalSections?: number): boolean {
    for (let offset = 1; offset <= lookahead; offset += 1) {
      const target = anchor + offset;
      if (target < 0) continue;
      if (totalSections !== undefined && target >= totalSections) break;
      if (this.inFlightPrefetch.has(target)) return true;
    }
    return false;
  }

  private runLookaheadStep(generation: number, seq: number): Promise<void> {
    if (generation !== this.generation || seq !== this.prefetchSeq) {
      return Promise.resolve();
    }
    const anchor = this.activeAnchor;
    const commands = this.activeCommands;
    if (anchor === null || !commands || this.activeLookahead <= 0) {
      return Promise.resolve();
    }

    for (let offset = 1; offset <= this.activeLookahead; offset += 1) {
      const next = anchor + offset;
      if (next < 0) continue;
      if (this.activeTotalSections !== undefined && next >= this.activeTotalSections) {
        return Promise.resolve();
      }
      if (this.requested.has(next)) continue;
      if (this.inFlightPrefetch.has(next)) {
        // Sequential lookahead: let the active background fill settle before advancing.
        return Promise.resolve();
      }
      this.inFlightPrefetch.add(next);
      return commands.fill(next).then(
        (items) => {
          this.inFlightPrefetch.delete(next);
          if (generation !== this.generation) return;
          this.put(next, items);
          if (!this.requested.has(next)) {
            this.requested.add(next);
            this.prefetched.add(next);
          }
          if (seq !== this.prefetchSeq) return;
          return this.runLookaheadStep(generation, seq);
        },
        () => {
          this.inFlightPrefetch.delete(next);
        },
      );
    }
    return Promise.resolve();
  }

  /**
   * Load a section once (see `loadSectionAid`), then sequentially prepare up to
   * `lookahead` upcoming chapters (`index + 1` and `index + 2` by default) in
   * the background. A prefetched section is stored and marked requested so
   * turning into it avoids repeating `read` + `fill` while sliding the
   * lookahead window forward. If the reader jumps away, any older lookahead
   * chain yields cleanly. `changed` runs after each store that changed the
   * section's content, and only then.
   */
  request(
    index: number,
    commands: SectionAidCommands<T>,
    changed: () => void,
    options?: SectionAidRequestOptions,
  ) {
    const lookahead = options?.lookahead !== undefined
      ? Math.max(0, Math.floor(options.lookahead))
      : this.defaultLookahead;
    const totalSections = (
      typeof options?.totalSections === "number"
      && Number.isFinite(options.totalSections)
      && options.totalSections >= 0
    )
      ? Math.floor(options.totalSections)
      : undefined;

    if (this.requested.has(index)) {
      if (this.prefetched.delete(index)) {
        this.activeAnchor = index;
        this.activeCommands = commands;
        this.activeTotalSections = totalSections;
        this.activeLookahead = lookahead;
        if (!this.hasInFlightWithinWindow(index, lookahead, totalSections)) {
          const seq = ++this.prefetchSeq;
          void this.runLookaheadStep(this.generation, seq).catch(() => {});
        }
      }
      return;
    }
    this.requested.add(index);
    this.activeAnchor = index;
    this.activeCommands = commands;
    this.activeTotalSections = totalSections;
    this.activeLookahead = lookahead;
    const generation = this.generation;
    const seq = ++this.prefetchSeq;
    void loadSectionAid<T>({
      read: () => commands.read(index),
      fill: () => commands.fill(index),
      prefetch: () => this.runLookaheadStep(generation, seq),
      store: (items) => {
        if (this.put(index, items)) changed();
      },
      live: () => generation === this.generation,
    });
  }
}
