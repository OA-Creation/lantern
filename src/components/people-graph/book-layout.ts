import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationNodeDatum } from "d3-force";
import { otherEnd, PILL_HEIGHT, type GraphPerson, type GraphRelation, type GraphSize, type Spot } from "./ego-layout.ts";

/** From this zoom on the words on the lines are shown too. */
export const WORDS_ZOOM = 1.4;
const CLOSEST = 2.5;
/** The sheet opens this close, where nearly everybody has a name. A small cast may fill the panel. */
const OPENING_ZOOM = 1.2;
const NAME_WIDTH = 150;
const GAP = 14;
/** Names are wide and low, so the sheet is pressed flat after everyone has settled as circles. */
const FLATTEN = 0.65;

export interface BookPerson extends Spot {
  person: GraphPerson;
  /** From this zoom on there is room for the name; further out the person is a dot. */
  namedFrom: number;
}

export interface BookLayout {
  /** The best connected first. Places are on the sheet, whose unit is a pixel at zoom 1. */
  people: ReadonlyMap<string, BookPerson>;
  relations: readonly GraphRelation[];
  /** People passed in who are tied to nobody yet: counted, not drawn. */
  alone: number;
}

/** Which part of the sheet is in view: the sheet's point in the middle of the panel, and the zoom. */
export interface Camera extends Spot {
  zoom: number;
}

/** The zoom from which two names no longer touch. */
function clearFrom(p: Spot, q: Spot): number {
  return Math.min((NAME_WIDTH + 4) / Math.abs(p.x - q.x), (PILL_HEIGHT + 4) / Math.abs(p.y - q.y));
}

/** Up to this many people stand closer together, so that more of them open in view. */
const SMALL_CAST = 40;
/** Up to this many people a line also keeps clear of everybody it does not concern; beyond it, that takes too long. */
const CLEAR_LINES_FOR = 160;

/** Pushes people out from under lines between others: such a line would seem to end at them. */
function offOthersLines(nodes: SimulationNodeDatum[], lines: readonly (readonly [number, number])[]) {
  return (alpha: number) => {
    // Still strong at the end, when the other forces have died down.
    const strength = Math.max(alpha, 0.5);
    for (const [i, j] of lines) {
      const [a, b] = [nodes[i], nodes[j]];
      const [dx, dy] = [b.x! - a.x!, b.y! - a.y!];
      const long = dx * dx + dy * dy || 1;
      for (const [k, node] of nodes.entries()) {
        if (k === i || k === j) continue;
        const along = ((node.x! - a.x!) * dx + (node.y! - a.y!) * dy) / long;
        if (along < 0.05 || along > 0.95) continue;
        const [offX, offY] = [node.x! - a.x! - along * dx, node.y! - a.y! - along * dy];
        // Straight on the line: to its left, always the same way.
        const far = Math.hypot(offX, offY);
        const [toX, toY] = far > 0.01 ? [offX / far, offY / far] : [-dy / Math.sqrt(long), dx / Math.sqrt(long)];
        // A name is wide and low, so a steep line needs more room beside it than a level one above it.
        const room = Math.abs(toX) * (NAME_WIDTH / 2) + Math.abs(toY) * (PILL_HEIGHT / 2 / FLATTEN) + GAP;
        if (far >= room) continue;
        const push = (room - far) * strength;
        node.vx! += toX * push;
        node.vy! += toY * push;
        for (const end of [a, b]) {
          end.vx! -= (toX * push) / 2;
          end.vy! -= (toY * push) / 2;
        }
      }
    }
  };
}

/**
 * Places everyone on one sheet, tied people near each other. The same input
 * always gives the same sheet. A relation whose person is not in `people` is
 * left out, as around one person, and the first relation of a pair wins.
 */
