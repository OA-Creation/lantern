import type { ReadingMode } from "../../components/ReaderSettings";

/**
 * Fresh installs default to paginated reading everywhere — including phones
 * (with P2 cover turn animation, maple 2026-12-08). Existing installs keep
 * whatever mode they were already reading with (see `readingModeDefaultRows`).
 */
export function defaultReadingModeFor(isPhone?: boolean): ReadingMode {
  void isPhone;
  return "paginated";
}

/** A local marker: this device has already had its v1 reading-mode default settled (phones defaulted to scrolling). */
export const PREVIOUS_READING_MODE_DEFAULT_MARKER = "reading_mode_default_v1";

/** A local marker: this device has already had its v2 reading-mode default settled (phones default to paginated · cover). */
export const READING_MODE_DEFAULT_MARKER = "reading_mode_default_v2";

/**
 * The rows to write once on this device so that changing the phone default
 * does not change the reader under someone already reading.
 *
 * - An install that already picked `reading_mode` keeps it untouched.
 * - A phone install that ran under the v1 default (`reading_mode_default_v1`
 *   set, no explicit `reading_mode`) was reading in continuous scroll, so we
 *   preserve `"scrolling"` for it.
 * - A fresh install (or desktop/tablet) only gets the v2 marker and falls
 *   through to `defaultReadingModeFor` (`"paginated"`).
 * - `null` when v2 is already settled.
 */
export function readingModeDefaultRows(
  settings: Record<string, string | undefined>,
  isPhone = false,
): Record<string, string> | null {
  if (settings[READING_MODE_DEFAULT_MARKER]) return null;
  const picked = settings.reading_mode === "paginated" || settings.reading_mode === "scrolling";
  if (picked) return { [READING_MODE_DEFAULT_MARKER]: "1" };
  if (isPhone && settings[PREVIOUS_READING_MODE_DEFAULT_MARKER]) {
    return { reading_mode: "scrolling", [READING_MODE_DEFAULT_MARKER]: "1" };
  }
  return { [READING_MODE_DEFAULT_MARKER]: "1" };
}

/**
 * A PDF reads in continuous scroll unless the reader chose otherwise for that
 * book (maple, 2026-12-08): a PDF page is a fixed sheet, usually taller than a
 * landscape window at fit-width, and Preview and Acrobat both open PDFs
 * scrolling. Applied as the global layer under a PDF's own per-book row, so a
 * choice made in that book's panel is still kept — and so that choosing
 * 「翻页」 there is a difference from this default and gets stored.
 */
export function globalsForFormat(
  globals: Record<string, string>,
  format: string | null | undefined,
): Record<string, string> {
  return format === "pdf" ? { ...globals, reading_mode: "scrolling" } : globals;
}

/** A local marker: this phone has had its font size moved to the new default. */
export const PHONE_FONT_SIZE_MARKER = "phone_font_size_v1";

/**
 * Once per phone (2026-12-08): the reader used to shrink text to fit 25em per
 * line, which on a phone pinned every size above ~15px at 15px. Whatever size
 * was stored there never showed, so it is not a choice worth keeping — reset
 * the global size to the new phone default and drop each book's own size
 * (the caller clears those with `clear_local_book_setting`). `font_size` is
 * per-device and never synced, so this touches only this phone.
 */
export function phoneFontSizeRows(
  settings: Record<string, string | undefined>,
  isPhone: boolean,
  phoneDefault: number,
): Record<string, string> | null {
  if (!isPhone || settings[PHONE_FONT_SIZE_MARKER]) return null;
  return { font_size: String(phoneDefault), [PHONE_FONT_SIZE_MARKER]: "1" };
}
