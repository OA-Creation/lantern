import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { Book } from "../hooks/useBooks";
import Dialog from "./ui/Dialog";
import Button from "./ui/Button";
import Spinner from "./ui/Spinner";

/**
 * A newly picked or dropped file whose hash differs from the shelf copy, yet
 * whose normalized title, author, and format uniquely match an existing book.
 * Mirrors the backend's `ReplaceCandidate` in `commands/books/import.rs`.
 */
export interface ReplaceCandidate {
  token: string;
  file_name: string;
  existing_book: Book;
  incoming_title: string;
  incoming_author: string;
  highlight_count: number;
  note_count: number;
}

export type ReplaceResolution = "replace_existing" | "import_as_new" | "cancel";

/** Author placeholders that add no useful signal when shown under a title. */
const PLACEHOLDER_AUTHORS = new Set([
  "unknown",
  "unknown author",
  "anonymous",
  "n/a",
  "none",
  "佚名",
  "未知",
  "未知作者",
  "不详",
]);

/** Whether an author string carries a real name worth displaying in the card. */
export function hasDisplayAuthor(author: string | null | undefined): boolean {
  const trimmed = author?.trim();
  if (!trimmed) return false;
  return !PLACEHOLDER_AUTHORS.has(trimmed.toLowerCase());
}

/**
 * Appends incoming candidates to the pending queue while deduplicating by
 * token (and by existing book + file name when dropped twice rapidly).
 */
export function enqueueReplaceCandidates(
  current: readonly ReplaceCandidate[],
  incoming: readonly ReplaceCandidate[] | undefined,
): ReplaceCandidate[] {
  if (!incoming || incoming.length === 0) return [...current];
  const next = [...current];
  for (const candidate of incoming) {
    const duplicate = next.some(
      (item) =>
        item.token === candidate.token ||
        (item.existing_book.id === candidate.existing_book.id &&
          item.file_name === candidate.file_name),
    );
    if (!duplicate) next.push(candidate);
  }
  return next;
}

/** Builds the concise preserved-activity summary segments for the dialog card. */
export function formatReplaceActivityParts(
  candidate: ReplaceCandidate,
  t: TFunction,
): string[] {
  const parts: string[] = [];
  if (candidate.existing_book.progress > 0) {
    parts.push(t("import.replaceProgress", { progress: candidate.existing_book.progress }));
  }
  if (candidate.highlight_count > 0) {
    parts.push(t("import.replaceHighlights", { count: candidate.highlight_count }));
  }
  if (candidate.note_count > 0) {
    parts.push(t("import.replaceNotes", { count: candidate.note_count }));
  }
  return parts;
}

export interface ReplaceBookDialogProps {
  candidate: ReplaceCandidate;
  queueIndex: number;
  queueTotal: number;
  busyAction: ReplaceResolution | null;
  error: string | null;
  onResolve: (action: ReplaceResolution) => void;
}

export default function ReplaceBookDialog({
  candidate,
  queueIndex,
  queueTotal,
  busyAction,
  error,
  onResolve,
}: ReplaceBookDialogProps) {
  const { t } = useTranslation();
  const busy = busyAction !== null;
  const activityParts = formatReplaceActivityParts(candidate, t);
  const showAuthor = hasDisplayAuthor(candidate.existing_book.author);

  return (
    <Dialog
      size="md"
      role="alertdialog"
      dismissible={!busy}
      aria-busy={busy}
      onClose={() => onResolve("cancel")}
      title={t("import.replaceTitle")}
      description={t("import.replaceDescription", { title: candidate.existing_book.title })}
      footerStart={
        queueTotal > 1 ? (
          <span className="text-caption text-text-muted">
            {t("import.replaceQueueCount", { current: queueIndex + 1, total: queueTotal })}
          </span>
        ) : undefined
      }
      footer={
        <>
          <Button
            type="button"
            variant="ghost"
            size="md"
            disabled={busy}
            onClick={() => onResolve("cancel")}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={busy}
            onClick={() => onResolve("import_as_new")}
          >
            {busyAction === "import_as_new" ? <Spinner size="md" /> : null}
            {t("import.replaceAsNew")}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="md"
            disabled={busy}
            onClick={() => onResolve("replace_existing")}
          >
            {busyAction === "replace_existing" ? <Spinner size="md" /> : null}
            {t("import.replaceConfirm")}
          </Button>
        </>
      }
    >
      <div className="space-y-2 rounded-card bg-bg-input p-4">
        <div className="min-w-0">
          <p className="truncate font-serif text-callout font-semibold text-text-primary">
            {candidate.existing_book.title}
          </p>
          {showAuthor && (
            <p className="mt-0.5 truncate text-caption text-text-secondary">
              {candidate.existing_book.author}
            </p>
          )}
        </div>
        <p className="text-caption text-text-secondary">
          {activityParts.length > 0
            ? activityParts.join(" · ")
            : t("import.replaceNoActivity")}
        </p>
        <p className="truncate text-caption text-text-muted">
          {t("import.replaceFile", { name: candidate.file_name })}
        </p>
      </div>
      {error && (
        <p role="alert" className="mt-3 text-caption text-danger-text">
          {error}
        </p>
      )}
    </Dialog>
  );
}