export function layoutBook(people: readonly GraphPerson[], relations: readonly GraphRelation[]): BookLayout {
  const known = new Map(people.map((person) => [person.id, person]));
  const pairs = new Map<string, GraphRelation>();
  const ties = new Map<string, number>();
  for (const relation of relations) {
    const key = [relation.a, relation.b].sort().join("\u0000");
    if (relation.a === relation.b || !known.has(relation.a) || !known.has(relation.b) || pairs.has(key)) continue;
    pairs.set(key, relation);
    for (const id of [relation.a, relation.b]) ties.set(id, (ties.get(id) ?? 0) + 1);
  }
  const drawn = [...pairs.values()];
  const nodes = [...known.values()].filter((person) => ties.has(person.id))
    .sort((p, q) => ties.get(q.id)! - ties.get(p.id)!)
    .map((person) => ({ id: person.id, person, x: undefined as number | undefined, y: undefined as number | undefined }));
  const place = new Map(nodes.map(({ id }, index) => [id, index]));
  const lines = nodes.length > CLEAR_LINES_FOR ? [] : drawn.map(({ a, b }) => [place.get(a)!, place.get(b)!] as const);
  const small = nodes.length <= SMALL_CAST;
  forceSimulation(nodes)
    .force("link", forceLink<(typeof nodes)[number], { source: string; target: string }>(
      drawn.map(({ a, b }) => ({ source: a, target: b })),
    ).id((node) => node.id).distance(small ? 150 : 180))
    .force("apart", forceManyBody().strength(small ? -200 : -500).distanceMax(900))
    .force("names", forceCollide((NAME_WIDTH + GAP) / 2 + 2).iterations(3))
    .force("lines", offOthersLines(nodes, lines))
    .force("x", forceX(0).strength(0.05))
    .force("y", forceY(0).strength(0.07))
    .stop()
    .tick(300);

  const placed = new Map<string, BookPerson>();
  for (const { person, x, y } of nodes) {
    const spot = { x: x!, y: y! * FLATTEN };
    let namedFrom = 0;
    for (const other of placed.values()) {
      const clear = clearFrom(spot, other);
      // Someone who is still a dot themselves at that zoom takes no room.
      if (clear > other.namedFrom) namedFrom = Math.max(namedFrom, clear);
    }
    placed.set(person.id, { person, ...spot, namedFrom: Math.min(namedFrom, CLOSEST) });
  }
  return { people: placed, relations: drawn, alone: known.size - placed.size };
}

export function onScreen(spot: Spot, camera: Camera, size: GraphSize): Spot {
  return { x: size.width / 2 + (spot.x - camera.x) * camera.zoom, y: size.height / 2 + (spot.y - camera.y) * camera.zoom };
}

/** 「回到…」 and the opening: one person in the middle. */
export function cameraOn({ x, y }: Spot): Camera {
  return { x, y, zoom: OPENING_ZOOM };
}

/** 「全部」: everyone in view, names included. */
export function cameraOnAll({ people }: BookLayout, size: GraphSize): Camera {
  if (people.size === 0) return { x: 0, y: 0, zoom: 1 };
  const spots = [...people.values()];
  const [left, right] = [Math.min(...spots.map((spot) => spot.x)), Math.max(...spots.map((spot) => spot.x))];
  const [top, bottom] = [Math.min(...spots.map((spot) => spot.y)), Math.max(...spots.map((spot) => spot.y))];
  const zoom = Math.min(
    OPENING_ZOOM,
    Math.max(1, size.width - NAME_WIDTH - 2 * GAP) / Math.max(1, right - left),
    Math.max(1, size.height - PILL_HEIGHT - 2 * GAP) / Math.max(1, bottom - top),
  );
  return { x: (left + right) / 2, y: (top + bottom) / 2, zoom };
}

/** Where the sheet opens: on everyone, if all their names fit, and else with the current person in the middle. */
export function openingCamera(book: BookLayout, size: GraphSize, current: Spot | undefined): Camera {
  const all = cameraOnAll(book, size);
  const named = Math.max(...[...book.people.values()].map(({ namedFrom }) => namedFrom));
  if (!current || named <= all.zoom) return all;
  // No closer than it takes to name everyone, so that as many as possible are in view.
  return { ...cameraOn(current), zoom: Math.min(OPENING_ZOOM, Math.max(all.zoom, named)) };
}

/** The camera moved just far enough for a name half off the panel to stand on it whole. */
export function bringIn(camera: Camera, spot: Spot, size: GraphSize, nameWidth: number): Camera {
  const { x, y } = onScreen(spot, camera, size);
  const inside = (value: number, half: number, length: number) => Math.max(half + GAP, Math.min(length - half - GAP, value));
  const dx = x - inside(x, nameWidth / 2, size.width);
  const dy = y - inside(y, PILL_HEIGHT / 2, size.height);
  return dx === 0 && dy === 0 ? camera : { x: camera.x + dx / camera.zoom, y: camera.y + dy / camera.zoom, zoom: camera.zoom };
}

/** Zooms by `factor` while the sheet stays put under one point of the panel. */
export function zoomedAt(camera: Camera, factor: number, point: Spot, size: GraphSize, furthest: number): Camera {
  const zoom = Math.min(CLOSEST, Math.max(Math.min(furthest, camera.zoom), camera.zoom * factor));
  const shift = 1 / camera.zoom - 1 / zoom;
  return { x: camera.x + (point.x - size.width / 2) * shift, y: camera.y + (point.y - size.height / 2) * shift, zoom };
}

