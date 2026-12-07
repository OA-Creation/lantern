import assert from "node:assert/strict";
import test from "node:test";

import {
  REVIEW_FAILURE_COOLDOWN_MS,
  REVIEW_MIN_AGE_SECONDS,
  REVIEW_MIN_NEW_READING_SECONDS,
  ReviewRunner,
  reviewKey,
  reviewNeedsRefresh,
} from "../src/pages/reading-stats/auto-review.ts";
import type { CachedReadingReview, ReadingReviewFacts } from "../src/pages/reading-stats/types.ts";

const facts = (over: Partial<ReadingReviewFacts> = {}): ReadingReviewFacts => ({
  periodStart: 0,
  periodEnd: 1,
  totalActiveSeconds: 3_600,
  sessionCount: 4,
  booksTouched: 1,
  completedBooks: 0,
  mostReadBookTitle: "Emma",
  mostReadBookSeconds: 3_600,
  readingDays: 3,
  mostCommonHour: 21,
  ...over,
});

const review = (updatedAt: number, over: Partial<ReadingReviewFacts> = {}): CachedReadingReview => ({
  narrative: "…",
  providerName: "p",
  model: "m",
  updatedAt,
  facts: facts(over),
});

const NOW = 1_800_000_000;

test("no review yet is always written", () => {
  assert.equal(reviewNeedsRefresh(null, facts(), NOW), true);
});

test("a review younger than the minimum age is kept, however much was read since", () => {
  const cached = review(NOW - REVIEW_MIN_AGE_SECONDS + 1);
  assert.equal(reviewNeedsRefresh(cached, facts({ totalActiveSeconds: 99_999, completedBooks: 3 }), NOW), false);
});

test("an old review is kept while little has been read since", () => {
  const cached = review(NOW - 7 * 86_400);
  const read = facts({ totalActiveSeconds: 3_600 + REVIEW_MIN_NEW_READING_SECONDS - 1 });
  assert.equal(reviewNeedsRefresh(cached, read, NOW), false);
});

test("an old review is rewritten once enough new reading has piled up", () => {
  const cached = review(NOW - REVIEW_MIN_AGE_SECONDS);
  const read = facts({ totalActiveSeconds: 3_600 + REVIEW_MIN_NEW_READING_SECONDS });
  assert.equal(reviewNeedsRefresh(cached, read, NOW), true);
});

test("finishing a book is news even with little reading time", () => {
  const cached = review(NOW - 3_600);
  assert.equal(reviewNeedsRefresh(cached, facts({ completedBooks: 1 }), NOW), true);
});

test("the window key separates range and book", () => {
  assert.notEqual(reviewKey({ range: "year", bookId: null }), reviewKey({ range: "allTime", bookId: null }));
  assert.notEqual(reviewKey({ range: "year", bookId: null }), reviewKey({ range: "year", bookId: "b1" }));
});

test("a second visit joins the request already running instead of sending another", async () => {
  const runner = new ReviewRunner(() => 0);
  let calls = 0;
  let resolve!: (value: CachedReadingReview) => void;
  const generate = () => {
    calls += 1;
    return new Promise<CachedReadingReview>((r) => { resolve = r; });
  };
  const first = runner.run("k", generate, () => "failed");
  const second = runner.run("k", generate, () => "failed");
  assert.equal(calls, 1);
  assert.equal(runner.running("k"), first);
  resolve(review(1));
  assert.deepEqual(await second, await first);
  assert.equal(runner.running("k"), null);
});

test("a failure is shown again on re-entry until the cooldown passes", async () => {
  let now = 1_000;
  const runner = new ReviewRunner(() => now);
  await assert.rejects(runner.run("k", () => Promise.reject(new Error("x")), () => "offline"));
  assert.equal(runner.recentFailure("k"), "offline");
  now += REVIEW_FAILURE_COOLDOWN_MS - 1;
  assert.equal(runner.recentFailure("k"), "offline");
  now += 1;
  assert.equal(runner.recentFailure("k"), null);
});

test("a success clears the remembered failure", async () => {
  const runner = new ReviewRunner(() => 0);
  await assert.rejects(runner.run("k", () => Promise.reject(new Error("x")), () => "failed"));
  await runner.run("k", () => Promise.resolve(review(1)), () => "failed");
  assert.equal(runner.recentFailure("k"), null);
});
