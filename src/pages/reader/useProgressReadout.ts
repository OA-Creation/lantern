import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { logIgnoredError } from "../../utils/logIgnoredError";
import type { ReaderPageInfo } from "./foliate-types";
import {
  averageSecondsPerFraction,
  derivePaceStep,
  minutesLeft,
  PACE_MIN_SAMPLES,
  pushPaceSample,
  type PacePosition,
  type PaceSample,
  type PaceSnapshot,
} from "./reading-pace";
import {
  nextProgressReadoutMode,
  defaultProgressReadoutMode,
  pagesLeftInSection,
  parseProgressReadoutMode,
  progressReadoutSettingKey,
  sanitizeProgressPercent,
  stepProgressForAdjacentPage,
  type ProgressReadoutMode,
} from "./progress-readout";

export const READING_PACE_STORAGE_KEY = "lantern:reading-pace-cpm";

const PACE_EMA_ALPHA = 0.2;
const CJK_CPM_MIN = 100;
const CJK_CPM_MAX = 1800;
const LATIN_CPM_MIN = 250;
const LATIN_CPM_MAX = 3600;
const SEC_PER_SCREEN_MIN = 5;
const SEC_PER_SCREEN_MAX = 300;
const CJK_CHAR_RE =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]/gu;
const LETTER_RE = /\p{L}/gu;

export interface PersistedReadingPace {
  /** Rolling EMA characters per minute for CJK text. */
  cjkCpm?: number;
  /** Rolling EMA characters per minute for Latin / non-CJK text. */
  latinCpm?: number;
  /** Rolling EMA seconds per screen for CJK text (fallback when char length is unavailable). */
  cjkSecPerScreen?: number;
  /** Rolling EMA seconds per screen for Latin / non-CJK text. */
  latinSecPerScreen?: number;
  /** Number of qualifying samples folded into this baseline. */
  samples: number;
  updatedAt: number;
}

function clampFinite(value: number, min: number, max: number): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, value));
}

function finiteInRange(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined;
}

function defaultStorage(): Storage | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

/** Returns whether a text sample is predominantly CJK, or `null` when too short to tell. */
export function isMostlyCjkText(text: string | null | undefined): boolean | null {
  if (!text) return null;
  const letters = text.match(LETTER_RE);
  if (!letters || letters.length < 10) return null;
  const cjk = text.match(CJK_CHAR_RE);
  return (cjk?.length ?? 0) / letters.length >= 0.3;
}

export function readPersistedReadingPace(
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): PersistedReadingPace | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(READING_PACE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedReadingPace> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const cjkCpm = finiteInRange(parsed.cjkCpm, CJK_CPM_MIN, CJK_CPM_MAX);
    const latinCpm = finiteInRange(parsed.latinCpm, LATIN_CPM_MIN, LATIN_CPM_MAX);
    const cjkSecPerScreen = finiteInRange(parsed.cjkSecPerScreen, SEC_PER_SCREEN_MIN, SEC_PER_SCREEN_MAX);
    const latinSecPerScreen = finiteInRange(parsed.latinSecPerScreen, SEC_PER_SCREEN_MIN, SEC_PER_SCREEN_MAX);
    if (
      cjkCpm === undefined
      && latinCpm === undefined
      && cjkSecPerScreen === undefined
      && latinSecPerScreen === undefined
    ) {
      return null;
    }
    return {
      ...(cjkCpm !== undefined ? { cjkCpm } : undefined),
      ...(latinCpm !== undefined ? { latinCpm } : undefined),
      ...(cjkSecPerScreen !== undefined ? { cjkSecPerScreen } : undefined),
      ...(latinSecPerScreen !== undefined ? { latinSecPerScreen } : undefined),
      samples: typeof parsed.samples === "number" && Number.isFinite(parsed.samples) && parsed.samples > 0
        ? Math.floor(parsed.samples)
        : 1,
      updatedAt: typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
        ? parsed.updatedAt
        : Date.now(),
    };
  } catch {
    return null;
  }
}

export function writePersistedReadingPace(
  pace: PersistedReadingPace,
  storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(READING_PACE_STORAGE_KEY, JSON.stringify(pace));
  } catch {
    // Private browsing or full quota: ignore silently and stay in-memory.
  }
}

