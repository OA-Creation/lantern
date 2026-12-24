import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  ArrowLeft,
  CircleHelp,
  RefreshCw,
  Route,
  UserRound,
  X,
} from "./icons.ts";
import { useTranslation } from "react-i18next";

import type { CitedSource } from "../hooks/useAiChat";
import { effectiveSpoilerGuardEnabled } from "../hooks/aiChatRouting";
import { useSettings } from "../hooks/useSettings";
import { usePanelTextSelection } from "../hooks/usePanelTextSelection";
import AiFailureNotice from "./AiFailureNotice";
import { createUuid } from "../utils/randomUuid";
import { loadFoliateModules, type CfiModule } from "../pages/reader/foliate-modules";
import { fetchAiConfigured } from "./onboarding/ai-configured";
import type { ReaderInteraction } from "./reader-interaction";
import { parseTextLocation } from "./text-book-location";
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
  XRAY_INDEX_BUILDING_POLL_INTERVAL_MS,
  XRAY_RELATIONS_SHOWN,
  xrayAbout,
  xrayCacheKey,
  xrayStepName,
  type XrayCardResult,
  type XrayStep,
} from "./xray-card";
import SelectablePress from "./SelectablePress";
import Spinner from "./ui/Spinner";

/** Sentinel fed through the same `classifyXrayLoadError` path a real backend
 * failure takes, so the proactive "no AI provider configured" gate below
 * renders through the exact same `kind === "ai"` branch (copy, settings
 * jump, everything) as an actual `AI_NOT_CONFIGURED` error would. */
const AI_NOT_CONFIGURED_SENTINEL = "AI_NOT_CONFIGURED";

const SAFE_CACHE_LIMIT = 50;

const safeCache = new Map<string, { location: string; result: XrayCardResult }>();

/** What the card is about, and the text around it. No location: nothing was picked in the text. */
export type XraySubject = Pick<ReaderInteraction, "text" | "context" | "location">;

interface ReaderXrayPanelProps {
  bookId: string;
  interaction: XraySubject | null;
  getCurrentLocation(): string | null;
  currentChapter?: string;
  progress: number;
  /** Drop the current subject and fall back to the entry screen. The tab itself stays open. */
  onClear(): void;
  /** Resolve true only after the reader has completed the jump. */
  onNavigate(source: CitedSource): boolean | Promise<boolean>;
  /** Resolve true only after the reader has completed the jump. */
  onNavigateCurrent(location: string): boolean | Promise<boolean>;
}

type CardView = "summary" | "relations" | "confirm";

/**
 * 语境 (context): the fifth traces tab. This used to be a floating card docked
 * over the page, because as the AI panel's second tab it had no container of
 * its own and had to draw one — hence the rounded border, the shadow, the fixed
 * 386px width and the close X. As a traces tab the tab bar *is* the container,
 * so all of that chrome came off: it is a flush panel body at the panel's own
 * width, like every sibling tab.
 *
 * What the close X used to do, `onClear` does — drop the subject and fall back
 * to the entry screen. There is nothing left for it to close.
 */
