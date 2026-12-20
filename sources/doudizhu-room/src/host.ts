import {
  isBoundedIdentifier,
  isCardArray,
  parseCommandPayload,
  parsePrivateAck,
  parsePublicProjection,
  parseSyncRequest,
  parsePublicEventPayload,
  projectPrivate,
  projectPublic,
  serializePrivateUpdatePayload,
  serializePublicEventPayload,
  serializeRecoveryPayload,
  type PrivateUpdatePayload,
  type PublicEventPayload,
  type PublicProjection,
  type ReceivedEnvelopeLike,
  type RecoveryPayload,
  type Unsubscribe,
} from "./protocol.ts";
import { applyCommand } from "./reducer.ts";
import type {
  PlayerId,
  PrivateGameEvent,
  RoundState,
  SpringKind,
  WinnerSide,
} from "./state.ts";

const COMMAND_LIMIT = 256;
const EVENT_LIMIT = 128;

export interface HostCheckpointStore {
  load(): Promise<unknown>;
  save(checkpoint: HostCheckpoint): Promise<void>;
  clear(): Promise<void>;
}

export interface HostRoomClient {
  onCommand(listener: (message: ReceivedEnvelopeLike) => void): Unsubscribe;
  publishEvent(type: string, payload: unknown): Promise<string>;
  publishPrivate(userId: string, type: string, payload: unknown): Promise<string>;
}

export interface PendingPrivateMessage {
  readonly userId: string;
  readonly type: "game.private" | "game.recovery";
  readonly payload: PrivateUpdatePayload | RecoveryPayload;
}

export interface HostCheckpoint {
  readonly version: 1;
  readonly roomId: string;
  readonly roomSessionId: string;
  readonly hostUserId: string;
  readonly state: RoundState;
  readonly eventSeq: number;
  readonly recentEvents: readonly PublicEventPayload[];
  readonly processedCommands: readonly string[];
  readonly pendingPrivate: readonly PendingPrivateMessage[];
  readonly privateCounter: number;
  readonly paused: boolean;
}

export interface HostCommitContext {
  readonly previous: PublicProjection;
  readonly next: PublicProjection;
  readonly signal: AbortSignal;
}

export interface HostControllerOptions {
  readonly client: HostRoomClient;
  readonly store: HostCheckpointStore;
  readonly roomId: string;
  readonly roomSessionId: string;
  readonly hostUserId: string;
  readonly initialState: RoundState;
  readonly beforeCommit?: (context: HostCommitContext) => Promise<void>;
  readonly onError?: (error: unknown) => void;
}

class HostControllerClosedError extends Error {
  constructor() {
    super("Host controller is closed");
    this.name = "HostControllerClosedError";
  }
}

