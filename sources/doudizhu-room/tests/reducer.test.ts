import { describe, expect, test } from "bun:test";
import { applyCommand, createRound } from "../src/reducer.ts";
import type { RandomSource } from "../src/cards.ts";
import type { GameCommand, RoundState } from "../src/state.ts";
import { classifyCombination } from "../src/combinations.ts";
import { selectLegalResponse } from "../src/rules.ts";

class ConstantRandom implements RandomSource {
  constructor(private readonly value: number) {}

  getRandomValues(array: Uint32Array): Uint32Array {
    array.fill(this.value);
    return array;
  }
}

const players = ["P1", "P2", "P3"];
const ready = (state: ReturnType<typeof createRound>, actor: string) =>
  applyCommand(state, actor, { type: "ready" });

function startBidding(seed = 2) {
  let state = createRound(players, new ConstantRandom(seed));
  for (const player of players) state = ready(state, player).state;
  return state;
}

const bid = (
  state: ReturnType<typeof createRound>,
  actor: string,
  action: "call" | "rob" | "pass",
) => applyCommand(state, actor, { type: "bid", action });

function startPlaying(): RoundState {
  let state = startBidding(2);
  state = bid(state, "P1", "call").state;
  state = bid(state, "P2", "pass").state;
  return bid(state, "P3", "pass").state;
}

function startActualPlaying(rob = false): RoundState {
  let state = startBidding(2);
  state = bid(state, state.turn!, "call").state;
  state = bid(state, state.turn!, rob ? "rob" : "pass").state;
  return bid(state, state.turn!, "pass").state;
}

function passOtherPlayers(state: RoundState): RoundState {
  let current = state;
  for (let count = 0; count < 2; count += 1) {
    current = applyCommand(current, current.turn!, { type: "pass" }).state;
  }
  return current;
}

function withHands(
  state: RoundState,
  hands: Record<string, readonly string[]>,
): RoundState {
  return { ...state, hands } as RoundState;
}

function allPass(state: RoundState): RoundState {
  let current = state;
  for (let count = 0; count < 3; count += 1) {
    current = bid(current, current.turn!, "pass").state;
  }
  return current;
}

function dealtCards(state: RoundState): string[] {
  return [
    ...state.players.flatMap((player) => state.hands[player]!),
    ...state.bottomCards,
  ];
}

describe("round creation and ready gating", () => {
  test("requires exactly three unique non-empty player IDs", () => {
    const random = new ConstantRandom(1);
    expect(() => createRound(["P1", "P2"], random)).toThrow();
    expect(() => createRound(["P1", "P1", "P3"], random)).toThrow();
    expect(() => createRound(["P1", "", "P3"], random)).toThrow();
  });

  test("ready is idempotent and all three players gate bidding", () => {
    const initial = createRound(players, new ConstantRandom(7));
    const first = ready(initial, "P1");
    const duplicate = ready(first.state, "P1");
    const second = ready(duplicate.state, "P2");
    const third = ready(second.state, "P3");

    expect(first.state.phase).toBe("waiting");
    expect(duplicate.state).toBe(first.state);
    expect(duplicate.publicEvents).toEqual([]);
    expect(second.state.phase).toBe("waiting");
    expect(third.state.phase).toBe("bidding");
  });

  test("deals each complete hand only on that player's private channel", () => {
    let state = createRound(players, new ConstantRandom(11));
    state = ready(state, "P1").state;
    state = ready(state, "P2").state;
    const transition = ready(state, "P3");

    expect([...transition.privateEvents.keys()]).toEqual(players);
    for (const player of players) {
      const events = transition.privateEvents.get(player) ?? [];
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "hand.dealt", player });
      expect(events[0]?.cards).toHaveLength(17);
    }
    expect(JSON.stringify(transition.publicEvents)).not.toContain("hand");
    expect(JSON.stringify(transition.publicEvents)).not.toContain("cards");
  });

  test("propagates external random source failures", () => {
    const failure = new Error("random unavailable");
    const random: RandomSource = {
      getRandomValues(): Uint32Array { throw failure; },
    };

    expect(() => createRound(players, random)).toThrow(failure);
  });
});

