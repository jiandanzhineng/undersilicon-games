export const RANKS = [
  "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A", "2", "BJ", "RJ",
] as const;

export const SUITS = ["S", "H", "C", "D"] as const;

export type Rank = (typeof RANKS)[number];
export type Suit = (typeof SUITS)[number];
export type StandardRank = Exclude<Rank, "BJ" | "RJ">;
export type CardId = `${StandardRank}${Suit}` | "BJ" | "RJ";

export interface RandomSource {
  getRandomValues(array: Uint32Array): Uint32Array;
}

export function createDeck(): CardId[] {
  const cards = RANKS.slice(0, -2).flatMap((rank) =>
    SUITS.map((suit) => `${rank}${suit}` as CardId),
  );
  return [...cards, "BJ", "RJ"];
}

function randomIndex(maxExclusive: number, source: RandomSource): number {
  const range = 0x1_0000_0000;
  const limit = Math.floor(range / maxExclusive) * maxExclusive;
  const buffer = new Uint32Array(1);
  let value: number;
  do {
    source.getRandomValues(buffer);
    value = buffer[0]!;
  } while (value >= limit);
  return value % maxExclusive;
}

export function shuffleDeck(
  cards: readonly CardId[],
  source: RandomSource = globalThis.crypto,
): CardId[] {
  const shuffled = [...cards];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const target = randomIndex(index + 1, source);
    [shuffled[index], shuffled[target]] = [shuffled[target]!, shuffled[index]!];
  }
  return shuffled;
}
