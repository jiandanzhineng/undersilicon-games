import { selectLegalResponse } from "../../src/rules.ts";
import type { CardId, RandomSource } from "../../src/cards.ts";
import type { PlayerController } from "../../src/client.ts";
import type { HostController } from "../../src/host.ts";
import { DoudizhuRuntime } from "../../src/runtime.ts";
import {
  FakeDeviceApi,
  FakeRoomHub,
  MemoryCheckpointStore,
  settle,
  type FakeRoomClient,
} from "./fake_room.ts";

class FixedRandom implements RandomSource {
  constructor(private readonly seed: number) {}

  getRandomValues(array: Uint32Array): Uint32Array {
    array[0] = this.seed;
    return array;
  }
}

export interface ThreePlayerNode {
  readonly userId: string;
  readonly runtime: DoudizhuRuntime;
  readonly client: FakeRoomClient;
  readonly device: FakeDeviceApi;
  readonly root: HTMLElement;
}

export type ThreePlayerRoomOptions = {
  readonly seed?: number;
  readonly params?: Record<string, unknown>;
};

/**
 * 三个完整的 DoudizhuRuntime 通过内存房间（模拟客户端原生层）联机，
 * 各自带本机假 DeviceAPI，验证一局从准备到惩罚的端到端流程。
 */
export class ThreePlayerRoom {
  readonly players = ["HOST", "A", "B"] as const;
  readonly hub = new FakeRoomHub();
  readonly nodes = new Map<string, ThreePlayerNode>();
  readonly store = new MemoryCheckpointStore();

  private constructor(private readonly options: ThreePlayerRoomOptions) {}

  static async create(options: ThreePlayerRoomOptions = {}): Promise<ThreePlayerRoom> {
    const room = new ThreePlayerRoom(options);
    for (const userId of room.players) room.addNode(userId);
    await room.node("HOST").runtime.createRoom();
    await room.node("A").runtime.joinRoom(room.hub.joinCode);
    await room.node("B").runtime.joinRoom(room.hub.joinCode);
    await settle();
    return room;
  }

  private addNode(userId: string): void {
    const root = document.createElement("main");
    document.body.append(root);
    const client = this.hub.client(userId);
    const device = new FakeDeviceApi(this.options.params ?? {});
    const runtime = new DoudizhuRuntime({
      root, room: client, deviceApi: device,
      random: new FixedRandom(this.options.seed ?? 2),
      checkpointStoreFactory: () => this.store,
    });
    runtime.start();
    this.nodes.set(userId, { userId, runtime, client, device, root });
  }

  node(userId: string): ThreePlayerNode {
    const node = this.nodes.get(userId);
    if (!node) throw new Error(`missing node ${userId}`);
    return node;
  }

  controller(userId: string): PlayerController {
    const session = this.node(userId).runtime.activeSession;
    if (!session) throw new Error(`no session for ${userId}`);
    return session.player;
  }

  get host(): HostController {
    const host = this.node("HOST").runtime.activeSession?.host;
    if (!host) throw new Error("host controller missing");
    return host;
  }

  get projection() { return this.host.publicProjection; }

  private connectedPlayers(): PlayerController[] {
    return this.players.filter((userId) => this.node(userId).client.connection === "connected")
      .map((userId) => this.controller(userId));
  }

  /** 发一条指令，等所有在线页面都收到房主的下一条公开事件。 */
  private async act(userId: string, action: (player: PlayerController) => Promise<void>) {
    const players = this.connectedPlayers();
    const previous = Math.max(...players.map((player) => player.lastEventSeq));
    await action(this.controller(userId));
    for (let attempt = 0; attempt < 2000; attempt++) {
      if (players.every((player) => player.lastEventSeq > previous)) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error(`no event after ${previous}`);
  }

  async readyAll(): Promise<void> {
    for (const userId of this.players) await this.act(userId, (player) => player.sendReady());
    if (this.projection.phase !== "bidding") throw new Error("bidding did not start");
  }

  async selectLandlord(rob = false): Promise<string> {
    const caller = this.projection.turn!;
    await this.act(caller, (player) => player.sendBid("call"));
    await this.act(this.projection.turn!, (player) => player.sendBid(rob ? "rob" : "pass"));
    await this.act(this.projection.turn!, (player) => player.sendBid("pass"));
    if (this.projection.phase !== "playing") throw new Error("landlord not selected");
    return this.projection.landlord!;
  }

  hand(userId: string): readonly CardId[] {
    const hand = this.controller(userId).privateProjection?.hand;
    if (!hand) throw new Error(`hand missing for ${userId}`);
    return hand;
  }

  private nextPlayer(userId: string): string {
    const index = this.players.indexOf(userId as typeof this.players[number]);
    return this.players[(index + 1) % this.players.length]!;
  }

  private async passUntil(leader: string): Promise<void> {
    while (this.projection.phase === "playing" && this.projection.turn !== leader) {
      await this.act(this.projection.turn!, (player) => player.sendPass());
    }
  }

  /** 让 winner 一张张出完（其余人都不要）。 */
  async playOutWith(winner: string, keep = 0): Promise<void> {
    for (let turn = 0; this.projection.phase === "playing"; turn++) {
      if (turn > 25) throw new Error("win script exceeded bound");
      if (this.hand(winner).length <= keep && this.projection.turn === winner) return;
      const card = this.hand(winner)[0]!;
      await this.act(winner, (player) => player.sendPlay([card]));
      await this.passUntil(winner);
    }
  }

  async playLandlordWin(): Promise<void> {
    await this.playOutWith(this.projection.landlord!);
  }

  async playFarmerWin(): Promise<void> {
    const landlord = this.projection.landlord!;
    const farmer = this.nextPlayer(landlord);
    let pair: { lead: CardId; response: CardId } | undefined;
    for (const lead of this.hand(landlord)) {
      const response = this.hand(farmer).find((card) => selectLegalResponse([card], [lead]));
      if (response) { pair = { lead, response }; break; }
    }
    if (!pair) throw new Error("fixture has no farmer takeover");
    await this.act(landlord, (player) => player.sendPlay([pair!.lead]));
    await this.act(farmer, (player) => player.sendPlay([pair!.response]));
    await this.passUntil(farmer);
    await this.playOutWith(farmer);
  }

  async close(): Promise<void> {
    for (const node of this.nodes.values()) {
      await node.runtime.destroy();
      node.root.remove();
    }
  }
}
