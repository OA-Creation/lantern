import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useIsNarrow } from "../../hooks/useIsNarrow";
import { ArrowLeft, X } from "../icons.ts";
import { Presence } from "../presence";
import BottomSheet from "../ui/BottomSheet";
import Button from "../ui/Button";
import Segmented from "../ui/Segmented";
import Spinner from "../ui/Spinner";
import { useKeyLayer } from "../use-key-layer";
import { BookGraph } from "./BookGraph";
import { PeopleGraph } from "./PeopleGraph";
import { PeoplePath } from "./PeoplePath";
import { useRelationWords } from "./relation-words";
import { personNow, toGraph, type SavedPeopleRelations, type SavedRelation } from "./saved-relations";
import { stepTo, trailNow, wayNow, type Way } from "./trail";

interface PeopleGraphPanelProps {
  open: boolean;
  onClose: () => void;
  /** Whom it opens on, and moves to with every new object. Null only while it is closed. */
  focus: { personId: string } | null;
  /** Null until the first read is done. A later read may replace it while the panel is open. */
  saved: SavedPeopleRelations | null;
  /** The first read failed. */
  onRetry?: () => void;
  onOpenPerson: (id: string) => void;
  /** 「看这一句」: go to where the book shows this tie. Resolves false when it could not be found. */
  onShowSentence: (relation: SavedRelation) => Promise<boolean>;
}

type View = "near" | "all";

/**
 * The relationship graph beside the person card: around one person, or
 * everyone met so far. It floats over the page in the nearest positioned box,
 * so opening it moves no text; on a phone it is a sheet.
 */
export function PeopleGraphPanel(props: PeopleGraphPanelProps) {
  const { t } = useTranslation();
  const narrow = useIsNarrow();
  const { open, onClose } = props;
  useKeyLayer(open && !narrow, { onEscape: onClose });
  const close = (
    <button
      type="button"
      aria-label={t("common.close")}
      onClick={onClose}
      className="tap-44 grid size-7 place-items-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary"
    >
      <X size={16} />
    </button>
  );
  if (narrow) {
    return (
      <BottomSheet open={open} onClose={onClose} title={t("peopleGraph.title")} detents initialDetent="full" scroll={false} inline>
        <Graphs {...props} corner={close} />
      </BottomSheet>
    );
  }
  return (
    <Presence open={open}>
      <section
        aria-label={t("peopleGraph.title")}
        className="motion-float surface-menu pointer-events-auto absolute inset-y-4 right-4 z-30 flex w-[min(760px,calc(100%_-_32px))] flex-col overflow-hidden"
      >
        <div className="flex h-[45px] shrink-0 items-center justify-between pl-4 pr-3">
          <h2 className="text-callout font-semibold text-text-primary">{t("peopleGraph.title")}</h2>
          {close}
        </div>
        <Graphs {...props} />
      </section>
    </Presence>
  );
}

