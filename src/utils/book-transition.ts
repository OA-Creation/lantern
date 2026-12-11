import type { CSSProperties } from "react";

/**
 * The cover ↔ reader transitions:
 * - `book-open` (O3 轻抬快进): the clicked cover wears `book-cover-lift` so it
 *   gives an in-place 100%→105% lift without stretching into the reader, while
 *   the reader arrives at 100% final layout size via `view-transition-name: book`.
 * - `book-close` (C1 飞回书架): the reader wears `book` and shrinks straight
 *   back into the exact cover (`continue` card or `grid`/`list` shelf slot)
 *   it was opened from; when that cover is off-screen, `route-history.ts`
 *   switches to `book-close-fallback` (in-place subtle shrink & fade).
 */
export const BOOK_TRANSITION_NAME = "book";
export const BOOK_COVER_LIFT_NAME = "book-cover-lift";

/** Worn by whatever the reader route paints first when a named element is needed. */
export const BOOK_TRANSITION_TARGET: CSSProperties = { viewTransitionName: BOOK_TRANSITION_NAME };

export type BookCoverSource = "continue" | "grid" | "list";

export interface BookCoverSnapshot {
  coverSrc: string | null;
  title: string;
  borderRadius: string;
}

export interface BookOpenOrigin {
  bookId: string;
  source: BookCoverSource | null;
}

let namedElement: HTMLElement | null = null;
let lastOpenedOrigin: BookOpenOrigin | null = null;
const coverSnapshotCache = new Map<string, BookCoverSnapshot>();
let warmedCoverImage: HTMLImageElement | null = null;

function parseCoverSource(raw: string | undefined): BookCoverSource | null {
  return raw === "continue" || raw === "grid" || raw === "list" ? raw : null;
}

function assignTransitionName(element: HTMLElement | null, name: string): void {
  if (namedElement && namedElement !== element) namedElement.style.viewTransitionName = "";
  namedElement = element;
  if (element) element.style.viewTransitionName = name;
}

function warmCoverImage(src: string | null): void {
  if (!src || typeof Image === "undefined") return;
  try {
    const img = new Image();
    img.decoding = "sync";
    img.src = src;
    warmedCoverImage = img;
  } catch {
    warmedCoverImage = null;
  }
}

export function setBookCoverSnapshot(bookId: string, snapshot: BookCoverSnapshot): void {
  if (!bookId) return;
  coverSnapshotCache.set(bookId, snapshot);
  warmCoverImage(snapshot.coverSrc);
}

export function getBookCoverSnapshot(bookId: string): BookCoverSnapshot | null {
  if (!bookId) return null;
  return coverSnapshotCache.get(bookId) ?? null;
}

/** Diagnostic / test helper: references the most recently pre-warmed cover image. */
export function getWarmedCoverImageSrc(): string | null {
  return warmedCoverImage?.src ?? null;
}

export function setLastOpenedBookOrigin(bookId: string, source: BookCoverSource | null): void {
  lastOpenedOrigin = { bookId, source };
}

export function getLastOpenedBookOrigin(): BookOpenOrigin | null {
  return lastOpenedOrigin;
}

/**
 * Pure target selector for `book-close` (Q3): fly back to the exact origin
 * (`continue` card or shelf `grid`/`list`) the book was opened from; if that
 * origin is off-screen, return `null` so the caller uses in-place shrink-fade
 * instead of flying to a different card. Without a recorded origin (e.g.
 * opened from BookDetails or command palette), pick the first visible cover.
 */
export function pickCloseCoverTarget<T extends { source: string | null; visible: boolean }>(
  candidates: readonly T[],
  preferredSource: BookCoverSource | null,
): T | null {
  if (preferredSource) {
    return candidates.find((candidate) => candidate.source === preferredSource && candidate.visible) ?? null;
  }
  return candidates.find((candidate) => candidate.visible) ?? null;
}

/** Whether a cover rect is at least partially inside the visible viewport. */
export function isRectInViewport(
  box: { width: number; height: number; top: number; bottom: number; left: number; right: number },
  viewportWidth: number,
  viewportHeight: number,
): boolean {
  return (
    box.width > 0
    && box.height > 0
    && box.bottom > 0
    && box.top < viewportHeight
    && box.right > 0
    && box.left < viewportWidth
  );
}

/**
 * Marks the cover the reader is opening from: records its origin (`continue` /
 * `grid` / `list`) for C1 close-back, and assigns `book-cover-lift` for O3's
 * in-place 100% → 105% lift feedback. Passing `null` clears any named element.
 */
export function nameBookCover(cover: HTMLElement | null): void {
  if (!cover) {
    assignTransitionName(null, "");
    return;
  }
  const bookId = cover.dataset.bookCover;
  if (bookId) {
    lastOpenedOrigin = {
      bookId,
      source: parseCoverSource(cover.dataset.coverSource),
    };
    const img = cover.querySelector<HTMLImageElement>("img");
    const coverSrc = img?.currentSrc || img?.getAttribute("src") || null;
    const title = img?.alt || cover.textContent?.trim() || "";
    const borderRadius = typeof getComputedStyle === "function" ? getComputedStyle(cover).borderRadius : "";
    setBookCoverSnapshot(bookId, { coverSrc, title, borderRadius });
  }
  assignTransitionName(cover, BOOK_COVER_LIFT_NAME);
}

/**
 * Name the reader for `book-close`: the page about to shrink back into its
 * cover. Prefers the outer route transition wrapper (`[data-reader-transition-target]`).
 */
export function nameReaderPage(): void {
  assignTransitionName(
    document.querySelector<HTMLElement>("[data-reader-transition-target]")
      ?? document.querySelector<HTMLElement>("[data-reader-shell]"),
    BOOK_TRANSITION_NAME,
  );
}

/**
 * Finds the visible shelf/continue cover element for `bookId`, respecting the
 * exact origin card the book was opened from (Q3). Returns `null` when that
 * origin is scrolled off-screen or not mounted on this route.
 */
export function findCloseCoverElement(bookId: string): HTMLElement | null {
  if (!bookId || typeof document === "undefined") return null;
  const covers = Array.from(
    document.querySelectorAll<HTMLElement>(`[data-book-cover="${CSS.escape(bookId)}"]`),
  );
  const preferredSource = lastOpenedOrigin?.bookId === bookId ? lastOpenedOrigin.source : null;
  const candidates = covers.map((el) => ({
    el,
    source: el.dataset.coverSource ?? null,
    visible: isRectInViewport(el.getBoundingClientRect(), window.innerWidth, window.innerHeight),
  }));
  return pickCloseCoverTarget(candidates, preferredSource)?.el ?? null;
}

/**
 * Name the cover of `bookId` that is on screen now, for `book-close` to land
 * on. Respects the origin card the book was opened from (Q3). Returns whether
 * a visible target cover was found.
 */
export function nameCoverOf(bookId: string): boolean {
  const target = findCloseCoverElement(bookId);
  if (target) {
    assignTransitionName(target, BOOK_TRANSITION_NAME);
    return true;
  }
  assignTransitionName(null, "");
  return false;
}