describe("authoritative bidding", () => {
  test("uses rejection sampling for deterministic shuffle and first caller", () => {
    const state = createRound(players, new ConstantRandom(0x26f5_b720));

    expect(state.hands.P1?.slice(0, 8)).toEqual([
      "10D", "10S", "4H", "JD", "5D", "5H", "QH", "9H",
    ]);
    expect(state.bottomCards).toEqual(["2S", "AC", "JS"]);
    expect(state.firstCaller).toBe("P1");
    expect(state.roundId).toBe("round-1-hh69bs");
  });

  test("keeps seed extremes and consecutive redeals complete and unique", () => {
    for (const seed of [0, 0xffff_ffff]) {
      let state = startBidding(seed);
      const roundIds = new Set([state.roundId]);
      const arrangements: string[] = [];
      for (let round = 0; round < 5; round += 1) {
        const cards = dealtCards(state);
        expect(cards).toHaveLength(54);
        expect(new Set(cards).size).toBe(54);
        arrangements.push(cards.join(","));
        if (round < 4) {
          state = allPass(state);
          roundIds.add(state.roundId);
        }
      }
      for (let round = 1; round < arrangements.length; round += 1) {
        expect(arrangements[round]).not.toBe(arrangements[round - 1]);
      }
      expect(roundIds.size).toBe(5);
      expect(new Set(arrangements).size).toBe(5);
    }
  });

  test("chooses the first caller from deterministic random state", () => {
    expect(startBidding(0).firstCaller).toBe("P2");
    expect(startBidding(2).firstCaller).toBe("P1");
    expect(startBidding(2).turn).toBe("P1");
  });

  test("rejects out-of-turn and stage-invalid bids without changing state", () => {
    const initial = startBidding(2);
    const wrongActor = bid(initial, "P2", "call");
    const wrongAction = bid(initial, "P1", "rob");

    expect(wrongActor.state).toBe(initial);
    expect(wrongActor.publicEvents).toContainEqual(expect.objectContaining({
      type: "command.rejected", reason: "not-your-turn",
    }));
    expect(wrongAction.state).toBe(initial);
    expect(wrongAction.publicEvents).toContainEqual(expect.objectContaining({
      type: "command.rejected", reason: "invalid-bid",
    }));
  });

  test("each successful rob doubles and the last bidder becomes landlord", () => {
    const called = bid(startBidding(2), "P1", "call").state;
    const firstRob = bid(called, "P2", "rob").state;
    const secondRob = bid(firstRob, "P3", "rob").state;

    expect(called.multiplier).toBe(1);
    expect(firstRob.multiplier).toBe(2);
    expect(secondRob.multiplier).toBe(4);
    expect(secondRob.phase).toBe("playing");
    expect(secondRob.landlord).toBe("P3");
    expect(secondRob.turn).toBe("P3");
    expect(secondRob.hands.P3).toHaveLength(20);
    expect(secondRob.hands.P3).toEqual(expect.arrayContaining(secondRob.bottomCards));
  });

  test("all call passes redeal new cards, ID, and first caller", () => {
    const initial = startBidding(2);
    const first = bid(initial, "P1", "pass").state;
    const second = bid(first, "P2", "pass").state;
    const transition = bid(second, "P3", "pass");

    expect(transition.state.phase).toBe("bidding");
    expect(transition.state.roundId).not.toBe(initial.roundId);
    expect(transition.state.hands).not.toEqual(initial.hands);
    expect(transition.publicEvents.at(-1)?.type).toBe("round.redealt");
    expect([...transition.privateEvents.keys()]).toEqual(players);
  });
});

