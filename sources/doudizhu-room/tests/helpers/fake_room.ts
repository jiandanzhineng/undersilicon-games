import type { ReceivedEnvelopeLike, Unsubscribe } from "../../src/protocol.ts";
import type {
  RoomConnectionState,
  RoomInfo,
  RoomMember,
  UnderSiliconRoomApi,
} from "../../src/runtime.ts";
import type { DeviceApi, ShockDevice } from "../../src/punishment.ts";
import type { HostCheckpoint, HostCheckpointStore } from "../../src/host.ts";

type Listener<T> = (value: T) => void;

/** 带 code 的错误，与 ROOM_PROTOCOL.md 第 3 节一致。 */
export function roomError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

function listen<T>(set: Set<Listener<T>>, listener: Listener<T>): Unsubscribe {
  set.add(listener);
  return () => { set.delete(listener); };
}

export const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export async function settle(rounds = 10): Promise<void> {
  for (let index = 0; index < rounds; index++) await flush();
}

/** 内存版房间：模拟客户端原生层的房间服务与消息路由（不含 MQTT）。 */
export class FakeRoomHub {
  readonly id = "room-a";
  readonly joinCode = "123456";
  hostEpoch = 1;
  status: RoomInfo["status"] = "waiting";
  hostUserId?: string;
  readonly members: RoomMember[] = [];
  readonly clients = new Map<string, FakeRoomClient>();
  private joinClock = 0;

  client(userId: string): FakeRoomClient {
    const existing = this.clients.get(userId);
    if (existing) return existing;
    const client = new FakeRoomClient(this, userId);
    this.clients.set(userId, client);
    return client;
  }

  info(userId: string): RoomInfo {
    const member = this.members.find((item) => item.userId === userId);
    return {
      id: this.id, joinCode: this.joinCode, gameId: "doudizhu-room", gameVersion: "1.1.0",
      capacity: 3, status: this.status, hostUserId: this.hostUserId ?? "",
      hostEpoch: this.hostEpoch, expiresAt: "2099-01-01T00:00:00Z",
      members: this.members.map((item) => ({ ...item })),
      self: { userId, role: member?.role ?? "player" },
      roomSessionId: `${this.id}:${this.hostEpoch}`,
    };
  }

  addMember(userId: string, role: RoomMember["role"]): void {
    if (role === "host") this.hostUserId = userId;
    const joinedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, this.joinClock++)).toISOString();
    this.members.push({ userId, role, status: "joined", joinedAt });
  }

  setMemberStatus(userId: string, status: RoomMember["status"]): void {
    const index = this.members.findIndex((item) => item.userId === userId);
    if (index >= 0) this.members[index] = { ...this.members[index]!, status };
  }

  /** 客户端 3 秒轮询的效果：把最新房间推给所有在房间里的页面。 */
  broadcastRoom(): void {
    for (const client of this.clients.values()) client.pushRoom();
  }

  route(from: FakeRoomClient, kind: "event" | "private" | "command", type: string,
    payload: unknown, to?: string): void {
    const envelope = { type, payload: structuredClone(payload) };
    queueMicrotask(() => {
      for (const client of this.clients.values()) {
        if (!client.inRoom || client.connection !== "connected") continue;
        if (kind === "event") client.deliver("event", { envelope });
        if (kind === "private" && client.userId === to) client.deliver("private", { envelope });
        if (kind === "command" && client.userId === this.hostUserId) {
          client.deliver("command", { topicUserId: from.userId, envelope });
        }
      }
    });
  }
}

export class FakeRoomClient implements UnderSiliconRoomApi {
  inRoom = false;
  connection: RoomConnectionState = "closed";
  readonly createInputs: unknown[] = [];
  readonly published: Array<{ kind: string; type: string; payload: unknown; to?: string }> = [];
  activateCalls = 0;
  leaveCalls = 0;
  private readonly roomListeners = new Set<Listener<RoomInfo | null>>();
  private readonly connectionListeners = new Set<Listener<RoomConnectionState>>();
  private readonly listeners = {
    event: new Set<Listener<ReceivedEnvelopeLike>>(),
    private: new Set<Listener<ReceivedEnvelopeLike>>(),
    command: new Set<Listener<ReceivedEnvelopeLike>>(),
  };
  private lastRoomJson = "";

  constructor(readonly hub: FakeRoomHub, readonly userId: string) {}

  private enter(role: RoomMember["role"]): RoomInfo {
    if (this.inRoom) throw roomError("ROOM_BUSY");
    this.hub.addMember(this.userId, role);
    this.inRoom = true;
    this.setConnection("connected");
    const info = this.hub.info(this.userId);
    this.lastRoomJson = JSON.stringify(info);
    this.hub.broadcastRoom();
    return info;
  }

  async create(input: { capacity: number }): Promise<RoomInfo> {
    this.createInputs.push(input);
    return this.enter("host");
  }

  async join(_joinCode: string): Promise<RoomInfo> { return this.enter("player"); }

  current(): RoomInfo | null { return this.inRoom ? this.hub.info(this.userId) : null; }

  async refresh(): Promise<RoomInfo> {
    if (!this.inRoom) throw roomError("ROOM_NOT_IN_ROOM");
    return this.hub.info(this.userId);
  }

