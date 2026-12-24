import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useGesture } from "@use-gesture/react";
import { useTranslation } from "react-i18next";
import { motionDuration, motionEasing, prefersReducedMotion } from "../motion";
import Button from "../ui/Button";
import {
  bringIn,
  cameraOn,
  cameraOnAll,
  layoutBook,
  movedBy,
  onScreen,
  openingCamera,
  viewBook,
  wordsOnLines,
  WORDS_ZOOM,
  zoomedAt,
  type Camera,
} from "./book-layout";
import {
  layoutSelection,
  otherEnd,
  personToward,
  pillWidth,
  PILL_HEIGHT,
  type GraphPerson,
  type GraphRelation,
  type GraphSize,
  type Spot,
} from "./ego-layout";
import { DetailsButton, GroupKey, LineKinds, PillName } from "./graph-parts";
import { DASH, GROUP_CLASS, nameClass, PAGE_KEYS } from "./graph-constants";
import { groupsAround } from "./groups";
import { useRelationWords } from "./relation-words";
import { useLetGo } from "./use-let-go";

interface BookGraphProps {
  /** Whose surroundings the sheet opens on. */
  currentId?: string;
  /** Already cut at the reading position, unless the reader asked for the whole book. */
  people: readonly GraphPerson[];
  relations: readonly GraphRelation[];
  onOpenPerson: (id: string) => void;
  /** How somebody is connected to the current person. */
  onPath: (id: string) => void;
  onOpenRelation: (id: string) => void;
}

const STEP = 1.4;
const at = ({ x, y }: Spot) => `translate(${x}px, ${y}px) translate(-50%, -50%)`;

/**
 * Everyone at once, on a sheet to drag and zoom. Text keeps its size: zooming
 * in moves people apart, which makes room for more names and then for the words
 * on the lines. A tap selects, as around one person, and moves nothing.
 */
