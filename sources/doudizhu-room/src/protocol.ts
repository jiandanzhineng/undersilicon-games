import type { CardId } from "./cards.ts";
import type { Combination, CombinationKind } from "./combinations.ts";
import type {
  BidAction,
  BiddingState,
  GameCommand,
  GamePhase,
  GameEvent,
  PrivateGameEvent,
  PenaltyIntent,
  RejectionReason,
  RoundState,
  SpringKind,
  WinnerSide,
} from "./state.ts";

export interface ReceivedEnvelopeLike {
  readonly topicUserId?: string;
  readonly envelope: {
    readonly type: string;
    readonly payload: unknown;
  };
}

export type Unsubscribe = () => void;

export interface CommandPayload {
  readonly commandId: string;
  readonly roundId: string;
  readonly command: GameCommand;
}

export interface PublicSeat {
  readonly userId: string;
  readonly role: "landlord" | "farmer" | "unassigned";
  readonly ready: boolean;
  readonly remaining: number;
}

export interface PublicProjection {
  readonly phase: GamePhase;
  readonly roundId: string;
  readonly roundNumber: number;
  readonly seats: readonly PublicSeat[];
  readonly bidding: BiddingState;
  readonly landlord: string | null;
  readonly turn: string | null;
  readonly multiplier: number;
  readonly bottomCards: readonly CardId[];
  readonly currentTrick: { readonly player: string; readonly combination: Combination } | null;
  readonly consecutivePasses: number;
  readonly result: {
    readonly winnerSide: WinnerSide;
    readonly spring: SpringKind;
    readonly penalties: readonly PenaltyIntent[];
  } | null;
  readonly paused: boolean;
}

export interface PrivateProjection {
  readonly userId: string;
  readonly roundId: string;
  readonly hand: readonly CardId[];
}

export interface PublicEventPayload {
  readonly eventSeq: number;
  readonly events: readonly GameEvent[];
  readonly projection: PublicProjection;
}

export interface PrivateUpdatePayload {
  readonly privateMessageId: string;
  readonly eventSeq: number;
  readonly event: PrivateGameEvent;
  readonly projection: PrivateProjection;
}

export interface RecoveryPayload {
  readonly privateMessageId: string;
  readonly eventSeq: number;
  readonly publicProjection: PublicProjection;
  readonly privateProjection: PrivateProjection;
}

export interface SyncRequestPayload {
  readonly lastEventSeq: number;
}

export interface PrivateAckPayload {
  readonly privateMessageId: string;
}

const identifierPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const cardPattern = /^(?:(?:3|4|5|6|7|8|9|10|J|Q|K|A|2)[SHCD]|[BR]J)$/;
const phases = ["waiting", "bidding", "playing", "settled"] as const;
const roles = ["landlord", "farmer", "unassigned"] as const;
const combinationKinds: readonly CombinationKind[] = [
  "single", "pair", "trio", "trio_single", "trio_pair", "straight",
  "consecutive_pairs", "airplane", "airplane_single", "airplane_pair",
  "four_with_two_singles", "four_with_two_pairs", "bomb", "rocket",
];
const ranks = ["3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A", "2", "BJ", "RJ"] as const;

export function isBoundedIdentifier(value: unknown): value is string {
  return typeof value === "string" && identifierPattern.test(value);
}

