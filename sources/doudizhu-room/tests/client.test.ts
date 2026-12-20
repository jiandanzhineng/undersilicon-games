import { describe, expect, test } from "bun:test";
import { PlayerController } from "../src/client.ts";
import type { PlayerRoomClient } from "../src/client.ts";
import type { HostRoomClient } from "../src/host.ts";
import type { UnderSiliconRoomApi } from "../src/runtime.ts";
import {
  projectPrivate,
  projectPublic,
  type ReceivedEnvelopeLike,
} from "../src/protocol.ts";
import { applyCommand, createRound } from "../src/reducer.ts";

test("exports PlayerController", () => {
  expect(PlayerController).toBeFunction();
});

function acceptsProductionRoomClient(client: UnderSiliconRoomApi): void {
  const playerClient: PlayerRoomClient = client;
  const hostClient: HostRoomClient = client;
  void playerClient;
  void hostClient;
}

void acceptsProductionRoomClient;

type TestEnvelope = ReceivedEnvelopeLike & {
  envelope: ReceivedEnvelopeLike["envelope"] & { messageId: string };
};

class FixedRandom {
  getRandomValues(array: Uint32Array): Uint32Array {
    array[0] = 3;
    return array;
  }
}

class FakeRoomClient {
  eventListener?: (message: ReceivedEnvelopeLike) => void;
  privateListener?: (message: ReceivedEnvelopeLike) => void;
  commands: Array<{ type: string; payload: any }> = [];
  syncFailures = 0;
  onEvent(listener: (message: ReceivedEnvelopeLike) => void) {
    this.eventListener = listener;
    return () => { this.eventListener = undefined; };
  }
  onPrivate(listener: (message: ReceivedEnvelopeLike) => void) {
    this.privateListener = listener;
    return () => { this.privateListener = undefined; };
  }
  async publishCommand(type: string, payload: unknown) {
    if (type === "sync.request" && this.syncFailures > 0) {
      this.syncFailures--;
      throw new Error("sync failed");
    }
    this.commands.push({ type, payload });
    return `command-${this.commands.length}`;
  }
}

const initialState = () => createRound(["P1", "P2", "P3"], new FixedRandom());

function received(
  type: string,
  payload: unknown,
  messageId: string = crypto.randomUUID(),
): TestEnvelope {
  return {
    envelope: {
      messageId,
      type,
      payload,
    },
  };
}

function player(userId = "P2") {
  const state = initialState();
  const client = new FakeRoomClient();
  const controller = new PlayerController({
    client,
    userId,
    initialPublicProjection: projectPublic(state, false),
  });
  return { controller, client, state };
}

function publicMessage(eventSeq: number, state = initialState(), actor = "P2") {
  const transition = applyCommand(state, actor, { type: "ready" });
  return received("game.event", {
    eventSeq,
    events: transition.publicEvents,
    projection: projectPublic(transition.state, false),
  });
}

describe("player command publishing", () => {
  test("publishes every action with unique bounded IDs and current round", async () => {
    const { controller, client, state } = player();

    await controller.sendReady();
    await controller.sendBid("call");
    await controller.sendPlay([state.hands.P2![0]!]);
    await controller.sendPass();
    await controller.requestSync();

    expect(client.commands.map((item) => item.type)).toEqual([
      "game.command", "game.command", "game.command", "game.command", "sync.request",
    ]);
    const payloads = client.commands.slice(0, 4).map((item) => item.payload);
    expect(new Set(payloads.map((item) => item.commandId)).size).toBe(4);
    expect(payloads.every((item) => item.commandId.length <= 128)).toBe(true);
    expect(payloads.every((item) => item.roundId === state.roundId)).toBe(true);
  });

  test("host user UI commands use the same publish path", async () => {
    const { controller, client } = player("P1");
    await controller.sendReady();
    expect(client.commands).toHaveLength(1);
    expect(client.commands[0]?.type).toBe("game.command");
  });
});