describe("authoritative play", () => {
  test("enforces turn and resets the trick after two passes", () => {
    const initial = startPlaying();
    const outOfTurn = applyCommand(initial, "P2", {
      type: "play", cards: [initial.hands.P2![0]!],
    });
    const leaderPass = applyCommand(initial, "P1", { type: "pass" });
    const played = applyCommand(initial, "P1", {
      type: "play", cards: [initial.hands.P1![0]!],
    });
    const firstPass = applyCommand(played.state, "P2", { type: "pass" });
    const secondPass = applyCommand(firstPass.state, "P3", { type: "pass" });

    expect(outOfTurn.state).toBe(initial);
    expect(outOfTurn.publicEvents[0]).toMatchObject({ reason: "not-your-turn" });
    expect(leaderPass.state).toBe(initial);
    expect(leaderPass.publicEvents[0]).toMatchObject({ reason: "leader-cannot-pass" });
    expect(secondPass.state.currentTrick).toBeNull();
    expect(secondPass.state.turn).toBe("P1");
    expect(secondPass.publicEvents.at(-1)).toEqual({
      type: "trick.reset", leader: "P1",
    });
  });

  test("rejects malformed, unowned, and non-beating cards without mutation", () => {
    const initial = withHands(startPlaying(), {
      P1: ["4S", "9S"], P2: ["3S", "10S"], P3: ["5S"],
    });
    const snapshot = JSON.stringify(initial);
    const malformed = applyCommand(initial, "P1", {
      type: "play", cards: ["not-a-card"],
    });
    const unowned = applyCommand(initial, "P1", {
      type: "play", cards: ["3S"],
    });
    const lead = applyCommand(initial, "P1", { type: "play", cards: ["4S"] });
    const lower = applyCommand(lead.state, "P2", { type: "play", cards: ["3S"] });

    expect(malformed.state).toBe(initial);
    expect(malformed.publicEvents[0]).toMatchObject({ reason: "invalid-cards" });
    expect(unowned.state).toBe(initial);
    expect(unowned.publicEvents[0]).toMatchObject({ reason: "cards-not-owned" });
    expect(lower.state).toBe(lead.state);
    expect(lower.publicEvents[0]).toMatchObject({ reason: "play-does-not-beat" });
    expect(JSON.stringify(initial)).toBe(snapshot);
    expect(JSON.parse(snapshot)).toBeObject();
  });

  test("stores the actual selected interpretation of an ambiguous airplane", () => {
    const response = [
      "3S", "3H", "3C", "4S", "4H", "4C",
      "5S", "5H", "5C", "6S", "6H", "6C",
    ];
    const previous = classifyCombination([
      "3D", "3H", "3C", "4D", "4H", "4C",
      "5D", "5H", "5C", "7S", "8S", "9S",
    ])!;
    const initial = withHands({
      ...startPlaying(),
      turn: "P1",
      currentTrick: { player: "P3", combination: previous },
    }, { P1: [...response, "RJ"], P2: ["10S"], P3: ["JS"] });

    const transition = applyCommand(initial, "P1", { type: "play", cards: response });

    expect(transition.state.currentTrick?.combination).toMatchObject({
      kind: "airplane_single", mainRank: "6", chainLength: 3,
    });
  });

  test("doubles the multiplier for each bomb and rocket", () => {
    const initial = withHands(startPlaying(), {
      P1: ["3S", "3H", "3C", "3D", "9S"],
      P2: ["BJ", "RJ", "10S"],
      P3: ["JS"],
    });
    const bomb = applyCommand(initial, "P1", {
      type: "play", cards: ["3S", "3H", "3C", "3D"],
    });
    const rocket = applyCommand(bomb.state, "P2", {
      type: "play", cards: ["BJ", "RJ"],
    });

    expect(bomb.state.multiplier).toBe(2);
    expect(rocket.state.multiplier).toBe(4);
    expect(rocket.state.currentTrick?.combination.kind).toBe("rocket");
  });
});

