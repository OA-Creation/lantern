import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";

import type { Book } from "./useBooks";
import {
  wholeBookMissingFileNotice,
  wholeBookNoModelNotice,
  wholeBookUnavailableNotice,
  type ChapterChoice,
  type ShelfAutoActions,
} from "./useShelfAutoStatus";
import { chapterUnit } from "../utils/shelfChapters";

/** Get a book ready: some of its chapters, or all of it (`null`). */
export type PrepareBook = (book: Book, chapters: [number, number] | null) => void;

/** 「选择章节…」 on a phone: which book it is for, and the sheet it opens. */
export interface ChapterChooser {
  /** Kept while the sheet leaves. */
  asked: { book: Book; choice: ChapterChoice } | null;
  open: boolean;
  ask: (book: Book, choice: ChapterChoice) => void;
  close: () => void;
  start: (chapters: [number, number] | null) => void;
}

/** A book's chapters to choose from, read again when `moment` changes. `null` until they are known. */
export function useChapterChoice(bookId: string | null, moment?: string): ChapterChoice | null {
  const [found, setFound] = useState<{ bookId: string; choice: ChapterChoice } | null>(null);
  useEffect(() => {
    if (!bookId) return;
    let disposed = false;
    invoke<ChapterChoice>("get_book_chapter_choice", { bookId })
      .then((choice) => { if (!disposed) setFound({ bookId, choice }); })
      .catch(() => {});
    return () => { disposed = true; };
  }, [bookId, moment]);
  return found?.bookId === bookId ? found.choice : null;
}

/**
 * 「整理这本书」 as every screen has it: when nothing comes of it, `notice` is
 * the sentence that says why.
 */
export function usePrepareBook(actions: ShelfAutoActions): { prepare: PrepareBook; notice: string | null; chooser: ChapterChooser } {
  const { t, i18n } = useTranslation();
  const [notice, setNotice] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const prepare = useCallback<PrepareBook>((book, chapters) => {
    const say = (message: string) => {
      setNotice(message);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setNotice(null), 3200);
    };
    if (book.available === false) return say(wholeBookUnavailableNotice(t, i18n.language));
    if (book.file_missing) return say(wholeBookMissingFileNotice(t, i18n.language));
    const outcome = chapters
      ? actions.prepareChapters(book.id, chapters[0], chapters[1])
      : actions.prepareWholeBook(book.id);
    if (outcome === "no_background_model") return say(wholeBookNoModelNotice(t, i18n.language));
    if (outcome === "queued") return;
    const pages = (book.render_format ?? book.format) === "pdf";
    outcome
      .then((any) => { if (!any) say(t("shelfAuto.range.nothingToDo", { unit: chapterUnit({ pages }, t) })); })
      .catch(() => say(t("shelfAuto.range.notYetReadable")));
  }, [actions, i18n.language, t]);

  const [asked, setAsked] = useState<ChapterChooser["asked"]>(null);
  const [open, setOpen] = useState(false);
  const chooser: ChapterChooser = {
    asked,
    open,
    ask: (book, choice) => { setAsked({ book, choice }); setOpen(true); },
    close: () => setOpen(false),
    start: (chapters) => {
      setOpen(false);
      if (asked) prepare(asked.book, chapters);
    },
  };

  return { prepare, notice, chooser };
}
