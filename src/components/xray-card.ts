import type { CitedSource } from "../hooks/useAiChat.ts";
import { parseAiFailure, type AiFailure } from "../utils/aiFailure.ts";

export type XrayScope = "safe" | "wholeBook";
export type XrayKind = "person" | "term" | "unknown";

export interface XrayCardResult {
  kind: XrayKind;
  title: string;
  subtitle: string;
  summary: string;
  facts: Array<{ label: string; value: string }>;
  /** `nameInBook` is the name the book prints, absent when none was found: that one can't be opened. */
  relations: Array<{ name: string; nameInBook?: string | null; description: string }>;
  relationPaths: Array<{ target: string; nameInBook?: string | null; label: string; explanation: string }>;
  sources: CitedSource[];
  scope: XrayScope;
  progress: number;
}

/**
 * Inserts a key into a Map with a bounded insertion-order LRU eviction: the
 * key is moved to the most-recently-used end, and the oldest entries are
 * dropped once the map exceeds `limit`. Maps preserve insertion order, so no
 * separate LRU data structure is needed.
 */
export function setBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

export function xrayCacheKey(bookId: string, entity: string, spoilerGuardEnabled = true): string {
  const mode: XrayScope = spoilerGuardEnabled ? "safe" : "wholeBook";
  return `${bookId}\u0000${entity.trim().toLocaleLowerCase()}\u0000${mode}`;
}

export function canReuseXrayCache(
  cachedLocation: string,
  currentLocation: string,
  cachedScope?: XrayScope,
  spoilerGuardEnabled?: boolean,
): boolean {
  if (cachedScope !== undefined && spoilerGuardEnabled !== undefined) {
    const expectedScope: XrayScope = spoilerGuardEnabled ? "safe" : "wholeBook";
    if (cachedScope !== expectedScope) return false;
  }
  return cachedLocation === currentLocation;
}

/** Relationships listed before 「更多」. */
export const XRAY_RELATIONS_SHOWN = 5;
/** `ai_xray` refuses a longer subject. */
const XRAY_ENTITY_MAX_CHARS = 256;

/** One person or term opened in the card. The last step of a trail is on screen. */
export interface XrayStep {
  entity: string;
  wholeBook: boolean;
  /** Kept for the life of the trail, with where the reader was when it was made. */
  card: { location: string; result: XrayCardResult } | null;
  /** The read-so-far step a whole-book request replaced, to return to if it fails. */
  readSoFar?: XrayStep;
}

export function xrayStepName(step: XrayStep): string {
  return step.card?.result.title || step.entity;
}

/**
 * What a sentence picked from the card is about, for the reader and the AI to
 * read alike: how the reader came to this person, what the sentence describes
 * and how far into the book the card was written from. Names are cut short, so
 * that a quote has room for all three (`aiAboutText`).
 */
export function xrayAbout(trail: readonly XrayStep[], scope: string, subject?: string): string {
  const short = (text: string, max: number) => {
    const letters = Array.from(text);
    return letters.length > max ? `${letters.slice(0, max).join("")}…` : text;
  };
  const path = trail.slice(-4).map((step) => short(xrayStepName(step), 48)).join(" › ");
  return [path, subject && short(subject, 160), scope].filter(Boolean).join(" · ");
}

function isXrayStepFor(step: XrayStep, entity: string): boolean {
  const wanted = entity.toLocaleLowerCase();
  return [step.entity, step.card?.result.title].some((name) => name?.trim().toLocaleLowerCase() === wanted);
}

/**
 * Open `name` from the card on screen, in that card's scope. Someone already
 * met on this trail brings their card along, so they are not paid for twice.
 * Returns the same trail when there is nowhere to go.
 */
export function openXrayStep(trail: readonly XrayStep[], name: string): readonly XrayStep[] {
  const entity = Array.from(name.trim()).slice(0, XRAY_ENTITY_MAX_CHARS).join("");
  const from: XrayStep | undefined = trail[trail.length - 1];
  if (!from || !entity || isXrayStepFor(from, entity)) return trail;
  const met = [...trail].reverse().find((step) => (
    step.card && step.wholeBook === from.wholeBook && isXrayStepFor(step, entity)
  ));
  return [...trail, { entity, wholeBook: from.wholeBook, card: met?.card ?? null }];
}

