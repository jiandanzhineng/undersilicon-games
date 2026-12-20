import { expect, test } from "bun:test";
import {
  classifyCombination,
  type Combination,
} from "../src/combinations.ts";
import {
  compareCombinations,
  isLegalResponse,
  selectLegalResponse,
} from "../src/rules.ts";

function combination(cards: readonly string[]): Combination {
  const result = classifyCombination(cards);
  if (!result) throw new Error(`Invalid test combination: ${cards.join(" ")}`);
  return result;
}

test("compares ordinary combinations by main rank", () => {
  const pairA = combination(["AS", "AH"]);
  const pair2 = combination(["2S", "2H"]);

  expect(compareCombinations(pair2, pairA)).toBeGreaterThan(0);
  expect(compareCombinations(pairA, pair2)).toBeLessThan(0);
  expect(compareCombinations(pairA, combination(["AC", "AD"]))).toBe(0);
});

test("only compares ordinary combinations with the same structure", () => {
  const straight5 = combination(["3S", "4H", "5C", "6D", "7S"]);
  const straight6 = combination(["3S", "4H", "5C", "6D", "7S", "8H"]);
  const barePlane = combination(["3S", "3H", "3C", "4S", "4H", "4C"]);
  const wingedPlane = combination([
    "3S", "3H", "3C", "4S", "4H", "4C", "5S", "6H",
  ]);

  expect(compareCombinations(combination(["4S"]), combination(["3S", "3H"]))).toBeNull();
  expect(compareCombinations(straight6, straight5)).toBeNull();
  expect(compareCombinations(barePlane, wingedPlane)).toBeNull();
});

test("bomb beats non-bomb and bombs compare by rank", () => {
  const straight = combination(["3S", "4H", "5C", "6D", "7S"]);
  const bomb4 = combination(["4S", "4H", "4C", "4D"]);
  const bomb5 = combination(["5S", "5H", "5C", "5D"]);

  expect(compareCombinations(bomb4, straight)).toBeGreaterThan(0);
  expect(compareCombinations(straight, bomb4)).toBeLessThan(0);
  expect(compareCombinations(bomb5, bomb4)).toBeGreaterThan(0);
});

test("rocket beats every combination and only ties another rocket", () => {
  const rocket = combination(["BJ", "RJ"]);
  const bomb2 = combination(["2S", "2H", "2C", "2D"]);

  expect(compareCombinations(rocket, bomb2)).toBeGreaterThan(0);
  expect(compareCombinations(bomb2, rocket)).toBeLessThan(0);
  expect(compareCombinations(rocket, rocket)).toBe(0);
});

test("allows any legal non-empty combination as the first play", () => {
  expect(isLegalResponse(["3S"], null)).toBeTrue();
  expect(isLegalResponse(["BJ", "RJ"], null)).toBeTrue();
  expect(isLegalResponse([], null)).toBeFalse();
  expect(isLegalResponse(["1S"], null)).toBeFalse();
});

test("requires a response to be strictly higher with matching structure", () => {
  const previous = ["6S", "6H"] as const;

  expect(isLegalResponse(["7S", "7H"], previous)).toBeTrue();
  expect(isLegalResponse(["5S", "5H"], previous)).toBeFalse();
  expect(isLegalResponse(["6C", "6D"], previous)).toBeFalse();
  expect(isLegalResponse(["7S"], previous)).toBeFalse();
});

test("rejects chain-length and wing-structure mismatches", () => {
  const straight5 = ["3S", "4H", "5C", "6D", "7S"] as const;
  const barePlane = ["3S", "3H", "3C", "4S", "4H", "4C"] as const;

  expect(isLegalResponse(["4S", "5H", "6C", "7D", "8S", "9H"], straight5)).toBeFalse();
  expect(isLegalResponse([
    "4S", "4H", "4C", "5S", "5H", "5C", "6S", "7H",
  ], barePlane)).toBeFalse();
});

test("allows bombs and rocket to override an ordinary previous play", () => {
  const pair2 = ["2S", "2H"] as const;

  expect(isLegalResponse(["3S", "3H", "3C", "3D"], pair2)).toBeTrue();
  expect(isLegalResponse(["BJ", "RJ"], pair2)).toBeTrue();
  expect(isLegalResponse(["3S", "3H", "3C"], pair2)).toBeFalse();
});

test("selects a beating non-canonical airplane interpretation", () => {
  const response = [
    "3S", "3H", "3C", "4S", "4H", "4C",
    "5S", "5H", "5C", "6S", "6H", "6C",
  ] as const;
  const previous = [
    "3D", "3H", "3C", "4D", "4H", "4C",
    "5D", "5H", "5C", "7S", "8S", "9S",
  ] as const;

  expect(selectLegalResponse(response, previous)).toMatchObject({
    kind: "airplane_single", mainRank: "6", chainLength: 3,
  });
  expect(isLegalResponse(response, previous)).toBeTrue();
});

test("selects the higher of multiple single-wing body windows", () => {
  const response = [
    "3S", "3H", "3C", "4S", "4H", "4C", "5S", "5H",
    "5C", "6S", "6H", "6C", "7S", "7H", "7C", "9S",
  ] as const;
  const previous = [
    "3D", "3H", "3C", "4D", "4H", "4C", "5D", "5H",
    "5C", "6D", "6H", "6C", "8S", "9H", "10C", "JS",
  ] as const;

  expect(selectLegalResponse(response, previous)).toMatchObject({
    kind: "airplane_single", mainRank: "7", chainLength: 4,
  });
});

test("matches a compatible interpretation when previous cards are ambiguous", () => {
  const previous = [
    "3S", "3H", "3C", "4S", "4H", "4C",
    "5S", "5H", "5C", "6S", "6H", "6C",
  ] as const;
  const matchingResponse = [
    "3D", "3H", "3C", "5S", "5H", "5C",
    "6S", "6H", "6C", "7S", "7H", "7C",
  ] as const;
  const wrongStructure = [
    "4S", "4H", "4C", "5S", "5H", "5C", "6S", "6H",
    "6C", "7S", "7H", "7C", "8S", "9S", "10S", "JS",
  ] as const;

  expect(selectLegalResponse(matchingResponse, previous)).toMatchObject({
    kind: "airplane_single", mainRank: "7", chainLength: 3,
  });
  expect(isLegalResponse(wrongStructure, previous)).toBeFalse();
});

test("can compare against the actual previously selected interpretation", () => {
  const previousCards = [
    "3S", "3H", "3C", "4S", "4H", "4C",
    "5S", "5H", "5C", "6S", "6H", "6C",
  ] as const;
  const selectedPrevious = classifyCombination(previousCards)!;
  const singleWingResponse = [
    "3D", "3H", "3C", "5S", "5H", "5C",
    "6S", "6H", "6C", "7S", "7H", "7C",
  ] as const;

  expect(isLegalResponse(singleWingResponse, previousCards)).toBeTrue();
  expect(selectLegalResponse(singleWingResponse, selectedPrevious)).toBeNull();
});
