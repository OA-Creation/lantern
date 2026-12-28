import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { Book } from "./useBooks";
import {
  wholeBookMissingFileNotice,
  wholeBookNoModelNotice,
  wholeBookUnavailableNotice,
  type ShelfAutoActions,
} from "./useShelfAutoStatus";
import { chapterUnit } from "../utils/shelfChapters";

/** Get a book ready: some of its chapters, or all of it (`null`). */
export type PrepareBook = (book: Book, chapters: [number, number] | null) => void;

/**
 * 「整理这本书」 as every screen has it: when nothing comes of it, `notice` is
 * the sentence that says why.
 */
export function usePrepareBook(actions: ShelfAutoActions): { prepare: PrepareBook; notice: string | null } {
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

  return { prepare, notice };
}
