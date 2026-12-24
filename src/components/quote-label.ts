import type { AiSurface } from "./reader-interaction";

const LABELS: Record<AiSurface, string> = {
  answer: "aiPanel.quoteChip.replyLabel",
  lookup_card: "aiPanel.quoteChip.lookupCardLabel",
  explanation: "aiPanel.quoteChip.explanationLabel",
  translation: "aiPanel.quoteChip.translationLabel",
  person_card: "aiPanel.quoteChip.personCardLabel",
  reader_note: "aiPanel.quoteChip.noteLabel",
  reader_question: "aiPanel.quoteChip.questionLabel",
};

/** What the chip above the composer calls words that are not the book's. */
export function replyLabelKey(surface: AiSurface | undefined): string {
  return LABELS[surface ?? "answer"];
}

/** What goes along with the words but cannot be read off them: whose card, how
 *  the reader came to it, how far into the book it was written from. */
export function replyDetail({ surface, about }: { surface?: AiSurface; about?: string }): string {
  return surface === "person_card" && about ? ` · ${about}` : "";
}
