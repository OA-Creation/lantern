/**
 * Native iOS & iPadOS reader panels bridge (TOC native sheet, Aa typography
 * native sheet, and AI panel floating Liquid Glass header + 120 Hz frame sync).
 *
 * Strictly inert on macOS, Windows, Linux, and Android: every sync helper
 * gates on `isNativeChromeActive()`, and all pure payload builders can be unit
 * tested without Tauri or DOM globals.
 */

import {
  addNativeChromeListener,
  invokeNativeChrome,
  isNativeChromeActive,
  type NativeReaderSheetFrameMessage,
  type ReaderAiHeaderActionEvent,
  type ReaderSettingsActionEvent,
  type ReaderTocActionEvent,
  type ReaderTocItemPayload,
  type SyncReaderAiHeaderPayload,
  type SyncReaderTocSheetPayload,
  type SyncReaderTypographySheetPayload,
} from "./core.ts";

export interface NativeTocChapterInput {
  title: string;
  page: number;
  depth: number;
  disabled?: boolean;
}

export interface BuildNativeTocPayloadInput {
  open: boolean;
  title: string;
  countLabel: string;
  bookTitle: string;
  chapterTitle: string;
  progressText: string;
  progressFraction: number;
  currentPage: number;
  chapters: readonly NativeTocChapterInput[];
  expandedPages: ReadonlySet<number>;
  closeLabel: string;
  emptyLabel: string;
}

/**
 * Flattens the hierarchical chapter list respecting `expandedPages` so Swift's
 * native `UITableView` renders the exact same visible tree as `TableOfContents`.
 */
export function buildVisibleTocItems(
  chapters: readonly NativeTocChapterInput[],
  expandedPages: ReadonlySet<number>,
): ReaderTocItemPayload[] {
  interface StackEntry {
    page: number;
    depth: number;
    parentPage?: number;
    hasChildren: boolean;
    item: NativeTocChapterInput;
  }
  const rows: StackEntry[] = [];
  const stack: StackEntry[] = [];
  for (const chapter of chapters) {
    while (stack.length > 0 && stack[stack.length - 1].depth >= chapter.depth) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent) parent.hasChildren = true;
    const entry: StackEntry = {
      page: chapter.page,
      depth: chapter.depth,
      parentPage: parent?.page,
      hasChildren: false,
      item: chapter,
    };
    rows.push(entry);
    stack.push(entry);
  }
  const byPage = new Map(rows.map((r) => [r.page, r]));
  const visible: ReaderTocItemPayload[] = [];
  for (const row of rows) {
    let parentPage = row.parentPage;
    let hidden = false;
    while (parentPage !== undefined) {
      if (!expandedPages.has(parentPage)) {
        hidden = true;
        break;
      }
      parentPage = byPage.get(parentPage)?.parentPage;
    }
    if (hidden) continue;
    visible.push({
      title: row.item.title,
      page: row.page,
      depth: row.depth,
      disabled: Boolean(row.item.disabled),
      hasChildren: row.hasChildren,
      expanded: row.hasChildren && expandedPages.has(row.page),
    });
  }
  return visible;
}

export function buildNativeTocSheetPayload(
  input: BuildNativeTocPayloadInput,
): SyncReaderTocSheetPayload {
  const clampedFrac = Number.isFinite(input.progressFraction)
    ? Math.max(0, Math.min(1, input.progressFraction))
    : 0;
  return {
    open: Boolean(input.open),
    title: input.title,
    countLabel: input.countLabel,
    bookTitle: input.bookTitle,
    chapterTitle: input.chapterTitle,
    progressText: input.progressText,
    progressFraction: Math.round(clampedFrac * 1000) / 1000,
    currentPage: input.currentPage,
    items: input.open ? buildVisibleTocItems(input.chapters, input.expandedPages) : [],
    closeLabel: input.closeLabel,
    emptyLabel: input.emptyLabel,
  };
}

let lastTocKey: string | null = null;
let lastTypographyKey: string | null = null;
let lastAiHeaderKey: string | null = null;

type PanelTransport = (
  command: "sync_reader_toc_sheet" | "sync_reader_typography_sheet" | "sync_reader_ai_header",
  payload: unknown,
) => Promise<void>;

let transportOverride: PanelTransport | null = null;

