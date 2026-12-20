import type { CardId } from "./cards.ts";
import {
  parsePrivateUpdatePayload,
  parsePublicEventPayload,
  parsePublicProjection,
  parseRecoveryPayload,
  serializeCommandPayload,
  serializePrivateAck,
  serializeSyncRequest,
  type PrivateProjection,
  type PublicEventPayload,
  type PublicProjection,
  type ReceivedEnvelopeLike,
  type Unsubscribe,
} from "./protocol.ts";
import type { BidAction, GameCommand } from "./state.ts";

const PRIVATE_DEDUPE_LIMIT = 256;

export interface PlayerRoomClient {
  onEvent(listener: (message: ReceivedEnvelopeLike) => void): Unsubscribe;
  onPrivate(listener: (message: ReceivedEnvelopeLike) => void): Unsubscribe;
  publishCommand(type: string, payload: unknown): Promise<string>;
}

export interface PlayerControllerOptions {
  readonly client: PlayerRoomClient;
  readonly userId: string;
  /**
   * 本会话的座位（按顺序）。给出时，座位不同的公开事件和恢复快照一律忽略：
   * 成员变化后，房主重建前旧牌局发出的消息不能混进新会话。
   */
  readonly expectedPlayers?: readonly string[];
  readonly initialPublicProjection: PublicProjection;
  readonly onError?: (error: unknown) => void;
  readonly onStateChange?: () => void;
  /** 按顺序（无缺号）应用的公开事件，供本机核对结果。 */
  readonly onPublicEvents?: (payload: PublicEventPayload) => void;
  /** 应用了恢复快照：之前的公开记录已不完整。 */
  readonly onRecovery?: (eventSeq: number) => void;
  readonly commandIdFactory?: () => string;
}

export class PlayerController {
  public publicProjection: PublicProjection;
  public privateProjection: PrivateProjection | null = null;
  public lastEventSeq = 0;
  private readonly unsubscribes: Unsubscribe[];
  private readonly seenPrivate: string[] = [];
  private queue: Promise<void> = Promise.resolve();
  private commandCounter = 0;
  private gapInFlight = false;
  private highestObservedEventSeq = 0;
  private hostAvailable = true;

  constructor(private readonly options: PlayerControllerOptions) {
    const projection = parsePublicProjection(options.initialPublicProjection);
    if (!projection || !projection.seats.some((seat) => seat.userId === options.userId)) {
      throw new TypeError("Invalid initial player projection");
    }
    this.publicProjection = projection;
    this.unsubscribes = [
      options.client.onEvent((message) => this.listen(this.onEvent(message))),
      options.client.onPrivate((message) => this.listen(this.onPrivate(message))),
    ];
  }

  close(): void {
    for (const unsubscribe of this.unsubscribes) unsubscribe();
  }

  private listen(task: Promise<void>): void {
    void task.catch((error) => this.options.onError?.(error));
  }

  private serialized(operation: () => Promise<void>): Promise<void> {
    const task = this.queue.then(operation);
    this.queue = task.catch(() => undefined);
    return task;
  }