export default function ReaderXrayPanel({
  bookId,
  interaction,
  getCurrentLocation,
  currentChapter,
  progress,
  onClear,
  onNavigate,
  onNavigateCurrent,
}: ReaderXrayPanelProps) {
  const { t } = useTranslation();
  const { settings } = useSettings();
  const spoilerGuardEnabled = effectiveSpoilerGuardEnabled(settings);
  // The people opened one from another; the last one is on screen.
  const [trail, setTrail] = useState<readonly XrayStep[]>([]);
  const [allRelations, setAllRelations] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  // Bumped on every error-state write, even one that repeats the same string
  // (`XRAY_INDEX_BUILDING` carries no variable content). The index-building
  // poll effect below depends on this instead of `errorDetail` alone so that
  // an unchanged classification still schedules the next attempt.
  const [errorVersion, setErrorVersion] = useState(0);
  const [navigationError, setNavigationError] = useState(false);
  const [navigatingKey, setNavigatingKey] = useState<string | null>(null);
  const [fromCache, setFromCache] = useState(false);
  const [view, setView] = useState<CardView>("summary");
  const requestRef = useRef<string | null>(null);
  const loadGenerationRef = useRef(0);
  /** The pick this trail started from, and where the reader was then. */
  const originRef = useRef<{ bookId: string; interaction: XraySubject | null; guard: boolean; location: string } | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const { selectionProps } = usePanelTextSelection(undefined, panelRef);
  const cfiModuleRef = useRef<CfiModule | null>(null);
  const pollAttemptRef = useRef(0);

  const invalidateActiveRequest = useCallback(() => {
    loadGenerationRef.current += 1;
    const requestId = requestRef.current;
    requestRef.current = null;
    if (requestId) {
      void invoke("ai_cancel", { requestId }).catch(() => {});
    }
  }, []);

  const applyErrorDetail = useCallback((value: string | null) => {
    setErrorDetail(value);
    setErrorVersion((version) => version + 1);
  }, []);

  /**
   * "Configured" reuses the same definition the library hint banner and
   * onboarding use (see `isAiConfigured` in onboarding-state.ts): at least
   * one enabled, non-invalid credential attached to an enabled profile,
   * fetched from the same `ai_list_profiles` / `ai_list_credentials`
   * commands rather than a new backend query. Returns null (not false) when
   * the check itself fails, so callers fail open into the normal request
   * flow instead of blocking on a guess.
   */
  const checkAiConfigured = useCallback(() => fetchAiConfigured(), []);

  useEffect(() => {
    void loadFoliateModules().then((modules) => { cfiModuleRef.current = modules.epubcfi; }).catch(() => {});
  }, []);

  // Start of `origin` against the end of the page on screen: opening this panel
  // narrows the page and moves where it starts, which is not turning back.
  const comparePosition = useCallback((origin: string, page: string) => {
    const originText = parseTextLocation(origin);
    const pageText = parseTextLocation(page);
    if (originText && pageText) return originText.start - pageText.end;
    const cfi = cfiModuleRef.current;
    if (!cfi || !origin.startsWith("epubcfi(") || !page.startsWith("epubcfi(")) return null;
    try {
      return cfi.compare(cfi.collapse(origin), cfi.collapse(page, true));
    } catch {
      return null;
    }
  }, []);

  /** Put the last step of `next` on screen, from memory when it can be. */
  const show = useCallback(async (next: readonly XrayStep[], ignoreCache = false) => {
    const generation = loadGenerationRef.current + 1;
    invalidateActiveRequest();
    loadGenerationRef.current = generation;
    const step: XrayStep | undefined = next[next.length - 1];
    setTrail(next);
    setView("summary");
    setAllRelations(false);
    setNavigationError(false);
    if (!interaction || !step) {
      setLoading(false);
      return;
    }
    const { entity, wholeBook } = step;
    const key = xrayCacheKey(bookId, entity, spoilerGuardEnabled);
    const safeLocation = getCurrentLocation() || interaction.location;
    const withCard = (card: XrayStep["card"]) => [...next.slice(0, -1), { ...step, card }];
    const cached = !wholeBook && !ignoreCache ? safeCache.get(key) : undefined;
    // A result generated farther ahead must never be reused after the reader
    // jumps backward, and a spoiler-guarded ("safe") card must never be reused
    // once spoiler protection is turned off (or vice versa).
    const kept = !ignoreCache && step.card && canShowKeptXrayCard(step.card, safeLocation, comparePosition)
      ? step.card
      : cached && canReuseXrayCache(cached.location, safeLocation, cached.result.scope, spoilerGuardEnabled)
        ? cached
        : null;
    if (kept) {
      if (kept === cached) setBoundedCacheEntry(safeCache, key, cached, SAFE_CACHE_LIMIT);
      setTrail(withCard(kept));
      setFromCache(true);
      applyErrorDetail(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    applyErrorDetail(null);
    setFromCache(false);
    // Confirm an AI provider is actually configured before firing a request
    // that is guaranteed to fail otherwise. Routed through the same
    // `classifyXrayLoadError`/`kind === "ai"` rendering path a real backend
    // `AI_NOT_CONFIGURED` takes, so there is exactly one not-configured UI.
    const [configured] = await Promise.all([
      checkAiConfigured(),
      loadFoliateModules().then((modules) => { cfiModuleRef.current = modules.epubcfi; }).catch(() => {}),
    ]);
    if (!canApplyXrayLoad(loadGenerationRef.current, generation)) return;
    if (configured === false) {
      applyErrorDetail(AI_NOT_CONFIGURED_SENTINEL);
      setLoading(false);
      return;
    }
    const requestId = createUuid();
    requestRef.current = requestId;
    try {
      const response = await invoke<XrayCardResult>("ai_xray", {
        bookId,
        entity,
        // For an EPUB this sentence also marks how much of the chapter has
        // been read, so people opened from the card need it too. It is left
        // out once the reader has jumped back before it.
        visibleContext: isAtOrPastXrayOrigin(originRef.current?.location ?? "", safeLocation, comparePosition)
          ? interaction.context
          : null,
        currentLocation: safeLocation || null,
        currentChapter: currentChapter ?? null,
        progress,
        spoilerOverride: wholeBook,
        requestId,
      });
      if (!canApplyXrayLoad(loadGenerationRef.current, generation)) return;
      const card = { location: safeLocation, result: response };
      setTrail(withCard(card));
      if (!wholeBook) setBoundedCacheEntry(safeCache, key, card, SAFE_CACHE_LIMIT);
    } catch (loadError) {
      // The backend distinguishes "no AI provider configured" from "index
      // still building" from a genuine request failure — keep that detail
      // instead of collapsing everything into one "try again later" message,
      // since only some of these are fixed by waiting and retrying.
      if (canApplyXrayLoad(loadGenerationRef.current, generation)) applyErrorDetail(String(loadError));
    } finally {
      if (canApplyXrayLoad(loadGenerationRef.current, generation)) {
        requestRef.current = null;
        setLoading(false);
      }
    }
  }, [applyErrorDetail, bookId, checkAiConfigured, comparePosition, currentChapter, getCurrentLocation, interaction, invalidateActiveRequest, progress, spoilerGuardEnabled]);

  const reload = useCallback(() => show(trail, true), [show, trail]);

  // Stable reference to the latest `reload` for effects (the index-building
  // poll and the settings-focus re-check below) that must not restart their
  // timer/listener merely because `reload` was recreated — e.g. `progress`
  // ticking during normal reading would otherwise reset an in-flight poll.
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  // A new pick in the book starts a new trail, back in the read-so-far scope.
  useEffect(() => {
    const origin = originRef.current;
    if (origin?.bookId === bookId && origin.interaction === interaction && origin.guard === spoilerGuardEnabled) return;
    originRef.current = {
      bookId,
      interaction,
      guard: spoilerGuardEnabled,
      location: getCurrentLocation() || interaction?.location || "",
    };
    void show(interaction ? [{ entity: interaction.text, wholeBook: false, card: null }] : []);
  }, [bookId, getCurrentLocation, interaction, show, spoilerGuardEnabled]);

  // The name just pressed is gone from the next card, so focus moves to the
  // panel: the next Tab lands on its first control.
  const go = (next: readonly XrayStep[]) => {
    if (next === trail) return;
    panelRef.current?.focus({ preventScroll: true });
    void show(next);
  };
  const openPerson = (name: string) => go(openXrayStep(trail, name));

  // Auto-retry while the entity index is still building: poll quietly and
  // replace the "index building" hint the moment results come back, with no
  // action from the user. Stops — by simply not scheduling another
  // attempt — the instant the classification changes to anything else
  // (including "no error", i.e. success), when `interaction` clears, once
  // the attempt cap is reached, or when the card unmounts (effect cleanup).
  // No polling for any other error kind.
  useEffect(() => {
    if (!interaction) {
      pollAttemptRef.current = 0;
      return;
    }
    const kind = errorDetail !== null ? classifyXrayLoadError(errorDetail).kind : null;
    if (kind !== "indexBuilding") {
      pollAttemptRef.current = 0;
      return;
    }
    if (!shouldContinueXrayIndexBuildingPoll(kind, pollAttemptRef.current)) return;
    const timer = window.setTimeout(() => {
      pollAttemptRef.current += 1;
      void reloadRef.current();
    }, XRAY_INDEX_BUILDING_POLL_INTERVAL_MS);
    return () => window.clearTimeout(timer);
    // `errorVersion` (not just `errorDetail`) is a dependency on purpose: the
    // backend's XRAY_INDEX_BUILDING message is a fixed string with no
    // variable content, so a poll attempt that lands on "still building"
    // again would otherwise never re-trigger this effect to schedule the
    // next attempt.
  }, [errorDetail, errorVersion, interaction]);

  // Re-resolve "AI not configured" on window focus and on every retry (the
  // latter falls out of the check living inside `load` itself, run above) so
  // coming back from the settings jump below clears a stale not-configured
  // screen without the user having to do anything else.
  useEffect(() => {
    const presentation = errorDetail !== null ? classifyXrayLoadError(errorDetail) : null;
    if (presentation?.aiFailure?.code !== "AI_NOT_CONFIGURED") return;
    const onFocus = () => {
      void (async () => {
        if (await checkAiConfigured()) void reloadRef.current();
      })();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [checkAiConfigured, errorDetail]);

  // No focus grab, no scroll-into-view, no Escape handler: those belonged to a
  // card that appeared over the page and had to behave like a transient popover.
  // A docked tab is none of those things — stealing focus would fight the tab
  // button that opened it, and Escape has no card left to dismiss.
  useEffect(() => {
    return () => {
      originRef.current = null;
      invalidateActiveRequest();
    };
  }, [invalidateActiveRequest]);

  const step: XrayStep | undefined = trail[trail.length - 1];
  const result = step?.card?.result ?? null;
  const wholeBook = result ? result.scope === "wholeBook" : step?.wholeBook ?? false;
  // Only the word picked in the book has a sentence of its own to go back to.
  const pickedLocation = trail.length === 1 ? interaction?.location : undefined;
  const empty = result ? isEmptyXrayResult(result) : false;
  const showUpdate = result ? shouldOfferXrayUpdate(result, progress) : false;
  const KindIcon = result?.kind === "person" ? UserRound : CircleHelp;
  const error = errorDetail !== null;
  const errorPresentation = errorDetail !== null ? classifyXrayLoadError(errorDetail) : null;


  const navigate = useCallback(
    async (key: string, action: () => boolean | Promise<boolean>) => {
      if (navigatingKey) return;
      setNavigationError(false);
      setNavigatingKey(key);
      try {
        // Do not infer success from a resolved promise: a reader callback must
        // explicitly acknowledge that the target was reached. A successful jump
        // used to dismiss the card, because the card sat on top of the passage
        // it had just sent you to. Docked beside the page it obscures nothing,
        // so it stays — the way clicking a bookmark leaves the bookmarks tab up.
        if (!didXrayNavigationSucceed(await action())) setNavigationError(true);
      } catch {
        setNavigationError(true);
      } finally {
        setNavigatingKey(null);
      }
    },
    [navigatingKey],
  );

  // The subject block replaces the old card header, so it only stands in for a
  // real result — the states that render their own centered screen (entry,
  // loading, error, empty, and the whole-book confirmation) do not get one.
  const showSubject = Boolean(result) && !empty && result?.kind !== "unknown" && !loading && !error && view === "summary";
  const mentionCount = result ? result.sources.length + (pickedLocation ? 1 : 0) : 0;

  const scopeLabel = wholeBook
    ? t("readerXray.scopeWholeBook")
    : t("readerXray.scopeSafe", { progress: result?.progress ?? progress });
  // The card is the AI's writing, except the passages it lists. A sentence that
  // does not name whom it describes says so in `subject`.
  const cardText = (subject?: string) => ({
    "data-ai-surface": "person_card",
    "data-ai-about": xrayAbout(trail, scopeLabel, subject),
  });

  return (
    <aside
      ref={panelRef}
      {...selectionProps}
      {...cardText()}
      tabIndex={-1}
      aria-label={t("readerXray.title")}
      aria-busy={loading}
      className={`flex h-full min-h-0 w-full flex-col bg-bg-muted outline-none ${result && !loading && !error && view !== "confirm" ? "" : "select-none"}`}
    >
      {/* The same 45px row every traces tab opens with. It carries the one piece
          of state this tab has — how far into the book the answer is allowed to
          read — plus the only two actions that outlive any single view. */}
      {interaction && view !== "confirm" ? (
        <div className="flex h-[45px] shrink-0 items-center gap-2 px-3">
          <span
            className={`inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-full px-2.5 text-caption font-medium ${
              wholeBook ? "bg-danger/10 text-danger-text" : "bg-bg-input text-text-secondary"
            }`}
          >
            <span className={`size-1.5 rounded-full ${wholeBook ? "bg-danger" : "bg-emerald-600"}`} />
            {scopeLabel}
            {fromCache && !wholeBook ? <span className="text-text-muted">· {t("readerXray.cached")}</span> : null}
          </span>
          {!loading && !error ? (
            <button
              type="button"
              disabled={wholeBook}
              onClick={() => setView("confirm")}
              className="ml-auto flex h-[28px] shrink-0 items-center rounded-lg border border-border px-2.5 text-caption font-medium text-accent-text hover:bg-accent-bg disabled:cursor-default disabled:border-transparent disabled:text-text-muted disabled:hover:bg-transparent"
            >
              {wholeBook ? t("readerXray.wholeBookActive") : t("readerXray.viewWholeBook")}
            </button>
          ) : null}
          {showUpdate && !loading && !error ? (
            <button
              type="button"
              title={t("readerXray.update")}
              aria-label={t("readerXray.update")}
              onClick={() => void reload()}
              className="tap-44 grid size-7 shrink-0 place-items-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary"
            >
              <RefreshCw size={16} />
            </button>
          ) : null}
        </div>
      ) : null}

      {trail.length > 1 && view !== "confirm" ? (
        <nav aria-label={t("readerXray.trail")} className="flex shrink-0 items-center gap-1.5 px-3 pb-2 text-caption">
          <button
            type="button"
            aria-label={t("readerXray.backTo", { name: xrayStepName(trail[trail.length - 2]) })}
            className="tap-44 grid size-7 shrink-0 cursor-pointer place-items-center rounded-full text-accent-text hover:bg-bg-input"
            onClick={() => go(trail.slice(0, -1))}
          >
            <ArrowLeft size={14} />
          </button>
          {trail.slice(-3).map((item, index, shown) => {
            const position = trail.length - shown.length + index;
            const name = xrayStepName(item);
            return index === shown.length - 1 ? (
              <span key={position} aria-current="page" title={name} className="min-w-0 max-w-40 truncate text-text-muted">{name}</span>
            ) : (
              <span key={position} className="flex min-w-0 max-w-40 items-center gap-1.5">
                <button type="button" title={name} className="tap-44 min-w-0 cursor-pointer truncate text-accent-text hover:underline" onClick={() => go(trail.slice(0, position + 1))}>
                  {name}
                </button>
                <span aria-hidden className="text-text-muted">/</span>
              </span>
            );
          })}
        </nav>
      ) : null}

      {showSubject && result ? (
        <div className={`flex shrink-0 items-start gap-3 border-b border-border px-4 pb-3.5 pt-3 ${result.kind === "term" ? "bg-[#FFF7EB]" : "bg-accent-bg"}`}>
          <KindIcon size={16} className="mt-0.5 shrink-0 text-accent-text" />
          <div className="min-w-0 flex-1">
            <div className="text-micro font-semibold uppercase tracking-[0.09em] text-accent-text">
              {result.kind === "person" ? t("readerXray.person") : result.kind === "term" ? t("readerXray.term") : t("readerXray.title")}
            </div>
            <h2 className="mt-0.5 truncate text-title font-semibold leading-tight text-text-primary">
              {result.title || step?.entity}
            </h2>
            {result.subtitle ? <p className="mt-0.5 text-caption text-text-muted">{result.subtitle}</p> : null}
          </div>
          <button
            type="button"
            aria-label={t("readerXray.clear")}
            title={t("readerXray.clear")}
            className="tap-44 grid size-7 shrink-0 place-items-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary"
            onClick={onClear}
          >
            <X size={16} />
          </button>
        </div>
      ) : null}

      <div key={trail.length} className="min-h-0 flex-1 overflow-y-auto">
        {navigationError ? (
          <div role="alert" aria-live="assertive" className="select-none mx-4 mt-3 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-caption text-danger-text">
            <strong className="block">{t("readerXray.navigationFailed")}</strong>
            <span>{t("readerXray.navigationFailedHint")}</span>
          </div>
        ) : null}
        {!interaction ? (
          <div role="status" aria-live="polite" className="empty-state gap-2.5 px-10">
            <div className="grid size-[46px] place-items-center rounded-full bg-accent-bg">
              <CircleHelp size={20} className="text-accent-text" />
            </div>
            <p className="text-body font-semibold text-text-secondary">{t("readerXray.entryTitle")}</p>
            <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.entryHint")}</p>
          </div>
        ) : loading ? (
          <div role="status" aria-live="polite" className="empty-state gap-2.5 px-10">
            <div className="grid size-[46px] place-items-center rounded-full bg-accent-bg">
              <Spinner size="lg" className="text-accent-text" />
            </div>
            <p className="text-body font-semibold text-text-secondary">{t("readerXray.loading")}</p>
            {wholeBook ? null : <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.loadingHint")}</p>}
          </div>
        ) : error && errorPresentation ? (
          <div role="alert" aria-live="assertive" className="empty-state gap-2.5 px-10">
            <div className={`grid size-[46px] place-items-center rounded-full ${errorPresentation.kind === "indexBuilding" ? "bg-bg-input text-text-muted" : "bg-danger/10 text-danger-text"}`}>
              {errorPresentation.kind === "indexBuilding"
                ? <Spinner size="lg" fallback={<AlertTriangle size={20} />} /> : <AlertTriangle size={20} />}
            </div>
            {errorPresentation.kind === "ai" && errorPresentation.aiFailure ? (
              <>
                <p className="text-body font-semibold text-text-secondary">{t("readerXray.failed")}</p>
                <div className="max-w-[270px]">
                  <AiFailureNotice
                    failure={errorPresentation.aiFailure}
                    onRetry={() => void reload()}
                    align="center"
                    textClassName="text-caption leading-relaxed text-text-muted"
                  />
                </div>
              </>
            ) : errorPresentation.kind === "indexBuilding" ? (
              <>
                <p className="text-body font-semibold text-text-secondary">{t("readerXray.indexBuildingTitle")}</p>
                <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.indexBuildingHint")}</p>
                <button type="button" className="mt-1 rounded-lg border border-border px-3 py-[7px] text-caption font-medium text-accent-text hover:bg-accent-bg" onClick={() => void reload()}>
                  {t("common.retry")}
                </button>
              </>
            ) : errorPresentation.kind === "indexFailed" ? (
              <>
                <p className="text-body font-semibold text-text-secondary">{t("readerXray.indexFailedTitle")}</p>
                <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.indexFailedHint")}</p>
              </>
            ) : errorPresentation.kind === "indexUnsupported" ? (
              <>
                <p className="text-body font-semibold text-text-secondary">{t("readerXray.indexUnsupportedTitle")}</p>
                <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.indexUnsupportedHint")}</p>
              </>
            ) : (
              <>
                <p className="text-body font-semibold text-text-secondary">{t("readerXray.failed")}</p>
                <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.failedHint")}</p>
                <button type="button" className="mt-1 rounded-lg border border-border px-3 py-[7px] text-caption font-medium text-accent-text hover:bg-accent-bg" onClick={() => void reload()}>
                  {t("common.retry")}
                </button>
              </>
            )}
            {step?.readSoFar ? (
              <button type="button" className="tap-44 mt-1 cursor-pointer text-caption text-accent-text hover:underline" onClick={() => step.readSoFar && go([...trail.slice(0, -1), step.readSoFar])}>
                {t("readerXray.keepSafe")}
              </button>
            ) : null}
          </div>
        ) : view === "confirm" ? (
          <div className="px-4 py-5">
            <AlertTriangle size={32} className="text-danger-text" />
            <h3 className="mt-3.5 text-subhead font-semibold text-text-primary">{t("readerXray.spoilerTitle")}</h3>
            <p className="mt-2 text-caption leading-relaxed text-text-muted">{t("readerXray.spoilerHint")}</p>
            <div className="mt-4 rounded-lg bg-bg-input p-3 text-caption leading-relaxed text-text-secondary">
              <strong className="block text-text-primary">{t("readerXray.sessionOnly")}</strong>
              {t("readerXray.sessionOnlyHint")}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" className="rounded-lg border border-border px-3 py-2 text-caption font-medium text-text-secondary hover:bg-bg-input" onClick={() => setView("summary")}>
                {t("readerXray.keepSafe")}
              </button>
              <button type="button" className="rounded-lg bg-danger px-3 py-2 text-caption font-medium text-on-danger" onClick={() => step && void show([...trail.slice(0, -1), { entity: step.entity, wholeBook: true, card: null, readSoFar: step }])}>
                {t("readerXray.confirmWholeBook")}
              </button>
            </div>
          </div>
        ) : empty || result?.kind === "unknown" ? (
          <div role="status" aria-live="polite" className="empty-state gap-2.5 px-10">
            <div className="grid size-[46px] place-items-center rounded-full bg-bg-input">
              <CircleHelp size={20} className="text-text-muted" />
            </div>
            <p className="text-body font-semibold text-text-secondary">{t("readerXray.empty")}</p>
            <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{result?.summary || t("readerXray.emptyHint")}</p>
          </div>
        ) : view === "relations" && result ? (
          <div className="px-4 pb-4 pt-3.5">
            <button type="button" className="mb-3 flex items-center gap-1 text-caption text-accent-text" onClick={() => setView("summary")}>
              <ArrowLeft size={14} /> {t(result.kind === "term" ? "readerXray.backToDefinition" : "readerXray.backToSummary")}
            </button>
            <h3 className="mb-2 text-micro font-semibold uppercase tracking-[0.09em] text-text-muted">{t("readerXray.relationPaths")}</h3>
            <div className="grid gap-2">
              {result.relationPaths.map((path) => (
                <div key={`${path.target}:${path.label}`} {...cardText(`${path.label}: ${path.target}`)} className="rounded-lg border border-border p-3">
                  <div className="flex items-center gap-2 text-body font-semibold text-text-primary"><Route size={14} className="shrink-0" /><span className="min-w-0 break-words">{result.title} → <PersonLink name={path.nameInBook} onOpen={openPerson}>{path.target}</PersonLink></span></div>
                  <div className="mt-1 text-caption font-medium text-accent-text">{path.label}</div>
                  <p className="mt-1 text-caption leading-5 text-text-secondary">{path.explanation}</p>
                </div>
              ))}
            </div>
          </div>
        ) : result ? (
          <div className="divide-y divide-border-light px-4">
            <section className="py-3.5">
              <h3 className="mb-2 text-micro font-semibold uppercase tracking-[0.09em] text-text-muted">{result.kind === "term" ? t("readerXray.definition") : t("readerXray.summary")}</h3>
              <p className="text-body leading-6 text-text-secondary">{result.summary}</p>
              {result.facts.map((fact) => (
                <div key={fact.label} className="mt-2 grid grid-cols-[72px_1fr] gap-2 text-caption leading-5">
                  <span className="text-text-muted">{fact.label}</span><span className="text-text-secondary">{fact.value}</span>
                </div>
              ))}
            </section>
            {result.relations.length > 0 ? (
              <section className="py-3.5">
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="text-micro font-semibold uppercase tracking-[0.09em] text-text-muted">{t("readerXray.relations")}</h3>
                  {result.relationPaths.length > 0 ? <button type="button" className="text-caption text-accent-text" onClick={() => setView("relations")}>{t("readerXray.viewPaths")}</button> : null}
                </div>
                <ul className="divide-y divide-border-light">
                  {result.relations.slice(0, allRelations ? undefined : XRAY_RELATIONS_SHOWN).map((relation, index) => (
                    <li key={`${index}:${relation.name}`} {...cardText(`${t("readerXray.relations")}: ${relation.name}`)} className="break-words pb-2 text-caption leading-5 text-text-secondary">
                      <PersonLink name={relation.nameInBook} onOpen={openPerson} className="inline-block max-w-full pb-0.5 pt-2 text-body font-semibold">
                        {relation.name}
                      </PersonLink>
                      {relation.nameInBook && relation.nameInBook !== relation.name ? (
                        <span className="ml-1.5 text-caption text-text-muted">{relation.nameInBook}</span>
                      ) : null}
                      <p>{relation.description}</p>
                    </li>
                  ))}
                </ul>
                {result.relations.length > XRAY_RELATIONS_SHOWN ? (
                  <button type="button" aria-expanded={allRelations} className="tap-44 mt-1 cursor-pointer text-caption text-accent-text hover:underline" onClick={() => setAllRelations(!allRelations)}>
                    {allRelations
                      ? t("readerXray.lessRelations")
                      : t("readerXray.moreRelations", { count: result.relations.length - XRAY_RELATIONS_SHOWN })}
                  </button>
                ) : null}
              </section>
            ) : null}
            <section className="py-3.5">
              <h3 className="mb-2 text-micro font-semibold uppercase tracking-[0.09em] text-text-muted">
                {wholeBook
                  ? t("readerXray.scopeWholeBook")
                  : result.kind === "person"
                    ? t("readerXray.occurrencesPerson")
                    : t("readerXray.occurrencesTerm")}
              </h3>
              <div className="grid gap-1.5">
                {pickedLocation ? (
                  <SelectablePress
                    disabled={navigatingKey !== null}
                    busy={navigatingKey === "current"}
                    className="rounded-md border border-accent/30 bg-accent-bg px-2.5 py-2 text-left text-caption text-text-secondary"
                    onPress={() => void navigate("current", () => onNavigateCurrent(pickedLocation))}
                  >
                    <strong className="select-none mr-2 text-accent-text">{t("readerXray.current")}</strong><p data-ai-surface="book" className="inline">{interaction.context}</p>
                  </SelectablePress>
                ) : null}
                {result.sources.map((source) => (
                  <SelectablePress
                    key={source.chunkId}
                    disabled={navigatingKey !== null}
                    busy={navigatingKey === source.chunkId}
                    className="rounded-md bg-bg-input px-2.5 py-2 text-left text-caption text-text-secondary hover:bg-accent-bg"
                    onPress={() => void navigate(source.chunkId, () => onNavigate(source))}
                  >
                    <strong className="select-none mr-2 text-text-muted">
                      {source.sectionTitle || (wholeBook
                        ? t("readerXray.scopeWholeBook")
                        : result.kind === "person"
                          ? t("readerXray.earlierPerson")
                          : t("readerXray.earlierTerm"))}
                    </strong><p data-ai-surface="book" className="inline">{source.snippet}</p>
                  </SelectablePress>
                ))}
                {result.sources.length === 0 && !pickedLocation ? <p className="text-caption text-text-muted">{t("readerXray.noOccurrences")}</p> : null}
              </div>
            </section>
          </div>
        ) : null}
      </div>

      {/* The footer used to hold this tab's two actions; they moved up to the
          toolbar row, where the siblings keep theirs. What is left is the count
          strip every traces tab ends with — "N 处提及" beside "N 个书签". */}
      {result && !empty && result.kind !== "unknown" && !loading && !error && view !== "confirm" ? (
        <div className="shrink-0 border-t border-border px-4 pb-3 pt-[11px]">
          <p className="text-center text-caption tracking-[0.06px] text-text-muted">
            {t("readerXray.mentionCount", { count: mentionCount })}
          </p>
        </div>
      ) : null}
    </aside>
  );
}

const selectedText = () => window.getSelection()?.toString() ?? "";

/**
 * A name inside the card's prose. Not a `<button>`: its text could not be
 * selected there. A press that selects text leaves the card alone, and so does the second half of
 * a double click, which would otherwise land on whatever the next card put
 * under the pointer.
 */
function PersonLink({ name, onOpen, className = "", children }: {
  /** The name to open; without one this is plain text. */
  name?: string | null;
  onOpen(name: string): void;
  className?: string;
  children: ReactNode;
}) {
  const selectedBeforeRef = useRef("");
  if (!name) return <span className={`text-text-primary ${className}`}>{children}</span>;
  return (
    <span
      role="link"
      tabIndex={0}
      className={`cursor-pointer select-text rounded-sm text-accent-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent/40 ${className}`}
      onPointerDown={() => { selectedBeforeRef.current = selectedText(); }}
      onClick={(event) => {
        const selected = selectedText();
        if (event.detail > 1 || (selected && selected !== selectedBeforeRef.current)) return;
        onOpen(name);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        event.stopPropagation();
        onOpen(name);
      }}
    >
      {children}
    </span>
  );
}
