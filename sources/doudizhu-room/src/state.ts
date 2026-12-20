import type { CardId } from "./cards.ts";
import type { Combination } from "./combinations.ts";

export type PlayerId = string;
export type GamePhase = "waiting" | "bidding" | "playing" | "settled";
export type BidAction = "call" | "rob" | "pass";
export type WinnerSide = "landlord" | "farmers";
export type SpringKind = "spring" | "anti-spring" | null;

export type GameCommand =
  | { readonly type: "ready" }
  | { readonly type: "bid"; readonly action: BidAction }
  | { readonly type: "play"; readonly cards: readonly string[] }
  | { readonly type: "pass" };

export interface TrickState {
  readonly player: PlayerId;
  readonly combination: Combination;
}

export interface PenaltyIntent {
  readonly targetUserId: PlayerId;
  readonly penaltyId: string;
}

export interface BiddingState {
  readonly stage: "call" | "rob";
  readonly candidate: PlayerId | null;
  readonly acted: readonly PlayerId[];
}

export interface RoundState {
  readonly phase: GamePhase;
  readonly roundId: string;
  readonly roundNumber: number;
  readonly players: readonly PlayerId[];
  readonly readyPlayers: readonly PlayerId[];
  readonly hands: Readonly<Record<PlayerId, readonly CardId[]>>;
  readonly bottomCards: readonly CardId[];
  readonly firstCaller: PlayerId;
  readonly turn: PlayerId | null;
  readonly bidding: BiddingState;
  readonly landlord: PlayerId | null;
  readonly multiplier: number;
  readonly currentTrick: TrickState | null;
  readonly consecutivePasses: number;
  readonly playCounts: Readonly<Record<PlayerId, number>>;
  readonly winnerSide: WinnerSide | null;
  readonly spring: SpringKind;
  readonly penaltyTargets: readonly PlayerId[];
  readonly penalties: readonly PenaltyIntent[];
  readonly prngState: number;
}

interface UninitializedState {
  readonly phase: "waiting";
  readonly players?: never;
}

export type GameState = UninitializedState | RoundState;

export type RejectionReason =
  | "unknown-player" | "wrong-phase" | "not-your-turn"
  | "invalid-bid" | "invalid-cards" | "cards-not-owned"
  | "play-does-not-beat" | "leader-cannot-pass";

export type GameEvent =
  | { readonly type: "player.ready"; readonly player: PlayerId }
  | { readonly type: "bidding.started"; readonly roundId: string; readonly firstCaller: PlayerId }
  | { readonly type: "bid.accepted"; readonly player: PlayerId; readonly action: BidAction; readonly multiplier: number }
  | { readonly type: "round.redealt"; readonly roundId: string; readonly firstCaller: PlayerId }
  | { readonly type: "landlord.selected"; readonly player: PlayerId; readonly bottomCards: readonly CardId[]; readonly multiplier: number }
  | { readonly type: "play.accepted"; readonly player: PlayerId; readonly cards: readonly CardId[]; readonly combination: Combination; readonly multiplier: number }
  | { readonly type: "pass.accepted"; readonly player: PlayerId }
  | { readonly type: "trick.reset"; readonly leader: PlayerId }
  | { readonly type: "round.settled"; readonly winnerSide: WinnerSide; readonly multiplier: number; readonly spring: SpringKind; readonly penalties: readonly PenaltyIntent[] }
  | { readonly type: "command.rejected"; readonly actor: PlayerId; readonly reason: RejectionReason };

export type PrivateGameEvent =
  | { readonly type: "hand.dealt"; readonly player: PlayerId; readonly cards: readonly CardId[] }
  | { readonly type: "hand.updated"; readonly player: PlayerId; readonly cards: readonly CardId[] };

export interface Transition {
  readonly state: GameState;
  readonly publicEvents: GameEvent[];
  readonly privateEvents: Map<PlayerId, PrivateGameEvent[]>;
}

export interface RoundTransition extends Transition {
  readonly state: RoundState;
}
