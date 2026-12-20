import { describe, expect, test } from "bun:test";
import { RoundLedger, type RoundVerdict } from "../src/audit.ts";
import { applyCommand, createRound } from "../src/reducer.ts";
import { projectPublic, type PublicEventPayload } from "../src/protocol.ts";
import type { GameCommand, GameEvent, RoundState } from "../src/state.ts";

const players = ["P1", "P2", "P3"];
const fixed = { getRandomValues: (array: Uint32Array) => { array[0] = 2; return array; } };

/** 用真实规则引擎跑一局地主一张张出完，返回按序的公开事件包。 */
function landlordWinPayloads(): { payloads: PublicEventPayload[]; landlord: string } {
  let state: RoundState = createRound(players, fixed);
  const payloads: PublicEventPayload[] = [];
  const act = (actor: string, command: GameCommand) => {
    const transition = applyCommand(state, actor, command);
    state = transition.state;
    const events = transition.publicEvents.filter((event) => event.type !== "command.rejected");
    if (events.length === 0) throw new Error(`rejected ${actor} ${JSON.stringify(command)}`);
    payloads.push({ eventSeq: payloads.length + 1, events, projection: projectPublic(state, false) });
  };
  for (const player of players) act(player, { type: "ready" });
  act(state.turn!, { type: "bid", action: "call" });
  act(state.turn!, { type: "bid", action: "pass" });
  act(state.turn!, { type: "bid", action: "pass" });
  const landlord = state.landlord!;
  while (state.phase === "playing") {
    act(landlord, { type: "play", cards: [state.hands[landlord]![0]!] });
    while (state.phase === "playing" && state.turn !== landlord) {
      act(state.turn!, { type: "pass" });
    }
  }
  return { payloads, landlord };
}

function replay(payloads: PublicEventPayload[], ledger = new RoundLedger()): RoundVerdict | null {
  let verdict: RoundVerdict | null = null;
  for (const payload of payloads) verdict = ledger.apply(payload) ?? verdict;
  return verdict;
}

function editEvents(
  payloads: PublicEventPayload[],
  edit: (event: GameEvent) => GameEvent,
): PublicEventPayload[] {
  return payloads.map((payload) => ({ ...payload, events: payload.events.map(edit) }));
}

describe("local result verification", () => {
  test("a complete public record confirms the winner and losers", () => {
    const { payloads, landlord } = landlordWinPayloads();
    const verdict = replay(payloads);
    expect(verdict).toMatchObject({ ok: true, winner: landlord, winnerSide: "landlord" });
    expect(verdict && verdict.ok && [...verdict.losers].sort())
      .toEqual(players.filter((player) => player !== landlord).sort());
  });

  test("a missing event number fails verification", () => {
    const { payloads } = landlordWinPayloads();
    const gapped = payloads.filter((_, index) => index !== payloads.length - 4)
      .map((payload) => payload);
    expect(replay(gapped)).toMatchObject({ ok: false });
  });

  test("a recovery snapshot mid-round fails verification", () => {
    const { payloads } = landlordWinPayloads();
    const ledger = new RoundLedger();
    const half = Math.floor(payloads.length / 2);
    replay(payloads.slice(0, half), ledger);
    ledger.markRecovered(payloads[half]!.eventSeq - 1);
    expect(replay(payloads.slice(half), ledger)).toMatchObject({ ok: false });
  });

  test("a forged winner side or loser list fails verification", () => {
    const { payloads, landlord } = landlordWinPayloads();
    const forgedSide = editEvents(payloads, (event) => event.type === "round.settled"
      ? { ...event, winnerSide: "farmers" } : event);
    expect(replay(forgedSide)).toMatchObject({ ok: false, reason: "胜负阵营不一致" });
    const forgedLosers = editEvents(payloads, (event) => event.type === "round.settled"
      ? { ...event, penalties: [{ targetUserId: landlord, penaltyId: "penalty.x" }] } : event);
    expect(replay(forgedLosers)).toMatchObject({ ok: false, reason: "输家名单不一致" });
  });

  test("settling before the winner played out every card fails", () => {
    const { payloads } = landlordWinPayloads();
    const settledIndex = payloads.findIndex((payload) =>
      payload.events.some((event) => event.type === "round.settled"));
    const settled = payloads[settledIndex]!.events.find((event) => event.type === "round.settled")!;
    const early = payloads.slice(0, 12).concat([{
      ...payloads[settledIndex]!, eventSeq: 13, events: [settled],
    }]);
    expect(replay(early)).toMatchObject({ ok: false });
  });

  test("a duplicated card in the play record fails", () => {
    const { payloads, landlord } = landlordWinPayloads();
    const firstPlay = payloads.find((payload) =>
      payload.events.some((event) => event.type === "play.accepted"))!;
    const card = (firstPlay.events.find((event) => event.type === "play.accepted") as
      Extract<GameEvent, { type: "play.accepted" }>).cards[0]!;
    let seen = 0;
    const duplicated = editEvents(payloads, (event) => {
      if (event.type !== "play.accepted" || event.player !== landlord) return event;
      seen++;
      return seen === 2 ? { ...event, cards: [card] } : event;
    });
    expect(replay(duplicated)).toMatchObject({ ok: false });
  });
});