describe("settlement", () => {
  test("settles a complete dealt landlord spring through legal commands", () => {
    let state = startActualPlaying();
    const landlord = state.landlord!;
    const initialCount = state.hands[landlord]!.length;
    let plays = 0;

    while (state.phase === "playing") {
      const card = state.hands[landlord]![0]!;
      state = applyCommand(state, landlord, { type: "play", cards: [card] }).state;
      plays += 1;
      if (state.phase === "playing") state = passOtherPlayers(state);
    }

    expect(plays).toBe(initialCount);
    expect(initialCount).toBe(20);
    expect(state.winnerSide).toBe("landlord");
    expect(state.spring).toBe("spring");
    expect(state.penaltyTargets).toEqual(
      state.players.filter((player) => player !== landlord),
    );
  });

  test("settles a complete dealt farmer anti-spring after a legal takeover", () => {
    let state = startActualPlaying(true);
    const landlord = state.landlord!;
    const landlordIndex = state.players.indexOf(landlord);
    const farmer = state.players[(landlordIndex + 1) % state.players.length]!;
    let lead: string | undefined;
    let response: string | undefined;
    for (const landlordCard of state.hands[landlord]!) {
      const higher = state.hands[farmer]!.find((farmerCard) =>
        selectLegalResponse([farmerCard], [landlordCard]) !== null
      );
      if (higher) {
        lead = landlordCard;
        response = higher;
        break;
      }
    }
    expect(lead).toBeDefined();
    expect(response).toBeDefined();

    state = applyCommand(state, landlord, { type: "play", cards: [lead!] }).state;
    state = applyCommand(state, farmer, { type: "play", cards: [response!] }).state;
    state = passOtherPlayers(state);
    while (state.phase === "playing") {
      const card = state.hands[farmer]![0]!;
      state = applyCommand(state, farmer, { type: "play", cards: [card] }).state;
      if (state.phase === "playing") state = passOtherPlayers(state);
    }

    expect(state.winnerSide).toBe("farmers");
    expect(state.spring).toBe("anti-spring");
    expect(state.playCounts[landlord]).toBe(1);
    expect(state.penaltyTargets).toEqual([landlord]);
    expect(state.multiplier).toBe(4);
  });

  test("landlord win targets both farmers and applies spring", () => {
    const initial = withHands(startPlaying(), {
      P1: ["3S"], P2: ["4S"], P3: ["5S"],
    });

    const transition = applyCommand(initial, "P1", {
      type: "play", cards: ["3S"],
    });

    expect(transition.state.phase).toBe("settled");
    expect(transition.state.winnerSide).toBe("landlord");
    expect(transition.state.penaltyTargets).toEqual(["P2", "P3"]);
    expect(transition.state.multiplier).toBe(2);
    expect(new Set(transition.state.penalties.map((item) => item.penaltyId)).size).toBe(2);
    expect(transition.publicEvents.at(-1)).toMatchObject({
      type: "round.settled", winnerSide: "landlord", spring: "spring",
    });
  });

  test("farmer win targets the landlord and applies anti-spring", () => {
    const initial = withHands({
      ...startPlaying(),
      turn: "P2",
      playCounts: { P1: 1, P2: 0, P3: 0 },
    }, { P1: ["3S"], P2: ["4S"], P3: ["5S"] });

    const transition = applyCommand(initial, "P2", {
      type: "play", cards: ["4S"],
    });

    expect(transition.state.winnerSide).toBe("farmers");
    expect(transition.state.penaltyTargets).toEqual(["P1"]);
    expect(transition.state.multiplier).toBe(2);
    expect(transition.publicEvents.at(-1)).toMatchObject({ spring: "anti-spring" });
  });

  test("ordinary wins preserve multiplier and penalty IDs are stable and safe", () => {
    const unsafeLandlord = "地主 / ? with spaces";
    const initial = withHands({
      ...startPlaying(),
      players: [unsafeLandlord, "F/1", "F 2"],
      landlord: unsafeLandlord,
      turn: "F/1",
      playCounts: { [unsafeLandlord]: 2, "F/1": 0, "F 2": 1 },
    }, { [unsafeLandlord]: ["3S"], "F/1": ["4S"], "F 2": ["5S"] });

    const first = applyCommand(initial, "F/1", { type: "play", cards: ["4S"] });
    const repeated = applyCommand(initial, "F/1", { type: "play", cards: ["4S"] });
    const penaltyId = first.state.penalties[0]?.penaltyId ?? "";

    expect(first.state.multiplier).toBe(1);
    expect(first.state.penaltyTargets).toEqual([unsafeLandlord]);
    expect(penaltyId).toBe(repeated.state.penalties[0]?.penaltyId);
    expect(penaltyId).toMatch(/^[A-Za-z0-9._:-]+$/);
    expect(penaltyId.length).toBeLessThanOrEqual(128);
  });
});

