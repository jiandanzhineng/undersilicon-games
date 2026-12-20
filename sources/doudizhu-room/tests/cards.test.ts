import { expect, test } from "bun:test";
import {
  createDeck,
  shuffleDeck,
  type RandomSource,
} from "../src/cards.ts";

class SequenceRandom implements RandomSource {
  readonly requested: number[] = [];
  private index = 0;

  constructor(private readonly values: readonly number[]) {}

  getRandomValues(array: Uint32Array): Uint32Array {
    if (this.index >= this.values.length) {
      throw new Error("Deterministic random source exhausted");
    }
    this.requested.push(array.length);
    array[0] = this.values[this.index++]!;
    return array;
  }
}

test("createDeck returns 54 unique cards in deterministic rank order", () => {
  const deck = createDeck();

  expect(deck).toHaveLength(54);
  expect(new Set(deck).size).toBe(54);
  expect(deck.slice(0, 8)).toEqual([
    "3S", "3H", "3C", "3D", "4S", "4H", "4C", "4D",
  ]);
  expect(deck.slice(-6)).toEqual(["2S", "2H", "2C", "2D", "BJ", "RJ"]);
});

test("shuffleDeck is deterministic with an injected source and preserves input", () => {
  const deck = createDeck();
  const snapshot = [...deck];
  const values = Array.from({ length: 53 }, (_, index) => index);
  const shuffled = shuffleDeck(deck, new SequenceRandom(values));

  expect(deck).toEqual(snapshot);
  expect(shuffled).not.toBe(deck);
  expect([...shuffled].sort()).toEqual([...deck].sort());
  expect(shuffled).toEqual(shuffleDeck(deck, new SequenceRandom(values)));
});

test("shuffleDeck rejects random values that would introduce modulo bias", () => {
  const source = new SequenceRandom([0xffff_ffff, 0, 0]);

  shuffleDeck(["3S", "4S", "5S"], source);

  expect(source.requested).toEqual([1, 1, 1]);
});

test("shuffleDeck propagates deterministic source exhaustion", () => {
  expect(() => shuffleDeck(["3S", "4S"], new SequenceRandom([])))
    .toThrow("Deterministic random source exhausted");
});

test("shuffleDeck propagates random source errors", () => {
  const failure = new Error("random unavailable");
  const source: RandomSource = {
    getRandomValues(): Uint32Array {
      throw failure;
    },
  };

  expect(() => shuffleDeck(["3S", "4S"], source)).toThrow(failure);
});
