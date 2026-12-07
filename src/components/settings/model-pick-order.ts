import { DISCUSSION_TURN, estimateYuan, knownModel } from "./ai-prices";

/** Models Lantern can price first, cheapest first; then the rest as the service listed them. */
export function sortForPicking(ids: string[]): string[] {
  const priced = ids.filter((id) => knownModel(id)).sort((left, right) =>
    (estimateYuan(left, DISCUSSION_TURN, 1) ?? 0) - (estimateYuan(right, DISCUSSION_TURN, 1) ?? 0));
  const rest = ids.filter((id) => !knownModel(id));
  return [...priced, ...rest];
}
