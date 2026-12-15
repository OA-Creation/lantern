/**
 * Native 120 Hz iPhone book-open & symmetric book-close transition bridge.
 *
 * Talks directly to `NativeBookTransitionOverlay.swift` over the main-thread
 * `window.webkit.messageHandlers.lanternBookTransition` channel (zero Rust IPC
 * hop), mirroring `DrawerGestureBridge.swift` and `PageTurnOverlay.swift`.
 *
 * Strictly inert on iPad, macOS, Windows, Linux, Android, and plain browsers:
 * Swift only registers `lanternBookTransition` on `UIDevice.userInterfaceIdiom == .phone`,
 * and JS also guards on `isNativeChromeActive() && isPhoneFormFactor()`.
 */

import { isPhoneFormFactor } from "../platform.ts";
import { isNativeChromeActive } from "./core.ts";

export interface NativeTransitionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type NativeBookTransitionMessage =
  | {
      t: "startOpen";
      token: number;
      bookId: string;
      sourceRect: NativeTransitionRect | null;
      cornerRadius: number;
      paperColor: string;
      coverPath: string | null;
      coverSrc: string | null;
      title: string;
      author: string;
      reducedMotion: boolean;
    }
  | {
      t: "updatePaperColor";
      token: number;
      paperColor: string;
    }
  | {
      t: "openReady";
      token: number;
      paperColor: string | null;
    }
  | {
      t: "startClose";
      token: number;
      bookId: string;
      paperColor: string;
      coverPath: string | null;
      coverSrc: string | null;
      title: string;
      author: string;
      cornerRadius: number;
      reducedMotion: boolean;
    }
  | {
      t: "commitClose";
      token: number;
      targetRect: NativeTransitionRect | null;
      cornerRadius: number;
      coverPath: string | null;
      coverSrc: string | null;
      title: string;
    }
  | {
      t: "cancel";
      token?: number;
    }
  | {
      t: "inspect";
    };

export interface NativeBookTransitionCallbacks {
  onOpenFrozen: (token: number) => void;
  onOpenFinished: (token: number) => void;
  onCloseFrozen: (token: number) => void;
  onCloseRevealTarget: (token: number) => void;
  onCloseFinished: (token: number) => void;
}

interface WebKitMessageHandler {
  postMessage(message: unknown): void;
}

export interface BookTransitionWindow extends Window {
  webkit?: {
    messageHandlers?: {
      lanternBookTransition?: WebKitMessageHandler;
    };
  };
  __lanternBookTransition?: NativeBookTransitionCallbacks;
  __lanternBookTransitionStats?: Record<string, unknown>;
}

/** Max wait for Swift's frame-0 snapshot freeze callback before mounting the next route anyway. */
export const NATIVE_FREEZE_FALLBACK_MS = 32;
/** Default upper bound waiting for `<Reader>`'s first page paint before fading the paper overlay. */
export const NATIVE_OPEN_READY_CAP_MS = 2500;
/** Extra slack past `readyTimeoutMs` before JS force-cleans a stuck open session. */
const NATIVE_OPEN_HARD_SLACK_MS = 900;
/** Hard upper bound for a native close session before JS force-cleans state. */
export const NATIVE_CLOSE_HARD_CAP_MS = 1800;
const DEFAULT_COVER_RADIUS_PX = 8;

let nextToken = 1;

interface ActiveNativeOpenSession {
  token: number;
  bookId: string;
  targetWindow: BookTransitionWindow;
  onFrozen: () => void;
  markReady: (backgroundColor?: string | null) => void;
  updatePaperColor: (color: string) => void;
  onFinished: () => void;
  cancel: () => void;
}

interface ActiveNativeCloseSession {
  token: number;
  bookId: string;
  targetWindow: BookTransitionWindow;
  onFrozen: () => void;
  onRevealTarget: () => void;
  onFinished: () => void;
  cancel: () => void;
}

let activeOpen: ActiveNativeOpenSession | null = null;
let activeClose: ActiveNativeCloseSession | null = null;

function resolveWindow(targetWindow?: BookTransitionWindow | null): BookTransitionWindow | null {
  if (targetWindow) return targetWindow;
  return typeof window !== "undefined" ? (window as BookTransitionWindow) : null;
}

/**
 * Parses a CSS `border-radius` string (e.g. `"4px 8px 8px 4px"` or `"8px"`)
 * into a single corner radius in points for UIKit's continuous corner curve.
 */
export function parseCornerRadiusPx(raw: string | null | undefined, fallback = DEFAULT_COVER_RADIUS_PX): number {
  if (!raw || typeof raw !== "string") return fallback;
  const matches = Array.from(raw.matchAll(/(\d+(?:\.\d+)?)px/g))
    .map((m) => Number.parseFloat(m[1]))
    .filter((v) => Number.isFinite(v) && v >= 0);
  if (matches.length === 0) return fallback;
  return Math.min(24, Math.max(...matches));
}

