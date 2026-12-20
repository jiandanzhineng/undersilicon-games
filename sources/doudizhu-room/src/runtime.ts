import type { CardId, RandomSource } from "./cards.ts";
import type { PublicProjection, ReceivedEnvelopeLike, Unsubscribe } from "./protocol.ts";
import type { RoundState } from "./state.ts";
import { createRound } from "./reducer.ts";
import { HostController, type HostCheckpointStore } from "./host.ts";
import { PlayerController } from "./client.ts";
import { IndexedDbHostCheckpointStore } from "./checkpoint_store.ts";
import { RoundLedger } from "./audit.ts";
import { renderGame, type ConnectionState, type GameView, type UiActions } from "./ui.ts";
import { PunishmentController, PunishmentHistory, type DeviceApi } from "./punishment.ts";

export type RoomStatus = "waiting" | "active" | "paused" | "closed";
export type RoomRole = "host" | "player";
export type RoomMemberStatus = "joined" | "left" | "kicked";
export type RoomConnectionState = "connecting" | "connected" | "reconnecting" | "closed";

export interface RoomMember {
  readonly userId: string;
  readonly role: RoomRole;
  readonly status: RoomMemberStatus;
  readonly joinedAt: string;
}

/** 客户端 `window.UnderSiliconRoom` 返回的房间信息（ROOM_PROTOCOL.md 1.1）。 */
export interface RoomInfo {
  readonly id: string;
  readonly joinCode: string;
  readonly gameId: string;
  readonly gameVersion: string;
  readonly capacity: number;
  readonly status: RoomStatus;
  readonly hostUserId: string;
  readonly hostEpoch: number;
  readonly expiresAt: string;
  readonly members: readonly RoomMember[];
  readonly self: { readonly userId: string; readonly role: RoomRole };
  readonly roomSessionId: string;
}

type EnvelopeListener = (message: ReceivedEnvelopeLike) => void;

/** 客户端注入的房间接口；MQTT 连接、凭据、心跳、轮询都在客户端内部。 */
export interface UnderSiliconRoomApi {
  create(input: { capacity: number }): Promise<RoomInfo>;
  join(joinCode: string): Promise<RoomInfo>;
  current(): Promise<RoomInfo | null> | RoomInfo | null;
  refresh(): Promise<RoomInfo>;
  activate(): Promise<RoomInfo>;
  kick(userId: string): Promise<RoomInfo>;
  leave(): Promise<void>;
  onRoomChange(listener: (room: RoomInfo | null) => void): Unsubscribe;
  onConnectionChange(listener: (state: RoomConnectionState) => void): Unsubscribe;
  publishEvent(type: string, payload: unknown): Promise<string>;
  publishPrivate(userId: string, type: string, payload: unknown): Promise<string>;
  publishCommand(type: string, payload: unknown): Promise<string>;
  requestSync(lastEventSeq: number): Promise<string>;
  onEvent(listener: EnvelopeListener): Unsubscribe;
  onPrivate(listener: EnvelopeListener): Unsubscribe;
  onCommand(listener: EnvelopeListener): Unsubscribe;
}

export interface DoudizhuRuntimeOptions {
  readonly root: HTMLElement;
  readonly room: UnderSiliconRoomApi;
  readonly deviceApi?: DeviceApi;
  readonly random?: RandomSource;
  readonly checkpointStoreFactory?: (room: RoomInfo) => HostCheckpointStore;
  readonly window?: Pick<Window, "addEventListener" | "removeEventListener">;
  /** 收到初始私有快照前重发 sync.request 的间隔（毫秒），默认 2000。 */
  readonly syncRetryIntervalMs?: number;
  /** 初始快照最多重发几次，默认 10。 */
  readonly syncRetryLimit?: number;
}

const SYNC_RETRY_INTERVAL_MS = 2_000;
const SYNC_RETRY_LIMIT = 10;

/** 只传容量；gameId / gameVersion 由客户端按 manifest 填写。 */
export const ROOM_CREATE_INPUT = { capacity: 3 } as const;

