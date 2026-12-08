/**
 * Finger-stashed reader selection quote.
 *
 * On coarse pointers the live DOM selection is dropped when the selection menu
 * closes so iOS system handles do not float above the AI sheet. That stashed
 * quote is only valid while the reader stays in the same chapter; changing
 * chapters retires it so opening AI later never brings back an old word.
 * (Not every relocate: docking the AI panel reflows the page and fires one.)
 */
export interface StashedSelectionQuote {
  text: string;
  cfi?: string;
  sentence?: string;
  previousSentence?: string;
  nextSentence?: string;
  focusWord?: string;
}

export interface StashedSelectionRef {
  current: StashedSelectionQuote | undefined;
}

export function clearStashedSelection(ref: StashedSelectionRef): void {
  ref.current = undefined;
}