/**
 * True only on iPhone inside Tauri iOS where `NativeBookTransitionOverlay.swift`
 * has registered `window.webkit.messageHandlers.lanternBookTransition`.
 */
export function isNativeBookTransitionAvailable(targetWindow?: BookTransitionWindow | null): boolean {
  const win = resolveWindow(targetWindow);
  if (!win) return false;
  const handler = win.webkit?.messageHandlers?.lanternBookTransition;
  if (!handler || typeof handler.postMessage !== "function") return false;
  if (targetWindow) return true;
  return isNativeChromeActive() && isPhoneFormFactor();
}

export function postNativeBookTransitionMessage(
  message: NativeBookTransitionMessage,
  targetWindow?: BookTransitionWindow | null,
): boolean {
  const win = resolveWindow(targetWindow);
  const handler = win?.webkit?.messageHandlers?.lanternBookTransition;
  if (!handler || typeof handler.postMessage !== "function") return false;
  try {
    handler.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

function ensureCallbacksInstalled(win: BookTransitionWindow): void {
  if (win.__lanternBookTransition) return;
  win.__lanternBookTransition = {
    onOpenFrozen(token: number) {
      if (activeOpen && activeOpen.token === token) {
        activeOpen.onFrozen();
      }
    },
    onOpenFinished(token: number) {
      if (activeOpen && activeOpen.token === token) {
        activeOpen.onFinished();
      }
    },
    onCloseFrozen(token: number) {
      if (activeClose && activeClose.token === token) {
        activeClose.onFrozen();
      }
    },
    onCloseRevealTarget(token: number) {
      if (activeClose && activeClose.token === token) {
        activeClose.onRevealTarget();
      }
    },
    onCloseFinished(token: number) {
      if (activeClose && activeClose.token === token) {
        activeClose.onFinished();
      }
    },
  };
}

export function isNativeBookOpenActive(): boolean {
  return activeOpen !== null;
}

export function isNativeBookCloseActive(): boolean {
  return activeClose !== null;
}

export function syncNativeBookOpenPaperColor(bookId: string, color: string | null | undefined): void {
  if (!activeOpen || activeOpen.bookId !== bookId) return;
  if (typeof color !== "string" || !color.trim()) return;
  activeOpen.updatePaperColor(color.trim());
}

export function notifyNativeBookOpenReady(bookId: string, backgroundColor?: string | null): void {
  if (!activeOpen || activeOpen.bookId !== bookId) return;
  activeOpen.markReady(backgroundColor);
}

export function cancelNativeBookOpen(): void {
  activeOpen?.cancel();
  activeOpen = null;
}

export function cancelNativeBookClose(): void {
  activeClose?.cancel();
  activeClose = null;
}

export interface RunNativeBookOpenOptions {
  bookId: string;
  sourceRect: NativeTransitionRect | null;
  cornerRadius: number;
  paperColor: string;
  coverPath?: string | null;
  coverSrc?: string | null;
  title?: string;
  author?: string;
  reducedMotion?: boolean;
  updateRoute: () => Promise<void> | void;
  onFinish?: () => void;
  acquireIsolation?: () => () => void;
  readyTimeoutMs?: number;
  freezeFallbackMs?: number;
  targetWindow?: BookTransitionWindow | null;
}

/**
 * Starts a native 120 Hz Swift book-open transition on iPhone.
 *
 * Timeline:
 * 1. Frame 0: posts `startOpen` to Swift; Swift freezes the shelf with
 *    `WKWebView.resizableSnapshotView(afterScreenUpdates: false)` and mounts
 *    the expanding cover/paper card, then immediately calls `onOpenFrozen`.
 * 2. t ≈ 2–8 ms (capped at `freezeFallbackMs`): calls `updateRoute()` so
 *    `<Reader>` mounts and parses in parallel with the 120 Hz spring expansion.
 * 3. First-page paint (`notifyNativeBookOpenReady`) or `readyTimeoutMs` posts
 *    `openReady` to Swift, triggering the 100 ms paper cross-fade into prose.
 * 4. Swift removes the overlay and calls `onOpenFinished`.
 */
export function runNativeBookOpen({
  bookId,
  sourceRect,
  cornerRadius,
  paperColor,
  coverPath = null,
  coverSrc = null,
  title = "",
  author = "",
  reducedMotion = false,
  updateRoute,
  onFinish,
  acquireIsolation,
  readyTimeoutMs = NATIVE_OPEN_READY_CAP_MS,
  freezeFallbackMs = NATIVE_FREEZE_FALLBACK_MS,
  targetWindow,
}: RunNativeBookOpenOptions): boolean {
  cancelNativeBookOpen();
  cancelNativeBookClose();

  const win = resolveWindow(targetWindow);
  if (!win || !isNativeBookTransitionAvailable(targetWindow)) {
    return false;
  }

  ensureCallbacksInstalled(win);
  const token = nextToken++;
  const releaseIsolation = acquireIsolation ? acquireIsolation() : () => {};

  let disposed = false;
  let routeApplied = false;
  let readySent = false;

  const freezeTimer = setTimeout(() => {
    applyRoute();
  }, Math.max(0, freezeFallbackMs));

  const readyCapMs = Math.max(0, readyTimeoutMs);
  const readyTimer = setTimeout(() => {
    sendReady(null);
  }, readyCapMs);

  const hardStopTimer = setTimeout(() => {
    cleanup(true);
  }, readyCapMs + NATIVE_OPEN_HARD_SLACK_MS);

  const applyRoute = () => {
    if (routeApplied) return;
    routeApplied = true;
    clearTimeout(freezeTimer);
    try {
      void Promise.resolve(updateRoute()).catch(() => undefined);
    } catch {
      // Ignore synchronous route error so overlay still cleans up.
    }
  };

  const sendReady = (bgColor?: string | null) => {
    if (disposed || readySent) return;
    readySent = true;
    clearTimeout(readyTimer);
    const normalized = typeof bgColor === "string" && bgColor.trim() ? bgColor.trim() : null;
    postNativeBookTransitionMessage(
      { t: "openReady", token, paperColor: normalized },
      win,
    );
  };

  const cleanup = (notifyNativeCancel: boolean) => {
    if (disposed) return;
    disposed = true;
    clearTimeout(freezeTimer);
    clearTimeout(readyTimer);
    clearTimeout(hardStopTimer);
    // Preserve navigation ordering if cancelled before `onOpenFrozen` arrived.
    applyRoute();
    if (notifyNativeCancel) {
      postNativeBookTransitionMessage({ t: "cancel", token }, win);
    }
    releaseIsolation();
    if (activeOpen === session) activeOpen = null;
    onFinish?.();
  };

  const session: ActiveNativeOpenSession = {
    token,
    bookId,
    targetWindow: win,
    onFrozen() {
      if (disposed) return;
      applyRoute();
    },
    markReady(bgColor) {
      sendReady(bgColor);
    },
    updatePaperColor(color) {
      if (disposed) return;
      postNativeBookTransitionMessage({ t: "updatePaperColor", token, paperColor: color }, win);
    },
    onFinished() {
      cleanup(false);
    },
    cancel() {
      cleanup(true);
    },
  };
  activeOpen = session;

  const sent = postNativeBookTransitionMessage(
    {
      t: "startOpen",
      token,
      bookId,
      sourceRect,
      cornerRadius,
      paperColor,
      coverPath,
      coverSrc,
      title,
      author,
      reducedMotion,
    },
    win,
  );
  if (!sent) {
    cleanup(false);
    return false;
  }

  return true;
}

export interface CloseTargetResolution {
  targetRect: NativeTransitionRect | null;
  cornerRadius?: number;
  coverPath?: string | null;
  coverSrc?: string | null;
  title?: string;
  hideTarget?: () => () => void;
}

export interface RunNativeBookCloseOptions {
  bookId: string;
  paperColor: string;
  coverPath?: string | null;
  coverSrc?: string | null;
  title?: string;
  author?: string;
  cornerRadius?: number;
  reducedMotion?: boolean;
  updateRoute: () => Promise<void>;
  /** Called immediately after `updateRoute()` commits to measure the shelf cover's live position. */
  resolveTarget: () => CloseTargetResolution;
  onFinish?: () => void;
  acquireIsolation?: () => () => void;
  onBegin?: (fallbackTimeoutMs: number) => number;
  onSettle?: (generation: number) => void;
  freezeFallbackMs?: number;
  hardTimeoutMs?: number;
  targetWindow?: BookTransitionWindow | null;
}

/**
 * Starts a symmetric native 120 Hz Swift book-close transition on iPhone.
 *
 * Timeline:
 * 1. Frame 0: posts `startClose` to Swift; Swift freezes the live reader page
 *    and immediately begins melting prose into pure paper, calling `onCloseFrozen`.
 * 2. JS commits the shelf route behind the opaque paper layer and measures the
 *    target cover's current viewport rect (reflecting any scroll position).
 * 3. JS hides the DOM slot (preventing double cover) and posts `commitClose`.
 * 4. Swift springs the paper card back into the cover slot while revealing the
 *    cover, calls `onCloseRevealTarget` on landing, and removes the overlay one
 *    frame later (`onCloseFinished`).
 */
export function runNativeBookClose({
  bookId,
  paperColor,
  coverPath = null,
  coverSrc = null,
  title = "",
  author = "",
  cornerRadius = DEFAULT_COVER_RADIUS_PX,
  reducedMotion = false,
  updateRoute,
  resolveTarget,
  onFinish,
  acquireIsolation,
  onBegin,
  onSettle,
  freezeFallbackMs = NATIVE_FREEZE_FALLBACK_MS,
  hardTimeoutMs = NATIVE_CLOSE_HARD_CAP_MS,
  targetWindow,
}: RunNativeBookCloseOptions): boolean {
  cancelNativeBookOpen();
  cancelNativeBookClose();

  const win = resolveWindow(targetWindow);
  if (!win || !isNativeBookTransitionAvailable(targetWindow)) {
    return false;
  }

  ensureCallbacksInstalled(win);
  const token = nextToken++;
  const releaseIsolation = acquireIsolation ? acquireIsolation() : () => {};
  const generation = onBegin ? onBegin(hardTimeoutMs) : 0;

  let disposed = false;
  let routeStarted = false;
  let restoreHiddenTarget: (() => void) | null = null;

  const revealTarget = () => {
    if (!restoreHiddenTarget) return;
    const fn = restoreHiddenTarget;
    restoreHiddenTarget = null;
    try {
      fn();
    } catch {
      // Target may already be detached.
    }
  };

  const freezeTimer = setTimeout(() => {
    void startRouteAndCommit();
  }, Math.max(0, freezeFallbackMs));

  const hardStopTimer = setTimeout(() => {
    cleanup(true);
  }, Math.max(100, hardTimeoutMs));

  const waitForSettledLayout = async () => {
    const raf = win.requestAnimationFrame;
    if (typeof raf !== "function") return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(cap);
        resolve();
      };
      const cap = setTimeout(finish, 40);
      raf(() => raf(finish));
    });
  };

  const startRouteAndCommit = async () => {
    if (routeStarted) return;
    routeStarted = true;
    clearTimeout(freezeTimer);
    try {
      await updateRoute();
    } catch {
      cleanup(true);
      return;
    }
    if (disposed) return;

    // Wait up to 2 animation frames (hidden inside Swift's 90 ms prose-melt phase)
    // so any post-mount Home layout / native inset CSS variables settle before
    // measuring the target cover's final viewport rect.
    if (!reducedMotion) {
      await waitForSettledLayout();
      if (disposed) return;
    }

    const resolved = reducedMotion
      ? { targetRect: null }
      : resolveTarget();

    if (resolved.targetRect && resolved.hideTarget) {
      restoreHiddenTarget = resolved.hideTarget();
    }

    postNativeBookTransitionMessage(
      {
        t: "commitClose",
        token,
        targetRect: resolved.targetRect,
        cornerRadius: resolved.cornerRadius ?? cornerRadius,
        coverPath: resolved.coverPath ?? coverPath,
        coverSrc: resolved.coverSrc ?? coverSrc,
        title: resolved.title ?? title,
      },
      win,
    );
  };

  const cleanup = (notifyNativeCancel: boolean) => {
    if (disposed) return;
    disposed = true;
    clearTimeout(freezeTimer);
    clearTimeout(hardStopTimer);
    if (!routeStarted) {
      routeStarted = true;
      try {
        void Promise.resolve(updateRoute()).catch(() => undefined);
      } catch {
        // Ignore route error during forced cancel.
      }
    }
    revealTarget();
    if (notifyNativeCancel) {
      postNativeBookTransitionMessage({ t: "cancel", token }, win);
    }
    releaseIsolation();
    if (activeClose === session) activeClose = null;
    if (onSettle) onSettle(generation);
    onFinish?.();
  };

  const session: ActiveNativeCloseSession = {
    token,
    bookId,
    targetWindow: win,
    onFrozen() {
      if (disposed) return;
      void startRouteAndCommit();
    },
    onRevealTarget() {
      revealTarget();
    },
    onFinished() {
      cleanup(false);
    },
    cancel() {
      cleanup(true);
    },
  };
  activeClose = session;

  const sent = postNativeBookTransitionMessage(
    {
      t: "startClose",
      token,
      bookId,
      paperColor,
      coverPath,
      coverSrc,
      title,
      author,
      cornerRadius,
      reducedMotion,
    },
    win,
  );
  if (!sent) {
    cleanup(false);
    return false;
  }

  return true;
}

/** Triggers a native diagnostic snapshot written to `window.__lanternBookTransitionStats`. */
export function inspectNativeBookTransition(targetWindow?: BookTransitionWindow | null): boolean {
  return postNativeBookTransitionMessage({ t: "inspect" }, targetWindow);
}

/** Resets module-level active state and token counter (unit tests only). */
export function resetNativeBookTransitionForTests(): void {
  cancelNativeBookOpen();
  cancelNativeBookClose();
  nextToken = 1;
}
