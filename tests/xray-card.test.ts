import assert from "node:assert/strict";
import test from "node:test";

import {
  canApplyXrayLoad,
  canReuseXrayCache,
  canShowKeptXrayCard,
  classifyXrayLoadError,
  didXrayNavigationSucceed,
  isAtOrPastXrayOrigin,
  isEmptyXrayResult,
  openXrayStep,
  setBoundedCacheEntry,
  shouldContinueXrayIndexBuildingPoll,
  shouldOfferXrayUpdate,
  XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS,
  xrayAbout,
  xrayCacheKey,
  xrayStepName,
  type XrayCardResult,
  type XrayStep,
} from "../src/components/xray-card.ts";

test("only the latest load generation may update the card", () => {
  const firstNetworkLoad = 1;
  const laterCacheHit = 2;
  assert.equal(canApplyXrayLoad(laterCacheHit, firstNetworkLoad), false);
  assert.equal(canApplyXrayLoad(laterCacheHit, laterCacheHit), true);
});

test("navigation closes only after an explicit success acknowledgement", () => {
  assert.equal(didXrayNavigationSucceed(true), true);
  assert.equal(didXrayNavigationSucceed(false), false);
  assert.equal(didXrayNavigationSucceed(undefined), false);
});

test("safe cards offer an update only after reading progress advances", () => {
  assert.equal(shouldOfferXrayUpdate({ scope: "safe", progress: 34 }, 35), true);
  assert.equal(shouldOfferXrayUpdate({ scope: "safe", progress: 34 }, 34), false);
  assert.equal(shouldOfferXrayUpdate({ scope: "wholeBook", progress: 34 }, 80), false);
});

test("whole-book cache keys cannot collide by casing or whitespace", () => {
  assert.equal(xrayCacheKey("book", " Genly Ai "), xrayCacheKey("book", "genly ai"));
  assert.notEqual(xrayCacheKey("book-a", "genly"), xrayCacheKey("book-b", "genly"));
});

test("safe cache reuse requires the same exact reading boundary", () => {
  assert.equal(canReuseXrayCache("epubcfi(/6/8)", "epubcfi(/6/8)"), true);
  assert.equal(canReuseXrayCache("epubcfi(/6/8)", "epubcfi(/6/4)"), false);
  assert.equal(canReuseXrayCache("textloc:v2:800:810", "textloc:v2:200:210"), false);
});

test("an unknown result with an explanation is not a blank protocol result", () => {
  const base = { kind: "unknown" as const, facts: [], relations: [], relationPaths: [] };
  assert.equal(isEmptyXrayResult({ ...base, summary: "" }), true);
  assert.equal(isEmptyXrayResult({ ...base, summary: "Not enough read context." }), false);
});

test("the safe cache evicts the oldest entry once it exceeds its bound", () => {
  const cache = new Map<string, number>();
  setBoundedCacheEntry(cache, "a", 1, 2);
  setBoundedCacheEntry(cache, "b", 2, 2);
  setBoundedCacheEntry(cache, "c", 3, 2);
  assert.deepEqual([...cache.keys()], ["b", "c"]);
  assert.equal(cache.size, 2);
});

test("any AI provider/credential failure is classified distinctly from a generic failure, and carries its code through", () => {
  for (const code of [
    "AI_NOT_CONFIGURED",
    "AI_KEYS_DISABLED",
    "AI_ALL_KEYS_INVALID",
    "AI_NO_USABLE_KEYS",
    "AI_KEYS_COOLING_DOWN",
  ]) {
    const presentation = classifyXrayLoadError(code);
    assert.equal(presentation.kind, "ai");
    assert.equal(presentation.aiFailure?.code, code);
  }
});

test("index lifecycle errors from ai_xray each get their own presentation, not the generic one", () => {
  assert.equal(classifyXrayLoadError("XRAY_INDEX_BUILDING").kind, "indexBuilding");
  assert.equal(classifyXrayLoadError("XRAY_INDEX_FAILED").kind, "indexFailed");
  assert.equal(classifyXrayLoadError("XRAY_INDEX_UNSUPPORTED").kind, "indexUnsupported");
});

