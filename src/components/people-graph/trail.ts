import { personNow, type SavedPerson } from "./saved-relations.ts";

/**
 * The people who were in the middle, oldest first, by the ids they have now: two of them can have
 * turned out to be one, and one can be gone.
 */
export function trailNow(people: readonly SavedPerson[], trail: readonly string[]): string[] {
  const ids = trail.flatMap((id) => personNow(people, id)?.id ?? []);
  return ids.filter((id, index) => id !== ids[index - 1]);
}

/** Moves to somebody, or back when that is where the reader came from. */
export function stepTo(trail: readonly string[], id: string): string[] {
  if (trail[trail.length - 1] === id) return [...trail];
  return trail[trail.length - 2] === id ? trail.slice(0, -1) : [...trail, id];
}

/** Two people whose connection the reader asked for. */
export interface Way {
  from: string;
  to: string;
}

/** The same two by their ids now; null once they are one person, one is gone, or somebody else is in the middle. */
export function wayNow(people: readonly SavedPerson[], way: Way, centreId: string): Way | null {
  const [from, to] = [personNow(people, way.from)?.id, personNow(people, way.to)?.id];
  return from !== undefined && to !== undefined && from !== to && from === centreId ? { from, to } : null;
}