export interface ReadingPaceObservation {
  elapsedMs: number;
  fractionDelta: number;
  screen: number;
  isCjk: boolean;
  totalChars?: number;
  screenChars?: number;
  now?: number;
}

/**
 * Folds one qualifying reading step into the persisted rolling EMA baseline,
 * clamping speeds to sane human bounds so an extreme outlier never poisons
 * future cold-open estimates.
 */
export function updatePersistedReadingPace(
  current: PersistedReadingPace | null,
  observation: ReadingPaceObservation,
): PersistedReadingPace | null {
  const { elapsedMs, fractionDelta, screen, isCjk, totalChars, screenChars, now = Date.now() } = observation;
  if (!(elapsedMs > 0) || !(fractionDelta > 0) || !(screen > 0)) return current;

  const screensDelta = fractionDelta / screen;
  const rawSecPerScreen = (elapsedMs / 1000) / screensDelta;
  const clampedSecPerScreen = rawSecPerScreen >= 2 && rawSecPerScreen <= 600
    ? clampFinite(rawSecPerScreen, SEC_PER_SCREEN_MIN, SEC_PER_SCREEN_MAX)
    : undefined;

  const charsDelta = totalChars && totalChars > 0
    ? fractionDelta * totalChars
    : screenChars && screenChars >= 40
      ? screensDelta * screenChars
      : 0;
  const [cpmMin, cpmMax] = isCjk ? [CJK_CPM_MIN, CJK_CPM_MAX] : [LATIN_CPM_MIN, LATIN_CPM_MAX];
  const rawCpm = charsDelta > 0 ? (charsDelta / elapsedMs) * 60_000 : Number.NaN;
  const clampedCpm = rawCpm >= cpmMin * 0.4 && rawCpm <= cpmMax * 2
    ? clampFinite(rawCpm, cpmMin, cpmMax)
    : undefined;

  if (clampedSecPerScreen === undefined && clampedCpm === undefined) return current;

  const blend = (prev: number | undefined, measured: number | undefined) => (
    measured === undefined
      ? prev
      : prev === undefined
        ? measured
        : prev * (1 - PACE_EMA_ALPHA) + measured * PACE_EMA_ALPHA
  );

  const next: PersistedReadingPace = {
    ...(current ?? { samples: 0, updatedAt: now }),
    samples: (current?.samples ?? 0) + 1,
    updatedAt: now,
  };
  if (isCjk) {
    const nextCpm = blend(current?.cjkCpm, clampedCpm);
    const nextSec = blend(current?.cjkSecPerScreen, clampedSecPerScreen);
    if (nextCpm !== undefined) next.cjkCpm = Math.round(nextCpm * 10) / 10;
    if (nextSec !== undefined) next.cjkSecPerScreen = Math.round(nextSec * 10) / 10;
  } else {
    const nextCpm = blend(current?.latinCpm, clampedCpm);
    const nextSec = blend(current?.latinSecPerScreen, clampedSecPerScreen);
    if (nextCpm !== undefined) next.latinCpm = Math.round(nextCpm * 10) / 10;
    if (nextSec !== undefined) next.latinSecPerScreen = Math.round(nextSec * 10) / 10;
  }
  return next;
}

/** Projects a persisted baseline into seconds-per-whole-book-fraction for the open book. */
export function baselineSecondsPerFraction(
  persisted: PersistedReadingPace | null,
  context: {
    isCjk: boolean;
    screen?: number;
    totalChars?: number;
    screenChars?: number;
  },
): number | null {
  if (!persisted) return null;
  const cpm = context.isCjk ? persisted.cjkCpm : persisted.latinCpm;
  if (cpm && cpm > 0) {
    if (context.totalChars && context.totalChars > 0) {
      return (context.totalChars / cpm) * 60;
    }
    if (context.screenChars && context.screenChars >= 40 && context.screen && context.screen > 0) {
      const estimatedTotalChars = context.screenChars / context.screen;
      return (estimatedTotalChars / cpm) * 60;
    }
  }
  const secPerScreen = context.isCjk
    ? (persisted.cjkSecPerScreen ?? persisted.latinSecPerScreen)
    : (persisted.latinSecPerScreen ?? persisted.cjkSecPerScreen);
  if (secPerScreen && secPerScreen > 0 && context.screen && context.screen > 0) {
    return secPerScreen / context.screen;
  }
  return null;
}