async function invokePanel(
  command: "sync_reader_toc_sheet" | "sync_reader_typography_sheet" | "sync_reader_ai_header",
  payload: unknown,
): Promise<void> {
  if (transportOverride) {
    await transportOverride(command, payload);
    return;
  }
  if (!isNativeChromeActive()) return;
  try {
    await invokeNativeChrome<void>(command, { payload });
  } catch {
    // Non-fatal: plugin unavailable on non-iOS or during teardown.
  }
}

export async function syncNativeReaderTocSheet(
  payload: SyncReaderTocSheetPayload,
): Promise<void> {
  if (!transportOverride && !isNativeChromeActive()) return;
  const key = JSON.stringify(payload);
  if (key === lastTocKey) return;
  lastTocKey = key;
  await invokePanel("sync_reader_toc_sheet", payload);
}

export async function syncNativeReaderTypographySheet(
  payload: SyncReaderTypographySheetPayload,
): Promise<void> {
  if (!transportOverride && !isNativeChromeActive()) return;
  const key = JSON.stringify(payload);
  if (key === lastTypographyKey) return;
  lastTypographyKey = key;
  await invokePanel("sync_reader_typography_sheet", payload);
}

export async function syncNativeReaderAiHeader(
  payload: SyncReaderAiHeaderPayload,
): Promise<void> {
  if (!transportOverride && !isNativeChromeActive()) return;
  const key = JSON.stringify(payload);
  if (key === lastAiHeaderKey) return;
  lastAiHeaderKey = key;
  await invokePanel("sync_reader_ai_header", payload);
}

/**
 * Synchronously posts a 120 Hz geometry frame for the AI panel's native
 * Liquid Glass header over WebKit's dedicated `lanternReaderSheet` channel.
 */
export function postNativeReaderSheetFrame(message: NativeReaderSheetFrameMessage): boolean {
  if (!isNativeChromeActive()) return false;
  if (typeof window === "undefined") return false;
  const webkit = (
    window as unknown as {
      webkit?: {
        messageHandlers?: {
          lanternReaderSheet?: { postMessage?: (body: unknown) => void };
        };
      };
    }
  ).webkit;
  const handler = webkit?.messageHandlers?.lanternReaderSheet;
  if (!handler || typeof handler.postMessage !== "function") return false;
  try {
    handler.postMessage({
      id: message.id,
      visible: message.visible,
      x: Math.round(message.x * 100) / 100,
      y: Math.round(message.y * 100) / 100,
      width: Math.round(message.width * 100) / 100,
      height: Math.round(message.height * 100) / 100,
      ...(message.alpha !== undefined ? { alpha: message.alpha } : null),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Immediately dismisses every native reader panel & floating AI header when
 * leaving `/reader/*` or starting the native book-close transition.
 */
export function closeAllNativeReaderPanelsImmediate(): void {
  if (!transportOverride && !isNativeChromeActive()) return;
  lastTocKey = null;
  lastTypographyKey = null;
  lastAiHeaderKey = null;
  postNativeReaderSheetFrame({ id: "ai", visible: false, x: 0, y: 0, width: 0, height: 0, alpha: 0 });
  void invokePanel("sync_reader_toc_sheet", { open: false });
  void invokePanel("sync_reader_typography_sheet", { open: false });
  void invokePanel("sync_reader_ai_header", { open: false });
}

export function subscribeNativeReaderTocAction(
  handler: (event: ReaderTocActionEvent) => void,
): Promise<() => void> {
  return addNativeChromeListener("readerTocAction", handler);
}

export function subscribeNativeReaderSettingsAction(
  handler: (event: ReaderSettingsActionEvent) => void,
): Promise<() => void> {
  return addNativeChromeListener("readerSettingsAction", handler);
}

export function subscribeNativeReaderAiHeaderAction(
  handler: (event: ReaderAiHeaderActionEvent) => void,
): Promise<() => void> {
  return addNativeChromeListener("readerAiHeaderAction", handler);
}

export const __nativeReaderPanelsTestHooks = {
  setTransportOverride(fn: PanelTransport | null) {
    transportOverride = fn;
  },
  reset() {
    transportOverride = null;
    lastTocKey = null;
    lastTypographyKey = null;
    lastAiHeaderKey = null;
  },
};

export default {
  postNativeReaderSheetFrame,
  subscribeNativeReaderAiHeaderAction,
  syncNativeReaderAiHeader,
};