export function orderedJoinedPlayerIds(room: Pick<RoomInfo, "members">): string[] {
  const joined = room.members.filter((member) => member.status === "joined");
  if (joined.length !== 3) throw new Error("Room must have exactly three joined members");
  return [...joined].sort((left, right) => {
    const joinedDifference = Date.parse(left.joinedAt) - Date.parse(right.joinedAt);
    if (joinedDifference !== 0) return joinedDifference;
    return left.userId < right.userId ? -1 : left.userId > right.userId ? 1 : 0;
  }).map((member) => member.userId);
}

export function createPlaceholderProjection(room: RoomInfo): PublicProjection {
  const players = orderedJoinedPlayerIds(room);
  const safeRoom = room.id.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 80) || "room";
  return {
    phase: "waiting",
    roundId: `pending-${safeRoom}-${room.hostEpoch}`,
    roundNumber: 1,
    seats: players.map((userId) => ({
      userId, role: "unassigned", ready: false, remaining: 0,
    })),
    bidding: { stage: "call", candidate: null, acted: [] },
    landlord: null,
    turn: null,
    multiplier: 1,
    bottomCards: [],
    currentTrick: null,
    consecutivePasses: 0,
    result: null,
    paused: room.status === "paused" || room.status === "closed",
  };
}

export function createHostRound(
  room: RoomInfo,
  userId: string,
  random: RandomSource,
): RoundState | null {
  if (room.hostUserId !== userId) return null;
  return createRound(orderedJoinedPlayerIds(room), random);
}

function joinedCount(room: RoomInfo): number {
  return room.members.filter((member) => member.status === "joined").length;
}

/** 会话按开局时的成员（status=joined）与房间会话建立；任一变化都要重建。 */
function sameRoster(session: Session, room: RoomInfo): boolean {
  if (session.roomSessionId !== room.roomSessionId || joinedCount(room) !== 3) return false;
  const players = orderedJoinedPlayerIds(room);
  return players.every((userId, index) => session.players[index] === userId);
}

