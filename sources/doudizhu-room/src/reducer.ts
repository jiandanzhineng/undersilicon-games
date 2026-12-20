import { createDeck, type CardId, type RandomSource } from "./cards.ts";
import { classifyCombinations, type Combination } from "./combinations.ts";
import { selectLegalResponse } from "./rules.ts";
import type {
  GameCommand,
  GameEvent,
  GameState,
  PlayerId,
  PenaltyIntent,
  PrivateGameEvent,
  RejectionReason,
  RoundState,
  RoundTransition,
  SpringKind,
  Transition,
  WinnerSide,
} from "./state.ts";

function nextRandom(state: number): number {
  return (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
}

function randomIndex(
  state: number,
  maxExclusive: number,
): { index: number; state: number } {
  const range = 0x1_0000_0000;
  const limit = Math.floor(range / maxExclusive) * maxExclusive;
  let current = state;
  let value: number;
  do {
    current = nextRandom(current);
    value = current;
  } while (value >= limit);
  return { index: value % maxExclusive, state: current };
}

function shuffledDeck(seed: number): { cards: CardId[]; seed: number } {
  const cards = createDeck();
  let current = seed;
  for (let index = cards.length - 1; index > 0; index -= 1) {
    const draw = randomIndex(current, index + 1);
    current = draw.state;
    [cards[index], cards[draw.index]] = [cards[draw.index]!, cards[index]!];
  }
  return { cards, seed: current };
}

function emptyPrivateEvents(): Map<PlayerId, PrivateGameEvent[]> {
  return new Map<PlayerId, PrivateGameEvent[]>();
}

function emptyCounts(players: readonly PlayerId[]): Record<PlayerId, number> {
  return Object.fromEntries(players.map((player) => [player, 0]));
}

function cloneCombination(combination: Combination): Combination {
  return { ...combination, cards: [...combination.cards] };
}

function cloneRoundState(state: RoundState): RoundState {
  const hands = Object.fromEntries(
    Object.entries(state.hands).map(([player, cards]) => [player, [...cards]]),
  );
  return {
    ...state,
    players: [...state.players],
    readyPlayers: [...state.readyPlayers],
    hands,
    bottomCards: [...state.bottomCards],
    bidding: { ...state.bidding, acted: [...state.bidding.acted] },
    currentTrick: state.currentTrick ? {
      player: state.currentTrick.player,
      combination: cloneCombination(state.currentTrick.combination),
    } : null,
    playCounts: { ...state.playCounts },
    penaltyTargets: [...state.penaltyTargets],
    penalties: state.penalties.map((penalty) => ({ ...penalty })),
  };
}

function dealRound(
  players: readonly PlayerId[],
  seed: number,
  roundNumber: number,
  readyPlayers: readonly PlayerId[],
): RoundState {
  const shuffled = shuffledDeck(seed);
  const caller = randomIndex(shuffled.seed, players.length);
  const idSeed = nextRandom(caller.state);
  const hands = Object.fromEntries(players.map((player, index) => [
    player,
    shuffled.cards.slice(index * 17, (index + 1) * 17),
  ])) as Record<PlayerId, CardId[]>;
  return {
    phase: "waiting",
    roundId: `round-${roundNumber}-${idSeed.toString(36)}`,
    roundNumber,
    players: [...players],
    readyPlayers: [...readyPlayers],
    hands,
    bottomCards: shuffled.cards.slice(51),
    firstCaller: players[caller.index]!,
    turn: null,
    bidding: { stage: "call", candidate: null, acted: [] },
    landlord: null,
    multiplier: 1,
    currentTrick: null,
    consecutivePasses: 0,
    playCounts: emptyCounts(players),
    winnerSide: null,
    spring: null,
    penaltyTargets: [],
    penalties: [],
    prngState: idSeed,
  };
}

export function createRound(
  players: PlayerId[],
  random: RandomSource,
): RoundState {
  if (players.length !== 3 || new Set(players).size !== 3
      || players.some((player) => player.length === 0)) {
    throw new TypeError("A round requires exactly three unique non-empty player IDs");
  }
  const seed = new Uint32Array(1);
  random.getRandomValues(seed);
  return dealRound(players, seed[0]!, 1, []);
}

function accepted<T extends GameState>(
  state: T,
  publicEvents: GameEvent[] = [],
  privateEvents = emptyPrivateEvents(),
): Transition & { readonly state: T } {
  const isolated = state.players === undefined ? state : cloneRoundState(state);
  return { state: isolated as T, publicEvents, privateEvents };
}

function unchanged<T extends GameState>(state: T): Transition & { readonly state: T } {
  return { state, publicEvents: [], privateEvents: emptyPrivateEvents() };
}

function rejected<T extends GameState>(
  state: T,
  actor: PlayerId,
  reason: RejectionReason,
): Transition & { readonly state: T } {
  return {
    state,
    publicEvents: [{ type: "command.rejected", actor, reason }],
    privateEvents: emptyPrivateEvents(),
  };
}

function privateHands(state: RoundState): Map<PlayerId, PrivateGameEvent[]> {
  return new Map(state.players.map((player) => [player, [{
    type: "hand.dealt" as const,
    player,
    cards: [...state.hands[player]!],
  }]]));
}

function applyReady(state: RoundState, actor: PlayerId): RoundTransition {
  if (state.phase !== "waiting") return rejected(state, actor, "wrong-phase");
  if (state.readyPlayers.includes(actor)) return unchanged(state);
  const readyPlayers = [...state.readyPlayers, actor];
  if (readyPlayers.length < 3) {
    return accepted(
      { ...state, readyPlayers },
      [{ type: "player.ready", player: actor }],
    );
  }
  const bidding: RoundState = {
    ...state,
    phase: "bidding",
    readyPlayers,
    turn: state.firstCaller,
  };
  return accepted(bidding, [
    { type: "player.ready", player: actor },
    {
      type: "bidding.started",
      roundId: bidding.roundId,
      firstCaller: bidding.firstCaller,
    },
  ], privateHands(bidding));
}

function nextPlayer(state: RoundState, player: PlayerId): PlayerId {
  const index = state.players.indexOf(player);
  return state.players[(index + 1) % state.players.length]!;
}

function redeal(state: RoundState, actor: PlayerId): RoundTransition {
  const next = dealRound(
    state.players,
    state.prngState,
    state.roundNumber + 1,
    state.players,
  );
  const bidding: RoundState = {
    ...next,
    phase: "bidding",
    turn: next.firstCaller,
  };
  return accepted(bidding, [
    { type: "bid.accepted", player: actor, action: "pass", multiplier: 1 },
    {
      type: "round.redealt",
      roundId: bidding.roundId,
      firstCaller: bidding.firstCaller,
    },
  ], privateHands(bidding));
}

function selectLandlord(
  state: RoundState,
  actor: PlayerId,
  action: "rob" | "pass",
): RoundTransition {
  const landlord = state.bidding.candidate!;
  const landlordHand = [...state.hands[landlord]!, ...state.bottomCards];
  const playing: RoundState = {
    ...state,
    phase: "playing",
    landlord,
    turn: landlord,
    hands: { ...state.hands, [landlord]: landlordHand },
  };
  const privateEvents = new Map<PlayerId, PrivateGameEvent[]>([[landlord, [{
    type: "hand.updated",
    player: landlord,
    cards: landlordHand,
  }]]]);
  return accepted(playing, [
    {
      type: "bid.accepted",
      player: actor,
      action,
      multiplier: state.multiplier,
    },
    {
      type: "landlord.selected",
      player: landlord,
      bottomCards: [...state.bottomCards],
      multiplier: state.multiplier,
    },
  ], privateEvents);
}

function applyCallStage(
  state: RoundState,
  actor: PlayerId,
  action: "call" | "rob" | "pass",
): RoundTransition {
  if (action === "rob") return rejected(state, actor, "invalid-bid");
  if (action === "call") {
    const called: RoundState = {
      ...state,
      turn: nextPlayer(state, actor),
      bidding: { stage: "rob", candidate: actor, acted: [] },
    };
    return accepted(called, [{
      type: "bid.accepted", player: actor, action, multiplier: state.multiplier,
    }]);
  }
  const acted = [...state.bidding.acted, actor];
  if (acted.length === state.players.length) return redeal(state, actor);
  const passed: RoundState = {
    ...state,
    turn: nextPlayer(state, actor),
    bidding: { ...state.bidding, acted },
  };
  return accepted(passed, [{
    type: "bid.accepted", player: actor, action, multiplier: state.multiplier,
  }]);
}

function applyRobStage(
  state: RoundState,
  actor: PlayerId,
  action: "call" | "rob" | "pass",
): RoundTransition {
  if (action === "call") return rejected(state, actor, "invalid-bid");
  const acted = [...state.bidding.acted, actor];
  const updated: RoundState = {
    ...state,
    turn: nextPlayer(state, actor),
    multiplier: action === "rob" ? state.multiplier * 2 : state.multiplier,
    bidding: {
      stage: "rob",
      candidate: action === "rob" ? actor : state.bidding.candidate,
      acted,
    },
  };
  if (acted.length === 2) return selectLandlord(updated, actor, action);
  return accepted(updated, [{
    type: "bid.accepted", player: actor, action, multiplier: updated.multiplier,
  }]);
}

function applyBid(
  state: RoundState,
  actor: PlayerId,
  action: "call" | "rob" | "pass",
): RoundTransition {
  if (state.phase !== "bidding") return rejected(state, actor, "wrong-phase");
  if (state.turn !== actor) return rejected(state, actor, "not-your-turn");
  return state.bidding.stage === "call"
    ? applyCallStage(state, actor, action)
    : applyRobStage(state, actor, action);
}

function ownsCards(hand: readonly CardId[], cards: readonly CardId[]): boolean {
  return cards.every((card) => hand.includes(card));
}

function updatedHandEvent(
  player: PlayerId,
  cards: readonly CardId[],
): Map<PlayerId, PrivateGameEvent[]> {
  return new Map([[player, [{
    type: "hand.updated",
    player,
    cards: [...cards],
  }]]]);
}

function stableHash(value: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  return hash.toString(36);
}

function penaltyIntent(roundId: string, targetUserId: PlayerId): PenaltyIntent {
  const source = `${roundId}\u0000${targetUserId}`;
  const left = stableHash(source, 2_166_136_261);
  const right = stableHash(source, 2_654_435_761);
  return { targetUserId, penaltyId: `penalty.${left}.${right}` };
}

function springKind(state: RoundState, winnerSide: WinnerSide): SpringKind {
  if (winnerSide === "landlord") {
    return state.players
      .filter((player) => player !== state.landlord)
      .every((player) => state.playCounts[player] === 0)
      ? "spring" : null;
  }
  return state.playCounts[state.landlord!] === 1 ? "anti-spring" : null;
}

function settle(state: RoundState, winner: PlayerId): RoundTransition {
  const winnerSide: WinnerSide = winner === state.landlord ? "landlord" : "farmers";
  const targets = winnerSide === "landlord"
    ? state.players.filter((player) => player !== state.landlord)
    : [state.landlord!];
  const spring = springKind(state, winnerSide);
  const multiplier = spring ? state.multiplier * 2 : state.multiplier;
  const penalties = targets.map((target) => penaltyIntent(state.roundId, target));
  const settled: RoundState = {
    ...state,
    phase: "settled",
    turn: null,
    winnerSide,
    spring,
    multiplier,
    penaltyTargets: targets,
    penalties,
  };
  return accepted(settled, [{
    type: "round.settled",
    winnerSide,
    multiplier,
    spring,
    penalties,
  }]);
}

function applyPlay(
  state: RoundState,
  actor: PlayerId,
  cards: readonly string[],
): RoundTransition {
  if (state.phase !== "playing") return rejected(state, actor, "wrong-phase");
  if (state.turn !== actor) return rejected(state, actor, "not-your-turn");
  const interpretations = classifyCombinations(cards);
  if (interpretations.length === 0) return rejected(state, actor, "invalid-cards");
  const requested = interpretations[0]!.cards;
  if (!ownsCards(state.hands[actor]!, requested)) {
    return rejected(state, actor, "cards-not-owned");
  }
  const selected = selectLegalResponse(
    requested,
    state.currentTrick?.combination ?? null,
  );
  if (!selected) return rejected(state, actor, "play-does-not-beat");
  const hand = state.hands[actor]!.filter((card) => !selected.cards.includes(card));
  const multiplier = selected.bomb ? state.multiplier * 2 : state.multiplier;
  const playing: RoundState = {
    ...state,
    hands: { ...state.hands, [actor]: hand },
    turn: nextPlayer(state, actor),
    multiplier,
    currentTrick: { player: actor, combination: selected },
    consecutivePasses: 0,
    playCounts: {
      ...state.playCounts,
      [actor]: state.playCounts[actor]! + 1,
    },
  };
  const playEvent: GameEvent = {
    type: "play.accepted",
    player: actor,
    cards: [...selected.cards],
    combination: selected,
    multiplier,
  };
  if (hand.length === 0) {
    const settlement = settle(playing, actor);
    return accepted(
      settlement.state,
      [playEvent, ...settlement.publicEvents],
      updatedHandEvent(actor, hand),
    );
  }
  return accepted(playing, [playEvent], updatedHandEvent(actor, hand));
}

function applyPass(state: RoundState, actor: PlayerId): RoundTransition {
  if (state.phase !== "playing") return rejected(state, actor, "wrong-phase");
  if (state.turn !== actor) return rejected(state, actor, "not-your-turn");
  if (!state.currentTrick || state.currentTrick.player === actor) {
    return rejected(state, actor, "leader-cannot-pass");
  }
  const publicEvents: GameEvent[] = [{ type: "pass.accepted", player: actor }];
  if (state.consecutivePasses === 1) {
    const leader = state.currentTrick.player;
    publicEvents.push({ type: "trick.reset", leader });
    return accepted({
      ...state,
      turn: leader,
      currentTrick: null,
      consecutivePasses: 0,
    }, publicEvents);
  }
  return accepted({
    ...state,
    turn: nextPlayer(state, actor),
    consecutivePasses: 1,
  }, publicEvents);
}

function isGameCommand(value: unknown): value is GameCommand {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const command = value as Record<string, unknown>;
  const prototype = Object.getPrototypeOf(command);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const hasExactKeys = (expected: readonly string[]) => {
    const keys = new Set(Object.keys(command));
    return keys.size === expected.length
      && expected.every((key) => keys.has(key));
  };
  if (command.type === "ready") return hasExactKeys(["type"]);
  if (command.type === "pass") return hasExactKeys(["type"]);
  if (command.type === "bid") {
    return hasExactKeys(["type", "action"])
      && (command.action === "call"
      || command.action === "rob"
      || command.action === "pass");
  }
  if (command.type === "play") {
    return hasExactKeys(["type", "cards"])
      && Array.isArray(command.cards)
      && command.cards.every((card) => typeof card === "string");
  }
  return false;
}

export function applyCommand(
  state: RoundState,
  actor: PlayerId,
  command: GameCommand,
): RoundTransition;
export function applyCommand(
  state: GameState,
  actor: PlayerId,
  command: GameCommand,
): Transition;
export function applyCommand(
  state: GameState,
  actor: PlayerId,
  command: GameCommand,
): Transition {
  if (!isGameCommand(command)) return unchanged(state);
  if (state.players === undefined) return rejected(state, actor, "wrong-phase");
  if (!state.players.includes(actor)) return rejected(state, actor, "unknown-player");
  if (command.type === "ready") return applyReady(state, actor);
  if (command.type === "bid") return applyBid(state, actor, command.action);
  if (command.type === "play") return applyPlay(state, actor, command.cards);
  if (command.type === "pass") return applyPass(state, actor);
  return rejected(state, actor, "wrong-phase");
}