/**
 * Resolves the active seconds-per-fraction estimate from the live session
 * window and the persisted baseline:
 * - Full live window (>= PACE_MIN_SAMPLES): pure live average.
 * - Early live samples (1..PACE_MIN_SAMPLES-1) with a baseline: smooth blend.
 * - Cold open (0 live samples): persisted baseline if available, else `null`
 *   (which renders "calculating…").
 */
export function resolveSecondsPerFraction(
  paceWindow: readonly PaceSample[],
  baseline: number | null,
): number | null {
  const liveFull = averageSecondsPerFraction(paceWindow);
  if (liveFull !== null) return liveFull;
  if (baseline === null || !(baseline > 0) || !Number.isFinite(baseline)) return null;
  if (paceWindow.length === 0) return baseline;
  const totalSeconds = paceWindow.reduce((sum, sample) => sum + sample.elapsedMs / 1000, 0);
  const totalFraction = paceWindow.reduce((sum, sample) => sum + sample.fractionDelta, 0);
  if (!(totalFraction > 0) || !(totalSeconds > 0)) return baseline;
  const livePartial = totalSeconds / totalFraction;
  const liveWeight = Math.min(1, paceWindow.length / PACE_MIN_SAMPLES);
  return livePartial * liveWeight + baseline * (1 - liveWeight);
}

interface ProgressReadoutOptions {
  bookId: string | undefined;
  /** EPUB and TXT/Markdown books — the same boundary the scrubber draws. */
  supportsScrubber: boolean;
  bookReady: boolean;
  pageInfo: ReaderPageInfo | null;
  /** Unrounded position, set on every relocate — what the pace is measured in. */
  pacePosition: PacePosition | null;
  progress: number;
  readerSettings: {
    showChapterProgress: boolean;
    showBookProgress: boolean;
    showPageNumbers: boolean;
  };
  /** Optional whole-book character count (known exactly for TXT/Markdown books). */
  totalChars?: number;
  /** Optional fallback script hint when visible text hasn't been sampled yet. */
  isCjk?: boolean;
  /** Optional lazy reader of the current screen's visible text for CPM calibration & script detection. */
  getSampleText?: () => string | undefined;
}

/**
 * P1.5's click-cycle progress readout, and the local reading-pace window the
 * time-left modes are computed from.
 *
 * The pace window is fed one snapshot per relocate; `derivePaceStep` keeps
 * only ordinary forward moves — page turns and scrolls alike, across section
 * boundaries too — and drops jumps, backward moves and idle gaps (see
 * `reading-pace.ts`). The readout says "calculating…" only until the first
 * few moves have been timed.
 */
