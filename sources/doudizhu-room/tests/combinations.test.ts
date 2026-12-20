import { expect, test } from "bun:test";
import {
  classifyCombination,
  classifyCombinations,
} from "../src/combinations.ts";

test.each([
  [["3S"], "single"],
  [["4S", "4H"], "pair"],
  [["5S", "5H", "5C"], "trio"],
  [["5S", "5H", "5C", "7D"], "trio_single"],
  [["6S", "6H", "6C", "7S", "7H"], "trio_pair"],
] as const)("%j classifies as %s", (cards, kind) => {
  expect(classifyCombination(cards)?.kind).toBe(kind);
});

test("classification returns the exact shape without mutating input", () => {
  const cards = ["7D", "5C", "5S", "5H"];
  const snapshot = [...cards];

  expect(classifyCombination(cards)).toEqual({
    kind: "trio_single",
    cards: ["5S", "5H", "5C", "7D"],
    mainRank: "5",
    chainLength: 1,
    bomb: false,
  });
  expect(cards).toEqual(snapshot);
});

test("rejects an empty combination", () => {
  expect(classifyCombination([])).toBeNull();
});

test.each([
  [["1S"]],
  [["BJ", "BJ"]],
  [["3S", "3H", "3C", "4S", "5H"]],
  [["3S", "3H", "3C", "4S", "5H", "6D"]],
] as const)("rejects malformed basic combination %j", (cards) => {
  expect(classifyCombination(cards)).toBeNull();
});

test("enumerates every bare and single-wing airplane interpretation", () => {
  const cards = [
    "6C", "3S", "5H", "4C", "6S", "3H",
    "4S", "5C", "6H", "3C", "4H", "5S",
  ];
  const snapshot = [...cards];
  const summaries = classifyCombinations(cards).map(
    ({ kind, mainRank, chainLength }) => ({ kind, mainRank, chainLength }),
  );
  const serialized = classifyCombinations(cards).map((item) => JSON.stringify(item));

  expect(summaries).toEqual([
    { kind: "airplane", mainRank: "6", chainLength: 4 },
    { kind: "airplane_single", mainRank: "5", chainLength: 3 },
    { kind: "airplane_single", mainRank: "6", chainLength: 3 },
  ]);
  expect(classifyCombination(cards)).toMatchObject({
    kind: "airplane", mainRank: "6", chainLength: 4,
  });
  expect(new Set(serialized).size).toBe(serialized.length);
  expect(classifyCombinations(cards).map((item) => JSON.stringify(item))).toEqual(serialized);
  expect(cards).toEqual(snapshot);
});

test("enumerates every valid airplane body window in rank order", () => {
  const cards = [
    "3S", "3H", "3C", "4S", "4H", "4C", "5S", "5H",
    "5C", "6S", "6H", "6C", "7S", "7H", "7C", "9S",
  ] as const;
  const summaries = classifyCombinations(cards).map(
    ({ kind, mainRank, chainLength }) => ({ kind, mainRank, chainLength }),
  );

  expect(summaries).toEqual([
    { kind: "airplane_single", mainRank: "6", chainLength: 4 },
    { kind: "airplane_single", mainRank: "7", chainLength: 4 },
  ]);
  expect(classifyCombination(cards)).toMatchObject({
    kind: "airplane_single", mainRank: "6", chainLength: 4,
  });
});

test.each([
  [["3S", "3H", "3C", "3D", "4S", "4H", "4C", "4D"]],
  [["AS", "AH", "AC", "2S", "2H", "2C"]],
  [["3S", "3H", "3C", "4S", "4H", "4C", "5S", "5H", "5C", "5D"]],
  [["3S", "3H", "3C", "4S", "4H", "4C", "5S", "5H", "BJ", "RJ"]],
] as const)("does not invent interpretations for malformed wings %j", (cards) => {
  expect(classifyCombinations(cards)).toEqual([]);
});

