import { describe, expect, test } from "bun:test";
import { HostController, type HostCheckpointStore } from "../src/host.ts";
import type { ReceivedEnvelopeLike } from "../src/protocol.ts";
import { createRound } from "../src/reducer.ts";

test("exports HostController", () => {
  expect(HostController).toBeFunction();
});

type TestEnvelope = ReceivedEnvelopeLike & {
  envelope: ReceivedEnvelopeLike["envelope"] & { messageId: string };
};

class FixedRandom {
  getRandomValues(array: Uint32Array): Uint32Array {
    array[0] = 3;
    return array;
  }
}

class FakeStore implements HostCheckpointStore {
  value: unknown = null;
  saves: unknown[] = [];
  clears = 0;
  failSave = false;
  async load() { return structuredClone(this.value); }
  async save(value: unknown) {
    if (this.failSave) throw new Error("save failed");
    this.value = structuredClone(value);
    this.saves.push(structuredClone(value));
  }
  async clear() { this.value = null; this.clears++; }
}

class GatedStore extends FakeStore {
  started!: () => void;
  release!: () => void;
  readonly saveStarted = new Promise<void>((resolve) => { this.started = resolve; });
  private readonly gate = new Promise<void>((resolve) => { this.release = resolve; });
  private calls = 0;
  override async save(value: unknown) {
    this.calls++;
    if (this.calls === 1) {
      this.started();
      await this.gate;
    }
    await super.save(value);
  }
}

class FakeRoomClient {
  commandListener?: (message: ReceivedEnvelopeLike) => void;
  events: Array<{ type: string; payload: any }> = [];
  privateMessages: Array<{ userId: string; type: string; payload: any }> = [];
  failEvents = false;
  failPrivate = false;
  onCommand(listener: (message: ReceivedEnvelopeLike) => void) {
    this.commandListener = listener;
    return () => { this.commandListener = undefined; };
  }
  async publishEvent(type: string, payload: unknown) {
    if (this.failEvents) throw new Error("publish failed");
    this.events.push({ type, payload });
    return `event-${this.events.length}`;
  }
  async publishPrivate(userId: string, type: string, payload: unknown) {
    if (this.failPrivate) throw new Error("private publish failed");
    this.privateMessages.push({ userId, type, payload });
    return `private-${this.privateMessages.length}`;
  }
}

const initialState = () => createRound(["P1", "P2", "P3"], new FixedRandom());

function envelope(
  topicUserId: string,
  type: string,
  payload: unknown,
  messageId: string = crypto.randomUUID(),
): TestEnvelope {
  return {
    topicUserId,
    envelope: {
      messageId,
      type,
      payload,
    },
  };
}

function ready(roundId: string, commandId: string, claimedActor?: string) {
  return {
    commandId,
    roundId,
    command: { type: "ready" },
    ...(claimedActor ? { sender: claimedActor, claimedActor } : {}),
  };
}

async function host(client = new FakeRoomClient(), store = new FakeStore()) {
  const controller = await HostController.create({
    client,
    store,
    roomId: "R",
    roomSessionId: "S",
    hostUserId: "P1",
    initialState: initialState(),
  });
  return { controller, client, store };
}

