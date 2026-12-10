export interface WordFormsEntry {
  normalized_word: string;
  display_word: string;
  forms: string[];
  source: "model" | "user" | null;
  created_at: number;
  updated_at: number | null;
}

/**
 * Retired from Settings (D2): word-form matching runs automatically without
 * exposing a manual CSV table or batch AI fetch panel. Kept as a no-op export
 * for backward-compatible imports.
 */
export default function WordFormsManager() {
  return null;
}
