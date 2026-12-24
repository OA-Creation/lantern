import type { RelationKind } from "./ego-layout";
import type { PersonGroup } from "./groups";

export const DASH: Record<RelationKind, string | undefined> = { stated: undefined, said: "7 5", inferred: "0.1 5" };

/** Keys that turn pages in the reader behind; on blank space in a graph they do nothing. */
export const PAGE_KEYS = new Set([" ", "PageUp", "PageDown", "Home", "End"]);

/** The ground and edge of a name, and the fill of a dot, for what its person is to the one in the middle. */
export const GROUP_CLASS: Record<PersonGroup, { name: string; dot: string }> = {
  elder: { name: "bg-group-elder border-group-elder-edge", dot: "fill-group-elder-edge" },
  peer: { name: "bg-group-peer border-group-peer-edge", dot: "fill-group-peer-edge" },
  younger: { name: "bg-group-younger border-group-younger-edge", dot: "fill-group-younger-edge" },
  partner: { name: "bg-group-partner border-group-partner-edge", dot: "fill-group-partner-edge" },
  friend: { name: "bg-group-friend border-group-friend-edge", dot: "fill-group-friend-edge" },
  foe: { name: "bg-group-foe border-group-foe-edge", dot: "fill-group-foe-edge" },
};

/** The look of somebody's name. Their colour stays through a selection; the rest changes. */
export function nameClass({ group, centre, selected, faded }: { group?: PersonGroup; centre: boolean; selected: boolean; faded: boolean }): string {
  const ground = centre ? "bg-accent-bg border-transparent" : group ? GROUP_CLASS[group].name : "bg-bg-surface border-border";
  const text = centre || (selected && !group) ? "text-accent-text" : faded ? group ? "text-text-secondary" : "text-text-muted" : "text-text-primary";
  return `rounded-menu border ${ground} ${text} ${selected ? "ring-2 ring-accent-text" : centre ? "" : "hover:border-accent-text"}`;
}