  private nextCommandId(): string {
    this.commandCounter++;
    const random = this.options.commandIdFactory?.() ?? crypto.randomUUID();
    const safe = random.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 80) || "id";
    return `command-${this.commandCounter}-${safe}`;
  }

  private async send(command: GameCommand): Promise<void> {
    if (!this.hostAvailable || this.publicProjection.paused) {
      throw new Error("host unavailable");
    }
    const payload = serializeCommandPayload({
      commandId: this.nextCommandId(),
      roundId: this.publicProjection.roundId,
      command,
    });
    await this.options.client.publishCommand("game.command", payload);
  }

  private matchesSeats(projection: PublicProjection): boolean {
    const expected = this.options.expectedPlayers;
    if (!expected) return true;
    return projection.seats.length === expected.length
      && projection.seats.every((seat, index) => seat.userId === expected[index]);
  }

  private notifyStateChange(): void {
    this.options.onStateChange?.();
  }

  sendReady(): Promise<void> {
    return this.send({ type: "ready" });
  }

  sendBid(action: BidAction): Promise<void> {
    return this.send({ type: "bid", action });
  }

  sendPlay(cards: CardId[]): Promise<void> {
    return this.send({ type: "play", cards: [...cards] });
  }

  sendPass(): Promise<void> {
    return this.send({ type: "pass" });
  }

  async requestSync(): Promise<void> {
    await this.options.client.publishCommand("sync.request", serializeSyncRequest({
      lastEventSeq: this.lastEventSeq,
    }));
  }

  async setHostAvailable(available: boolean): Promise<void> {
    if (!available) {
      this.hostAvailable = false;
      this.publicProjection = { ...this.publicProjection, paused: true };
      this.notifyStateChange();
      return;
    }
    const wasUnavailable = !this.hostAvailable;
    this.hostAvailable = true;
    if (wasUnavailable) {
      this.gapInFlight = false;
      await this.requestGapSync();
    }
  }

  onEvent(message: ReceivedEnvelopeLike): Promise<void> {
    return this.serialized(async () => {
      if (message.envelope.type !== "game.event" || !this.hostAvailable) return;
      const payload = parsePublicEventPayload(message.envelope.payload);
      if (!payload || !this.matchesSeats(payload.projection)) return;
      if (payload.eventSeq <= this.lastEventSeq) return;
      this.observeEventSeq(payload.eventSeq);
      if (this.gapInFlight) return;
      if (payload.eventSeq !== this.lastEventSeq + 1) {
        await this.requestGapSync();
        return;
      }
      this.lastEventSeq = payload.eventSeq;
      this.publicProjection = payload.projection;
      this.options.onPublicEvents?.(payload);
      this.notifyStateChange();
    });
  }

  onPrivate(message: ReceivedEnvelopeLike): Promise<void> {
    return this.serialized(async () => {
      if (!this.hostAvailable) return;
      if (message.envelope.type === "game.private") {
        const payload = parsePrivateUpdatePayload(message.envelope.payload);
        if (!payload || payload.projection.userId !== this.options.userId) return;
        if (this.seenPrivate.includes(payload.privateMessageId)) {
          await this.ack(payload.privateMessageId);
          return;
        }
        const roundMismatch = payload.projection.roundId !== this.publicProjection.roundId;
        if (payload.eventSeq !== this.lastEventSeq || roundMismatch) {
          if (payload.eventSeq > this.lastEventSeq || roundMismatch) {
            this.observeEventSeq(payload.eventSeq);
            await this.requestGapSync();
          }
          this.rememberPrivate(payload.privateMessageId);
          await this.ack(payload.privateMessageId);
          return;
        }
        this.privateProjection = payload.projection;
        this.notifyStateChange();
        this.rememberPrivate(payload.privateMessageId);
        await this.ack(payload.privateMessageId);
        return;
      }
      if (message.envelope.type !== "game.recovery") return;
      const payload = parseRecoveryPayload(message.envelope.payload);
      if (!payload || payload.privateProjection.userId !== this.options.userId
          || !this.matchesSeats(payload.publicProjection)
          || !payload.publicProjection.seats.some(
            (seat) => seat.userId === this.options.userId,
          )) return;
      if (this.seenPrivate.includes(payload.privateMessageId)) {
        await this.ack(payload.privateMessageId);
        return;
      }
      if (payload.eventSeq < this.lastEventSeq) {
        this.rememberPrivate(payload.privateMessageId);
        await this.ack(payload.privateMessageId);
        return;
      }
      if (payload.eventSeq < this.highestObservedEventSeq) {
        this.gapInFlight = false;
        await this.requestGapSync();
        this.rememberPrivate(payload.privateMessageId);
        await this.ack(payload.privateMessageId);
        return;
      }
      this.lastEventSeq = payload.eventSeq;
      this.highestObservedEventSeq = payload.eventSeq;
      this.publicProjection = payload.publicProjection;
      this.privateProjection = payload.privateProjection;
      this.options.onRecovery?.(payload.eventSeq);
      this.notifyStateChange();
      this.gapInFlight = false;
      this.rememberPrivate(payload.privateMessageId);
      await this.ack(payload.privateMessageId);
    });
  }

  private rememberPrivate(privateMessageId: string): void {
    this.seenPrivate.push(privateMessageId);
    if (this.seenPrivate.length > PRIVATE_DEDUPE_LIMIT) this.seenPrivate.shift();
  }

  private observeEventSeq(eventSeq: number): void {
    this.highestObservedEventSeq = Math.max(this.highestObservedEventSeq, eventSeq);
  }

  private async requestGapSync(): Promise<void> {
    if (this.gapInFlight) return;
    this.gapInFlight = true;
    try {
      await this.requestSync();
    } catch (error) {
      this.gapInFlight = false;
      throw error;
    }
  }

  private async ack(privateMessageId: string): Promise<void> {
    await this.options.client.publishCommand(
      "game.private.ack",
      serializePrivateAck({ privateMessageId }),
    );
  }
}
