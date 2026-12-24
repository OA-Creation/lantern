import type { RelationKind } from "./ego-layout";

export const DASH: Record<RelationKind, string | undefined> = { stated: undefined, said: "7 5", inferred: "0.1 5" };

/** Keys that turn pages in the reader behind; on blank space in a graph they do nothing. */
export const PAGE_KEYS = new Set([" ", "PageUp", "PageDown", "Home", "End"]);