function hostAvailable(room: RoomInfo): boolean {
  return room.status === "waiting" || room.status === "active";
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

interface Session {
  readonly roomId: string;
  readonly roomSessionId: string;
  readonly userId: string;
  readonly players: readonly string[];
  readonly ledger: RoundLedger;
  readonly punishment: PunishmentController;
  readonly player: PlayerController;
  readonly host?: HostController;
  readonly store?: HostCheckpointStore;
}

export class DoudizhuRuntime {
  private room?: RoomInfo;
  private session?: Session;
  private sessionGeneration = 0;
  private selectedCards: CardId[] = [];
  private connection: ConnectionState = "waiting";
  private busy = false;
  private message = "";
  private pageVisible = true;
  private queue: Promise<void> = Promise.resolve();
  private readonly unsubscribes: Unsubscribe[] = [];
  private destroyed = false;
  private started = false;
  /** 整个页面生命周期共用：退房重进不清空每局去重和最短间隔。 */
  private readonly punishmentHistory = new PunishmentHistory();
  private syncRetryTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: DoudizhuRuntimeOptions) {}

  get currentView(): GameView {
    const room = this.room;
    if (!room) return { screen: "lobby", busy: this.busy, message: this.message };
    const session = this.session;
    if (!session) {
      return {
        screen: "waiting", roomCode: room.joinCode, memberCount: joinedCount(room),
        isHost: room.self.role === "host", connection: this.connection,
        busy: this.busy, message: this.message,
      };
    }
    const projection = session.player.publicProjection;
    const privateProjection = session.player.privateProjection;
    const punishmentMessage = session.punishment.message;
    return {
      screen: "room", roomCode: room.joinCode, connection: this.connection,
      localUserId: session.userId, isHost: room.self.role === "host",
      projection, privateProjection,
      selectedCards: this.selectedCards.filter((card) => privateProjection?.hand.includes(card)),
      recoveryReady: privateProjection !== null, busy: this.busy,
      message: this.message || punishmentMessage,
      punishmentStatus: session.punishment.status,
    };
  }

  /** 当前会话（测试与调试用）。 */
  get activeSession(): Readonly<Session> | undefined { return this.session; }

  private readonly actions: UiActions = {
    createRoom: () => this.createRoom(),
    joinRoom: (code) => this.joinRoom(code),
    toggleCard: (card) => this.toggleCard(card),
    ready: () => this.command((player) => player.sendReady()),
    bid: (action) => this.command((player) => player.sendBid(action)),
    play: () => this.command((player) => player.sendPlay(this.selectedCards)),
    pass: () => this.command((player) => player.sendPass()),
    pause: () => this.pause(),
    reconnect: () => this.reconnect(),
    leave: () => this.leaveRoom(),
    close: () => this.leaveRoom(),
  };

  private readonly onVisibilityChange = () => {
    this.setPageVisible(document.visibilityState !== "hidden");
  };
  private readonly onPageHide = () => { void this.destroy(); };

  private get win() { return this.options.window ?? window; }

  start(): void {
    if (this.started) return;
    this.started = true;
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    this.win.addEventListener("pagehide", this.onPageHide);
    this.win.addEventListener("beforeunload", this.onPageHide);
    const room = this.options.room;
    this.unsubscribes.push(
      room.onRoomChange((info) => this.serialized(() => this.handleRoomChange(info))),
      room.onConnectionChange((state) => this.handleConnection(state)),
    );
    this.render();
    void this.serialized(async () => {
      const current = await room.current();
      if (current && !this.room) await this.adoptRoom(current);
    });
  }

  private render(): void {
    if (!this.destroyed) renderGame(this.options.root, this.currentView, this.actions);
  }

  private serialized(operation: () => Promise<void>): Promise<void> {
    const task = this.queue.then(async () => {
      if (this.destroyed) return;
      await operation();
    });
    this.queue = task.catch((error) => this.reportError(error));
    return task;
  }

  private async run(operation: () => Promise<void>): Promise<void> {
    if (this.busy || this.destroyed) return;
    this.busy = true;
    this.message = "";
    this.render();
    try {
      await this.serialized(operation);
    } catch (error) {
      this.message = errorMessage(error, "操作失败");
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private reportError(error: unknown): void {
    this.message = errorMessage(error, "连接异常");
    this.render();
  }

  async createRoom(): Promise<void> {
    await this.run(async () => {
      if (this.room) throw new Error("请先关闭或离开当前房间");
      await this.adoptRoom(await this.options.room.create(ROOM_CREATE_INPUT));
    });
  }

  async joinRoom(code: string): Promise<void> {
    await this.run(async () => {
      if (this.room) throw new Error("请先关闭或离开当前房间");
      await this.adoptRoom(await this.options.room.join(code));
    });
  }

  private async adoptRoom(room: RoomInfo): Promise<void> {
    this.room = room;
    if (this.connection === "waiting" || this.connection === "offline") {
      this.connection = "connected";
    }
    if (!this.session && joinedCount(room) === 3) await this.startSession(room);
    this.render();
  }

  private async handleRoomChange(info: RoomInfo | null): Promise<void> {
    if (!this.room) return;
    if (!info || info.status === "closed" || info.id !== this.room.id) {
      await this.endSession();
      this.room = undefined;
      this.connection = "waiting";
      this.message = info && info.status !== "closed" ? "" : "房间已结束";
      this.render();
      return;
    }
    this.room = info;
    let session = this.session;
    if (session && !sameRoster(session, info)) {
      await this.abortForRosterChange(session);
      session = undefined;
    }
    if (!session && joinedCount(info) === 3) {
      await this.startSession(info);
    } else if (session) {
      const available = hostAvailable(info) && this.connection === "connected";
      await session.player.setHostAvailable(available && this.pageVisible);
    }
    this.render();
  }

  /**
   * 成员变化（有人离开、被踢、补位）：旧座位作废。等待阶段直接按新成员重建；
   * 进行中的牌局明确中止，不结算、不惩罚，旧检查点清掉不再恢复。
   */
  private async abortForRosterChange(session: Session): Promise<void> {
    const phase = (session.host?.publicProjection ?? session.player.publicProjection).phase;
    await this.endSession();
    await Promise.resolve(session.store?.clear()).catch(() => undefined);
    if (phase === "bidding" || phase === "playing") {
      this.message = "有玩家离开，本局已中止，等待重新开始";
    }
  }

  private handleConnection(state: RoomConnectionState): void {
    if (this.destroyed) return;
    const connected = state === "connected";
    this.connection = state === "closed" ? "offline" : state;
    const session = this.session;
    // 输出归零必须同步发生，不能排在房间队列后面。
    session?.punishment.setConnected(connected && this.pageVisible);
    if (session) this.scheduleSyncRetry(session);
    if (session) {
      void this.serialized(async () => {
        if (this.session !== session) return;
        await session.player.setHostAvailable(connected && this.pageVisible
          && (!this.room || hostAvailable(this.room)));
        if (connected) await session.host?.resendPendingPrivate();
      });
    }
    this.render();
  }

  private store(room: RoomInfo): HostCheckpointStore {
    return this.options.checkpointStoreFactory?.(room)
      ?? new IndexedDbHostCheckpointStore({
        roomSessionId: room.roomSessionId, hostUserId: room.hostUserId,
      });
  }

  private async startSession(room: RoomInfo): Promise<void> {
    const generation = ++this.sessionGeneration;
    const userId = room.self.userId;
    const client = this.options.room;
    const ledger = new RoundLedger();
    const players = orderedJoinedPlayerIds(room);
    const punishment = new PunishmentController({
      userId,
      roomSessionId: room.roomSessionId,
      history: this.punishmentHistory,
      deviceApi: this.options.deviceApi,
      onStatusChange: () => { if (this.session?.punishment === punishment) this.render(); },
    });
    punishment.setConnected(this.connection === "connected" && this.pageVisible);
    let host: HostController | undefined;
    let store: HostCheckpointStore | undefined;
    if (room.self.role === "host") {
      const initialState = createHostRound(room, userId, this.options.random ?? crypto);
      if (!initialState) throw new Error("房主身份与房间不一致");
      store = this.store(room);
      host = await HostController.create({
        client,
        store,
        roomId: room.id,
        roomSessionId: room.roomSessionId,
        hostUserId: room.hostUserId,
        initialState,
        beforeCommit: async ({ previous, next, signal }) => {
          signal.throwIfAborted();
          if (generation !== this.sessionGeneration) throw new Error("房间会话已结束");
          if (previous.phase === "waiting" && next.phase === "bidding") {
            const activated = await client.activate();
            if (generation === this.sessionGeneration) this.room = activated;
          }
        },
        onError: (error) => {
          if (generation === this.sessionGeneration) this.reportError(error);
        },
      });
      if (generation !== this.sessionGeneration) {
        await host.close();
        return;
      }
    }
    let player!: PlayerController;
    player = new PlayerController({
      client,
      userId,
      expectedPlayers: players,
      initialPublicProjection: createPlaceholderProjection(room),
      onStateChange: () => {
        if (this.session?.player !== player) return;
        if (player.privateProjection) this.cancelSyncRetry();
        const hand = player.privateProjection?.hand ?? [];
        this.selectedCards = this.selectedCards.filter((card) => hand.includes(card));
        this.render();
      },
      onPublicEvents: (payload) => {
        if (this.session?.player !== player) return;
        const verdict = ledger.apply(payload);
        if (verdict) punishment.handleVerdict(verdict);
      },
      onRecovery: (eventSeq) => ledger.markRecovered(eventSeq),
      onError: (error) => { if (this.session?.player === player) this.reportError(error); },
    });
    const session: Session = {
      roomId: room.id, roomSessionId: room.roomSessionId, userId, players,
      ledger, punishment, player, host, store,
    };
    this.session = session;
    this.render();
    const connected = this.connection === "connected";
    await player.setHostAvailable(connected && this.pageVisible && hostAvailable(room));
    if (connected) {
      await host?.resendPendingPrivate();
      // 房主可能还没通过房间轮询看到本机，第一次请求会被丢弃，所以要重发。
      this.scheduleSyncRetry(session);
      await player.requestSync();
    }
  }

  private wantsInitialSnapshot(session: Session): boolean {
    return !this.destroyed && this.session === session && this.connection === "connected"
      && this.pageVisible && session.player.privateProjection === null;
  }

  /** 收到初始私有快照前按固定间隔重发 sync.request，有次数上限。 */
  private scheduleSyncRetry(session: Session, left?: number): void {
    this.cancelSyncRetry();
    const remaining = left ?? this.options.syncRetryLimit ?? SYNC_RETRY_LIMIT;
    if (remaining <= 0 || !this.wantsInitialSnapshot(session)) return;
    this.syncRetryTimer = setTimeout(() => {
      this.syncRetryTimer = undefined;
      if (!this.wantsInitialSnapshot(session)) return;
      void session.player.requestSync().catch(() => undefined);
      this.scheduleSyncRetry(session, remaining - 1);
    }, this.options.syncRetryIntervalMs ?? SYNC_RETRY_INTERVAL_MS);
  }

  private cancelSyncRetry(): void {
    if (this.syncRetryTimer !== undefined) clearTimeout(this.syncRetryTimer);
    this.syncRetryTimer = undefined;
  }

  private async endSession(): Promise<void> {
    this.sessionGeneration++;
    const session = this.session;
    this.session = undefined;
    this.selectedCards = [];
    this.cancelSyncRetry();
    if (!session) return;
    session.punishment.dispose();
    session.player.close();
    await Promise.resolve(session.host?.close()).catch(() => undefined);
  }

  private async command(send: (player: PlayerController) => Promise<void>): Promise<void> {
    await this.run(async () => {
      if (!this.session) throw new Error("房间尚未连接");
      await send(this.session.player);
    });
  }

  private toggleCard(card: CardId): void {
    if (!this.session?.player.privateProjection?.hand.includes(card)) return;
    this.selectedCards = this.selectedCards.includes(card)
      ? this.selectedCards.filter((selected) => selected !== card)
      : [...this.selectedCards, card];
    this.render();
  }

  private async pause(): Promise<void> {
    await this.run(async () => {
      const host = this.session?.host;
      if (!host) throw new Error("仅房主可暂停");
      await host.setPaused(!host.publicProjection.paused);
    });
  }

  async reconnect(): Promise<void> {
    await this.run(async () => {
      if (!this.room) throw new Error("尚未加入房间");
      await this.handleRoomChange(await this.options.room.refresh());
      await this.session?.player.requestSync();
    });
  }

  /** 切到后台：停输出并暂停操作；回到前台后按连接状态恢复。 */
  setPageVisible(visible: boolean): void {
    if (this.destroyed || this.pageVisible === visible) return;
    this.pageVisible = visible;
    const session = this.session;
    if (!session) return;
    const connected = this.connection === "connected";
    session.punishment.setConnected(visible && connected);
    this.scheduleSyncRetry(session);
    void this.serialized(async () => {
      if (this.session !== session) return;
      await session.player.setHostAvailable(visible && connected
        && (!this.room || hostAvailable(this.room)));
    });
    this.render();
  }

  /** 离开房间；房主离开即关房（由客户端执行）。 */
  async leaveRoom(): Promise<void> {
    this.session?.punishment.stopOutput();
    await this.run(async () => {
      if (!this.room) return;
      await this.endSession();
      await this.options.room.leave();
      this.room = undefined;
      this.connection = "waiting";
    });
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    // 页面关闭：先同步归零；离开房间由客户端生命周期负责。
    this.session?.punishment.dispose();
    this.destroyed = true;
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.win.removeEventListener("pagehide", this.onPageHide);
    this.win.removeEventListener("beforeunload", this.onPageHide);
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
    await this.queue.catch(() => undefined);
    await this.endSession();
  }
}