function record(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? value as Record<string, unknown>
    : null;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

const roundStateKeys = [
  "phase", "roundId", "roundNumber", "players", "readyPlayers", "hands",
  "bottomCards", "firstCaller", "turn", "bidding", "landlord", "multiplier",
  "currentTrick", "consecutivePasses", "playCounts", "winnerSide", "spring",
  "penaltyTargets", "penalties", "prngState",
] as const;

function validRoundState(value: unknown): value is RoundState {
  const state = record(value);
  if (!state || Object.keys(state).length !== roundStateKeys.length
      || !roundStateKeys.every((key) => Object.hasOwn(state, key))
      || !["waiting", "bidding", "playing", "settled"].includes(String(state.phase))
      || !isBoundedIdentifier(state.roundId) || !Number.isSafeInteger(state.roundNumber)
      || (state.roundNumber as number) < 1
      || !stringArray(state.players) || state.players.length !== 3
      || new Set(state.players).size !== 3 || !stringArray(state.readyPlayers)
      || new Set(state.readyPlayers).size !== state.readyPlayers.length
      || !record(state.hands) || !isCardArray(state.bottomCards)
      || typeof state.firstCaller !== "string"
      || !(state.turn === null || typeof state.turn === "string")
      || !record(state.bidding) || !(state.landlord === null || typeof state.landlord === "string")
      || typeof state.multiplier !== "number" || !Number.isFinite(state.multiplier)
      || state.multiplier < 1) return false;
  const players = state.players as string[];
  const hands = state.hands as Record<string, unknown>;
  if (!players.every((player) => player.length > 0 && player.length <= 128)
      || Object.keys(hands).length !== players.length
      || !players.every((player) => isCardArray(hands[player]))
      || !(state.readyPlayers as string[]).every((player) => players.includes(player))
      || !players.includes(state.firstCaller as string)
      || (state.turn !== null && !players.includes(state.turn as string))
      || (state.landlord !== null && !players.includes(state.landlord as string))) return false;
  return validRoundProgress(state, players);
}

function validRoundProgress(
  state: Record<string, unknown>,
  players: string[],
): boolean {
  const counts = record(state.playCounts);
  if (!counts || Object.keys(counts).length !== players.length
      || !players.every((player) => Number.isSafeInteger(counts[player])
        && (counts[player] as number) >= 0)
      || !Number.isSafeInteger(state.consecutivePasses)
      || (state.consecutivePasses as number) < 0 || (state.consecutivePasses as number) > 2
      || !Number.isSafeInteger(state.prngState)
      || (state.prngState as number) < 0 || (state.prngState as number) > 0xffff_ffff
      || ![null, "landlord", "farmers"].includes(state.winnerSide as WinnerSide | null)
      || ![null, "spring", "anti-spring"].includes(state.spring as SpringKind)
      || !stringArray(state.penaltyTargets)
      || !(state.penaltyTargets as string[]).every((player) => players.includes(player))
      || !Array.isArray(state.penalties)
      || !validPenalties(state.penalties, players)) return false;
  try {
    return parsePublicEventProjection(state as unknown as RoundState);
  } catch {
    return false;
  }
}

function validPenalties(values: unknown[], players: string[]): boolean {
  return values.every((value) => {
    const penalty = record(value);
    return penalty && Object.keys(penalty).length === 2
      && players.includes(String(penalty.targetUserId))
      && isBoundedIdentifier(penalty.penaltyId);
  });
}

function parsePublicEventProjection(state: RoundState): boolean {
  const projection = projectPublic(state, false);
  return parsePublicProjection(projection) !== null;
}

function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const checkpointKeys = [
  "version", "roomId", "roomSessionId", "hostUserId", "state", "eventSeq",
  "recentEvents", "processedCommands", "pendingPrivate", "privateCounter", "paused",
] as const;

function validIdentity(value: unknown, options: HostControllerOptions): boolean {
  const item = record(value);
  return item !== null && Object.keys(item).length === checkpointKeys.length
    && checkpointKeys.every((key) => Object.hasOwn(item, key))
    && item.version === 1
    && item.roomId === options.roomId
    && item.roomSessionId === options.roomSessionId
    && item.hostUserId === options.hostUserId;
}

function validProcessedCommands(values: string[], players: readonly string[]): boolean {
  return values.every((value) => {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) && parsed.length === 2
        && typeof parsed[0] === "string" && players.includes(parsed[0])
        && isBoundedIdentifier(parsed[1]);
    } catch {
      return false;
    }
  });
}

function parseRecentEvents(values: unknown[], eventSeq: number): PublicEventPayload[] | null {
  const events: PublicEventPayload[] = [];
  for (const value of values) {
    const event = parsePublicEventPayload(value);
    if (!event || event.eventSeq > eventSeq
        || (events.at(-1)?.eventSeq ?? 0) >= event.eventSeq) return null;
    events.push(event);
  }
  return events;
}

