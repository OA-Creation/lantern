import { useCallback, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import type { GraphPerson, GraphRelation } from "./ego-layout";
import { DASH } from "./graph-constants";
import { useRelationWords } from "./relation-words";

/** The floating card beside a selected person, inside a panel marked `data-graph-stage`. */
export function PersonCard({ person, style, centreName, relation, relationWord, others = [], onOpenRelation, onOpenPerson, onCentre, onPath }: {
  person: GraphPerson;
  style: CSSProperties;
  centreName?: string;
  /** What ties them to the person in the middle, when there is one. */
  relation?: GraphRelation;
  relationWord?: string;
  /** Their relations that had no room in the picture. */
  others?: { id: string; name: string; word: string }[];
  onOpenRelation: (id: string) => void;
  onOpenPerson: (id: string) => void;
  onCentre?: (id: string) => void;
  /** How this person is connected to `centreName`. */
  onPath?: (id: string) => void;
}) {
  const { t } = useTranslation();
  const { source } = useRelationWords();
  // The card can go while the keyboard is on one of its buttons.
  const cardRef = useCallback((card: HTMLDivElement) => () => {
    if (card.contains(document.activeElement)) {
      card.closest<HTMLElement>("[data-graph-stage]")?.focus({ preventScroll: true });
    }
  }, []);
  return (
    <div ref={cardRef} className="motion-float surface-menu absolute z-10 flex flex-col p-3" style={style}>
      <div className="min-h-0 overflow-y-auto">
        <p className="break-words text-body font-semibold text-text-primary">{person.name}</p>
        {relation ? (
          <button type="button" className="mt-1 block text-left text-caption text-text-secondary hover:text-accent-text" onClick={() => onOpenRelation(relation.id)}>
            {t("peopleGraph.toCentre", { name: centreName, relation: relationWord })}
            <span className="block text-text-muted">{source(relation)}</span>
          </button>
        ) : null}
        {others.map(({ id, name, word }) => (
          <button key={id} type="button" className="mt-1 block text-left text-caption text-text-secondary hover:text-accent-text" onClick={() => onOpenRelation(id)}>
            {name}
            <span className="ml-2 text-text-muted">{word}</span>
          </button>
        ))}
        {onPath ? (
          <button type="button" className="mt-1 block text-left text-caption text-accent-text hover:underline" onClick={() => onPath(person.id)}>
            {t("peopleGraph.pathTo", { name: centreName })}
          </button>
        ) : null}
      </div>
      <div className="mt-3 flex shrink-0 flex-wrap gap-2">
        <Button size="sm" onClick={() => onOpenPerson(person.id)}>{t("peopleGraph.details")}</Button>
        {onCentre ? (
          <Button size="sm" variant="secondary" onClick={() => onCentre(person.id)}>{t("peopleGraph.centre")}</Button>
        ) : null}
      </div>
    </div>
  );
}

/** A person's name on their place. A long one is set smaller, so that a phone shows it whole. */
export function PillName({ children }: { children: string }) {
  return <span className={`max-w-full truncate font-semibold ${children.length > 13 ? "text-caption" : "text-body"}`}>{children}</span>;
}

/** What a solid, a dashed and a dotted line mean. */
export function LineKinds() {
  const { t } = useTranslation();
  return (["stated", "said", "inferred"] as const).map((kind) => (
    <span key={kind} className="flex items-center gap-1.5">
      <svg aria-hidden="true" width="26" height="8" className="stroke-text-muted">
        <line x1="1" y1="4" x2="25" y2="4" strokeWidth="2" strokeDasharray={DASH[kind]} strokeLinecap="round" />
      </svg>
      {t(`peopleGraph.key.${kind}`)}
    </span>
  ));
}
