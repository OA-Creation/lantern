import type {
  CachedReadingReview,
  ReadingReviewErrorCode,
  ReadingReviewFacts,
  ReadingStatsQuery,
} from "./types";

/**
 * The reading-history page writes its AI review on its own when it opens.
 * These are the brakes that keep "opens on its own" from turning into
 * "spends on every visit".
 *
 * A review on screen is kept as long as EITHER of these holds — the same
 * "minimum interval OR minimum change" pair that feed readers and
 * background-refresh schedulers use to avoid refetching what has not moved:
 *
 * - it was written less than {@link REVIEW_MIN_AGE_SECONDS} ago, or
 * - less than {@link REVIEW_MIN_NEW_READING_SECONDS} of reading (and no
 *   newly finished book) has been added since it was written.
 *
 * Quickly leaving and coming back, or a page stuck re-opening, therefore
 * shows the review it already has and sends nothing.
 */
export const REVIEW_MIN_AGE_SECONDS = 30 * 60;
export const REVIEW_MIN_NEW_READING_SECONDS = 10 * 60;
/**
 * After an automatic attempt fails (offline, out of quota, provider error),
 * re-entering the page within this window shows that failure again instead
 * of re-trying. The reader's own "Retry" press is not held back by it.
 */
export const REVIEW_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

/** Whether `cached` should be rewritten for the record as it now stands. */
export function reviewNeedsRefresh(
  cached: CachedReadingReview | null,
  facts: ReadingReviewFacts,
  nowSeconds: number,
): boolean {
  if (!cached) return true;
  if (nowSeconds - cached.updatedAt < REVIEW_MIN_AGE_SECONDS) return false;
  if (facts.completedBooks !== cached.facts.completedBooks) return true;
  // Absolute: a book-scoped review is one row whatever range asked for it,
  // so the record behind the page can also be smaller than the one the
  // review describes.
  const moved = Math.abs(facts.totalActiveSeconds - cached.facts.totalActiveSeconds);
  return moved >= REVIEW_MIN_NEW_READING_SECONDS;
}

export function reviewKey(query: ReadingStatsQuery): string {
  return `${query.range}|${query.bookId ?? ""}`;
}

type Failure = { at: number; code: ReadingReviewErrorCode };

/**
 * One request per window at a time, shared by every mount of the page: the
 * page can be left and re-opened while a review is still being written, and
 * the second visit joins the first request instead of sending another.
 */
export class ReviewRunner {
  private readonly inFlight = new Map<string, Promise<CachedReadingReview>>();
  private readonly failures = new Map<string, Failure>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  running(key: string): Promise<CachedReadingReview> | null {
    return this.inFlight.get(key) ?? null;
  }

  /** The failure an automatic run should show instead of trying again. */
  recentFailure(key: string): ReadingReviewErrorCode | null {
    const failure = this.failures.get(key);
    if (!failure) return null;
    if (this.now() - failure.at >= REVIEW_FAILURE_COOLDOWN_MS) {
      this.failures.delete(key);
      return null;
    }
    return failure.code;
  }

  run(
    key: string,
    generate: () => Promise<CachedReadingReview>,
    codeOf: (error: unknown) => ReadingReviewErrorCode,
  ): Promise<CachedReadingReview> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const request = generate().then(
      (review) => {
        this.failures.delete(key);
        return review;
      },
      (error: unknown) => {
        this.failures.set(key, { at: this.now(), code: codeOf(error) });
        throw error;
      },
    ).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, request);
    return request;
  }
}

/** The page's one shared runner — module scope, so it outlives a mount. */
export const reviewRunner = new ReviewRunner();
