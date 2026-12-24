import type { AiSurface } from "./reader-interaction";

const LABELS: Record<AiSurface, string> = {
  answer: "aiPanel.quoteChip.replyLabel",
  lookup_card: "aiPanel.quoteChip.lookupCardLabel",
  explanation: "aiPanel.quoteChip.explanationLabel",
  translation: "aiPanel.quoteChip.translationLabel",
  reader_note: "aiPanel.quoteChip.noteLabel",
  reader_question: "aiPanel.quoteChip.questionLabel",
};

/** What the chip above the composer calls words that are not the book's. */
export function replyLabelKey(surface: AiSurface | undefined): string {
  return LABELS[surface ?? "answer"];
}