export function BookGraph({ currentId, people, relations, onOpenPerson, onPath, onOpenRelation }: BookGraphProps) {
  const { t } = useTranslation();
  const { words } = useRelationWords();
  const hintId = useId();
  const stage = useRef<HTMLDivElement>(null);
  const pills = useRef(new Map<string, HTMLButtonElement>());
  const flight = useRef<Animation | null>(null);
  const [size, setSize] = useState<GraphSize | null>(null);
  const [moved, setCamera] = useState<Camera | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  // Placing hundreds of people takes a while: the same content in new arrays must not do it again.
  const content = useMemo(() => JSON.stringify([people, relations]), [people, relations]);
  const book = useMemo(() => layoutBook(...JSON.parse(content) as [GraphPerson[], GraphRelation[]]), [content]);

  const current = currentId === undefined ? undefined : book.people.get(currentId);
  const groups = useMemo(() => (currentId === undefined ? new Map() as ReturnType<typeof groupsAround> : groupsAround(currentId, relations)), [currentId, relations]);
  const all = size && cameraOnAll(book, size);
  const home = size && openingCamera(book, size, current);
  const camera = moved ?? home;
  const selectedId = picked !== null && book.people.has(picked) ? picked : null;
  const view = size && camera ? viewBook(book, camera, size, selectedId) : null;

  useLayoutEffect(() => {
    const element = stage.current!;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element;
      if (width > 0 && height > 0) {
        setSize((last) => (last?.width === width && last.height === height ? last : { width, height }));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const land = () => {
    flight.current?.cancel();
    flight.current = null;
  };
  useEffect(() => land, []);

  /** Goes there in one move; a finger on the sheet stops it. */
  const flyTo = (to: Camera) => {
    land();
    if (!camera || prefersReducedMotion() || typeof Animation === "undefined") {
      setCamera(to);
      return;
    }
    const from = camera;
    // The opening camera stands on the current person, who may change before the first step.
    setCamera(from);
    const clock = new Animation(new KeyframeEffect(null, null, {
      duration: motionDuration("base"), easing: motionEasing("out-soft"), fill: "forwards",
    }));
    clock.finished.catch(() => undefined);
    clock.play();
    flight.current = clock;
    const step = () => {
      if (flight.current !== clock) return;
      const progress = clock.effect?.getComputedTiming().progress ?? 0;
      if (progress >= 1) {
        flight.current = null;
        setCamera(to);
        return;
      }
      const between = (a: number, b: number) => a + (b - a) * progress;
      setCamera({ x: between(from.x, to.x), y: between(from.y, to.y), zoom: from.zoom * (to.zoom / from.zoom) ** progress });
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  const furthest = all?.zoom ?? 1;
  const change = (next: (last: Camera) => Camera) => {
    land();
    if (home) setCamera((last) => next(last ?? home));
  };
  useGesture({
    onDrag: ({ delta: [dx, dy], pinching, cancel, tap }) => {
      if (pinching) cancel();
      else if (!tap) change((last) => movedBy(last, dx, dy, book));
    },
    onWheel: ({ event, delta: [dx, dy], last: over }) => {
      event.preventDefault();
      // The end of a scroll comes with the last event once more.
      if (over) return;
      if (!event.ctrlKey) {
        change((last) => movedBy(last, -dx, -dy, book));
        return;
      }
      // A trackpad pinch in Chromium, or Ctrl with a mouse wheel, whose notches are far bigger.
      const box = stage.current!.getBoundingClientRect();
      const point = { x: event.clientX - box.left, y: event.clientY - box.top };
      const factor = Math.exp(-Math.max(-30, Math.min(30, event.deltaY)) / 100);
      if (size) change((last) => zoomedAt(last, factor, point, size, furthest));
    },
    onPinch: ({ event, origin: [x, y], movement: [scale], first, memo }) => {
      event.preventDefault();
      const box = stage.current!.getBoundingClientRect();
      const point = { x: x - box.left, y: y - box.top };
      const before = first || !memo ? { scale: 1, point } : memo as { scale: number; point: Spot };
      if (size) {
        change((last) => movedBy(
          zoomedAt(last, scale / before.scale, point, size, furthest),
          point.x - before.point.x, point.y - before.point.y, book,
        ));
      }
      return { scale, point };
    },
  }, {
    target: stage,
    eventOptions: { passive: false },
    drag: { filterTaps: true, pointer: { capture: false, keys: false } },
    pinch: { pinchOnWheel: false },
  });

  const zoomBy = (factor: number) => {
    if (camera && size) flyTo(zoomedAt(camera, factor, { x: size.width / 2, y: size.height / 2 }, size, furthest));
  };
  const focusPerson = (id: string) => pills.current.get(id)?.focus({ preventScroll: true });
  useLetGo(selectedId !== null, stage, () => {
    focusPerson(selectedId!);
    setPicked(null);
  });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !view || !camera || !size) return;
    if (event.key === "+" || event.key === "=") zoomBy(STEP);
    else if (event.key === "-") zoomBy(1 / STEP);
    else if (event.key.startsWith("Arrow")) {
      const from = (event.target as HTMLElement).dataset.person ?? selectedId ?? currentId;
      const next = from !== undefined && view.named.has(from) ? personToward(view.named, from, event.key) : view.named.keys().next().value;
      if (next !== undefined) {
        focusPerson(next);
        const { x, y } = view.named.get(next)!;
        const [edgeX, edgeY] = [pillWidth(size.width) / 2, PILL_HEIGHT / 2];
        if (x < edgeX || y < edgeY || x > size.width - edgeX || y > size.height - edgeY) flyTo({ ...book.people.get(next)!, zoom: camera.zoom });
      }
    } else if (event.target !== event.currentTarget || !PAGE_KEYS.has(event.key)) return;
    // The reader behind turns pages with these keys.
    event.preventDefault();
    event.stopPropagation();
  };

  /** The card opens, and its person moves to the middle at the same time. */
  const openPerson = (id: string) => {
    if (camera) flyTo({ ...book.people.get(id)!, zoom: camera.zoom });
    onOpenPerson(id);
  };
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const pressed = event.target as Element;
    const pill = pressed.closest<HTMLElement>("[data-person]");
    const id = pill?.dataset.person ?? pressed.closest<SVGElement>("[data-dot]")?.dataset.dot;
    if (id === undefined) {
      if (pressed === event.currentTarget) setPicked(null);
      return;
    }
    // WebKit does not focus a button on click.
    pill?.focus({ preventScroll: true });
    if (id === selectedId) {
      openPerson(id);
      return;
    }
    setPicked(id);
    if (!camera || !size) return;
    // Half off the panel there is no room beside them for the button.
    const whole = bringIn(camera, book.people.get(id)!, size, pillWidth(size.width));
    if (whole !== camera) flyTo(whole);
  };

  // Someone can be dragged off the panel while the keyboard is on them.
  const pillRef = useCallback((pill: HTMLButtonElement) => {
    const id = pill.dataset.person!;
    pills.current.set(id, pill);
    return () => {
      if (pill === document.activeElement) stage.current?.focus({ preventScroll: true });
      pills.current.delete(id);
    };
  }, []);

  // The buttons about the selection come and go one by one, perhaps while the keyboard is on them.
  const extraRef = useCallback((extra: HTMLSpanElement) => () => {
    if (extra.contains(document.activeElement)) stage.current?.focus({ preventScroll: true });
  }, []);

  const touches = ({ a, b }: GraphRelation) => a === selectedId || b === selectedId;
  const own = selectedId === null ? [] : book.relations.filter(touches);
  const related = new Set(own.map((relation) => otherEnd(relation, selectedId!)));
  const selectedSpot = selectedId !== null ? view?.named.get(selectedId) : undefined;
  const buttonShown = size && camera && selectedSpot
    && selectedSpot.x > 0 && selectedSpot.y > 0 && selectedSpot.x < size.width && selectedSpot.y < size.height;
  const ownLines = own.map((relation) => ({ relation, word: words(relation, selectedId!) }));
  const placed = buttonShown ? layoutSelection({
    size,
    dots: new Set([...related].filter((id) => !view!.named.has(id))),
    spots: new Map([...view!.named, ...[...related].map((id) => [id, onScreen(book.people.get(id)!, camera, size)] as const)]),
  }, selectedId!, ownLines) : null;
  const lineWords = placed
    ? ownLines.flatMap(({ relation, word }, index) => placed.words[index] ? [{ key: relation.id, word, spot: placed.words[index] }] : [])
    : selectedId === null && view && camera!.zoom >= WORDS_ZOOM ? wordsOnLines(view, words) : [];
  const readable = ({ relation }: { relation: GraphRelation }) => {
    const spot = view!.named.get(otherEnd(relation, selectedId!));
    return !!spot && spot.x > 0 && spot.y > 0 && spot.x < size!.width && spot.y < size!.height;
  };
  const underName = new Map(placed ? ownLines.filter((line, index) => !placed.words[index] && readable(line))
    .map(({ relation, word }) => [otherEnd(relation, selectedId!), word]) : []);
  // Neither the line nor a name has room for the word: the row below says it.
  const elsewhere = ownLines.filter((line, index) => placed && !placed.words[index] && !readable(line))
    .map(({ relation, word }) => ({ id: relation.id, name: book.people.get(otherEnd(relation, selectedId!))!.person.name, word }));
  const tabStop = [selectedId, currentId, view?.named.keys().next().value].find((id) => typeof id === "string" && view?.named.has(id));

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1">
        <div
          ref={stage}
          role="group"
          data-graph-stage=""
          tabIndex={-1}
          aria-label={t("peopleGraph.bookLabel")}
          aria-describedby={hintId}
          className="absolute inset-0 cursor-grab touch-none select-none overflow-hidden outline-none active:cursor-grabbing"
          onKeyDown={onKeyDown}
          onScroll={({ currentTarget }) => {
            // The browser scrolls a half-hidden name into view when it gets the keyboard; here only the camera moves.
            currentTarget.scrollTop = 0;
            currentTarget.scrollLeft = 0;
          }}
          onClick={onClick}
        >
          {view && camera ? (
            <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full">
              {view.lines.map(({ relation, from, to, quiet }) => {
                const ends = { x1: from.x, y1: from.y, x2: to.x, y2: to.y };
                const mine = touches(relation);
                return (
                  <g key={relation.id} className={mine ? "stroke-accent-text" : selectedId === null && !quiet ? "stroke-text-muted" : "stroke-border"}>
                    <line {...ends} strokeWidth={relation.kind === "inferred" ? 2.2 : mine ? 1.6 : 1} strokeDasharray={DASH[relation.kind]} strokeLinecap="round" />
                    {mine || (selectedId === null && !quiet && camera.zoom >= 1) ? (
                      <line {...ends} stroke="transparent" strokeWidth={16} className="pointer-events-auto cursor-pointer" onClick={() => onOpenRelation(relation.id)} />
                    ) : null}
                  </g>
                );
              })}
              {[...view.dots].map(([id, { x, y }]) => (
                <g key={id} data-dot={id} className="pointer-events-auto cursor-pointer">
                  <circle cx={x} cy={y} r={14} fill="transparent" />
                  <circle cx={x} cy={y} r={4} className={related.has(id) ? "fill-accent-text" : groups.has(id) ? GROUP_CLASS[groups.get(id)!].dot : "fill-text-muted"} />
                </g>
              ))}
            </svg>
          ) : null}
          {view && size ? [...view.named].map(([id, spot]) => {
            const { person } = book.people.get(id)!;
            const selected = id === selectedId;
            const group = groups.get(id);
            const label = [person.name, group && t(`peopleGraph.group.${group}`), underName.get(id)].filter(Boolean).join(" · ");
            const faded = selectedId !== null && !selected && !related.has(id);
            return (
              <button
                key={id}
                ref={pillRef}
                type="button"
                data-person={id}
                tabIndex={id === tabStop ? 0 : -1}
                aria-pressed={selected}
                aria-current={id === currentId || undefined}
                aria-label={label}
                title={label}
                className={`absolute left-0 top-0 flex flex-col items-center justify-center px-1 ${nameClass({ group, centre: id === currentId, selected, faded })}`}
                style={{ width: pillWidth(size.width), height: PILL_HEIGHT, transform: at(spot) }}
              >
                <PillName>{person.name}</PillName>
                {underName.has(id) ? <span className="max-w-full truncate text-caption font-medium text-text-primary">{underName.get(id)}</span> : null}
              </button>
            );
          }) : null}
          {lineWords.map(({ key, word, spot }) => (
            <span
              key={key}
              aria-hidden="true"
              className={`pointer-events-none absolute left-0 top-0 truncate rounded-full bg-bg-surface px-1.5 text-caption ${selectedId === null ? "text-text-muted" : "text-accent-text"}`}
              style={{ maxWidth: pillWidth(size!.width), transform: at(spot) }}
            >
              {word}
            </span>
          ))}
          {placed && selectedId !== null ? (
            <DetailsButton
              key={selectedId}
              person={book.people.get(selectedId)!.person}
              style={placed.details}
              onOpenPerson={openPerson}
            />
          ) : null}
        </div>
      </div>
      <p id={hintId} className="sr-only">{t("peopleGraph.bookKeys")}</p>
      {/* One line that scrolls: a second one would change the size of the sheet under a selection. */}
      <div className="flex shrink-0 items-center gap-2 overflow-x-auto px-4 pt-3 [&>*]:shrink-0">
        <Button size="sm" variant="secondary" aria-label={t("peopleGraph.closer")} onClick={() => zoomBy(STEP)}>+</Button>
        <Button size="sm" variant="secondary" aria-label={t("peopleGraph.further")} onClick={() => zoomBy(1 / STEP)}>−</Button>
        <Button size="sm" variant="secondary" onClick={() => all && flyTo(all)}>{t("peopleGraph.all")}</Button>
        {selectedId !== null ? (
          <>
            {current && selectedId !== currentId ? (
              <span ref={extraRef}>
                <Button size="sm" variant="secondary" onClick={() => onPath(selectedId)}>{t("peopleGraph.pathTo", { name: current.person.name })}</Button>
              </span>
            ) : null}
            {elsewhere.map(({ id, name, word }) => (
              <span key={id} ref={extraRef}>
                <button type="button" className="tap-44 cursor-pointer text-caption text-text-secondary hover:text-accent-text" onClick={() => onOpenRelation(id)}>
                  {name}
                  <span className="ml-1 text-text-muted">{word}</span>
                </button>
              </span>
            ))}
          </>
        ) : current ? (
          <Button size="sm" variant="secondary" onClick={() => flyTo(cameraOn(current))}>{t("peopleGraph.backToCurrent", { name: current.person.name })}</Button>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-caption text-text-muted">
        <GroupKey shown={new Set(groups.values())} />
        <LineKinds />
        {book.alone > 0 ? <span>{t("peopleGraph.unconnected", { count: book.alone })}</span> : null}
        {view && view.dots.size > 0 ? <span>{t("peopleGraph.dots")}</span> : null}
      </div>
    </div>
  );
}