  async activate(): Promise<RoomInfo> {
    this.requireHost();
    this.activateCalls++;
    this.hub.status = "active";
    this.hub.broadcastRoom();
    return this.hub.info(this.userId);
  }

  async kick(userId: string): Promise<RoomInfo> {
    this.requireHost();
    this.hub.setMemberStatus(userId, "kicked");
    this.hub.clients.get(userId)?.removed();
    this.hub.broadcastRoom();
    return this.hub.info(this.userId);
  }

  async leave(): Promise<void> {
    if (!this.inRoom) return;
    this.leaveCalls++;
    this.hub.setMemberStatus(this.userId, "left");
    this.inRoom = false;
    this.setConnection("closed");
    if (this.userId === this.hub.hostUserId) {
      this.hub.status = "closed";
      for (const client of this.hub.clients.values()) {
        if (client !== this && client.inRoom) client.removed();
      }
    } else {
      this.hub.broadcastRoom();
    }
  }

  onRoomChange(listener: Listener<RoomInfo | null>): Unsubscribe {
    return listen(this.roomListeners, listener);
  }

  onConnectionChange(listener: Listener<RoomConnectionState>): Unsubscribe {
    return listen(this.connectionListeners, listener);
  }

  onEvent(listener: Listener<ReceivedEnvelopeLike>): Unsubscribe {
    return listen(this.listeners.event, listener);
  }

  onPrivate(listener: Listener<ReceivedEnvelopeLike>): Unsubscribe {
    return listen(this.listeners.private, listener);
  }

  onCommand(listener: Listener<ReceivedEnvelopeLike>): Unsubscribe {
    return listen(this.listeners.command, listener);
  }

  async publishEvent(type: string, payload: unknown): Promise<string> {
    return this.publish("event", type, payload, undefined, true);
  }

  async publishPrivate(userId: string, type: string, payload: unknown): Promise<string> {
    return this.publish("private", type, payload, userId, true);
  }

  async publishCommand(type: string, payload: unknown): Promise<string> {
    return this.publish("command", type, payload);
  }

  async requestSync(lastEventSeq: number): Promise<string> {
    return this.publishCommand("sync.request", { lastEventSeq });
  }

  private publish(kind: "event" | "private" | "command", type: string, payload: unknown,
    to?: string, hostOnly = false): string {
    if (!this.inRoom) throw roomError("ROOM_NOT_IN_ROOM");
    if (hostOnly && this.userId !== this.hub.hostUserId) throw roomError("ROOM_NOT_HOST");
    if (this.connection !== "connected") throw roomError("ROOM_NOT_CONNECTED");
    this.published.push({ kind, type, payload, to });
    this.hub.route(this, kind, type, payload, to);
    return `${this.userId}-${this.published.length}`;
  }

  private requireHost(): void {
    if (!this.inRoom) throw roomError("ROOM_NOT_IN_ROOM");
    if (this.userId !== this.hub.hostUserId) throw roomError("ROOM_NOT_HOST");
  }

  deliver(kind: "event" | "private" | "command", message: ReceivedEnvelopeLike): void {
    for (const listener of [...this.listeners[kind]]) listener(message);
  }

  setConnection(state: RoomConnectionState): void {
    if (this.connection === state) return;
    this.connection = state;
    for (const listener of [...this.connectionListeners]) listener(state);
  }

  pushRoom(): void {
    if (!this.inRoom) return;
    const info = this.hub.info(this.userId);
    const json = JSON.stringify(info);
    if (json === this.lastRoomJson) return;
    this.lastRoomJson = json;
    for (const listener of [...this.roomListeners]) listener(info);
  }

  /** 被踢或房间关闭：onRoomChange(null)，随后 onConnectionChange("closed")。 */
  removed(): void {
    if (!this.inRoom) return;
    this.inRoom = false;
    for (const listener of [...this.roomListeners]) listener(null);
    this.setConnection("closed");
  }
}

export class MemoryCheckpointStore implements HostCheckpointStore {
  value: HostCheckpoint | null = null;
  async load(): Promise<unknown> { return structuredClone(this.value); }
  async save(value: HostCheckpoint): Promise<void> { this.value = structuredClone(value); }
  async clear(): Promise<void> { this.value = null; }
}

/** 记录电击调用的假 DeviceAPI（与内置游戏同一调用方式）。 */
export class FakeDeviceApi implements DeviceApi {
  readonly calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  mapped = true;
  failStart = false;

  constructor(readonly params: Record<string, unknown> = {}) {}

  device(logicalId: string): ShockDevice {
    if (logicalId !== "punish") throw new Error(`unknown device ${logicalId}`);
    return {
      isMapped: () => this.mapped,
      invoke: (capability, action, params) => {
        if (capability !== "shock") throw new Error("unexpected capability");
        this.calls.push({ action, params });
        if (action === "start" && this.failStart) throw new Error("device failed");
        return Promise.resolve({ ok: true });
      },
    };
  }

  get starts() { return this.calls.filter((call) => call.action === "start"); }
  get stops() { return this.calls.filter((call) => call.action === "stop"); }
}