test.each([
  [["3S", "3H", "3C", "3D", "5S", "5H"], "four_with_two_singles", "3", false],
  [["4S", "4H", "4C", "4D", "5S", "6H"], "four_with_two_singles", "4", false],
  [
    ["5S", "5H", "5C", "5D", "6S", "6H", "7S", "7H"],
    "four_with_two_pairs", "5", false,
  ],
  [["8S", "8H", "8C", "8D"], "bomb", "8", true],
  [["BJ", "RJ"], "rocket", "RJ", true],
] as const)("classifies four or bomb combination %j", (cards, kind, mainRank, bomb) => {
  expect(classifyCombination(cards)).toMatchObject({ kind, mainRank, chainLength: 1, bomb });
});

test.each([
  [["3S", "3H", "3C", "3D", "5S"]],
  [["3S", "3H", "3C", "3D", "5S", "6H", "7D"]],
  [["3S", "3H", "3C", "3D", "5S", "5H", "5C", "5D"]],
  [["3S", "3H", "3C", "3D", "5S", "5H", "6C", "7D"]],
  [["BJ", "RJ", "3S"]],
] as const)("rejects malformed four or bomb combination %j", (cards) => {
  expect(classifyCombination(cards)).toBeNull();
});

test("keeps airplane and four-with-two structures distinct", () => {
  expect(classifyCombination([
    "3S", "3H", "3C", "4S", "4H", "4C", "5S", "5H",
  ])?.kind).toBe("airplane_single");
  expect(classifyCombination([
    "3S", "3H", "3C", "3D", "4S", "4H", "5S", "5H",
  ])?.kind).toBe("four_with_two_pairs");
});

test.each([
  [["3S", "3H", "3C", "4S", "4H", "4C"], "airplane", "4", 2],
  [
    ["7S", "7H", "7C", "8S", "8H", "8C", "9S", "9H", "9C"],
    "airplane", "9", 3,
  ],
  [
    ["3S", "3H", "3C", "4S", "4H", "4C", "5S", "5H"],
    "airplane_single", "4", 2,
  ],
  [
    ["3S", "3H", "3C", "4S", "4H", "4C", "BJ", "RJ"],
    "airplane_single", "4", 2,
  ],
  [
    ["3S", "3H", "3C", "4S", "4H", "4C", "5S", "5H", "2S", "2H"],
    "airplane_pair", "4", 2,
  ],
] as const)("classifies airplane %j", (cards, kind, mainRank, chainLength) => {
  expect(classifyCombination(cards)).toMatchObject({ kind, mainRank, chainLength });
});

test.each([
  [["3S", "3H", "3C", "5S", "5H", "5C"]],
  [["AS", "AH", "AC", "2S", "2H", "2C"]],
  [["3S", "3H", "3C", "3D", "4S", "4H", "4C", "4D"]],
  [["3S", "3H", "3C", "4S", "4H", "4C", "5S", "6H", "7D"]],
  [["3S", "3H", "3C", "4S", "4H", "4C", "5S", "5H", "5C", "5D"]],
  [["3S", "3H", "3C", "4S", "4H", "4C", "5S", "5H", "6S", "7H"]],
  [["3S", "3H", "3C", "3D", "4S", "4H", "4C", "5S"]],
] as const)("rejects malformed airplane %j", (cards) => {
  expect(classifyCombination(cards)).toBeNull();
});

test.each([
  [["3S", "4H", "5C", "6D", "7S"], "straight", "7", 5],
  [["9S", "10H", "JC", "QD", "KS", "AH"], "straight", "A", 6],
  [["6S", "6H", "7S", "7H", "8S", "8H"], "consecutive_pairs", "8", 3],
] as const)("classifies chain %j", (cards, kind, mainRank, chainLength) => {
  expect(classifyCombination(cards)).toMatchObject({ kind, mainRank, chainLength });
});

test.each([
  [["3S", "4H", "5C", "6D"]],
  [["10S", "JH", "QC", "KD", "AS", "2H"]],
  [["10S", "JH", "QC", "KD", "BJ"]],
  [["3S", "4H", "6C", "7D", "8S"]],
  [["3S", "3H", "4C", "5D", "6S"]],
  [["6S", "6H", "7S", "7H"]],
  [["QS", "QH", "KS", "KH", "AS", "AH", "2S", "2H"]],
  [["6S", "6H", "8S", "8H", "9S", "9H"]],
  [["6S", "6H", "6C", "7S", "7H", "8S", "8H"]],
] as const)("rejects malformed chain %j", (cards) => {
  expect(classifyCombination(cards)).toBeNull();
});