describe("public event ordering", () => {
  test("reports each in-order public event once for local verification", async () => {
    const state = initialState();
    const client = new FakeRoomClient();
    const seen: number[] = [];
    const controller = new PlayerController({
      client,
      userId: "P2",
      initialPublicProjection: projectPublic(state, false),
      onPublicEvents: (payload) => { seen.push(payload.eventSeq); },
    });
    const first = publicMessage(1, state);
    const duplicate: TestEnvelope = {
      ...first,
      envelope: { ...first.envelope, messageId: "duplicate-delivery" },
    };
    await controller.onEvent(first);
    await controller.onEvent(duplicate);
    await controller.onEvent(publicMessage(3, state));
    expect(seen).toEqual([1]);
  });

  test("reports recovery snapshots so the round record is marked incomplete", async () => {
    const state = initialState();
    const recoveries: number[] = [];
    const controller = new PlayerController({
      client: new FakeRoomClient(),
      userId: "P2",
      initialPublicProjection: projectPublic(state, false),
      onRecovery: (eventSeq) => { recoveries.push(eventSeq); },
    });
    await controller.onPrivate(received("game.recovery", {
      privateMessageId: "recovery-mark",
      eventSeq: 4,
      publicProjection: projectPublic(state, false),
      privateProjection: projectPrivate(state, "P2"),
    }));
    expect(recoveries).toEqual([4]);
  });

  test("notifies the UI after authoritative recovery changes projections", async () => {
    const state = initialState();
    const client = new FakeRoomClient();
    let changes = 0;
    const controller = new PlayerController({
      client,
      userId: "P2",
      initialPublicProjection: projectPublic(state, false),
      onStateChange: () => { changes++; },
    });

    await controller.onPrivate(received("game.recovery", {
      privateMessageId: "recovery-change",
      eventSeq: 0,
      publicProjection: projectPublic(state, false),
      privateProjection: projectPrivate(state, "P2"),
    }));

    expect(changes).toBe(1);
  });

  test("applies only the next event and ignores duplicate or stale delivery", async () => {
    const { controller } = player();
    const first = publicMessage(1);
    const duplicate: TestEnvelope = {
      ...first,
      envelope: { ...first.envelope, messageId: "duplicate" },
    };

    await controller.onEvent(first);
    await controller.onEvent(duplicate);
    await controller.onEvent(publicMessage(0));

    expect(controller.lastEventSeq).toBe(1);
    expect(controller.publicProjection.seats[1].ready).toBe(true);
  });

  test("does not guess through a gap and requests one sync until recovery", async () => {
    const { controller, client } = player();

    await controller.onEvent(publicMessage(3));
    await controller.onEvent(publicMessage(4));

    expect(controller.lastEventSeq).toBe(0);
    expect(controller.publicProjection.seats[1].ready).toBe(false);
    expect(client.commands.filter((item) => item.type === "sync.request")).toHaveLength(1);
  });

  test("recovery snapshot clears a gap and allows the next event", async () => {
    const { controller, client, state } = player();
    await controller.onEvent(publicMessage(3));
    const recovered = applyCommand(state, "P2", { type: "ready" }).state;

    await controller.onPrivate(received("game.recovery", {
      privateMessageId: "recovery-1",
      eventSeq: 3,
      publicProjection: projectPublic(recovered, false),
      privateProjection: projectPrivate(recovered, "P2"),
    }));
    await controller.onEvent(publicMessage(4, recovered, "P1"));

    expect(controller.lastEventSeq).toBe(4);
    expect(controller.publicProjection.seats[1].ready).toBe(true);
    expect(client.commands.at(-1)).toMatchObject({
      type: "game.private.ack", payload: { privateMessageId: "recovery-1" },
    });
  });

  test("recovery must cover the highest event observed while syncing", async () => {
    const { controller, client, state } = player();
    await controller.onEvent(publicMessage(3));
    await controller.onEvent(publicMessage(5));

    await controller.onPrivate(received("game.recovery", {
      privateMessageId: "partial-recovery",
      eventSeq: 3,
      publicProjection: projectPublic(state, false),
      privateProjection: projectPrivate(state, "P2"),
    }));

    expect(controller.lastEventSeq).toBe(0);
    expect(client.commands.filter((item) => item.type === "sync.request")).toHaveLength(2);
    await controller.onPrivate(received("game.recovery", {
      privateMessageId: "complete-recovery",
      eventSeq: 5,
      publicProjection: projectPublic(state, false),
      privateProjection: projectPrivate(state, "P2"),
    }));
    expect(controller.lastEventSeq).toBe(5);
  });
});