function record(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? value as Record<string, unknown>
    : null;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

function safeNonNegative(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function isCardArray(value: unknown): value is CardId[] {
  return Array.isArray(value)
    && value.every((card) => typeof card === "string" && cardPattern.test(card));
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function parseCombination(value: unknown): Combination | null {
  const input = record(value);
  if (!input || !exactKeys(input, ["kind", "cards", "mainRank", "chainLength", "bomb"])
      || !combinationKinds.includes(input.kind as CombinationKind)
      || !isCardArray(input.cards)
      || !ranks.includes(input.mainRank as Combination["mainRank"])
      || !safeNonNegative(input.chainLength) || input.chainLength === 0
      || typeof input.bomb !== "boolean") return null;
  return {
    kind: input.kind as CombinationKind,
    cards: [...input.cards],
    mainRank: input.mainRank as Combination["mainRank"],
    chainLength: input.chainLength,
    bomb: input.bomb,
  };
}

function parseSeat(value: unknown): PublicSeat | null {
  const input = record(value);
  if (!input || !exactKeys(input, ["userId", "role", "ready", "remaining"])
      || typeof input.userId !== "string"
      || !roles.includes(input.role as PublicSeat["role"])
      || typeof input.ready !== "boolean" || !safeNonNegative(input.remaining)
      || input.remaining > 20) return null;
  return {
    userId: input.userId,
    role: input.role as PublicSeat["role"],
    ready: input.ready,
    remaining: input.remaining,
  };
}

function parseCommand(value: unknown): GameCommand | null {
  const input = record(value);
  if (!input) return null;
  if (input.type === "ready" && exactKeys(input, ["type"])) return { type: "ready" };
  if (input.type === "pass" && exactKeys(input, ["type"])) return { type: "pass" };
  if (input.type === "bid" && exactKeys(input, ["type", "action"])) {
    const action = input.action as BidAction;
    return action === "call" || action === "rob" || action === "pass"
      ? { type: "bid", action }
      : null;
  }
  if (input.type === "play" && exactKeys(input, ["type", "cards"])
      && isCardArray(input.cards)
      && input.cards.length >= 1 && input.cards.length <= 20
      && new Set(input.cards).size === input.cards.length) {
    return { type: "play", cards: [...input.cards] };
  }
  return null;
}

export function parseCommandPayload(value: unknown): CommandPayload | null {
  const input = record(value);
  if (!input || !isBoundedIdentifier(input.commandId)
      || !isBoundedIdentifier(input.roundId)) return null;
  const command = parseCommand(input.command);
  return command ? { commandId: input.commandId, roundId: input.roundId, command } : null;
}

export function parseSyncRequest(value: unknown): SyncRequestPayload | null {
  const input = record(value);
  return input && exactKeys(input, ["lastEventSeq"])
    && Number.isSafeInteger(input.lastEventSeq) && (input.lastEventSeq as number) >= 0
    ? { lastEventSeq: input.lastEventSeq as number }
    : null;
}

export function parsePrivateAck(value: unknown): PrivateAckPayload | null {
  const input = record(value);
  return input && exactKeys(input, ["privateMessageId"])
    && isBoundedIdentifier(input.privateMessageId)
    ? { privateMessageId: input.privateMessageId }
    : null;
}

export function serializeCommandPayload(value: CommandPayload): CommandPayload {
  const parsed = parseCommandPayload(value);
  if (!parsed) throw new TypeError("Invalid game command payload");
  return JSON.parse(JSON.stringify(parsed)) as CommandPayload;
}

function cloneCombination(combination: Combination): Combination {
  return { ...combination, cards: [...combination.cards] };
}

export function projectPublic(state: RoundState, paused: boolean): PublicProjection {
  return {
    phase: state.phase,
    roundId: state.roundId,
    roundNumber: state.roundNumber,
    seats: state.players.map((userId) => ({
      userId,
      role: state.landlord === null
        ? "unassigned"
        : state.landlord === userId ? "landlord" : "farmer",
      ready: state.readyPlayers.includes(userId),
      remaining: state.hands[userId]?.length ?? 0,
    })),
    bidding: { ...state.bidding, acted: [...state.bidding.acted] },
    landlord: state.landlord,
    turn: state.turn,
    multiplier: state.multiplier,
    bottomCards: state.landlord === null ? [] : [...state.bottomCards],
    currentTrick: state.currentTrick ? {
      player: state.currentTrick.player,
      combination: cloneCombination(state.currentTrick.combination),
    } : null,
    consecutivePasses: state.consecutivePasses,
    result: state.winnerSide ? {
      winnerSide: state.winnerSide,
      spring: state.spring,
      penalties: state.penalties.map((penalty) => ({ ...penalty })),
    } : null,
    paused,
  };
}

export function projectPrivate(
  state: RoundState,
  userId: string,
): PrivateProjection {
  return { userId, roundId: state.roundId, hand: [...(state.hands[userId] ?? [])] };
}

export function parsePublicProjection(value: unknown): PublicProjection | null {
  const input = record(value);
  if (!input || !exactKeys(input, [
    "phase", "roundId", "roundNumber", "seats", "bidding", "landlord",
    "turn", "multiplier", "bottomCards", "currentTrick", "consecutivePasses",
    "result", "paused",
  ]) || !phases.includes(input.phase as GamePhase) || !isBoundedIdentifier(input.roundId)
      || !safeNonNegative(input.roundNumber)
      || !Array.isArray(input.seats) || input.seats.length !== 3
      || !nullableString(input.landlord) || !nullableString(input.turn)
      || typeof input.multiplier !== "number" || !Number.isFinite(input.multiplier)
      || input.multiplier < 1 || !isCardArray(input.bottomCards)
      || !safeNonNegative(input.consecutivePasses) || input.consecutivePasses > 2
      || typeof input.paused !== "boolean") return null;
  const seats = input.seats.map(parseSeat);
  if (seats.some((seat) => !seat)) return null;
  const concreteSeats = seats as PublicSeat[];
  const userIds = concreteSeats.map((seat) => seat.userId);
  if (new Set(userIds).size !== 3
      || (input.landlord !== null && !userIds.includes(input.landlord))
      || (input.turn !== null && !userIds.includes(input.turn))) return null;
  const trick = parseTrick(input.currentTrick, userIds);
  const result = parseResult(input.result);
  const bidding = parseBidding(input.bidding, userIds);
  if (trick === undefined || result === undefined || !bidding) return null;
  return {
    phase: input.phase as GamePhase,
    roundId: input.roundId,
    roundNumber: input.roundNumber,
    seats: concreteSeats,
    bidding,
    landlord: input.landlord,
    turn: input.turn,
    multiplier: input.multiplier,
    bottomCards: [...input.bottomCards],
    currentTrick: trick,
    consecutivePasses: input.consecutivePasses,
    result,
    paused: input.paused,
  };
}

function parseBidding(value: unknown, users: readonly string[]): BiddingState | null {
  const input = record(value);
  if (!input || !exactKeys(input, ["stage", "candidate", "acted"])
      || (input.stage !== "call" && input.stage !== "rob")
      || !nullableString(input.candidate) || !Array.isArray(input.acted)
      || !input.acted.every((user) => typeof user === "string" && users.includes(user))
      || (input.candidate !== null && !users.includes(input.candidate))) return null;
  return {
    stage: input.stage,
    candidate: input.candidate,
    acted: [...input.acted] as string[],
  };
}

function parseTrick(
  value: unknown,
  users: readonly string[],
): PublicProjection["currentTrick"] | undefined {
  if (value === null) return null;
  const input = record(value);
  const combination = parseCombination(input?.combination);
  if (!input || !exactKeys(input, ["player", "combination"])
      || typeof input.player !== "string" || !users.includes(input.player)
      || !combination) return undefined;
  return { player: input.player, combination };
}

function parseResult(value: unknown): PublicProjection["result"] | undefined {
  if (value === null) return null;
  const input = record(value);
  if (!input || !exactKeys(input, ["winnerSide", "spring", "penalties"])
      || (input.winnerSide !== "landlord" && input.winnerSide !== "farmers")
      || ![null, "spring", "anti-spring"].includes(input.spring as SpringKind)
      || !Array.isArray(input.penalties)) return undefined;
  const penalties = parsePenalties(input.penalties);
  if (!penalties) return undefined;
  return {
    winnerSide: input.winnerSide,
    spring: input.spring as SpringKind,
    penalties,
  };
}

function parsePenalties(values: unknown[]): PenaltyIntent[] | null {
  const penalties: PenaltyIntent[] = [];
  for (const value of values) {
    const penalty = record(value);
    if (!penalty || !exactKeys(penalty, ["targetUserId", "penaltyId"])
        || typeof penalty.targetUserId !== "string"
        || !isBoundedIdentifier(penalty.penaltyId)) return null;
    penalties.push({ targetUserId: penalty.targetUserId, penaltyId: penalty.penaltyId });
  }
  return penalties;
}

export function parsePrivateProjection(value: unknown): PrivateProjection | null {
  const input = record(value);
  return input && exactKeys(input, ["userId", "roundId", "hand"])
    && typeof input.userId === "string" && isBoundedIdentifier(input.roundId)
      && isCardArray(input.hand)
    ? { userId: input.userId, roundId: input.roundId, hand: [...input.hand] }
    : null;
}

function parseSimpleGameEvent(input: Record<string, unknown>): GameEvent | null {
  if (input.type === "player.ready" && exactKeys(input, ["type", "player"])
      && typeof input.player === "string") {
    return { type: "player.ready", player: input.player };
  }
  if (input.type === "pass.accepted" && exactKeys(input, ["type", "player"])
      && typeof input.player === "string") {
    return { type: "pass.accepted", player: input.player };
  }
  if (input.type === "trick.reset" && exactKeys(input, ["type", "leader"])
      && typeof input.leader === "string") {
    return { type: "trick.reset", leader: input.leader };
  }
  if (input.type === "bidding.started"
      && exactKeys(input, ["type", "roundId", "firstCaller"])
      && isBoundedIdentifier(input.roundId) && typeof input.firstCaller === "string") {
    return { type: "bidding.started", roundId: input.roundId, firstCaller: input.firstCaller };
  }
  if (input.type === "round.redealt"
      && exactKeys(input, ["type", "roundId", "firstCaller"])
      && isBoundedIdentifier(input.roundId) && typeof input.firstCaller === "string") {
    return { type: "round.redealt", roundId: input.roundId, firstCaller: input.firstCaller };
  }
  return null;
}

function bidAction(value: unknown): value is BidAction {
  return value === "call" || value === "rob" || value === "pass";
}

function positiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1;
}

export function parseGameEvent(value: unknown): GameEvent | null {
  const input = record(value);
  if (!input || typeof input.type !== "string") return null;
  const simple = parseSimpleGameEvent(input);
  if (simple) return simple;
  if (input.type === "bid.accepted"
      && exactKeys(input, ["type", "player", "action", "multiplier"])
      && typeof input.player === "string" && bidAction(input.action)
      && positiveNumber(input.multiplier)) {
    return {
      type: "bid.accepted", player: input.player,
      action: input.action, multiplier: input.multiplier,
    };
  }
  if (input.type === "landlord.selected"
      && exactKeys(input, ["type", "player", "bottomCards", "multiplier"])
      && typeof input.player === "string" && isCardArray(input.bottomCards)
      && positiveNumber(input.multiplier)) {
    return {
      type: "landlord.selected", player: input.player,
      bottomCards: [...input.bottomCards], multiplier: input.multiplier,
    };
  }
  if (input.type === "play.accepted"
      && exactKeys(input, ["type", "player", "cards", "combination", "multiplier"])
      && typeof input.player === "string" && isCardArray(input.cards)
      && positiveNumber(input.multiplier)) {
    const combination = parseCombination(input.combination);
    return combination ? {
      type: "play.accepted", player: input.player, cards: [...input.cards],
      combination, multiplier: input.multiplier,
    } : null;
  }
  return parseTerminalGameEvent(input);
}

function parseTerminalGameEvent(input: Record<string, unknown>): GameEvent | null {
  if (input.type === "command.rejected"
      && exactKeys(input, ["type", "actor", "reason"])
      && typeof input.actor === "string"
      && [
        "unknown-player", "wrong-phase", "not-your-turn", "invalid-bid",
        "invalid-cards", "cards-not-owned", "play-does-not-beat", "leader-cannot-pass",
      ].includes(String(input.reason))) {
    return {
      type: "command.rejected",
      actor: input.actor,
      reason: input.reason as RejectionReason,
    };
  }
  if (input.type !== "round.settled"
      || !exactKeys(input, ["type", "winnerSide", "multiplier", "spring", "penalties"])
      || (input.winnerSide !== "landlord" && input.winnerSide !== "farmers")
      || !positiveNumber(input.multiplier)
      || ![null, "spring", "anti-spring"].includes(input.spring as SpringKind)
      || !Array.isArray(input.penalties)) return null;
  const penalties = parsePenalties(input.penalties);
  return !penalties ? null : {
    type: "round.settled",
    winnerSide: input.winnerSide,
    multiplier: input.multiplier,
    spring: input.spring as SpringKind,
    penalties,
  };
}

export function parsePublicEventPayload(value: unknown): PublicEventPayload | null {
  const input = record(value);
  if (!input || !exactKeys(input, ["eventSeq", "events", "projection"])
      || !safeNonNegative(input.eventSeq) || input.eventSeq === 0
      || !Array.isArray(input.events) || input.events.length === 0) return null;
  const events = input.events.map(parseGameEvent);
  const projection = parsePublicProjection(input.projection);
  return events.every((event) => event !== null) && projection
    ? { eventSeq: input.eventSeq, events: events as GameEvent[], projection }
    : null;
}

function parsePrivateEvent(value: unknown): PrivateGameEvent | null {
  const input = record(value);
  if (!input || !exactKeys(input, ["type", "player", "cards"])
      || (input.type !== "hand.dealt" && input.type !== "hand.updated")
      || typeof input.player !== "string" || !isCardArray(input.cards)) return null;
  return { type: input.type, player: input.player, cards: [...input.cards] };
}

export function parsePrivateUpdatePayload(value: unknown): PrivateUpdatePayload | null {
  const input = record(value);
  if (!input || !exactKeys(input, [
    "privateMessageId", "eventSeq", "event", "projection",
  ]) || !isBoundedIdentifier(input.privateMessageId)
      || !safeNonNegative(input.eventSeq)) return null;
  const event = parsePrivateEvent(input.event);
  const projection = parsePrivateProjection(input.projection);
  return event && projection && event.player === projection.userId
    && event.cards.length === projection.hand.length
    && event.cards.every((card, index) => card === projection.hand[index])
    ? { privateMessageId: input.privateMessageId,
      eventSeq: input.eventSeq, event, projection }
    : null;
}

export function parseRecoveryPayload(value: unknown): RecoveryPayload | null {
  const input = record(value);
  if (!input || !exactKeys(input, [
    "privateMessageId", "eventSeq", "publicProjection", "privateProjection",
  ]) || !isBoundedIdentifier(input.privateMessageId)
      || !safeNonNegative(input.eventSeq)) return null;
  const publicProjection = parsePublicProjection(input.publicProjection);
  const privateProjection = parsePrivateProjection(input.privateProjection);
  return publicProjection && privateProjection
    && publicProjection.roundId === privateProjection.roundId
    ? { privateMessageId: input.privateMessageId, eventSeq: input.eventSeq,
      publicProjection, privateProjection }
    : null;
}

function serializeParsed<T>(
  value: unknown,
  parser: (input: unknown) => T | null,
  label: string,
): T {
  const parsed = parser(value);
  if (!parsed) throw new TypeError(`Invalid ${label} payload`);
  return JSON.parse(JSON.stringify(parsed)) as T;
}

export function serializePublicEventPayload(value: unknown): PublicEventPayload {
  return serializeParsed(value, parsePublicEventPayload, "public event");
}

export function serializePrivateUpdatePayload(value: unknown): PrivateUpdatePayload {
  return serializeParsed(value, parsePrivateUpdatePayload, "private update");
}

export function serializeRecoveryPayload(value: unknown): RecoveryPayload {
  return serializeParsed(value, parseRecoveryPayload, "recovery");
}

export function serializeSyncRequest(value: unknown): SyncRequestPayload {
  return serializeParsed(value, parseSyncRequest, "sync request");
}

export function serializePrivateAck(value: unknown): PrivateAckPayload {
  return serializeParsed(value, parsePrivateAck, "private ack");
}
