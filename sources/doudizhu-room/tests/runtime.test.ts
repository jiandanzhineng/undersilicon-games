import { afterEach, describe, expect, test } from "bun:test";
import {
  ROOM_CREATE_INPUT,
  DoudizhuRuntime,
  createHostRound,
  createPlaceholderProjection,
  orderedJoinedPlayerIds,
  type DoudizhuRuntimeOptions,
} from "../src/runtime.ts";
import {
  FakeDeviceApi,
  FakeRoomHub,
  MemoryCheckpointStore,
  roomError,
  settle,
} from "./helpers/fake_room.ts";
import { ThreePlayerRoom } from "./helpers/three_client_harness.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  document.body.innerHTML = "";
});

function runtimeFor(
  hub: FakeRoomHub,
  userId: string,
  device = new FakeDeviceApi(),
  options: Partial<DoudizhuRuntimeOptions> = {},
) {
  const root = document.createElement("main");
  document.body.append(root);
  const client = hub.client(userId);
  const runtime = new DoudizhuRuntime({
    root, room: client, deviceApi: device,
    checkpointStoreFactory: () => new MemoryCheckpointStore(),
    ...options,
  });
  runtime.start();
  cleanups.push(() => runtime.destroy());
  return { runtime, client, device, root };
}

function fullRoom(hub: FakeRoomHub): void {
  hub.addMember("P2", "player");
  hub.addMember("P3", "player");
  hub.broadcastRoom();
}

test("room creation sends capacity only; the client fills game metadata", async () => {
  expect(ROOM_CREATE_INPUT).toEqual({ capacity: 3 });
  const hub = new FakeRoomHub();
  const { runtime, client } = runtimeFor(hub, "P1");
  await runtime.createRoom();
  expect(client.createInputs).toEqual([{ capacity: 3 }]);
  expect(runtime.currentView.screen).toBe("waiting");
});

test("players are ordered stably and placeholders hold no cards", () => {
  const hub = new FakeRoomHub();
  hub.addMember("P1", "host");
  hub.addMember("P3", "player");
  hub.addMember("P2", "player");
  const info = hub.info("P1");
  expect(orderedJoinedPlayerIds(info)).toEqual(["P1", "P3", "P2"]);
  const placeholder = createPlaceholderProjection(info);
  expect(placeholder.seats.every((seat) => seat.remaining === 0)).toBe(true);
  expect(placeholder.bottomCards).toEqual([]);
  const random = { getRandomValues: (array: Uint32Array) => { array[0] = 1; return array; } };
  expect(createHostRound(info, "P2", random)).toBeNull();
  expect(createHostRound(info, "P1", random)?.players).toEqual(["P1", "P3", "P2"]);
});

test("the session starts only when room change shows three joined members", async () => {
  const hub = new FakeRoomHub();
  const { runtime } = runtimeFor(hub, "P1");
  await runtime.createRoom();
  expect(runtime.activeSession).toBeUndefined();
  fullRoom(hub);
  await settle();
  expect(runtime.currentView.screen).toBe("room");
  expect(runtime.activeSession?.host).toBeDefined();
});

test("a page reload adopts the room the client is still in", async () => {
  const hub = new FakeRoomHub();
  const first = runtimeFor(hub, "P1");
  await first.runtime.createRoom();
  fullRoom(hub);
  await settle();
  await first.runtime.destroy();
  first.root.remove();
  expect(first.client.leaveCalls).toBe(0);
  const root = document.createElement("main");
  document.body.append(root);
  const reloaded = new DoudizhuRuntime({
    root, room: first.client, checkpointStoreFactory: () => new MemoryCheckpointStore(),
  });
  reloaded.start();
  cleanups.push(() => reloaded.destroy());
  await settle();
  expect(reloaded.currentView.screen).toBe("room");
});

test("room errors carry their code and are shown to the user", async () => {
  const hub = new FakeRoomHub();
  const { runtime, client } = runtimeFor(hub, "P1");
  client.join = async () => { throw roomError("ROOM_NOT_FOUND", "房间不存在"); };
  await runtime.joinRoom("000000");
  expect(runtime.currentView).toMatchObject({ screen: "lobby", message: "房间不存在" });
});

test("being kicked returns to the lobby", async () => {
  const hub = new FakeRoomHub();
  const host = runtimeFor(hub, "P1");
  const player = runtimeFor(hub, "P2");
  await host.runtime.createRoom();
  await player.runtime.joinRoom(hub.joinCode);
  await host.client.kick("P2");
  await settle();
  expect(player.runtime.currentView).toMatchObject({ screen: "lobby", message: "房间已结束" });
});

