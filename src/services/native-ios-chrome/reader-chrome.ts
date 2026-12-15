/**
 * Native iOS & iPadOS Liquid Glass reader chrome bridge (top bar & bottom tray).
 *
 * Drives `NativeReaderChromeModule.swift` via `sync_reader_chrome` and receives
 * `readerChromeAction` / `readerScrubberCommit` callbacks. Completely inert
 * outside iOS (`isNativeChromeActive() === false`).
 */

import {
  addNativeChromeListener,
  invokeNativeChrome,
  isNativeChromeActive,
  type NativeChromeEventMap,
  type ReaderChromeActionPayload,
  type ReaderPdfZoomPayload,
  type ReaderScrubberTickPayload,
  type SyncReaderChromePayload,
} from "./core.ts";

export type ReaderChromeActionId =
  | "back"
  | "ai"
  | "contents"
  | "search"
  | "traces"
  | "readAloud"
  | "typography"
  | "cycleReadout"
  | "pdfZoomIn"
  | "pdfZoomOut"
  | "pdfZoomFit";

export const READER_ACTION_SF_SYMBOLS: Readonly<Record<string, string>> = {
  contents: "list.bullet",
  search: "magnifyingglass",
  traces: "square.stack",
  readAloud: "speaker.wave.2",
  typography: "textformat.size",
};

export interface ReaderChromeActionSource {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
  readonly disabled: boolean;
}

export interface BuildReaderChromePayloadInput {
  readonly visible: boolean;
  readonly animated?: boolean;
  readonly bookTitle: string;
  readonly locationLabel: string;
  readonly backLabel: string;
  readonly aiLabel: string;
  readonly aiActive: boolean;
  readonly supportsScrubber: boolean;
  readonly progress: number;
  readonly readoutText: string;
  readonly readoutInteractive: boolean;
  readonly readoutAccessibilityLabel: string;
  readonly scrubberTicks: readonly ReaderScrubberTickPayload[];
  readonly pdfZoom?: ReaderPdfZoomPayload | null;
  readonly actions: readonly ReaderChromeActionSource[];
}

export function sfSymbolForReaderAction(id: string): string {
  return READER_ACTION_SF_SYMBOLS[id] ?? "circle";
}

/**
 * Pure builder producing a wire-ready `SyncReaderChromePayload` for
 * `NativeReaderChromeModule.swift`. Keeps progress clamped to `[0, 100]` and
 * maps reader action IDs onto universal iOS 15+ SF Symbols.
 */
export function buildNativeReaderChromePayload(
  input: BuildReaderChromePayloadInput,
): SyncReaderChromePayload {
  const safeProgress = Number.isFinite(input.progress)
    ? Math.max(0, Math.min(100, Math.round(input.progress * 100) / 100))
    : 0;

  const actions: ReaderChromeActionPayload[] = input.actions.map((action) => ({
    id: action.id,
    label: action.label,
    sfSymbol: sfSymbolForReaderAction(action.id),
    active: action.active,
    disabled: action.disabled,
  }));

  const scrubberTicks: ReaderScrubberTickPayload[] = input.supportsScrubber
    ? input.scrubberTicks.map((tick) => ({
      fraction: Number.isFinite(tick.fraction) ? Math.max(0, Math.min(1, tick.fraction)) : 0,
      label: tick.label,
    }))
    : [];

  return {
    visible: input.visible,
    animated: input.animated ?? true,
    bookTitle: input.bookTitle,
    locationLabel: input.locationLabel,
    backLabel: input.backLabel,
    aiLabel: input.aiLabel,
    aiActive: input.aiActive,
    supportsScrubber: input.supportsScrubber,
    progress: safeProgress,
    readoutText: input.readoutText,
    readoutInteractive: input.readoutInteractive,
    readoutAccessibilityLabel: input.readoutAccessibilityLabel,
    scrubberTicks,
    pdfZoom: input.pdfZoom ?? null,
    actions,
  };
}

type ReaderChromeTransport = (payload: SyncReaderChromePayload) => Promise<void> | void;

let customTransport: ReaderChromeTransport | null = null;
let lastSentKey: string | null = null;

function serializePayloadKey(payload: SyncReaderChromePayload): string {
  return JSON.stringify(payload);
}

/**
 * Syncs reader top/bottom native chrome state to Swift, deduplicating identical
 * payloads. Immediate hides (`visible: false, animated: false`) always bypass
 * deduplication so book-close / route-exit zero-glass resets are guaranteed.
 */
export async function syncNativeReaderChrome(payload: SyncReaderChromePayload): Promise<void> {
  if (!customTransport && !isNativeChromeActive()) return;
  const forceImmediateHide = !payload.visible && payload.animated === false;
  const key = serializePayloadKey(payload);
  if (!forceImmediateHide && key === lastSentKey) return;
  lastSentKey = key;

  if (customTransport) {
    await customTransport(payload);
    return;
  }
  await invokeNativeChrome("sync_reader_chrome", payload as unknown as Record<string, unknown>).catch(() => {});
}

/**
 * Synchronously dispatches an immediate (unanimated) hide of the reader's
 * native top and bottom chrome. Used on book close (ahead of PR #573's close
 * morph) and Reader unmount.
 */
export function hideNativeReaderChromeImmediate(): void {
  if (!customTransport && !isNativeChromeActive()) return;
  void syncNativeReaderChrome({
    visible: false,
    animated: false,
    bookTitle: "",
    locationLabel: "",
    backLabel: "",
    aiLabel: "",
    aiActive: false,
    supportsScrubber: false,
    progress: 0,
    readoutText: "",
    readoutInteractive: false,
    readoutAccessibilityLabel: "",
    scrubberTicks: [],
    pdfZoom: null,
    actions: [],
  });
}

export function subscribeNativeReaderChromeAction(
  handler: (event: NativeChromeEventMap["readerChromeAction"]) => void,
): Promise<() => void> {
  return addNativeChromeListener("readerChromeAction", handler);
}

export function subscribeNativeReaderScrubberCommit(
  handler: (event: NativeChromeEventMap["readerScrubberCommit"]) => void,
): Promise<() => void> {
  return addNativeChromeListener("readerScrubberCommit", handler);
}

/** Unit-test hooks. */
export function setNativeReaderChromeTransportForTests(transport: ReaderChromeTransport | null): void {
  customTransport = transport;
}

export function resetNativeReaderChromeStateForTests(): void {
  customTransport = null;
  lastSentKey = null;
}