function Graphs({ focus, saved, onRetry, onOpenPerson, onShowSentence, corner }: PeopleGraphPanelProps & { corner?: ReactNode }) {
  const { t } = useTranslation();
  const { source, words } = useRelationWords();
  const [view, setView] = useState<View>("near");
  const [trail, setTrail] = useState<string[]>(focus ? [focus.personId] : []);
  /** The way between two people, while that is shown instead of a graph. */
  const [way, setWay] = useState<Way | null>(null);
  const [relationId, setRelationId] = useState<string | null>(null);
  /** The tie whose sentence could not be gone to. */
  const [missedId, setMissedId] = useState<string | null>(null);
  const [lastFocus, setLastFocus] = useState(focus);
  const graph = useMemo(() => saved && toGraph(t, saved), [saved, t]);

  const known = saved?.people ?? [];
  const path = saved ? trailNow(known, trail) : trail;
  const goTo = (id: string) => {
    setRelationId(null);
    setWay(null);
    setTrail(stepTo(path, id));
  };
  // Asked for again, on somebody else or on the same person after the graph had moved on.
  if (lastFocus !== focus) {
    setLastFocus(focus);
    const next = focus && (personNow(known, focus.personId)?.id ?? focus.personId);
    if (next && next !== path[path.length - 1]) goTo(next);
  }

  if (!saved && onRetry) {
    return (
      <div role="alert" className="grid min-h-0 flex-1 place-content-center justify-items-center gap-3 text-callout text-text-muted">
        {t("peopleGraph.failed")}
        <Button size="sm" variant="secondary" onClick={onRetry}>{t("common.retry")}</Button>
      </div>
    );
  }
  if (!saved || !graph) {
    return <div className="grid min-h-0 flex-1 place-items-center"><Spinner /></div>;
  }

  const centre = personNow(known, path[path.length - 1] ?? "");
  const shownWay = way && centre ? wayNow(known, way, centre.id) : null;
  // One of the two is gone, or they are one person now: the way does not come back by itself.
  if (way && !shownWay) {
    setWay(null);
    setRelationId(null);
  }
  if (!centre) {
    return <p className="grid min-h-0 flex-1 place-items-center px-6 text-center text-callout text-text-muted">{t("peopleGraph.alone")}</p>;
  }
  const tied = graph.people.some(({ id }) => id === centre.id);
  const people = tied ? graph.people : [...graph.people, { id: centre.id, name: centre.name }];
  const chosen = saved.relations.find(({ id }) => id === relationId);
  const chosenSource = graph.relations.find(({ id }) => id === relationId);

  const openPerson = (id: string) => {
    goTo(id);
    onOpenPerson(id);
  };
  const leavePath = () => {
    setRelationId(null);
    setWay(null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative flex shrink-0 justify-center px-4 pb-2">
        <Segmented<View>
          label={t("peopleGraph.view")}
          options={[
            { value: "near", label: t("peopleGraph.viewNear") },
            { value: "all", label: t(saved.scope === "wholeBook" ? "peopleGraph.viewBook" : "peopleGraph.viewSoFar") },
          ]}
          value={view}
          onChange={(next) => {
            setRelationId(null);
            setWay(null);
            setView(next);
          }}
        />
        {corner ? <div className="absolute right-3 top-1">{corner}</div> : null}
      </div>
      {saved.unread && saved.collecting ? (
        <p role="status" className="shrink-0 px-4 pb-2 text-center text-caption text-text-muted">{t("peopleGraph.unread")}</p>
      ) : null}
      {/* A drag moves the sheet of people, and must not pull the panel down with it. */}
      <div className="min-h-0 flex-1" data-sheet-no-drag={view === "all" && !shownWay ? "" : undefined}>
        {shownWay ? (
          <div className="mx-auto h-full max-w-sm overflow-y-auto">
            <button type="button" className="flex items-center gap-1 px-4 pt-1 text-caption text-accent-text hover:underline" onClick={leavePath}>
              <ArrowLeft size={14} />
              {t("common.back")}
            </button>
            <PeoplePath
              fromId={shownWay.from}
              toId={shownWay.to}
              people={people}
              relations={graph.relations}
              onOpenPerson={openPerson}
              onOpenRelation={setRelationId}
            />
          </div>
        ) : view === "near" ? (
          <PeopleGraph
            centreId={centre.id}
            previousCentreId={path[path.length - 2]}
            people={people}
            relations={graph.relations}
            onOpenPerson={openPerson}
            onCentre={goTo}
            onOpenRelation={setRelationId}
          />
        ) : (
          <BookGraph
            currentId={tied ? centre.id : undefined}
            people={graph.people}
            relations={graph.relations}
            onOpenPerson={openPerson}
            onCentre={(id) => {
              goTo(id);
              setView("near");
            }}
            onPath={(id) => {
              setRelationId(null);
              setWay({ from: centre.id, to: id });
            }}
            onOpenRelation={setRelationId}
          />
        )}
      </div>
      {chosen && chosenSource ? (
        <div aria-live="polite" className="flex shrink-0 items-start gap-3 border-t border-border-light px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="mb-1 text-caption font-medium text-text-secondary">
              {[chosenSource.a, chosenSource.b].map((id) => people.find((person) => person.id === id)?.name ?? id).join(` · ${words(chosenSource, chosenSource.a)} · `)}
            </p>
            <p className="line-clamp-4 select-text text-callout text-text-primary">{chosen.quote}</p>
            <p className="mt-1 text-caption text-text-muted">{source(chosenSource)}</p>
            {missedId === chosen.id ? <p role="alert" className="mt-1 text-caption text-danger-text">{t("readerXray.navigationFailed")}</p> : null}
          </div>
          <Button size="sm" variant="secondary" onClick={() => {
            setMissedId(null);
            void onShowSentence(chosen).then((arrived) => { if (!arrived) setMissedId(chosen.id); });
          }}>{t("peopleGraph.showSentence")}</Button>
          <button
            type="button"
            aria-label={t("peopleGraph.closeSentence")}
            onClick={() => setRelationId(null)}
            className="tap-44 grid size-7 shrink-0 place-items-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary"
          >
            <X size={16} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