test("a failed leave keeps the room so the user can retry", async () => {
  const hub = new FakeRoomHub();
  const { runtime, client } = runtimeFor(hub, "P1");
  await runtime.createRoom();
  client.leave = async () => { throw roomError("ROOM_UNAVAILABLE", "房间服务连不上"); };
  await runtime.leaveRoom();
  expect(runtime.currentView).toMatchObject({ screen: "waiting", message: "房间服务连不上" });
});

test("disconnect, backgrounding, and page close zero an active output", async () => {
  const room = await ThreePlayerRoom.create({ params: { shockDuration: 5 } });
  cleanups.push(() => room.close());
  await room.readyAll();
  const landlord = await room.selectLandlord(false);
  await room.playLandlordWin();
  const farmers = room.players.filter((userId) => userId !== landlord);
  const [first, second] = farmers.map((userId) => room.node(userId));
  expect(first!.runtime.activeSession?.punishment.outputActive).toBe(true);
  first!.client.setConnection("reconnecting");
  expect(first!.device.stops).toHaveLength(1);
  expect(first!.runtime.activeSession?.punishment.status).toBe("stopped");
  second!.runtime.setPageVisible(false);
  expect(second!.device.stops).toHaveLength(1);
  const host = room.node(landlord);
  expect(host.device.starts).toHaveLength(0);
  await second!.runtime.destroy();
  expect(second!.client.leaveCalls).toBe(0);
});

test("page close zeroes output synchronously before teardown", async () => {
  const room = await ThreePlayerRoom.create({ params: { shockDuration: 5 } });
  cleanups.push(() => room.close());
  await room.readyAll();
  const landlord = await room.selectLandlord(false);
  await room.playLandlordWin();
  const farmer = room.node(room.players.find((userId) => userId !== landlord)!);
  const closing = farmer.runtime.destroy();
  expect(farmer.device.stops).toHaveLength(1);
  await closing;
});

test("leaving zeroes output before the leave request", async () => {
  const room = await ThreePlayerRoom.create({ params: { shockDuration: 5 } });
  cleanups.push(() => room.close());
  await room.readyAll();
  const landlord = await room.selectLandlord(false);
  await room.playLandlordWin();
  const farmer = room.node(room.players.find((userId) => userId !== landlord)!);
  let stopsAtLeave = -1;
  const leave = farmer.client.leave.bind(farmer.client);
  farmer.client.leave = async () => { stopsAtLeave = farmer.device.stops.length; await leave(); };
  await farmer.runtime.leaveRoom();
  expect(stopsAtLeave).toBe(1);
  expect(farmer.runtime.currentView.screen).toBe("lobby");
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(5);
  }
  return condition();
}

function syncRequests(client: { published: Array<{ type: string }> }): number {
  return client.published.filter((item) => item.type === "sync.request").length;
}

/** 房主 3 秒轮询还没看到第三名玩家时，第三名玩家已经开始会话并发出 sync.request。 */
async function hostLagsBehindThirdJoin(retry: Partial<DoudizhuRuntimeOptions>) {
  const hub = new FakeRoomHub();
  const host = runtimeFor(hub, "P1", undefined, retry);
  await host.runtime.createRoom();
  const second = runtimeFor(hub, "P2", undefined, retry);
  await second.runtime.joinRoom(hub.joinCode);
  const pushHost = host.client.pushRoom.bind(host.client);
  host.client.pushRoom = () => undefined;
  const third = runtimeFor(hub, "P3", undefined, retry);
  await third.runtime.joinRoom(hub.joinCode);
  await settle();
  const seeHost = () => { host.client.pushRoom = pushHost; host.client.pushRoom(); };
  return { hub, host, second, third, seeHost };
}

describe("initial snapshot retry", () => {
  test("a player re-requests sync until the host has seen it and answers", async () => {
    const { host, third, seeHost } = await hostLagsBehindThirdJoin({ syncRetryIntervalMs: 20 });
    expect(host.runtime.activeSession).toBeUndefined();
    expect(third.runtime.activeSession?.player.privateProjection).toBeNull();
    seeHost();
    const recovered = await waitFor(() => third.runtime.activeSession?.player.privateProjection != null);
    expect(recovered).toBe(true);
    const sent = syncRequests(third.client);
    expect(sent).toBeGreaterThan(1);
    await sleep(100);
    expect(syncRequests(third.client)).toBe(sent);
    await third.runtime.activeSession!.player.sendReady();
    expect(await waitFor(() => host.runtime.activeSession?.host?.publicProjection.seats
      .find((seat) => seat.userId === "P3")?.ready === true)).toBe(true);
  });

  test("retries are bounded", async () => {
    const { third } = await hostLagsBehindThirdJoin({ syncRetryIntervalMs: 10, syncRetryLimit: 3 });
    await sleep(150);
    expect(syncRequests(third.client)).toBe(4);
  });

  test("disconnecting or leaving cancels the retries", async () => {
    const { third } = await hostLagsBehindThirdJoin({ syncRetryIntervalMs: 10 });
    third.client.setConnection("reconnecting");
    const sent = syncRequests(third.client);
    await sleep(80);
    expect(syncRequests(third.client)).toBe(sent);
    third.client.setConnection("connected");
    await sleep(40);
    expect(syncRequests(third.client)).toBeGreaterThan(sent);
    await third.runtime.leaveRoom();
    const afterLeave = third.client.published.length;
    await sleep(80);
    expect(third.client.published.length).toBe(afterLeave);
  });
});

