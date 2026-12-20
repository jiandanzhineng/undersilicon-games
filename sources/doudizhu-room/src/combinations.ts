import {
  RANKS,
  SUITS,
  type CardId,
  type Rank,
} from "./cards.ts";

export type CombinationKind =
  | "single" | "pair" | "trio" | "trio_single" | "trio_pair"
  | "straight" | "consecutive_pairs"
  | "airplane" | "airplane_single" | "airplane_pair"
  | "four_with_two_singles" | "four_with_two_pairs"
  | "bomb" | "rocket";

export interface Combination {
  readonly kind: CombinationKind;
  readonly cards: CardId[];
  readonly mainRank: Rank;
  readonly chainLength: number;
  readonly bomb: boolean;
}

const rankIndex = new Map<Rank, number>(RANKS.map((rank, index) => [rank, index]));
const suitIndex = new Map(SUITS.map((suit, index) => [suit, index]));
const cardPattern = /^(3|4|5|6|7|8|9|10|J|Q|K|A|2)(S|H|C|D)$/;

function rankOf(card: CardId): Rank {
  return card === "BJ" || card === "RJ" ? card : card.slice(0, -1) as Rank;
}

function isCardId(card: string): card is CardId {
  return card === "BJ" || card === "RJ" || cardPattern.test(card);
}

function sortCards(cards: readonly CardId[]): CardId[] {
  return [...cards].sort((left, right) => {
    const rankDifference = rankIndex.get(rankOf(left))! - rankIndex.get(rankOf(right))!;
    if (rankDifference !== 0) return rankDifference;
    return suitIndex.get(left.slice(-1) as (typeof SUITS)[number])!
      - suitIndex.get(right.slice(-1) as (typeof SUITS)[number])!;
  });
}

type RankGroup = { readonly rank: Rank; readonly cards: CardId[] };

function groupByRank(cards: readonly CardId[]): RankGroup[] {
  const groups = new Map<Rank, CardId[]>();
  for (const card of cards) {
    const rank = rankOf(card);
    groups.set(rank, [...(groups.get(rank) ?? []), card]);
  }
  return [...groups].map(([rank, groupedCards]) => ({ rank, cards: groupedCards }));
}

function combination(
  kind: CombinationKind,
  cards: CardId[],
  mainRank: Rank,
  chainLength = 1,
): Combination {
  return {
    kind,
    cards,
    mainRank,
    chainLength,
    bomb: kind === "bomb" || kind === "rocket",
  };
}

function isConsecutive(groups: readonly RankGroup[], cardsPerRank: number): boolean {
  if (groups.some((group) => group.cards.length !== cardsPerRank)) return false;
  const indexes = groups.map((group) => rankIndex.get(group.rank)!);
  if (indexes.at(-1)! > rankIndex.get("A")!) return false;
  return indexes.every((value, index) => index === 0 || value === indexes[index - 1]! + 1);
}

function uniqueCombinations(matches: readonly Combination[]): Combination[] {
  const unique = new Map<string, Combination>();
  for (const match of matches) {
    const key = `${match.kind}:${match.cards.length}:${match.chainLength}:${match.mainRank}`;
    if (!unique.has(key)) unique.set(key, match);
  }
  return [...unique.values()];
}

function findAirplanes(cards: CardId[], groups: readonly RankGroup[]): Combination[] {
  const variants = [
    { kind: "airplane", size: 3, wing: "none" },
    { kind: "airplane_single", size: 4, wing: "single" },
    { kind: "airplane_pair", size: 5, wing: "pair" },
  ] as const;
  const trios = groups.filter((group) =>
    group.cards.length === 3 && rankIndex.get(group.rank)! <= rankIndex.get("A")!,
  );
  const matches: Combination[] = [];
  for (const variant of variants) {
    if (cards.length % variant.size !== 0) continue;
    const chainLength = cards.length / variant.size;
    if (chainLength < 2) continue;
    for (let start = 0; start <= trios.length - chainLength; start += 1) {
      const core = trios.slice(start, start + chainLength);
      if (!isConsecutive(core, 3)) continue;
      const coreRanks = new Set(core.map((group) => group.rank));
      const wings = groups.filter((group) => !coreRanks.has(group.rank));
      const wingCards = wings.reduce((count, group) => count + group.cards.length, 0);
      const validWings = variant.wing === "none"
        ? wingCards === 0
        : variant.wing === "single"
          ? wingCards === chainLength
          : wings.length === chainLength
            && wings.every((group) => group.cards.length === 2);
      if (validWings) {
        matches.push(combination(variant.kind, cards, core.at(-1)!.rank, chainLength));
      }
    }
  }
  return uniqueCombinations(matches);
}

export function classifyCombinations(input: readonly string[]): Combination[] {
  if (input.length === 0 || !input.every(isCardId) || new Set(input).size !== input.length) {
    return [];
  }
  const cards = sortCards(input);
  const groups = groupByRank(cards);
  if (cards.length === 2 && cards[0] === "BJ" && cards[1] === "RJ") {
    return [combination("rocket", cards, "RJ")];
  }
  if (cards.length === 4 && groups.length === 1) {
    return [combination("bomb", cards, groups[0]!.rank)];
  }
  if (cards.length === 1) return [combination("single", cards, groups[0]!.rank)];
  if (groups.length === 1 && cards.length === 2) {
    return [combination("pair", cards, groups[0]!.rank)];
  }
  if (groups.length === 1 && cards.length === 3) {
    return [combination("trio", cards, groups[0]!.rank)];
  }
  if (cards.length >= 5 && isConsecutive(groups, 1)) {
    return [combination("straight", cards, groups.at(-1)!.rank, groups.length)];
  }
  if (groups.length >= 3 && isConsecutive(groups, 2)) {
    return [combination("consecutive_pairs", cards, groups.at(-1)!.rank, groups.length)];
  }
  const airplanes = findAirplanes(cards, groups);
  if (airplanes.length > 0) return airplanes;
  const four = groups.find((group) => group.cards.length === 4);
  if (four && cards.length === 6) {
    return [combination("four_with_two_singles", cards, four.rank)];
  }
  const pairWings = groups.filter((group) => group !== four);
  if (four && cards.length === 8 && pairWings.length === 2
      && pairWings.every((group) => group.cards.length === 2)) {
    return [combination("four_with_two_pairs", cards, four.rank)];
  }
  const trio = groups.find((group) => group.cards.length === 3);
  if (cards.length === 4 && groups.length === 2 && trio) {
    return [combination("trio_single", cards, trio.rank)];
  }
  if (cards.length === 5 && groups.length === 2 && trio
      && groups.some((group) => group.cards.length === 2)) {
    return [combination("trio_pair", cards, trio.rank)];
  }
  return [];
}

export function classifyCombination(input: readonly string[]): Combination | null {
  return classifyCombinations(input)[0] ?? null;
}
