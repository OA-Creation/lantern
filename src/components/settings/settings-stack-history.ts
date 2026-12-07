/**
 * The phone settings stack's history, apart from the DOM so it can be tested
 * on its own. See settings-stack.ts.
 */

/** A still picture of a level: a deep clone of the screen and where it was scrolled. */
export interface ScreenSnapshot {
  readonly node: HTMLElement;
  readonly scrollTop: number;
}

export type StackDirection = "push" | "pop";

/**
 * The history the stack keeps: one entry per level, the key that names it and,
 * once something has been pushed over it, a snapshot to show under a drag back.
 */
export interface StackEntry {
  readonly key: string;
  snapshot: ScreenSnapshot | null;
}

/**
 * What a change of level is: back to a level still in the history is a pop,
 * anything else a push. `ancestors` are the levels above `key` by structure
 * (设置 › list › page). A push keeps the history when it starts with those
 * levels (a page inside a page stacks on its parent); otherwise — the first
 * level, a deep link, a link from one home into another (阅读辅助's 去设置 AI) —
 * the history starts again as the ancestors and the key, so the way back still
 * walks up one level at a time. Only a tap animates.
 */
export function nextHistory(
  history: readonly StackEntry[],
  key: string,
  ancestors: readonly string[],
  tapped: boolean,
): { history: StackEntry[]; direction: StackDirection | null } {
  const at = history.findIndex((entry) => entry.key === key);
  if (at >= 0 && at === history.length - 1) return { history: [...history], direction: null };
  if (at >= 0) return { history: history.slice(0, at + 1), direction: tapped ? "pop" : null };
  const direction = tapped && history.length > 0 ? "push" : null;
  const continues = ancestors.length > 0 && ancestors.every((ancestor, index) => history[index]?.key === ancestor);
  if (continues) return { history: [...history, { key, snapshot: null }], direction };
  return { history: [...ancestors, key].map((k) => ({ key: k, snapshot: null })), direction };
}