test("an unrecognized failure falls back to the generic presentation", () => {
  assert.equal(classifyXrayLoadError("XRAY_PROTOCOL_INVALID").kind, "generic");
  assert.equal(classifyXrayLoadError("BOOK_NOT_FOUND").kind, "generic");
});

test("the index-building auto-retry loop keeps polling under the attempt cap", () => {
  assert.equal(shouldContinueXrayIndexBuildingPoll("indexBuilding", 0), true);
  assert.equal(shouldContinueXrayIndexBuildingPoll("indexBuilding", XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS - 1), true);
});

test("the index-building auto-retry loop stops once the attempt cap is reached", () => {
  assert.equal(shouldContinueXrayIndexBuildingPoll("indexBuilding", XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS), false);
  assert.equal(shouldContinueXrayIndexBuildingPoll("indexBuilding", XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS + 5), false);
});

test("the index-building auto-retry loop stops the moment the classification changes, cap or not", () => {
  assert.equal(shouldContinueXrayIndexBuildingPoll("generic", 0), false);
  assert.equal(shouldContinueXrayIndexBuildingPoll("ai", 0), false);
  assert.equal(shouldContinueXrayIndexBuildingPoll(null, 0), false);
});

test("re-inserting an existing key refreshes its recency instead of duplicating it", () => {
  const cache = new Map<string, number>();
  setBoundedCacheEntry(cache, "a", 1, 2);
  setBoundedCacheEntry(cache, "b", 2, 2);
  setBoundedCacheEntry(cache, "a", 1, 2);
  setBoundedCacheEntry(cache, "c", 3, 2);
  // "a" was most-recently touched, so "b" (now the oldest) is evicted, not "a".
  assert.deepEqual([...cache.keys()], ["a", "c"]);
});

test("xrayCacheKey separates spoiler-guarded and whole-book entries for the same entity", () => {
  assert.notEqual(
    xrayCacheKey("book", "Santiago", true),
    xrayCacheKey("book", "Santiago", false),
  );
  assert.equal(
    xrayCacheKey("book", " Santiago ", false),
    xrayCacheKey("book", "santiago", false),
  );
});

test("canReuseXrayCache rejects a safe cached card once spoiler guard is turned off", () => {
  assert.equal(canReuseXrayCache("epubcfi(/6/2)", "epubcfi(/6/2)", "safe", true), true);
  assert.equal(canReuseXrayCache("epubcfi(/6/2)", "epubcfi(/6/2)", "safe", false), false);
  assert.equal(canReuseXrayCache("epubcfi(/6/2)", "epubcfi(/6/2)", "wholeBook", false), true);
  assert.equal(canReuseXrayCache("epubcfi(/6/2)", "epubcfi(/6/2)", "wholeBook", true), false);
});

const card = (title: string, scope: XrayCardResult["scope"] = "safe", location = "10"): NonNullable<XrayStep["card"]> => ({
  location,
  result: {
    kind: "person", title, subtitle: "", summary: "", facts: [], relations: [], relationPaths: [], sources: [], scope, progress: 10,
  },
});
const byNumber = (left: string, right: string) => Number(left) - Number(right);

test("opening a name adds a step in the scope of the card it was opened from", () => {
  const safe: XrayStep[] = [{ entity: "Wickham", wholeBook: false, card: card("Mr. Wickham") }];
  assert.deepEqual(openXrayStep(safe, " Mr. Darcy ").at(-1), { entity: "Mr. Darcy", wholeBook: false, card: null });
  const whole: XrayStep[] = [{ entity: "Wickham", wholeBook: true, card: card("Mr. Wickham", "wholeBook") }];
  assert.equal(openXrayStep(whole, "Mr. Darcy").at(-1)?.wholeBook, true);
});

