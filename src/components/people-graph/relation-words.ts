import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { wordSeenFrom, type GraphRelation } from "./ego-layout";

/** The types whose two ends go by different words. */
const PAIRED = new Set(["parent", "grandparent", "teacher", "master", "love"]);

/** How a relation is put into words everywhere in the graph: the word itself, and where it comes from. */
export function useRelationWords() {
  const { t } = useTranslation();
  const words = useCallback((relation: GraphRelation, seenFrom: string) => {
    const word = wordSeenFrom(relation, seenFrom);
    if (relation.kind === "said") return t("peopleGraph.said", { word });
    if (relation.kind === "inferred") return t("peopleGraph.inferred", { word });
    return word;
  }, [t]);
  /** Seen from neither of the two: a parent and a child have one word between them. */
  const onLine = useCallback((relation: GraphRelation) => {
    if (relation.type === undefined || !PAIRED.has(relation.type)) return relation.wordFromA;
    const word = t(`peopleGraph.pair.${relation.type}`);
    return relation.past ? t("peopleGraph.past", { word }) : word;
  }, [t]);
  const source = (relation: GraphRelation) =>
    [relation.speaker && t("peopleGraph.saidBy", { name: relation.speaker }), relation.sectionTitle].filter(Boolean).join(" · ");
  return { words, onLine, source };
}
