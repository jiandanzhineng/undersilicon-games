import type { CardId } from "./cards.ts";
import type { Combination } from "./combinations.ts";
import type { PublicEventPayload, PublicProjection } from "./protocol.ts";
import { selectLegalResponse } from "./rules.ts";
import type { GameEvent, WinnerSide } from "./state.ts";

type SettledEvent = Extract<GameEvent, { type: "round.settled" }>;

/**
 * 本机核对：只用本机按顺序收到的公开事件重放一局，确认房主给出的结果成立。
 * 任何缺号、恢复快照或与规则不符的记录都会让本局核对失败（宁可不罚）。
 */
export type RoundVerdict =
  | {
    readonly ok: true;
    readonly roundId: string;
    readonly winner: string;
    readonly winnerSide: WinnerSide;
    readonly losers: readonly string[];
  }
  | { readonly ok: false; readonly roundId: string; readonly reason: string };

interface RoundRecord {
  readonly roundId: string;
  readonly players: readonly string[];
  complete: boolean;
  failure?: string;
  landlord: string | null;
  /** 地主确定时公开的 3 张底牌。 */
  bottomCards: readonly CardId[] | null;
  turn: string | null;
  trick: { player: string; combination: Combination } | null;
  passes: number;
  /** 每个座位已出的牌（按出牌顺序）。 */
  readonly played: Map<string, CardId[]>;
  readonly seen: Set<CardId>;
  lastPlayer: string | null;
}

const LANDLORD_CARDS = 20;
const FARMER_CARDS = 17;
const BOTTOM_CARDS = 3;

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item) => right.includes(item))
    && new Set(left).size === left.length;
}

export class RoundLedger {
  private round?: RoundRecord;
  private settled?: { round: RoundRecord; event: SettledEvent };
  private lastEventSeq = 0;

  /** 收到恢复快照：中间的公开记录缺失，当前这局不能再核对通过。 */
  markRecovered(eventSeq: number): void {
    this.lastEventSeq = eventSeq;
    this.fail("本局记录不完整（中途恢复）");
  }

  /** 按顺序喂入公开事件；遇到结算时返回本局核对结论。 */
  apply(payload: PublicEventPayload): RoundVerdict | null {
    if (this.lastEventSeq !== 0 && payload.eventSeq !== this.lastEventSeq + 1) {
      this.fail("本局记录有缺号");
    }
    this.lastEventSeq = payload.eventSeq;
    const seats = payload.projection.seats.map((seat) => seat.userId);
    for (const event of payload.events) this.applyEvent(event, seats);
    // 事件之后的投影必须与本机重放的这局一致（局 ID、座位、地主）。
    if (this.round) this.checkProjection(this.round, payload.projection);
    const settled = this.settled;
    this.settled = undefined;
    if (!settled) return null;
    if (this.round === settled.round) this.round = undefined;
    return this.settle(settled.round, settled.event, payload.projection);
  }

  private fail(reason: string): void {
    if (!this.round) return;
    this.round.complete = false;
    this.round.failure ??= reason;
  }

  private begin(roundId: string, players: readonly string[]): void {
    this.round = {
      roundId, players: [...players], complete: true, landlord: null, bottomCards: null,
      turn: null, trick: null, passes: 0,
      played: new Map(players.map((player) => [player, []])),
      seen: new Set(), lastPlayer: null,
    };
    if (players.length !== 3 || new Set(players).size !== 3) this.fail("座位记录不一致");
  }

  private next(round: RoundRecord, player: string): string {
    const index = round.players.indexOf(player);
    return round.players[(index + 1) % round.players.length]!;
  }

  private applyEvent(event: GameEvent, seats: readonly string[]): void {
    if (event.type === "bidding.started" || event.type === "round.redealt") {
      this.begin(event.roundId, seats);
      return;
    }
    const round = this.round;
    if (!round) return;
    if (this.settled?.round === round) this.fail("结算后仍有记录");
    switch (event.type) {
      case "landlord.selected":
        if (round.landlord !== null || !round.players.includes(event.player)
            || event.bottomCards.length !== BOTTOM_CARDS
            || new Set(event.bottomCards).size !== BOTTOM_CARDS) {
          this.fail("地主记录不一致");
        }
        round.landlord = event.player;
        round.bottomCards = [...event.bottomCards];
        round.turn = event.player;
        return;
      case "play.accepted":
        this.applyPlay(round, event.player, event.cards);
        return;
      case "pass.accepted":
        if (round.turn !== event.player || !round.trick
            || round.trick.player === event.player) this.fail("过牌记录不一致");
        round.passes++;
        round.turn = this.next(round, event.player);
        round.lastPlayer = null;
        return;
      case "trick.reset":
        if (!round.trick || round.trick.player !== event.leader || round.passes !== 2) {
          this.fail("轮次记录不一致");
        }
        round.trick = null;
        round.passes = 0;
        round.turn = event.leader;
        return;
      case "round.settled":
        // 结论等本包投影核对完再给出；本局到此结束。
        this.settled = { round, event };
        return;
      default:
        return;
    }
  }