describe("authoritative command boundary", () => {
  test("close drains an active activation transaction and rejects queued work", async () => {
    let hookStarted!: () => void;
    let releaseHook!: () => void;
    const started = new Promise<void>((resolve) => { hookStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseHook = resolve; });
    const client = new FakeRoomClient();
    const store = new FakeStore();
    const controller = await HostController.create({
      client, store, roomId: "R", roomSessionId: "S", hostUserId: "P1",
      initialState: initialState(),
      beforeCommit: async ({ previous, next }) => {
        if (previous.phase === "waiting" && next.phase === "bidding") {
          hookStarted();
          await gate;
        }
      },
    });
    const roundId = controller.publicProjection.roundId;
    await controller.onCommand(envelope("P1", "game.command", ready(roundId, "p1")));
    await controller.onCommand(envelope("P2", "game.command", ready(roundId, "p2")));
    client.events.length = 0;
    store.saves.length = 0;
    const first = controller.onCommand(envelope(
      "P3", "game.command", ready(roundId, "activating-p3"),
    ));
    await started;
    const second = controller.setPaused(true);

    const closing = controller.close();
    releaseHook();
    const results = await Promise.allSettled([first, second]);
    await closing;

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(store.saves).toHaveLength(1);
    expect(client.events).toHaveLength(1);
    expect(client.privateMessages).toHaveLength(3);
    expect(controller.publicProjection).toMatchObject({ phase: "bidding", paused: false });
  });

  test("close before an activation operation starts prevents activation", async () => {
    let activationCalls = 0;
    const client = new FakeRoomClient();
    const store = new FakeStore();
    const controller = await HostController.create({
      client, store, roomId: "R", roomSessionId: "S", hostUserId: "P1",
      initialState: initialState(),
      beforeCommit: async ({ previous, next }) => {
        if (previous.phase === "waiting" && next.phase === "bidding") activationCalls++;
      },
    });
    const roundId = controller.publicProjection.roundId;
    await controller.onCommand(envelope("P1", "game.command", ready(roundId, "p1")));
    await controller.onCommand(envelope("P2", "game.command", ready(roundId, "p2")));
    client.events.length = 0;
    store.saves.length = 0;

    const third = controller.onCommand(envelope("P3", "game.command", ready(roundId, "p3")));
    const closing = controller.close();
    const result = await Promise.allSettled([third]);
    await closing;

    expect(result[0]?.status).toBe("rejected");
    expect(activationCalls).toBe(0);
    expect(store.saves).toHaveLength(0);
    expect(client.events).toHaveLength(0);
    expect(client.privateMessages).toHaveLength(0);
  });

  test("awaits the lifecycle hook before committing the first round transition", async () => {
    const order: string[] = [];
    const store = new FakeStore();
    const client = new FakeRoomClient();
    const controller = await HostController.create({
      client,
      store,
      roomId: "R",
      roomSessionId: "S",
      hostUserId: "P1",
      initialState: initialState(),
      beforeCommit: async ({ previous, next }) => {
        if (previous.phase === "waiting" && next.phase === "bidding") {
          order.push("activate");
        }
      },
    });
    const originalSave = store.save.bind(store);
    store.save = async (value) => { order.push("save"); await originalSave(value); };
    const originalPublish = client.publishEvent.bind(client);
    client.publishEvent = async (type, payload) => {
      order.push("publish");
      return originalPublish(type, payload);
    };
    const roundId = controller.publicProjection.roundId;

    await controller.onCommand(envelope("P1", "game.command", ready(roundId, "p1")));
    await controller.onCommand(envelope("P2", "game.command", ready(roundId, "p2")));
    order.length = 0;
    await controller.onCommand(envelope("P3", "game.command", ready(roundId, "p3")));

    expect(order).toEqual(["activate", "save", "publish"]);
  });

  test("derives actor from topic metadata instead of forged payload identity", async () => {
    const { controller, client } = await host();
    const roundId = controller.publicProjection.roundId;

    await controller.onCommand(envelope("P2", "game.command", ready(roundId, "c1", "P3")));

    expect(controller.publicProjection.seats.find((seat) => seat.userId === "P2")?.ready).toBe(true);
    expect(client.events[0]?.payload.events[0]).toMatchObject({
      type: "player.ready", player: "P2",
    });
  });

  test("fail-closes malformed, stale-round, and non-member commands", async () => {
    const { controller, client } = await host();
    const roundId = controller.publicProjection.roundId;

    await controller.onCommand(envelope("P2", "game.command", { commandId: "bad" }));
    await controller.onCommand(envelope("P2", "game.command", ready("round-stale", "stale")));
    await controller.onCommand(envelope("P9", "game.command", ready(roundId, "outsider")));

    expect(client.events).toEqual([]);
    expect(controller.publicProjection.seats.every((seat) => !seat.ready)).toBe(true);
  });

  test("deduplicates actor and commandId across new MQTT message IDs", async () => {
    const { controller, client } = await host();
    const payload = ready(controller.publicProjection.roundId, "same-command");

    await controller.onCommand(envelope("P2", "game.command", payload, "mqtt-1"));
    await controller.onCommand(envelope("P2", "game.command", payload, "mqtt-2"));

    expect(client.events).toHaveLength(1);
  });

  test("serializes concurrent player commands without losing state", async () => {
    const store = new GatedStore();
    const { controller } = await host(new FakeRoomClient(), store);
    const roundId = controller.publicProjection.roundId;
    const first = controller.onCommand(envelope("P1", "game.command", ready(roundId, "p1")));
    const second = controller.onCommand(envelope("P2", "game.command", ready(roundId, "p2")));

    await store.saveStarted;
    store.release();
    await Promise.all([first, second]);

    expect(controller.publicProjection.seats.filter((seat) => seat.ready).map((seat) => seat.userId))
      .toEqual(["P1", "P2"]);
  });

  test("publishes one atomic sequence with every event from a transition", async () => {
    const { controller, client } = await host();
    const roundId = controller.publicProjection.roundId;
    await controller.onCommand(envelope("P1", "game.command", ready(roundId, "p1")));
    await controller.onCommand(envelope("P2", "game.command", ready(roundId, "p2")));
    client.events.length = 0;

    await controller.onCommand(envelope("P3", "game.command", ready(roundId, "p3")));

    expect(client.events).toHaveLength(1);
    expect(client.events[0]?.payload).toMatchObject({
      eventSeq: 3,
      events: [{ type: "player.ready" }, { type: "bidding.started" }],
      projection: { phase: "bidding" },
    });
    expect(client.privateMessages.every((message) =>
      message.payload.eventSeq === client.events[0]?.payload.eventSeq
    )).toBe(true);
  });
});

