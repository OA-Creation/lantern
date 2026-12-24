import type { AiSurface } from "./reader-interaction";

const LABELS: Record<AiSurface, string> = {
  answer: "aiPanel.quoteChip.replyLabel",
  lookup_card: "aiPanel.quoteChip.lookupCardLabel",
  explanation: "aiPanel.quoteChip.explanationLabel",
  translation: "aiPanel.quoteChip.translationLabel",
};

/** What the chip above the composer calls words the AI wrote. */
export function replyLabelKey(surface: AiSurface | undefined): string {
  return LABELS[surface ?? "answer"];
}
