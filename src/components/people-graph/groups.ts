import { otherEnd, type GraphRelation } from "./ego-layout.ts";

/** What somebody is to the person in the middle, in the order of the key. */
export const GROUPS = ["elder", "peer", "younger", "partner", "friend", "foe"] as const;
export type PersonGroup = (typeof GROUPS)[number];

/** Generations from `a` down to `b`, for the ties of one blood; `a` is the `type` of `b`. */
const DOWN: Record<string, number> = { parent: 1, grandparent: 2, sibling: 0, relative: 0 };
const isKin = ({ type }: GraphRelation) => type !== undefined && type in DOWN;
const isLove = ({ type }: GraphRelation) => type === "spouse" || type === "love";

type Ties = ReadonlyMap<string, readonly GraphRelation[]>;

/**
 * One person's relatives and how many generations below them each one stands.
 * It climbs first and only then goes down: a child's other parent is no
 * relative. A guess counts for the person it is about, and leads no further.
 */
function relativesOf(id: string, ties: Ties): Map<string, number> {
  const found = new Map([[id, 0]]);
  const seen = new Set([`${id} up`]);
  const queue = [{ id, generation: 0, climbing: true }];
  for (const step of queue) {
    for (const relation of ties.get(step.id) ?? []) {
      if (!isKin(relation) || (relation.kind === "inferred" && step.id !== id)) continue;
      const down = relation.a === step.id ? DOWN[relation.type!] : -DOWN[relation.type!];
      if (down < 0 && !step.climbing) continue;
      const other = otherEnd(relation, step.id);
      const climbing = step.climbing && down < 0;
      const key = climbing ? `${other} up` : other;
      if (seen.has(key)) continue;
      seen.add(key);
      const generation = step.generation + down;
      if (!found.has(other)) found.set(other, generation);
      if (relation.kind !== "inferred") queue.push({ id: other, generation, climbing });
    }
  }
  found.delete(id);
  return found;
}

/**
 * Everyone's group as seen from one person. Relatives are followed as far as
 * they go; friends and foes are only the person's own. Who has no such tie is
 * left out. It says nothing that the relations passed in don't.
 */
export function groupsAround(centreId: string, relations: readonly GraphRelation[]): Map<string, PersonGroup> {
  const ties = new Map<string, GraphRelation[]>();
  for (const relation of relations) {
    if (relation.a === relation.b) continue;
    for (const id of [relation.a, relation.b]) ties.set(id, [...ties.get(id) ?? [], relation]);
  }
  const groups = new Map<string, PersonGroup>();
  const add = (id: string, group: PersonGroup) => {
    if (id !== centreId && !groups.has(id)) groups.set(id, group);
  };
  const own = ties.get(centreId) ?? [];
  const partners = own.filter(isLove).map((relation) => otherEnd(relation, centreId));
  for (const id of partners) add(id, "partner");
  const relatives = relativesOf(centreId, ties);
  for (const [id, generation] of relatives) add(id, generation < 0 ? "elder" : generation > 0 ? "younger" : "peer");
  // A tie of one's own says more than one through somebody's marriage.
  for (const relation of own) {
    if (!isKin(relation) && !isLove(relation)) add(otherEnd(relation, centreId), relation.type === "enemy" ? "foe" : "friend");
  }
  for (const id of partners) for (const inLaw of relativesOf(id, ties).keys()) add(inLaw, "partner");
  for (const id of relatives.keys()) {
    for (const relation of ties.get(id) ?? []) {
      if (relation.type === "spouse" && relation.kind !== "inferred") add(otherEnd(relation, id), "partner");
    }
  }
  return groups;
}