function seatIds(runtime: DoudizhuRuntime): string[] | undefined {
  return runtime.activeSession?.host?.publicProjection.seats.map((seat) => seat.userId);
}

describe("room membership changes", () => {
  test("a replacement in the waiting phase gets a seat and its commands count", async () => {
    const hub = new FakeRoomHub();
    const host = runtimeFor(hub, "P1");
    await host.runtime.createRoom();
    const second = runtimeFor(hub, "P2");
    await second.runtime.joinRoom(hub.joinCode);
    const third = runtimeFor(hub, "P3");
    await third.runtime.joinRoom(hub.joinCode);
    await settle();
    expect(seatIds(host.runtime)).toEqual(["P1", "P2", "P3"]);
    await third.runtime.leaveRoom();
    await settle();
    expect(host.runtime.activeSession).toBeUndefined();
    expect(host.runtime.currentView.screen).toBe("waiting");
    const fourth = runtimeFor(hub, "P4");
    await fourth.runtime.joinRoom(hub.joinCode);
    await settle();
    expect(seatIds(host.runtime)).toEqual(["P1", "P2", "P4"]);
    expect(await waitFor(() => fourth.runtime.activeSession?.player.privateProjection != null))
      .toBe(true);
    await fourth.runtime.activeSession!.player.sendReady();
    expect(await waitFor(() => host.runtime.activeSession?.host?.publicProjection.seats
      .find((seat) => seat.userId === "P4")?.ready === true)).toBe(true);
  });

  test("a member leaving mid-round aborts it without settling or punishing", async () => {
    const room = await ThreePlayerRoom.create();
    cleanups.push(() => room.close());
    await room.readyAll();
    await room.selectLandlord(false);
    const hostRuntime = room.node("HOST").runtime;
    expect(hostRuntime.activeSession?.host?.publicProjection.phase).toBe("playing");
    await room.node("B").runtime.leaveRoom();
    await settle();
    expect(hostRuntime.activeSession).toBeUndefined();
    expect(hostRuntime.currentView).toMatchObject({ screen: "waiting", message: expect.stringContaining("中止") });
    expect(room.node("A").runtime.activeSession).toBeUndefined();
    expect(room.store.value).toBeNull();
    const root = document.createElement("main");
    document.body.append(root);
    const device = new FakeDeviceApi();
    const newcomer = new DoudizhuRuntime({
      root, room: room.hub.client("C"), deviceApi: device,
      checkpointStoreFactory: () => room.store,
    });
    newcomer.start();
    cleanups.push(() => newcomer.destroy());
    await newcomer.joinRoom(room.hub.joinCode);
    await settle();
    expect(seatIds(hostRuntime)).toEqual(["HOST", "A", "C"]);
    expect(hostRuntime.activeSession?.host?.publicProjection.phase).toBe("waiting");
    for (const node of room.nodes.values()) expect(node.device.starts).toHaveLength(0);
    expect(device.starts).toHaveLength(0);
  });
});

describe("punishment history across rooms", () => {
  test("leaving and re-entering keeps round dedupe and the minimum interval", async () => {
    const hub = new FakeRoomHub();
    const host = runtimeFor(hub, "P1");
    await host.runtime.createRoom();
    const player = runtimeFor(hub, "P2");
    await player.runtime.joinRoom(hub.joinCode);
    const third = runtimeFor(hub, "P3");
    await third.runtime.joinRoom(hub.joinCode);
    await settle();
    const lost = (roundId: string) => ({
      ok: true as const, roundId, winner: "P1", winnerSide: "landlord" as const, losers: ["P2"],
    });
    player.runtime.activeSession!.punishment.handleVerdict(lost("round-1"));
    expect(player.device.starts).toHaveLength(1);
    await player.runtime.leaveRoom();
    await player.runtime.joinRoom(hub.joinCode);
    await settle();
    const session = player.runtime.activeSession!;
    expect(session).toBeDefined();
    session.punishment.handleVerdict(lost("round-1"));
    expect(player.device.starts).toHaveLength(1);
    session.punishment.handleVerdict(lost("round-2"));
    expect(player.device.starts).toHaveLength(1);
    expect(session.punishment.status).toBe("cooldown");
  });
});
