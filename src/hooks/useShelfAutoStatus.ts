import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { useSettings } from "./useSettings";
import { backgroundHold, type HoldableModel } from "../utils/backgroundHold";
import type { AiServiceFailure } from "../utils/aiFailure";

/** Mirrors the backend's `AutoState` (`commands/shelf_auto_status.rs`). */
export type ShelfAutoState = "queued" | "running" | "done" | "failed";

/** Mirrors `AutoItem`: one job for one book. */
export interface ShelfAutoItem {
  job: string;
  state: ShelfAutoState;
  /** Units finished and in all: chunks for the passage locators, chapters for a reading aid. */
  done?: number;
  total?: number;
  /** The error a stopped job stopped on, as the backend wrote it. */
  error?: string;
}

/** Mirrors `ShelfAutoStatus`. */
export interface ShelfAutoStatus {
  bookId: string;
  state: ShelfAutoState;
  items: ShelfAutoItem[];
}

/** What a card shows: the book's status, with background work held for the reader folded in. */
export interface ShelfAutoView extends ShelfAutoStatus {
  /** Background work as a whole is held (no balance, a refused key…): why. */
  hold: AiServiceFailure | null;
  /** Items finished. */
  finished: number;
}

/** Whether the shelf line should be drawn for this book at all. */
export function showsShelfAutoLine(view: ShelfAutoView | null, everOpened: boolean): view is ShelfAutoView {
  if (!view) return false;
  // A book being read goes back to its progress the moment it is done.
  return !(view.state === "done" && everOpened);
}

export const SHELF_AUTO_STATUS_EVENT = "shelf-auto-status";

export function listShelfAutoStatus(bookIds?: string[]): Promise<ShelfAutoStatus[]> {
  return invoke<ShelfAutoStatus[]>("list_shelf_auto_status", { bookIds: bookIds ?? null });
}

export function retryShelfAutoStatus(bookIds: string[]): Promise<void> {
  return invoke<void>("retry_shelf_auto_status", { bookIds });
}

/** The reader opened the book: 「整理好了」 has been seen. */
export function markShelfAutoStatusSeen(bookId: string): Promise<void> {
  return invoke<void>("mark_shelf_auto_status_seen", { bookId });
}

/**
 * The view of one book's status, with a hold applied. A book still working
 * while background work is held reads as stopped, for the hold's reason: it
 * is not going to move until the reader does something.
 */
export function shelfAutoView(status: ShelfAutoStatus, hold: AiServiceFailure | null): ShelfAutoView {
  const finished = status.items.filter((item) => item.state === "done").length;
  const held = hold && status.state !== "done" ? hold : null;
  return { ...status, state: held ? "failed" : status.state, hold: held, finished };
}

/**
 * The shelf's background-work status lines (docs/impls/home-ai-status.md).
 *
 * One call for the whole shelf, then one per book as `shelf-auto-status`
 * says that book moved — never a timer. A new import refreshes the lot.
 * Nothing is said unless the backend follows the book, which it only does
 * once a background model is chosen and a switch is on.
 *
 * When background work was held and is no longer (the reader topped up, or
 * the model answered again), the stopped books are queued again: that is
 * what the hold's own sentence promises.
 */
export function useShelfAutoStatus(): {
  statusOf: (bookId: string) => ShelfAutoView | null;
  retry: (bookId: string) => void;
} {
  const { settings } = useSettings();
  const backgroundId = settings.ai_background_profile_id;
  const [rows, setRows] = useState<Map<string, ShelfAutoStatus>>(new Map());
  const [hold, setHold] = useState<AiServiceFailure | null>(null);
  const rowsRef = useRef(rows);
  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  const reloadAll = useCallback(() => {
    listShelfAutoStatus()
      .then((list) => setRows(new Map(list.map((row) => [row.bookId, row]))))
      .catch(() => {});
  }, []);

  const reloadHold = useCallback(() => {
    if (!backgroundId) {
      setHold(null);
      return;
    }
    invoke<HoldableModel[]>("ai_list_profiles")
      .then((models) => setHold(backgroundHold(models, backgroundId)))
      .catch(() => {});
  }, [backgroundId]);

  useEffect(() => {
    if (!backgroundId) {
      setRows(new Map());
      return;
    }
    reloadAll();
    reloadHold();
  }, [backgroundId, reloadAll, reloadHold]);

  useEffect(() => {
    if (!backgroundId) return;
    let alive = true;
    const moved = listen<{ bookId: string }>(SHELF_AUTO_STATUS_EVENT, (event) => {
      const bookId = event.payload.bookId;
      listShelfAutoStatus([bookId])
        .then((list) => {
          if (!alive) return;
          setRows((current) => {
            const next = new Map(current);
            const row = list.find((item) => item.bookId === bookId);
            if (row) next.set(bookId, row);
            else next.delete(bookId);
            return next;
          });
          // A stop may be the model being held; a run may be it answering again.
          const row = list[0];
          if (!row || row.state !== "queued") reloadHold();
        })
        .catch(() => {});
    });
    const imported = listen("book-imported", () => reloadAll());
    return () => {
      alive = false;
      moved.then((stop) => stop());
      imported.then((stop) => stop());
    };
  }, [backgroundId, reloadAll, reloadHold]);

  // Held, then not: carry on where it stopped.
  const wasHeld = useRef(false);
  useEffect(() => {
    if (hold) {
      wasHeld.current = true;
      return;
    }
    if (!wasHeld.current) return;
    wasHeld.current = false;
    const stopped = [...rowsRef.current.values()].filter((row) => row.state === "failed").map((row) => row.bookId);
    if (stopped.length > 0) retryShelfAutoStatus(stopped).catch(() => {});
  }, [hold]);

  const statusOf = useCallback(
    (bookId: string) => {
      const row = rows.get(bookId);
      return row ? shelfAutoView(row, hold) : null;
    },
    [rows, hold],
  );

  const retry = useCallback(
    (bookId: string) => {
      reloadHold();
      retryShelfAutoStatus([bookId]).catch(() => {});
    },
    [reloadHold],
  );

  return { statusOf, retry };
}
