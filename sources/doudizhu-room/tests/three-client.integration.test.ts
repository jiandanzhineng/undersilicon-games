import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ThreePlayerRoom } from "./helpers/three_client_harness.ts";
import { settle } from "./helpers/fake_room.ts";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

setDefaultTimeout(30_000);

describe("Dou Dizhu three runtimes over the native room interface", () => {
  let room: ThreePlayerRoom | undefined;

  afterEach(async () => {
    await room?.close();
    room = undefined;
  });

  test("creates with capacity only and isolates private hands", async () => {
    room = await ThreePlayerRoom.create();
    expect(room.node("HOST").client.createInputs).toEqual([{ capacity: 3 }]);
    await room.readyAll();
    expect(room.node("HOST").client.activateCalls).toBe(1);
    const hands = room.players.map((userId) => room!.controller(userId).privateProjection);
    expect(hands.map((hand) => hand?.userId)).toEqual([...room.players]);
    expect(hands.every((hand) => hand?.hand.length === 17)).toBe(true);
    expect(new Set(hands.map((hand) => JSON.stringify(hand?.hand))).size).toBe(3);
    for (const sent of room.node("HOST").client.published) {
      if (sent.kind !== "private") continue;
      expect(JSON.stringify(sent.payload)).toContain(`"userId":"${sent.to}"`);
    }
  });

  test("landlord win shocks each farmer once with local parameters", async () => {
    room = await ThreePlayerRoom.create({ params: { shockIntensity: 9, shockDuration: 0.5 } });
    await room.readyAll();
    const landlord = await room.selectLandlord(false);
    await room.playLandlordWin();
    expect(room.projection.result?.winnerSide).toBe("landlord");
    const farmers = room.players.filter((userId) => userId !== landlord);
    for (const farmer of farmers) {
      expect(room.node(farmer).device.starts).toEqual([
        { action: "start", params: { voltage: 9 } },
      ]);
      expect(room.node(farmer).runtime.activeSession?.punishment.status).toBe("executing");
    }
    expect(room.node(landlord).device.starts).toHaveLength(0);
    expect(room.node(landlord).runtime.activeSession?.punishment.status).toBe("not_loser");
    await delay(600);
    for (const farmer of farmers) {
      expect(room.node(farmer).device.stops.length).toBeGreaterThan(0);
      expect(room.node(farmer).runtime.activeSession?.punishment.status).toBe("completed");
    }
  });

  test("farmer win shocks only the landlord", async () => {
    room = await ThreePlayerRoom.create({ seed: 2 });
    await room.readyAll();
    const landlord = await room.selectLandlord(true);
    await room.playFarmerWin();
    expect(room.projection.result?.winnerSide).toBe("farmers");
    expect(room.node(landlord).device.starts).toHaveLength(1);
    expect(room.players.filter((userId) => userId !== landlord)
      .every((userId) => room!.node(userId).device.starts.length === 0)).toBe(true);
  });

  test("a player that disconnects mid-round is zeroed and does not catch up", async () => {
    room = await ThreePlayerRoom.create();
    await room.readyAll();
    const landlord = await room.selectLandlord(false);
    const farmer = room.players.find((userId) => userId !== landlord)!;
    const node = room.node(farmer);
    await room.playOutWith(landlord, 1);
    node.client.setConnection("reconnecting");
    await settle();
    expect(node.runtime.activeSession?.punishment.outputActive).toBe(false);
    await room.playLandlordWin();
    expect(room.projection.phase).toBe("settled");
    node.client.setConnection("connected");
    await settle();
    expect(node.device.starts).toHaveLength(0);
    const other = room.players.find((userId) => userId !== landlord && userId !== farmer)!;
    expect(room.node(other).device.starts).toHaveLength(1);
  });

  test("host leaving closes the room for everyone", async () => {
    room = await ThreePlayerRoom.create();
    await room.node("HOST").runtime.leaveRoom();
    await settle();
    expect(room.node("HOST").client.leaveCalls).toBe(1);
    for (const userId of room.players) {
      expect(room.node(userId).runtime.currentView.screen).toBe("lobby");
    }
  });
});