describe("private delivery and recovery", () => {
  test("checkpoints host pause and recovers it privately to every player", async () => {
    const { controller, client, store } = await host();

    await controller.setPaused(true);

    expect(controller.publicProjection.paused).toBe(true);
    expect((store.value as { paused: boolean }).paused).toBe(true);
    expect(client.events).toEqual([]);
    expect(client.privateMessages).toHaveLength(3);
    expect(client.privateMessages.every((message) =>
      message.type === "game.recovery"
      && message.payload.publicProjection.paused === true
    )).toBe(true);
  });

  test("sync publishes a recovery snapshot only to its member requester", async () => {
    const { controller, client } = await host();

    await controller.onSyncRequest("P2", 41);
    await controller.onSyncRequest("P9", 41);

    expect(client.privateMessages.map((item) => item.userId)).toEqual(["P2"]);
    expect(client.privateMessages[0]).toMatchObject({
      type: "game.recovery",
      payload: { eventSeq: 0, privateProjection: { userId: "P2" } },
    });
    expect(JSON.stringify(client.privateMessages[0])).not.toContain("\"P1\":[");
  });

  test("tracks private updates until ack and provides explicit resend", async () => {
    const { controller, client } = await host();
    const roundId = controller.publicProjection.roundId;
    for (const user of ["P1", "P2", "P3"]) {
      await controller.onCommand(envelope(user, "game.command", ready(roundId, `ready-${user}`)));
    }
    const p2 = client.privateMessages.find((item) => item.userId === "P2")!;

    const resent = await controller.resendPendingPrivate("P2");
    await controller.onCommand(envelope("P2", "game.private.ack", {
      privateMessageId: p2.payload.privateMessageId,
    }));
    const afterAck = await controller.resendPendingPrivate("P2");

    expect(resent).toBe(1);
    expect(afterAck).toBe(0);
    expect(client.privateMessages.filter((item) => item.userId === "P2")).toHaveLength(2);
  });

  test("routes SDK sync commands and retains failed private publish for resend", async () => {
    const client = new FakeRoomClient();
    const { controller } = await host(client, new FakeStore());
    client.failPrivate = true;

    await expect(controller.onCommand(envelope("P2", "sync.request", {
      lastEventSeq: 0,
    }))).rejects.toThrow("private publish failed");
    client.failPrivate = false;

    expect(await controller.resendPendingPrivate("P2")).toBe(1);
    expect(client.privateMessages[0]).toMatchObject({
      userId: "P2", type: "game.recovery",
    });
  });
});