function restoreCheckpoint(
  value: unknown,
  options: HostControllerOptions,
): HostCheckpoint | null {
  const item = record(value);
  if (!validIdentity(item, options) || !validRoundState(item?.state)
      || !Number.isSafeInteger(item?.eventSeq) || (item!.eventSeq as number) < 0
      || !Array.isArray(item?.recentEvents) || item!.recentEvents.length > EVENT_LIMIT
      || !stringArray(item?.processedCommands)
      || item!.processedCommands.length > COMMAND_LIMIT
      || !Array.isArray(item?.pendingPrivate)
      || !Number.isSafeInteger(item?.privateCounter)
      || (item!.privateCounter as number) < 0 || typeof item?.paused !== "boolean") return null;
  const state = jsonClone(item!.state as RoundState);
  // 座位与当前成员不同（有人离开或补位）的检查点不能恢复。
  const roster = options.initialState.players;
  if (state.players.length !== roster.length
      || state.players.some((player, index) => player !== roster[index])) return null;
  if (!validProcessedCommands(item!.processedCommands as string[], state.players)) return null;
  const recentEvents = parseRecentEvents(
    item!.recentEvents,
    item!.eventSeq as number,
  );
  if (!recentEvents) return null;
  const pending = normalizePending(
    item!.pendingPrivate,
    state,
    item!.eventSeq as number,
    item!.paused as boolean,
  );
  if (!pending) return null;
  return {
    version: 1,
    roomId: options.roomId,
    roomSessionId: options.roomSessionId,
    hostUserId: options.hostUserId,
    state,
    eventSeq: item!.eventSeq as number,
    recentEvents: recentEvents.slice(-EVENT_LIMIT),
    processedCommands: [...item!.processedCommands as string[]],
    pendingPrivate: pending,
    privateCounter: item!.privateCounter as number,
    paused: item!.paused as boolean,
  };
}

function normalizePending(
  values: unknown[],
  state: RoundState,
  eventSeq: number,
  paused: boolean,
): PendingPrivateMessage[] | null {
  const result: PendingPrivateMessage[] = [];
  for (const value of values) {
    const item = record(value);
    const payload = record(item?.payload);
    if (!item || !payload || !state.players.includes(String(item.userId))
        || !["game.private", "game.recovery"].includes(String(item.type))
        || !isBoundedIdentifier(payload.privateMessageId)) return null;
    const userId = item.userId as string;
    if (item.type === "game.recovery") {
      result.push({
        userId,
        type: "game.recovery",
        payload: {
          privateMessageId: payload.privateMessageId,
          eventSeq,
          publicProjection: projectPublic(state, paused),
          privateProjection: projectPrivate(state, userId),
        },
      });
    } else {
      result.push({
        userId,
        type: "game.private",
        payload: {
          privateMessageId: payload.privateMessageId,
          eventSeq,
          event: { type: "hand.updated", player: userId, cards: [...state.hands[userId]!] },
          projection: projectPrivate(state, userId),
        },
      });
    }
  }
  return result;
}

export class HostController {
  private checkpoint: HostCheckpoint;
  private queue: Promise<void> = Promise.resolve();
  private readonly unsubscribe: Unsubscribe;
  private readonly abortController = new AbortController();
  private generation = 0;
  private activeGeneration?: number;
  private closed = false;
  private closePromise?: Promise<void>;

  private constructor(
    private readonly options: HostControllerOptions,
    checkpoint: HostCheckpoint,
  ) {
    this.checkpoint = checkpoint;
    this.unsubscribe = options.client.onCommand((message) => {
      void this.onCommand(message).catch((error) => {
        if (!(error instanceof HostControllerClosedError)) options.onError?.(error);
      });
    });
  }

  static async create(options: HostControllerOptions): Promise<HostController> {
    const loaded = await options.store.load();
    let checkpoint = loaded === null || loaded === undefined
      ? null
      : restoreCheckpoint(loaded, options);
    if (loaded !== null && loaded !== undefined && !checkpoint) {
      await options.store.clear();
    }
    checkpoint ??= HostController.initialCheckpoint(options);
    return new HostController(options, checkpoint);
  }