export function useProgressReadout({
  bookId,
  supportsScrubber,
  bookReady,
  pageInfo,
  pacePosition,
  progress,
  readerSettings,
  totalChars,
  isCjk = false,
  getSampleText,
}: ProgressReadoutOptions) {
  const { t } = useTranslation();
  const [progressReadoutMode, setProgressReadoutMode] = useState<ProgressReadoutMode>("bookProgress");
  // Whether this book has a readout mode of its own yet. Until it does, the
  // global "progress display" toggles decide the starting mode — see
  // `defaultProgressReadoutMode`.
  const [progressReadoutSaved, setProgressReadoutSaved] = useState(false);
  const paceSnapshotRef = useRef<PaceSnapshot | null>(null);
  // The window is collected on every forward turn but only the two time-left
  // modes read it. Keeping it in a ref and copying it into state only while
  // one of those modes is showing spares the whole reader a second render on
  // every page turn in the default modes.
  const paceWindowRef = useRef<PaceSample[]>([]);
  const [paceWindow, setPaceWindow] = useState<PaceSample[]>([]);
  const [persistedPace, setPersistedPace] = useState<PersistedReadingPace | null>(
    () => readPersistedReadingPace(),
  );
  const persistedPaceRef = useRef<PersistedReadingPace | null>(persistedPace);
  const getSampleTextRef = useRef(getSampleText);
  useEffect(() => {
    getSampleTextRef.current = getSampleText;
  }, [getSampleText]);
  const sampleInfoRef = useRef<{ isCjk: boolean; screenChars?: number }>({ isCjk });
  const [sampleInfo, setSampleInfo] = useState<{ isCjk: boolean; screenChars?: number }>({ isCjk });

  /** Called when the reader switches books, before the new one's rows arrive. */
  const resetProgressReadout = useCallback(() => {
    setProgressReadoutMode("bookProgress");
    setProgressReadoutSaved(false);
    paceSnapshotRef.current = null;
    paceWindowRef.current = [];
    setPaceWindow([]);
  }, []);

  /** Called with this book's stored setting rows once they have loaded. */
  const restoreProgressReadout = useCallback((bookSettings: Record<string, string>) => {
    const saved = bookSettings[progressReadoutSettingKey];
    setProgressReadoutSaved(saved !== undefined);
    setProgressReadoutMode(parseProgressReadoutMode(saved));
  }, []);

  // Persisted per book — the same one-row-per-key store as the TOC's saved UI
  // state, written immediately since a single click (unlike TOC scroll/expand
  // state) needs no debounce.
  // Takes the mode being displayed rather than reading state, because until
  // this book has a saved preference the displayed mode is the toggle-derived
  // default, not `progressReadoutMode`.
  const cycleProgressReadoutMode = useCallback((current: ProgressReadoutMode) => {
    if (!bookId) return;
    const next = nextProgressReadoutMode(current);
    setProgressReadoutMode(next);
    setProgressReadoutSaved(true);
    invoke("set_book_settings_bulk", {
      bookId,
      settings: { [progressReadoutSettingKey]: next },
    }).catch((error: unknown) => {
      logIgnoredError("reader.progress-readout-mode-save", error);
    });
  }, [bookId]);

  // The global progress-display toggles keep authority over the click-cycle:
  // with all three off, a book that has never had its readout clicked starts
  // hidden instead of showing the page number.
  const effectiveProgressReadoutMode = progressReadoutSaved
    ? progressReadoutMode
    : defaultProgressReadoutMode(readerSettings);
  const showsPace = effectiveProgressReadoutMode === "chapterTime"
    || effectiveProgressReadoutMode === "bookTime";
  const showsPaceRef = useRef(showsPace);
  // Declared before the sampling effect so a commit that switches into a
  // time-left mode and turns a page sees the new mode first.
  useEffect(() => {
    showsPaceRef.current = showsPace;
    if (showsPace) {
      setPaceWindow(paceWindowRef.current);
      setPersistedPace(persistedPaceRef.current);
      setSampleInfo(sampleInfoRef.current);
    }
  }, [showsPace]);

  useEffect(() => {
    sampleInfoRef.current = { ...sampleInfoRef.current, isCjk };
    if (showsPaceRef.current) setSampleInfo(sampleInfoRef.current);
  }, [isCjk]);

  useEffect(() => {
    if (!supportsScrubber || !bookReady || !pacePosition) return;
    const sampleText = getSampleTextRef.current?.();
    const detectedCjk = isMostlyCjkText(sampleText);
    const effectiveIsCjk = detectedCjk ?? isCjk;
    const screenChars = sampleText ? sampleText.replace(/\s+/g, " ").trim().length : undefined;
    const nextSampleInfo = { isCjk: effectiveIsCjk, screenChars };
    sampleInfoRef.current = nextSampleInfo;
    if (showsPaceRef.current) setSampleInfo(nextSampleInfo);

    const previous = paceSnapshotRef.current;
    const next: PaceSnapshot = {
      fraction: pacePosition.fraction,
      screen: pacePosition.screen,
      timestampMs: Date.now(),
    };
    const step = derivePaceStep(previous, next);
    if (step.kind === "wait") return;
    paceSnapshotRef.current = next;
    if (step.kind === "reset") return;
    paceWindowRef.current = pushPaceSample(paceWindowRef.current, step.sample);
    const updatedBaseline = updatePersistedReadingPace(persistedPaceRef.current, {
      elapsedMs: step.sample.elapsedMs,
      fractionDelta: step.sample.fractionDelta,
      screen: Math.max(previous?.screen ?? 0, next.screen),
      isCjk: effectiveIsCjk,
      totalChars,
      screenChars,
      now: next.timestampMs,
    });
    if (updatedBaseline && updatedBaseline !== persistedPaceRef.current) {
      persistedPaceRef.current = updatedBaseline;
      writePersistedReadingPace(updatedBaseline);
      if (showsPaceRef.current) setPersistedPace(updatedBaseline);
    }
    if (showsPaceRef.current) setPaceWindow(paceWindowRef.current);
  }, [supportsScrubber, bookReady, pacePosition, isCjk, totalChars]);

  // `null` means "render nothing" (hidden mode); every other mode always
  // renders *something* — a number once there are enough pace samples (or a
  // persisted baseline from prior sessions), "calculating…" otherwise, never a
  // wrong number. A plain computation (not `useMemo`) — cheap enough not to
  // need it, and it sidesteps the React Compiler's manual-memoization check,
  // which otherwise flags the nested-conditional `pageInfo` property reads
  // below as narrower than the whole-object dependency a hand-written deps
  // array would declare.
  const secondsPerFraction = showsPace
    ? resolveSecondsPerFraction(
      paceWindow,
      baselineSecondsPerFraction(persistedPace, {
        isCjk: sampleInfo.isCjk,
        screen: pacePosition?.screen,
        totalChars,
        screenChars: sampleInfo.screenChars,
      }),
    )
    : null;

  const formatReadout = (step: {
    progress: number;
    fraction: number | null;
    pagesLeft: number;
    page: number | null;
    visibleEnd?: number;
  }): string | null => {
    if (effectiveProgressReadoutMode === "hidden") return null;
    if (effectiveProgressReadoutMode === "bookProgress") {
      // The resting readout answers both questions a reader glances down for:
      // how far into the book, and how much of this chapter is left. On the
      // chapter's last page there is nothing left to count.
      return step.pagesLeft > 0
        ? t("reader.progressReadout.bookAndChapterLeft", { progress: step.progress, count: step.pagesLeft })
        : t("reader.bookProgress", { progress: step.progress });
    }
    if (effectiveProgressReadoutMode === "page") {
      if (!pageInfo || step.page === null) return t("reader.bookProgress", { progress: step.progress });
      // `pageInfo` counts pages within a Foliate section, which need not match
      // the book's chapter boundaries.
      return step.visibleEnd && step.visibleEnd > step.page
        ? t("reader.chapterPageRangeOf", { current: step.page, end: step.visibleEnd, total: pageInfo.total })
        : t("reader.chapterPageOf", { current: step.page, total: pageInfo.total });
    }
    // Both time-left modes read the same pace: seconds per whole-book
    // fraction, applied to what is left of the section or of the book.
    if (effectiveProgressReadoutMode === "chapterTime") {
      const minutes = pacePosition && step.fraction !== null
        ? minutesLeft(secondsPerFraction, pacePosition.sectionEnd - step.fraction)
        : null;
      return minutes === null
        ? t("reader.progressReadout.calculating")
        : t("reader.progressReadout.chapterMinutesLeft", { minutes });
    }
    // bookTime — whole-book percentage plus estimated time left.
    const minutes = minutesLeft(
      secondsPerFraction,
      1 - (step.fraction ?? step.progress / 100),
    );
    const percentText = t("reader.bookProgress", { progress: step.progress });
    return minutes === null
      ? `${percentText} · ${t("reader.progressReadout.calculating")}`
      : `${percentText} · ${t("reader.progressReadout.minutesLeft", { minutes })}`;
  };

  const safeProgress = sanitizeProgressPercent(progress);
  const progressReadoutText = formatReadout({
    progress: safeProgress,
    fraction: pacePosition?.fraction ?? null,
    pagesLeft: pagesLeftInSection(pageInfo),
    page: pageInfo?.current ?? null,
    visibleEnd: pageInfo?.visibleEnd,
  });
  const nextProgressReadoutText = formatReadout(
    stepProgressForAdjacentPage({ progress, pageInfo, pacePosition }, 1),
  );
  const prevProgressReadoutText = formatReadout(
    stepProgressForAdjacentPage({ progress, pageInfo, pacePosition }, -1),
  );

  return {
    effectiveProgressReadoutMode,
    progressReadoutText,
    nextProgressReadoutText,
    prevProgressReadoutText,
    cycleProgressReadoutMode,
    resetProgressReadout,
    restoreProgressReadout,
  };
}