describe("checkpoint and failure semantics", () => {
  test("restores matching JSON checkpoints and rejects malformed identity", async () => {
    const store = new FakeStore();
    const first = await host(new FakeRoomClient(), store);
    const roundId = first.controller.publicProjection.roundId;
    await first.controller.onCommand(envelope("P2", "game.command", ready(roundId, "persisted")));
    expect(() => JSON.stringify(store.value)).not.toThrow();

    const restored = await host(new FakeRoomClient(), store);
    expect(restored.controller.publicProjection.seats[1]?.ready).toBe(true);

    store.value = { ...(store.value as object), roomSessionId: "other" };
    const rejected = await host(new FakeRoomClient(), store);
    expect(rejected.controller.publicProjection.seats.every((seat) => !seat.ready)).toBe(true);
    expect(store.clears).toBe(1);
  });

  test("a checkpoint whose seats differ from the current members is discarded", async () => {
    const store = new FakeStore();
    const first = await host(new FakeRoomClient(), store);
    const roundId = first.controller.publicProjection.roundId;
    await first.controller.onCommand(envelope("P2", "game.command", ready(roundId, "persisted")));
    const replaced = await HostController.create({
      client: new FakeRoomClient(), store, roomId: "R", roomSessionId: "S", hostUserId: "P1",
      initialState: createRound(["P1", "P2", "P4"], new FixedRandom()),
    });
    expect(replaced.publicProjection.seats.map((seat) => seat.userId)).toEqual(["P1", "P2", "P4"]);
    expect(replaced.publicProjection.seats.every((seat) => !seat.ready)).toBe(true);
    expect(store.clears).toBe(1);
  });

  test("restores dedupe keys and pending private delivery", async () => {
    const store = new FakeStore();
    const first = await host(new FakeRoomClient(), store);
    const roundId = first.controller.publicProjection.roundId;
    for (const user of ["P1", "P2", "P3"]) {
      await first.controller.onCommand(envelope(user, "game.command", ready(roundId, `id-${user}`)));
    }
    const client = new FakeRoomClient();
    const restored = await host(client, store);

    await restored.controller.onCommand(envelope(
      "P3", "game.command", ready(roundId, "id-P3"), "new-mqtt-id",
    ));

    expect(client.events).toEqual([]);
    expect(await restored.controller.resendPendingPrivate()).toBe(3);
    expect(client.privateMessages.map((item) => item.userId).sort()).toEqual(["P1", "P2", "P3"]);
  });

  test("rejects malformed nested reducer state and recent event payloads", async () => {
    const baseline = new FakeStore();
    const first = await host(new FakeRoomClient(), baseline);
    await first.controller.onCommand(envelope(
      "P2",
      "game.command",
      ready(first.controller.publicProjection.roundId, "baseline"),
    ));
    const corruptions = [
      (value: any) => { value.state.playCounts = null; },
      (value: any) => { value.recentEvents[0].projection.hands = value.state.hands; },
      (value: any) => { value.unexpected = true; },
    ];

    for (const corrupt of corruptions) {
      const store = new FakeStore();
      store.value = structuredClone(baseline.value);
      corrupt(store.value);
      const restored = await host(new FakeRoomClient(), store);
      expect(restored.controller.publicProjection.seats.every((seat) => !seat.ready)).toBe(true);
      expect(store.clears).toBe(1);
    }
  });

  test("storage failure leaves state unpublished and retryable", async () => {
    const store = new FakeStore();
    const client = new FakeRoomClient();
    const { controller } = await host(client, store);
    const message = envelope(
      "P2", "game.command", ready(controller.publicProjection.roundId, "retry"),
    );
    store.failSave = true;

    await expect(controller.onCommand(message)).rejects.toThrow("save failed");
    expect(controller.publicProjection.seats[1]?.ready).toBe(false);
    expect(client.events).toEqual([]);
    store.failSave = false;
    await controller.onCommand(message);
    expect(controller.publicProjection.seats[1]?.ready).toBe(true);
  });

  test("publish failure keeps committed state and dedupe for sync recovery", async () => {
    const client = new FakeRoomClient();
    const { controller } = await host(client, new FakeStore());
    const message = envelope(
      "P2", "game.command", ready(controller.publicProjection.roundId, "committed"),
    );
    client.failEvents = true;

    await expect(controller.onCommand(message)).rejects.toThrow("publish failed");
    expect(controller.publicProjection.seats[1]?.ready).toBe(true);
    client.failEvents = false;
    const redelivery: TestEnvelope = {
      ...message,
      envelope: { ...message.envelope, messageId: "redelivery" },
    };
    await controller.onCommand(redelivery);
    await controller.onSyncRequest("P2", 0);

    expect(client.events).toEqual([]);
    expect(client.privateMessages.at(-1)?.payload.publicProjection.seats[1].ready).toBe(true);
  });

  test("bounds processed command keys in the JSON checkpoint", async () => {
    const store = new FakeStore();
    const { controller } = await host(new FakeRoomClient(), store);
    const roundId = controller.publicProjection.roundId;
    for (let index = 0; index < 270; index++) {
      await controller.onCommand(envelope("P1", "game.command", {
        commandId: `c-${index}`,
        roundId,
        command: { type: "bid", action: "call" },
      }));
    }

    expect((store.value as { processedCommands: unknown[] }).processedCommands.length)
      .toBeLessThanOrEqual(256);
    expect((store.value as { recentEvents: unknown[] }).recentEvents.length)
      .toBeLessThanOrEqual(128);
  });
});