  private static initialCheckpoint(options: HostControllerOptions): HostCheckpoint {
    return {
      version: 1,
      roomId: options.roomId,
      roomSessionId: options.roomSessionId,
      hostUserId: options.hostUserId,
      state: jsonClone(options.initialState),
      eventSeq: 0,
      recentEvents: [],
      processedCommands: [],
      pendingPrivate: [],
      privateCounter: 0,
      paused: false,
    };
  }

  get publicProjection(): PublicProjection {
    return projectPublic(this.checkpoint.state, this.checkpoint.paused);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.generation++;
    this.unsubscribe();
    this.closePromise = this.queue.catch(() => undefined);
    return this.closePromise;
  }

  onCommand(message: ReceivedEnvelopeLike): Promise<void> {
    return this.serialized(async (generation) => {
      const actor = message.topicUserId;
      if (!actor || !this.checkpoint.state.players.includes(actor)) return;
      if (message.envelope.type === "game.command") {
        await this.processGameCommand(actor, message.envelope.payload, generation);
        return;
      }
      if (message.envelope.type === "sync.request") {
        const request = parseSyncRequest(message.envelope.payload);
        if (request) await this.syncRequester(actor, request.lastEventSeq, generation);
        return;
      }
      if (message.envelope.type === "game.private.ack") {
        const ack = parsePrivateAck(message.envelope.payload);
        if (ack) await this.ackPrivate(actor, ack.privateMessageId, generation);
      }
    });
  }

  onSyncRequest(requester: string, lastEventSeq: number): Promise<void> {
    return this.serialized(async (generation) => {
      if (!this.checkpoint.state.players.includes(requester)
          || !Number.isSafeInteger(lastEventSeq) || lastEventSeq < 0) return;
      await this.syncRequester(requester, lastEventSeq, generation);
    });
  }

  setPaused(paused: boolean): Promise<void> {
    return this.serialized(async (generation) => {
      if (this.checkpoint.paused === paused) return;
      await this.commit({ ...this.checkpoint, paused }, generation);
      for (const player of this.checkpoint.state.players) {
        await this.syncRequester(player, this.checkpoint.eventSeq, generation);
      }
    });
  }

  private serialized(operation: (generation: number) => Promise<void>): Promise<void> {
    return this.serializedResult(operation);
  }

  private serializedResult<T>(operation: (generation: number) => Promise<T>): Promise<T> {
    const generation = this.generation;
    const task = this.queue.then(async () => {
      this.assertCanStart(generation);
      this.activeGeneration = generation;
      try {
        return await operation(generation);
      } finally {
        if (this.activeGeneration === generation) this.activeGeneration = undefined;
      }
    });
    this.queue = task.then(() => undefined, () => undefined);
    return task;
  }

  private assertActive(generation: number): void {
    if (this.activeGeneration !== generation) {
      throw new HostControllerClosedError();
    }
  }

  private assertCanStart(generation: number): void {
    if (this.closed || generation !== this.generation) throw new HostControllerClosedError();
  }

  private commandKey(actor: string, commandId: string): string {
    return JSON.stringify([actor, commandId]);
  }

  private async processGameCommand(
    actor: string,
    value: unknown,
    generation: number,
  ): Promise<void> {
    const payload = parseCommandPayload(value);
    if (!payload || payload.roundId !== this.checkpoint.state.roundId
        || this.checkpoint.paused) return;
    const key = this.commandKey(actor, payload.commandId);
    if (this.checkpoint.processedCommands.includes(key)) return;

    const transition = applyCommand(this.checkpoint.state, actor, payload.command);
    const projection = projectPublic(transition.state, this.checkpoint.paused);
    const eventSeq = transition.publicEvents.length > 0
      ? this.checkpoint.eventSeq + 1
      : this.checkpoint.eventSeq;
    const publicMessages: PublicEventPayload[] = transition.publicEvents.length > 0
      ? [serializePublicEventPayload({
        eventSeq,
        events: transition.publicEvents.map(jsonClone),
        projection,
      })]
      : [];
    const privateResult = this.privateMessages(
      transition.state,
      transition.privateEvents,
      this.checkpoint.privateCounter,
      eventSeq,
    );
    const candidate: HostCheckpoint = {
      ...this.checkpoint,
      state: transition.state,
      eventSeq,
      recentEvents: [
        ...this.checkpoint.recentEvents,
        ...publicMessages,
      ].slice(-EVENT_LIMIT),
      processedCommands: [...this.checkpoint.processedCommands, key].slice(-COMMAND_LIMIT),
      pendingPrivate: [...this.checkpoint.pendingPrivate, ...privateResult.messages],
      privateCounter: privateResult.counter,
    };
    await this.commit(candidate, generation);
    for (const message of publicMessages) {
      this.assertActive(generation);
      await this.options.client.publishEvent("game.event", message);
      this.assertActive(generation);
    }
    for (const message of privateResult.messages) {
      await this.publishPrivate(message, generation);
    }
  }