  private applyPlay(round: RoundRecord, player: string, cards: readonly CardId[]): void {
    if (round.landlord === null || round.turn !== player) {
      this.fail("出牌顺序不一致");
      return;
    }
    if (new Set(cards).size !== cards.length || cards.some((card) => round.seen.has(card))) {
      this.fail("出牌记录有重复牌");
    }
    if (player !== round.landlord
        && cards.some((card) => round.bottomCards?.includes(card))) {
      this.fail("农民出了底牌");
    }
    const combination = selectLegalResponse(cards, round.trick?.combination ?? null);
    if (!combination) this.fail("出牌不合规则");
    for (const card of cards) round.seen.add(card);
    const played = round.played.get(player) ?? [];
    played.push(...cards);
    round.played.set(player, played);
    if (played.length > this.handSize(round, player)) this.fail("出牌数超过手牌");
    if (combination) round.trick = { player, combination };
    round.passes = 0;
    round.turn = this.next(round, player);
    round.lastPlayer = player;
  }

  private handSize(round: RoundRecord, player: string): number {
    return player === round.landlord ? LANDLORD_CARDS : FARMER_CARDS;
  }

  /** 每包事件之后：投影的局 ID、座位顺序、地主身份与底牌都必须与本机记录一致。 */
  private checkProjection(round: RoundRecord, projection: PublicProjection): void {
    if (projection.roundId !== round.roundId) this.fail("局 ID 不一致");
    const seats = projection.seats.map((seat) => seat.userId);
    if (seats.length !== round.players.length
        || seats.some((userId, index) => userId !== round.players[index])) {
      this.fail("座位记录不一致");
    }
    if (projection.landlord !== round.landlord) this.fail("地主记录不一致");
    if (round.landlord === null) return;
    const roles = projection.seats.every((seat) =>
      seat.role === (seat.userId === round.landlord ? "landlord" : "farmer"));
    if (!roles) this.fail("地主记录不一致");
    if (!sameMembers(projection.bottomCards, round.bottomCards ?? [])) {
      this.fail("底牌记录不一致");
    }
  }

  private settle(
    round: RoundRecord,
    event: SettledEvent,
    projection: PublicProjection,
  ): RoundVerdict {
    const winnerSide = event.winnerSide;
    const targets = event.penalties.map((item) => item.targetUserId);
    const roundId = round.roundId;
    if (!round.complete) {
      return { ok: false, roundId, reason: round.failure ?? "本局记录不完整" };
    }
    const winner = round.lastPlayer;
    if (!winner || round.landlord === null
        || round.played.get(winner)?.length !== this.handSize(round, winner)) {
      return { ok: false, roundId, reason: "赢家没有出完牌" };
    }
    if (winner === round.landlord
        && !round.bottomCards?.every((card) => round.played.get(winner)!.includes(card))) {
      return { ok: false, roundId, reason: "地主出的牌不含全部底牌" };
    }
    const expectedSide: WinnerSide = winner === round.landlord ? "landlord" : "farmers";
    if (expectedSide !== winnerSide) {
      return { ok: false, roundId, reason: "胜负阵营不一致" };
    }
    const losers = expectedSide === "landlord"
      ? round.players.filter((player) => player !== round.landlord)
      : [round.landlord];
    const sameTargets = targets.length === losers.length
      && losers.every((loser) => targets.includes(loser));
    if (!sameTargets) return { ok: false, roundId, reason: "输家名单不一致" };
    if (!this.projectionMatchesSettlement(round, event, projection)) {
      return { ok: false, roundId, reason: "最终投影与结算不一致" };
    }
    return { ok: true, roundId, winner, winnerSide, losers };
  }

  /** 结算那包的投影：已结算、结果与结算事件一致、各座位剩余牌数与出牌记录一致。 */
  private projectionMatchesSettlement(
    round: RoundRecord,
    event: SettledEvent,
    projection: PublicProjection,
  ): boolean {
    const result = projection.result;
    if (projection.phase !== "settled" || !result || projection.roundId !== round.roundId
        || projection.landlord !== round.landlord) return false;
    const resultTargets = result.penalties.map((item) => item.targetUserId);
    const eventTargets = event.penalties.map((item) => item.targetUserId);
    return result.winnerSide === event.winnerSide
      && sameMembers(resultTargets, eventTargets)
      && projection.seats.every((seat) => seat.remaining
        === this.handSize(round, seat.userId) - (round.played.get(seat.userId)?.length ?? 0));
  }
}