describe("private idempotency and host lifecycle", () => {
  test("applies a private message once but acknowledges every duplicate", async () => {
    const { controller, client, state } = player();
    const hand = state.hands.P2!.slice(1);
    const message = received("game.private", {
      privateMessageId: "private-1",
      eventSeq: 0,
      event: { type: "hand.updated", player: "P2", cards: hand },
      projection: { ...projectPrivate(state, "P2"), hand },
    });
    const duplicate: TestEnvelope = {
      ...message,
      envelope: { ...message.envelope, messageId: "duplicate-private" },
    };

    await controller.onPrivate(message);
    await controller.onPrivate(duplicate);

    expect(controller.privateProjection?.hand).toEqual(hand);
    expect(client.commands.filter((item) =>
      item.type === "game.private.ack"
      && item.payload.privateMessageId === "private-1"
    )).toHaveLength(2);
  });

  test("gates private updates by applied public sequence and syncs on gaps", async () => {
    const { controller, client, state } = player();
    await controller.onEvent(publicMessage(1, state));
    const hand = state.hands.P2!.slice(1);
    const update = (id: string, eventSeq: number, cards: readonly string[]) =>
      received("game.private", {
        privateMessageId: id,
        eventSeq,
        event: { type: "hand.updated", player: "P2", cards },
        projection: { ...projectPrivate(state, "P2"), hand: cards },
      });

    await controller.onPrivate(update("current", 1, hand));
    await controller.onPrivate(update("stale", 0, state.hands.P2!));
    await controller.onPrivate(update("gap-1", 3, hand.slice(1)));
    await controller.onPrivate(update("gap-2", 4, hand.slice(2)));

    expect(controller.privateProjection?.hand).toEqual(hand);
    expect(client.commands.filter((item) => item.type === "sync.request")).toHaveLength(1);
    expect(client.commands.filter((item) => item.type === "game.private.ack")).toHaveLength(4);
  });

  test("keeps a gapped private update retryable until sync publish succeeds", async () => {
    const { controller, client, state } = player();
    await controller.onEvent(publicMessage(1, state));
    const hand = state.hands.P2!.slice(1);
    const message = received("game.private", {
      privateMessageId: "retry-gap",
      eventSeq: 3,
      event: { type: "hand.updated", player: "P2", cards: hand },
      projection: { ...projectPrivate(state, "P2"), hand },
    });
    client.commands.length = 0;
    client.syncFailures = 1;

    await expect(controller.onPrivate(message)).rejects.toThrow("sync failed");
    expect(client.commands).toEqual([]);
    expect(controller.privateProjection).toBeNull();
    await controller.onPrivate(message);

    expect(client.commands.map((item) => item.type)).toEqual([
      "sync.request", "game.private.ack",
    ]);
    expect(controller.privateProjection).toBeNull();
  });

  test("pauses actions while host is unavailable and syncs on return", async () => {
    const { controller, client, state } = player();

    await controller.setHostAvailable(false);
    await expect(controller.sendReady()).rejects.toThrow("host unavailable");
    expect(controller.publicProjection.paused).toBe(true);
    await controller.onEvent(publicMessage(1, state));
    await controller.onPrivate(received("game.recovery", {
      privateMessageId: "late-recovery",
      eventSeq: 1,
      publicProjection: projectPublic(state, false),
      privateProjection: projectPrivate(state, "P2"),
    }));
    expect(controller.publicProjection.paused).toBe(true);
    expect(controller.lastEventSeq).toBe(0);
    expect(controller.privateProjection).toBeNull();

    await controller.setHostAvailable(true);

    expect(controller.publicProjection.paused).toBe(true);
    expect(client.commands.at(-1)).toMatchObject({ type: "sync.request" });

    await controller.onPrivate(received("game.recovery", {
      privateMessageId: "resume-1",
      eventSeq: 1,
      publicProjection: projectPublic(state, false),
      privateProjection: projectPrivate(state, "P2"),
    }));
    await controller.sendReady();
    expect(controller.publicProjection.paused).toBe(false);
    expect(client.commands.at(-1)?.type).toBe("game.command");
  });

  test("ignores malformed public and private payloads", async () => {
    const { controller, client } = player();
    await controller.onEvent(received("game.event", { eventSeq: 1, projection: { hands: {} } }));
    await controller.onPrivate(received("game.private", {
      privateMessageId: "x", projection: { userId: "P2", hand: [3] },
    }));

    expect(controller.lastEventSeq).toBe(0);
    expect(client.commands).toEqual([]);
  });

  test("rejects requester-missing recovery and inconsistent private hand", async () => {
    const { controller, client, state } = player();
    const publicProjection = structuredClone(projectPublic(state, false));
    (publicProjection.seats as unknown as Array<{ userId: string }>)[1]!.userId = "P4";
    await controller.onPrivate(received("game.recovery", {
      privateMessageId: "bad-recovery",
      eventSeq: 2,
      publicProjection,
      privateProjection: projectPrivate(state, "P2"),
    }));
    await controller.onPrivate(received("game.private", {
      privateMessageId: "bad-private",
      eventSeq: 0,
      event: { type: "hand.updated", player: "P2", cards: state.hands.P2!.slice(1) },
      projection: projectPrivate(state, "P2"),
    }));

    expect(controller.lastEventSeq).toBe(0);
    expect(controller.privateProjection).toBeNull();
    expect(client.commands).toEqual([]);
  });
});

describe("expected seats", () => {
  test("events and recovery from a different seat arrangement are ignored", async () => {
    const roster = ["P1", "P2", "P4"];
    const state = createRound(roster, new FixedRandom());
    const client = new FakeRoomClient();
    const controller = new PlayerController({
      client, userId: "P2", expectedPlayers: roster,
      initialPublicProjection: projectPublic(state, false),
    });
    const stale = initialState();
    await controller.onEvent(publicMessage(7, stale));
    await controller.onPrivate(received("game.recovery", {
      privateMessageId: "stale-recovery",
      eventSeq: 7,
      publicProjection: projectPublic(stale, false),
      privateProjection: projectPrivate(stale, "P2"),
    }));
    expect(controller.lastEventSeq).toBe(0);
    expect(controller.privateProjection).toBeNull();
    expect(client.commands).toEqual([]);
    await controller.onPrivate(received("game.recovery", {
      privateMessageId: "fresh-recovery",
      eventSeq: 0,
      publicProjection: projectPublic(state, false),
      privateProjection: projectPrivate(state, "P2"),
    }));
    expect(controller.privateProjection?.hand).toEqual(state.hands.P2);
  });
});