  private privateMessages(
    state: RoundState,
    events: Map<PlayerId, PrivateGameEvent[]>,
    startingCounter: number,
    eventSeq: number,
  ): { messages: PendingPrivateMessage[]; counter: number } {
    let counter = startingCounter;
    const messages: PendingPrivateMessage[] = [];
    for (const [userId, userEvents] of events) {
      if (!state.players.includes(userId)) continue;
      for (const event of userEvents) {
        counter++;
        messages.push({
          userId,
          type: "game.private",
          payload: serializePrivateUpdatePayload({
            privateMessageId: `private-${counter}`,
            eventSeq,
            event: jsonClone(event),
            projection: projectPrivate(state, userId),
          }),
        });
      }
    }
    return { messages, counter };
  }

  private async commit(candidate: HostCheckpoint, generation: number): Promise<void> {
    this.assertActive(generation);
    await this.options.beforeCommit?.({
      previous: projectPublic(this.checkpoint.state, this.checkpoint.paused),
      next: projectPublic(candidate.state, candidate.paused),
      signal: this.abortController.signal,
    });
    this.assertActive(generation);
    await this.options.store.save(candidate);
    this.assertActive(generation);
    this.checkpoint = candidate;
  }

  private async publishPrivate(
    message: PendingPrivateMessage,
    generation: number,
  ): Promise<void> {
    this.assertActive(generation);
    await this.options.client.publishPrivate(message.userId, message.type, message.payload);
    this.assertActive(generation);
  }

  private async syncRequester(
    requester: string,
    _lastEventSeq: number,
    generation: number,
  ): Promise<void> {
    const privateCounter = this.checkpoint.privateCounter + 1;
    const message: PendingPrivateMessage = {
      userId: requester,
      type: "game.recovery",
      payload: serializeRecoveryPayload({
        privateMessageId: `private-${privateCounter}`,
        eventSeq: this.checkpoint.eventSeq,
        publicProjection: projectPublic(this.checkpoint.state, this.checkpoint.paused),
        privateProjection: projectPrivate(this.checkpoint.state, requester),
      }),
    };
    await this.commit({
      ...this.checkpoint,
      privateCounter,
      pendingPrivate: [...this.checkpoint.pendingPrivate, message],
    }, generation);
    await this.publishPrivate(message, generation);
  }

  private async ackPrivate(
    actor: string,
    privateMessageId: string,
    generation: number,
  ): Promise<void> {
    const pendingPrivate = this.checkpoint.pendingPrivate.filter((message) =>
      message.userId !== actor || message.payload.privateMessageId !== privateMessageId
    );
    if (pendingPrivate.length === this.checkpoint.pendingPrivate.length) return;
    await this.commit({ ...this.checkpoint, pendingPrivate }, generation);
  }

  resendPendingPrivate(userId?: string): Promise<number> {
    return this.serializedResult(async (generation) => {
      const messages = this.checkpoint.pendingPrivate.filter(
        (message) => userId === undefined || message.userId === userId,
      );
      for (const message of messages) await this.publishPrivate(message, generation);
      return messages.length;
    });
  }
}