describe("authority boundaries", () => {
  test("fail-closes malformed JSON commands without side effects", () => {
    const initial = createRound(players, new ConstantRandom(3));
    const malformed = [
      null,
      [],
      {},
      { type: 7 },
      { type: "raise" },
      { type: "bid", action: null },
      { type: "bid", action: "raise" },
      { type: "play", cards: null },
      { type: "play", cards: "3S" },
      { type: "play", cards: ["3S", 4] },
      { type: "pass", action: "rob" },
    ];

    for (const value of malformed) {
      const transition = applyCommand(
        initial,
        "P1",
        value as unknown as GameCommand,
      );
      expect(transition.state).toBe(initial);
      expect(transition.publicEvents).toEqual([]);
      expect(transition.privateEvents.size).toBe(0);
    }
  });

  test("accepts exact-shape plain JSON commands for every branch", () => {
    const waiting = createRound(players, new ConstantRandom(3));
    const bidding = startBidding(2);
    const playing = startPlaying();
    const lead = applyCommand(playing, playing.turn!, {
      type: "play", cards: [playing.hands[playing.turn!]![0]!],
    }).state;
    const cases = [
      [waiting, "P1", { type: "ready" }],
      [bidding, bidding.turn!, { type: "bid", action: "call" }],
      [playing, playing.turn!, {
        type: "play", cards: [playing.hands[playing.turn!]![0]!],
      }],
      [lead, lead.turn!, { type: "pass" }],
    ] as const;

    for (const [state, actor, command] of cases) {
      const plain = JSON.parse(JSON.stringify(command)) as GameCommand;
      const transition = applyCommand(state, actor, plain);
      expect(transition.state).not.toBe(state);
      expect(transition.publicEvents[0]?.type).not.toBe("command.rejected");
    }
  });

  test("silently rejects extra own keys and non-JSON prototypes", () => {
    const waiting = createRound(players, new ConstantRandom(3));
    const bidding = startBidding(2);
    const playing = startPlaying();
    const lead = applyCommand(playing, playing.turn!, {
      type: "play", cards: [playing.hands[playing.turn!]![0]!],
    }).state;
    const inherited = Object.assign(Object.create({ meta: true }), { type: "ready" });
    const cases = [
      [waiting, "P1", { type: "ready", action: "call" }],
      [lead, lead.turn!, { type: "pass", cards: [] }],
      [bidding, bidding.turn!, { type: "bid", action: "call", cards: [] }],
      [bidding, bidding.turn!, { type: "bid", action: "call", meta: true }],
      [playing, playing.turn!, {
        type: "play", cards: [playing.hands[playing.turn!]![0]!], action: "pass",
      }],
      [playing, playing.turn!, {
        type: "play", cards: [playing.hands[playing.turn!]![0]!], meta: true,
      }],
      [waiting, "P1", JSON.parse('{"type":"ready","__proto__":{}}')],
      [waiting, "P1", inherited],
    ] as const;

    for (const [state, actor, command] of cases) {
      const transition = applyCommand(state, actor, command as unknown as GameCommand);
      expect(transition.state).toBe(state);
      expect(transition.publicEvents).toEqual([]);
      expect(transition.privateEvents.size).toBe(0);
    }
  });



  test("rejects unknown players and commands in the wrong phase", () => {
    const waiting = createRound(players, new ConstantRandom(3));
    const unknown = applyCommand(waiting, "P9", { type: "ready" });
    const bidding = startBidding(2);
    const wrongPhase = applyCommand(bidding, "P1", { type: "ready" });

    expect(unknown.state).toBe(waiting);
    expect(unknown.publicEvents[0]).toEqual({
      type: "command.rejected", actor: "P9", reason: "unknown-player",
    });
    expect(wrongPhase.state).toBe(bidding);
    expect(wrongPhase.publicEvents[0]).toEqual({
      type: "command.rejected", actor: "P1", reason: "wrong-phase",
    });
  });

  test("routes updated hands only to the acting player", () => {
    const initial = startPlaying();
    const transition = applyCommand(initial, "P1", {
      type: "play", cards: [initial.hands.P1![0]!],
    });

    expect([...transition.privateEvents.keys()]).toEqual(["P1"]);
    expect(transition.privateEvents.get("P1")?.[0]).toMatchObject({
      type: "hand.updated", player: "P1",
    });
  });

  test("isolates landlord state, public bottom, and private hand references", () => {
    const called = bid(startBidding(2), "P1", "call").state;
    const beforeFinal = bid(called, "P2", "pass").state;
    const inputFarmerHand = [...beforeFinal.hands.P2!];
    const transition = bid(beforeFinal, "P3", "pass");
    const publicBottom = transition.publicEvents.find(
      (event) => event.type === "landlord.selected",
    );
    const privateHand = transition.privateEvents.get("P1")?.[0];
    const stateBottom = [...transition.state.bottomCards];
    const stateLandlordHand = [...transition.state.hands.P1!];

    (transition.state.hands.P2 as string[]).push("RJ");
    expect(beforeFinal.hands.P2).toEqual(inputFarmerHand);
    if (publicBottom?.type === "landlord.selected") {
      (publicBottom.bottomCards as string[])[0] = "3S";
    }
    expect(transition.state.bottomCards).toEqual(stateBottom);
    if (privateHand) (privateHand.cards as string[])[0] = "4S";
    expect(transition.state.hands.P1).toEqual(stateLandlordHand);
  });

  test("isolates combination cards and settlement penalties", () => {
    const playing = startPlaying();
    const play = applyCommand(playing, "P1", {
      type: "play", cards: [playing.hands.P1![0]!],
    });
    const playEvent = play.publicEvents[0];
    const stateCards = [...play.state.currentTrick!.combination.cards];
    if (playEvent?.type === "play.accepted") {
      (playEvent.combination.cards as string[])[0] = "RJ";
      expect(playEvent.cards).not.toEqual(playEvent.combination.cards);
    }
    expect(play.state.currentTrick?.combination.cards).toEqual(stateCards);

    const finishable = withHands(startPlaying(), {
      P1: ["3S"], P2: ["4S"], P3: ["5S"],
    });
    const settled = applyCommand(finishable, "P1", {
      type: "play", cards: ["3S"],
    });
    const result = settled.publicEvents.at(-1);
    const statePenalty = settled.state.penalties[0]?.penaltyId;
    if (result?.type === "round.settled") {
      (settled.state.penalties[0] as { penaltyId: string }).penaltyId = "state-change";
      (settled.state.penaltyTargets as string[]).push("extra-target");
      expect(result.penalties[0]?.penaltyId).toBe(statePenalty);
      expect(finishable.penaltyTargets).toEqual([]);
      (result.penalties[0] as { penaltyId: string }).penaltyId = "changed";
    }
    expect(settled.state.penalties[0]?.penaltyId).toBe("state-change");
  });

  test("keeps complete hands out of public events", () => {
    let state = createRound(players, new ConstantRandom(2));
    state = ready(state, "P1").state;
    state = ready(state, "P2").state;
    const started = ready(state, "P3");
    const called = bid(started.state, "P1", "call");
    const firstPass = bid(called.state, "P2", "pass");
    const selected = bid(firstPass.state, "P3", "pass");
    const played = applyCommand(selected.state, "P1", {
      type: "play", cards: [selected.state.hands.P1![0]!],
    });
    const events = [started, called, firstPass, selected, played]
      .flatMap((transition) => transition.publicEvents);

    expect(JSON.stringify(events)).not.toMatch(/"hands?":/);
  });

  test("keeps authoritative state JSON serializable", () => {
    const states = [
      createRound(players, new ConstantRandom(5)),
      startBidding(2),
      startPlaying(),
    ];

    for (const state of states) {
      expect(JSON.parse(JSON.stringify(state))).toEqual(state);
    }
  });
});