/** Dragging the sheet by some pixels. Its middle never leaves the people, so nobody gets lost on empty paper. */
export function movedBy(camera: Camera, dx: number, dy: number, { people }: BookLayout): Camera {
  const spots = [...people.values()];
  const within = (value: number, all: number[]) => Math.max(Math.min(...all), Math.min(Math.max(...all), value));
  if (spots.length === 0) return camera;
  return {
    x: within(camera.x - dx / camera.zoom, spots.map((spot) => spot.x)),
    y: within(camera.y - dy / camera.zoom, spots.map((spot) => spot.y)),
    zoom: camera.zoom,
  };
}

export interface BookView {
  /** Names on the panel, in panel pixels. */
  named: Map<string, Spot>;
  /** People there is no room to name at this zoom. */
  dots: Map<string, Spot>;
  /** Lines with something in view. `quiet`: one end is only a dot. */
  lines: { relation: GraphRelation; from: Spot; to: Spot; quiet: boolean }[];
}

/**
 * What one camera shows. Somebody selected is always named, and so is everyone
 * tied to them as far as names fit; others who would touch those become dots.
 */
export function viewBook({ people, relations }: BookLayout, camera: Camera, size: GraphSize, selectedId: string | null): BookView {
  const spots = new Map([...people].map(([id, spot]) => [id, onScreen(spot, camera, size)]));
  const inView = ({ x, y }: Spot, margin: number) =>
    x > -margin && y > -margin && x < size.width + margin && y < size.height + margin;
  const own = relations.filter(({ a, b }) => a === selectedId || b === selectedId);
  const tied = new Set(own.map((relation) => otherEnd(relation, selectedId!)));
  const named = new Map<string, Spot>();
  const first = selectedId === null || !people.has(selectedId) ? [] : [selectedId, ...[...people.keys()].filter((id) => tied.has(id))];
  const fits = (spot: Spot) => first.every((id) => {
    const other = named.get(id);
    return !other || Math.abs(other.x - spot.x) >= NAME_WIDTH || Math.abs(other.y - spot.y) >= PILL_HEIGHT;
  });
  for (const id of first) if (fits(spots.get(id)!)) named.set(id, spots.get(id)!);
  for (const [id, { namedFrom }] of people) {
    if (!named.has(id) && !tied.has(id) && camera.zoom >= namedFrom && fits(spots.get(id)!)) named.set(id, spots.get(id)!);
  }
  const lines = relations
    .map((relation) => ({ relation, from: spots.get(relation.a)!, to: spots.get(relation.b)!, quiet: !named.has(relation.a) || !named.has(relation.b) }))
    .filter(({ from, to }) => Math.max(from.x, to.x) > 0 && Math.min(from.x, to.x) < size.width
      && Math.max(from.y, to.y) > 0 && Math.min(from.y, to.y) < size.height);
  const dots = new Map([...spots].filter(([id, spot]) => !named.has(id) && inView(spot, 4)));
  for (const [id, spot] of named) if (!inView(spot, NAME_WIDTH / 2)) named.delete(id);
  return { named, dots, lines };
}

/**
 * The words on lines nobody has selected. "Father" halfway along a line does
 * not say whose, so each word stands near the person it describes, and only a
 * word that is true both ways goes in the middle. No room, no word.
 */
export function wordsOnLines(
  { named, lines }: BookView,
  words: (relation: GraphRelation, seenFrom: string) => string,
): { key: string; word: string; spot: Spot }[] {
  const taken = [...named.values()].map((spot) => ({ ...spot, halfWidth: NAME_WIDTH / 2, halfHeight: PILL_HEIGHT / 2 }));
  const placed: { key: string; word: string; spot: Spot }[] = [];
  const place = (key: string, word: string, from: Spot, to: Spot, shares: number[]) => {
    const halfWidth = Math.min(NAME_WIDTH, word.length * 12 + 12) / 2;
    for (const share of shares) {
      const spot = { x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share };
      if (taken.some((box) => Math.abs(box.x - spot.x) < box.halfWidth + halfWidth && Math.abs(box.y - spot.y) < box.halfHeight + 10)) continue;
      taken.push({ ...spot, halfWidth, halfHeight: 10 });
      placed.push({ key, word, spot });
      return;
    }
  };
  for (const { relation, from, to, quiet } of lines) {
    if (quiet) continue;
    const [ofB, ofA] = [words(relation, relation.a), words(relation, relation.b)];
    if (ofA === ofB) place(relation.id, ofA, from, to, [0.5, 0.42, 0.58]);
    else {
      place(`${relation.id}-b`, ofB, from, to, [0.72, 0.66, 0.6]);
      place(`${relation.id}-a`, ofA, from, to, [0.28, 0.34, 0.4]);
    }
  }
  return placed;
}
