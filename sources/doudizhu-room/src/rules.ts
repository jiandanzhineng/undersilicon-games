import { RANKS } from "./cards.ts";
import {
  classifyCombinations,
  type Combination,
} from "./combinations.ts";

const rankIndex = new Map(RANKS.map((rank, index) => [rank, index]));

export function compareCombinations(
  challenger: Combination,
  incumbent: Combination,
): number | null {
  if (challenger.kind === "rocket" || incumbent.kind === "rocket") {
    if (challenger.kind === incumbent.kind) return 0;
    return challenger.kind === "rocket" ? 1 : -1;
  }
  if (challenger.kind === "bomb" || incumbent.kind === "bomb") {
    if (challenger.kind !== incumbent.kind) return challenger.kind === "bomb" ? 1 : -1;
  } else if (
    challenger.kind !== incumbent.kind
    || challenger.cards.length !== incumbent.cards.length
    || challenger.chainLength !== incumbent.chainLength
  ) {
    return null;
  }
  return Math.sign(
    rankIndex.get(challenger.mainRank)! - rankIndex.get(incumbent.mainRank)!,
  );
}

export function selectLegalResponse(
  responseCards: readonly string[],
  previousPlay: readonly string[] | Combination | null,
): Combination | null {
  const responses = classifyCombinations(responseCards);
  if (previousPlay === null) return responses[0] ?? null;
  const previous = Array.isArray(previousPlay)
    ? classifyCombinations(previousPlay)
    : [previousPlay as Combination];
  for (const response of responses) {
    for (const incumbent of previous) {
      if ((compareCombinations(response, incumbent) ?? 0) > 0) return response;
    }
  }
  return null;
}

export function isLegalResponse(
  responseCards: readonly string[],
  previousCards: readonly string[] | null,
): boolean {
  return selectLegalResponse(responseCards, previousCards) !== null;
}