/**
 * Whether the reader is still at, or has read on from, `origin`. `compare`
 * orders the start of `origin` against the end of the page on screen. Equal is
 * a no: one page ends exactly where the next begins. So is null, an order that
 * cannot be told.
 */
export function isAtOrPastXrayOrigin(
  origin: string,
  current: string,
  compare: (left: string, right: string) => number | null,
): boolean {
  if (origin === current) return true;
  const order = compare(origin, current);
  return order !== null && order < 0;
}

/** A read-so-far card made farther ahead must not come back after a jump backward. */
export function canShowKeptXrayCard(
  card: NonNullable<XrayStep["card"]>,
  current: string,
  compare: (left: string, right: string) => number | null,
): boolean {
  return card.result.scope === "wholeBook" || isAtOrPastXrayOrigin(card.location, current, compare);
}

export function canApplyXrayLoad(
  activeGeneration: number,
  completedGeneration: number,
): boolean {
  return activeGeneration === completedGeneration;
}

/** Navigation callbacks must explicitly acknowledge a completed jump. */
export function didXrayNavigationSucceed(value: unknown): value is true {
  return value === true;
}

export function shouldOfferXrayUpdate(
  result: Pick<XrayCardResult, "scope" | "progress">,
  currentProgress: number,
): boolean {
  return result.scope === "safe" && currentProgress > result.progress;
}

export type XrayLoadErrorKind = "ai" | "indexBuilding" | "indexFailed" | "indexUnsupported" | "generic";

export interface XrayLoadErrorPresentation {
  kind: XrayLoadErrorKind;
  /** Set only when `kind` is "ai", so the caller can draw the shared
   * `AiFailureNotice` (which service, why, and what to do) instead of
   * duplicating it under `readerXray.*`. */
  aiFailure: AiFailure | null;
}

/**
 * `ai_xray` fails for reasons that need different UI: a missing/disabled AI
 * provider (or a cooling-down key) needs a settings link, a still-building
 * index needs a wait-and-retry, a failed or unsupported index needs neither.
 * Collapsing all of these into one generic "try again later" message (as the
 * card used to) actively misleads whichever case isn't "the index wasn't
 * ready yet" — most visibly when no AI provider is configured at all, where
 * retrying can never help.
 */
export function classifyXrayLoadError(raw: string): XrayLoadErrorPresentation {
  const aiFailure = parseAiFailure(raw);
  if (aiFailure) return { kind: "ai", aiFailure };
  if (raw.includes("XRAY_INDEX_BUILDING")) return { kind: "indexBuilding", aiFailure: null };
  if (raw.includes("XRAY_INDEX_FAILED")) return { kind: "indexFailed", aiFailure: null };
  if (raw.includes("XRAY_INDEX_UNSUPPORTED")) return { kind: "indexUnsupported", aiFailure: null };
  return { kind: "generic", aiFailure: null };
}

/**
 * Auto-retry cadence for the "index still building" state: poll every 5s,
 * capped at 12 attempts (60s total). Long enough to ride out most mid-size
 * book indexing runs without the user having to notice and click retry
 * themselves; short enough that a genuinely stalled index falls back to the
 * existing manual retry affordance instead of polling forever.
 */
export const XRAY_INDEX_BUILDING_POLL_INTERVAL_MS = 5000;
export const XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS = 12;

/**
 * Whether the "index still building" auto-retry loop should schedule another
 * attempt. Polling only makes sense while the classification stays
 * `indexBuilding` — a different kind (including no error at all, meaning the
 * load just succeeded) means the situation changed and the loop must stop
 * rather than plowing ahead with a stale reason. The attempt cap exists so a
 * genuinely stalled index doesn't poll forever.
 */
export function shouldContinueXrayIndexBuildingPoll(
  kind: XrayLoadErrorKind | null,
  attemptsSoFar: number,
): boolean {
  return kind === "indexBuilding" && attemptsSoFar < XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS;
}

export function isEmptyXrayResult(
  result: Pick<XrayCardResult, "kind" | "summary" | "facts" | "relations" | "relationPaths">,
): boolean {
  return result.kind === "unknown"
    && !result.summary.trim()
    && result.facts.length === 0
    && result.relations.length === 0
    && result.relationPaths.length === 0;
}