/** 记录一局（可先全员不叫重发一次），同时返回底牌和一张农民手牌。 */
function recordRound(redealFirst = false) {
  let state: RoundState = createRound(players, fixed);
  const payloads: PublicEventPayload[] = [];
  const act = (actor: string, command: GameCommand) => {
    const transition = applyCommand(state, actor, command);
    state = transition.state;
    payloads.push({
      eventSeq: payloads.length + 1, events: transition.publicEvents,
      projection: projectPublic(state, false),
    });
  };
  for (const player of players) act(player, { type: "ready" });
  if (redealFirst) for (let index = 0; index < 3; index++) act(state.turn!, { type: "bid", action: "pass" });
  act(state.turn!, { type: "bid", action: "call" });
  act(state.turn!, { type: "bid", action: "pass" });
  act(state.turn!, { type: "bid", action: "pass" });
  const landlord = state.landlord!;
  const bottom = [...state.bottomCards];
  const farmer = players.find((player) => player !== landlord)!;
  const farmerCard = state.hands[farmer]![0]!;
  while (state.phase === "playing") {
    act(landlord, { type: "play", cards: [state.hands[landlord]![0]!] });
    while (state.phase === "playing" && state.turn !== landlord) act(state.turn!, { type: "pass" });
  }
  return { payloads, landlord, bottom, farmer, farmerCard };
}

type Play = Extract<GameEvent, { type: "play.accepted" }>;

function withProjection(payload: PublicEventPayload, edit: Partial<PublicEventPayload["projection"]>) {
  return { ...payload, projection: { ...payload.projection, ...edit } };
}

describe("verification cross-checks the bottom cards and projections", () => {
  test("a redeal followed by a normal round still verifies", () => {
    const { payloads } = recordRound(true);
    expect(payloads.some((payload) => payload.events.some((e) => e.type === "round.redealt")))
      .toBe(true);
    expect(replay(payloads)).toMatchObject({ ok: true });
  });

  test("a landlord who played out 20 cards without every bottom card fails", () => {
    const { payloads, bottom, farmerCard } = recordRound();
    const forged = editEvents(payloads, (event) => {
      if (event.type !== "play.accepted" || event.cards[0] !== bottom[0]) return event;
      return { ...event, cards: [farmerCard],
        combination: { ...(event as Play).combination, cards: [farmerCard] } } as GameEvent;
    });
    expect(replay(forged)).toMatchObject({ ok: false, reason: "地主出的牌不含全部底牌" });
  });

  test("a farmer playing a bottom card fails", () => {
    const { payloads, farmer, bottom } = recordRound();
    let injected = false;
    const forged = editEvents(payloads, (event) => {
      if (injected || event.type !== "pass.accepted" || event.player !== farmer) return event;
      injected = true;
      const card = bottom[0]!;
      return { type: "play.accepted", player: farmer, cards: [card], multiplier: 1,
        combination: { kind: "single", cards: [card], rank: 0, length: 1, bomb: false } } as unknown as GameEvent;
    });
    expect(injected).toBe(true);
    expect(replay(forged)).toMatchObject({ ok: false, reason: "农民出了底牌" });
  });

  test("bottom cards in the projection must match the landlord selection", () => {
    const { payloads, farmerCard } = recordRound();
    const index = payloads.findIndex((p) => p.events.some((e) => e.type === "landlord.selected"));
    const forged = [...payloads];
    const bottomCards = [farmerCard, ...payloads[index]!.projection.bottomCards.slice(1)];
    forged[index] = withProjection(payloads[index]!, { bottomCards });
    expect(replay(forged)).toMatchObject({ ok: false, reason: "底牌记录不一致" });
  });

  test("a projection round id that differs from the round fails", () => {
    const { payloads } = recordRound();
    const middle = [...payloads];
    const at = Math.floor(payloads.length / 2);
    middle[at] = withProjection(payloads[at]!, { roundId: "round-9-forged" });
    expect(replay(middle)).toMatchObject({ ok: false, reason: "局 ID 不一致" });
    const final = [...payloads];
    final[final.length - 1] = withProjection(payloads.at(-1)!, { roundId: "round-9-forged" });
    expect(replay(final)).toMatchObject({ ok: false, reason: "局 ID 不一致" });
  });

  test("swapped seats or a changed landlord mid-round fail", () => {
    const { payloads, farmer } = recordRound();
    const at = Math.floor(payloads.length / 2);
    const seats = [...payloads[at]!.projection.seats].reverse();
    const swapped = [...payloads];
    swapped[at] = withProjection(payloads[at]!, { seats });
    expect(replay(swapped)).toMatchObject({ ok: false, reason: "座位记录不一致" });
    const moved = [...payloads];
    moved[at] = withProjection(payloads[at]!, { landlord: farmer });
    expect(replay(moved)).toMatchObject({ ok: false, reason: "地主记录不一致" });
  });

  test("a final projection whose result contradicts the settlement fails", () => {
    const { payloads, landlord } = recordRound();
    const last = payloads.at(-1)!;
    const result = last.projection.result!;
    const cases = [
      { ...result, winnerSide: "farmers" as const },
      { ...result, penalties: [{ targetUserId: landlord, penaltyId: "penalty.x" }] },
    ];
    for (const forgedResult of cases) {
      const forged = [...payloads.slice(0, -1), withProjection(last, { result: forgedResult })];
      expect(replay(forged)).toMatchObject({ ok: false, reason: "最终投影与结算不一致" });
    }
    const unsettled = [...payloads.slice(0, -1), withProjection(last, { result: null })];
    expect(replay(unsettled)).toMatchObject({ ok: false, reason: "最终投影与结算不一致" });
    const seats = last.projection.seats.map((seat) => ({ ...seat, remaining: 0 }));
    const counts = [...payloads.slice(0, -1), withProjection(last, { seats })];
    expect(replay(counts)).toMatchObject({ ok: false, reason: "最终投影与结算不一致" });
  });
});