test("someone already met on the trail brings their card along, but only within one scope", () => {
  const wickham = card("Mr. Wickham");
  const trail: XrayStep[] = [
    { entity: "Wickham", wholeBook: false, card: wickham },
    { entity: "Mr. Darcy", wholeBook: false, card: card("Mr. Darcy") },
  ];
  // By the card's title, not only by the word first picked.
  assert.equal(openXrayStep(trail, "mr. wickham").at(-1)?.card, wickham);
  assert.equal(openXrayStep([trail[0], { ...trail[1], wholeBook: true }], "Mr. Wickham").at(-1)?.card, null);
});

test("the person on screen, or an empty name, opens nothing", () => {
  const trail: XrayStep[] = [{ entity: "Darcy", wholeBook: false, card: card("Mr. Darcy") }];
  assert.equal(openXrayStep(trail, "Mr. Darcy"), trail);
  assert.equal(openXrayStep(trail, "  "), trail);
  assert.equal(openXrayStep([], "Mr. Darcy").length, 0);
});

test("a very long name stays within what the request accepts, without splitting a character", () => {
  const trail: XrayStep[] = [{ entity: "Darcy", wholeBook: false, card: null }];
  assert.equal(openXrayStep(trail, "\u{20000}".repeat(300)).at(-1)?.entity, "\u{20000}".repeat(256));
});

test("a step is named by its card, and by what was asked for until there is one", () => {
  assert.equal(xrayStepName({ entity: "Darcy", wholeBook: false, card: null }), "Darcy");
  assert.equal(xrayStepName({ entity: "Darcy", wholeBook: false, card: card("Mr. Darcy") }), "Mr. Darcy");
});

test("a sentence picked from the card says who it is about, by which people, and up to where", () => {
  const trail: XrayStep[] = ["A", "B", "C", "D", "Emilia"].map((entity) => ({ entity, wholeBook: false, card: null }));
  trail[4] = { ...trail[4], card: card("Emilia, Iago's wife") };
  assert.equal(xrayAbout(trail, "Read so far: 34%", "Relationships: Iago"), "B › C › D › Emilia, Iago's wife · Relationships: Iago · Read so far: 34%");
  assert.equal(xrayAbout([], "Whole book"), "Whole book");
  // However long the names, the whole line fits what a quote may carry.
  const long = trail.map((step) => ({ ...step, card: card("x".repeat(160)) }));
  const line = xrayAbout(long, "Whole book", "y".repeat(320));
  assert.ok(line.length <= 600 && line.endsWith(" · Whole book"), line);
});

test("a kept card comes back after reading on, never after jumping back before it", () => {
  assert.equal(canShowKeptXrayCard(card("A"), "10", byNumber), true);
  assert.equal(canShowKeptXrayCard(card("A"), "12", byNumber), true);
  assert.equal(canShowKeptXrayCard(card("A"), "8", byNumber), false);
  // The reader agreed to the whole book, so position no longer matters.
  assert.equal(canShowKeptXrayCard(card("A", "wholeBook"), "8", byNumber), true);
});

test("an order that cannot be told counts as having jumped back", () => {
  assert.equal(isAtOrPastXrayOrigin("a", "b", () => null), false);
  assert.equal(isAtOrPastXrayOrigin("a", "a", () => null), true);
});

test("turning back one page counts, though that page ends where the card's page begins", () => {
  const starts: Record<string, number> = { "page 10": 100, "page 11": 200, "page 12": 300 };
  const startToEnd = (origin: string, page: string) => starts[origin] - (starts[page] + 100);
  assert.equal(isAtOrPastXrayOrigin("page 11", "page 10", startToEnd), false);
  assert.equal(isAtOrPastXrayOrigin("page 11", "page 11", startToEnd), true);
  assert.equal(isAtOrPastXrayOrigin("page 11", "page 12", startToEnd), true);
});
