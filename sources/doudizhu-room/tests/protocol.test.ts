import { describe, expect, test } from "bun:test";
import * as protocol from "../src/protocol.ts";
import { createDeck } from "../src/cards.ts";
import { createRound } from "../src/reducer.ts";
import type { RoundState } from "../src/state.ts";
import type { PrivateProjection, PublicProjection } from "../src/protocol.ts";

type ProtocolApi = {
  parseCommandPayload(value: unknown): unknown;
  serializeCommandPayload(value: unknown): unknown;
  projectPublic(state: RoundState, paused: boolean): PublicProjection;
  projectPrivate(state: RoundState, userId: string): PrivateProjection;
  serializePublicEventPayload(value: unknown): unknown;
  serializePrivateUpdatePayload(value: unknown): unknown;
  serializeRecoveryPayload(value: unknown): unknown;
};

const api = protocol as unknown as Partial<ProtocolApi>;

class FixedRandom {
  getRandomValues(array: Uint32Array): Uint32Array {
    array[0] = 3;
    return array;
  }
}

const state = createRound(["P1", "P2", "P3"], new FixedRandom());

describe("room command protocol", () => {
  test("exports the runtime protocol boundary", () => {
    expect(api.parseCommandPayload).toBeFunction();
    expect(api.serializeCommandPayload).toBeFunction();
    expect(api.projectPublic).toBeFunction();
    expect(api.projectPrivate).toBeFunction();
    expect(api.serializePublicEventPayload).toBeFunction();
    expect(api.serializePrivateUpdatePayload).toBeFunction();
    expect(api.serializeRecoveryPayload).toBeFunction();
  });

  test("canonicalizes bounded commands without trusting or retaining extra fields", () => {
    const payload = {
      commandId: "command-1",
      roundId: state.roundId,
      command: { type: "play", cards: [state.hands.P1![0]!] },
      sender: "forged",
      claimedActor: "forged",
      rawHardware: { power: 255 },
    };

    expect(api.parseCommandPayload!(payload)).toEqual({
      commandId: "command-1",
      roundId: state.roundId,
      command: { type: "play", cards: [state.hands.P1![0]!] },
    });
    const serialized = api.serializeCommandPayload!(payload) as any;
    expect(serialized).toEqual(api.parseCommandPayload!(payload));
    expect(serialized).not.toHaveProperty("sender");
    expect(serialized).not.toHaveProperty("claimedActor");
    expect(serialized).not.toHaveProperty("rawHardware");
    payload.command.cards[0] = "RJ";
    expect(serialized.command.cards).not.toEqual(payload.command.cards);
  });

  test("fail-closes malformed outer and reducer command shapes", () => {
    const invalid = [
      null,
      { commandId: "", roundId: state.roundId, command: { type: "ready" } },
      { commandId: "x".repeat(129), roundId: state.roundId, command: { type: "ready" } },
      { commandId: "c1", roundId: "", command: { type: "ready" } },
      { commandId: "c1", roundId: state.roundId, command: { type: "ready", extra: true } },
      { commandId: "c1", roundId: state.roundId, command: { type: "play", cards: [3] } },
      { commandId: "c1", roundId: state.roundId, command: { type: "play", cards: [] } },
      { commandId: "c1", roundId: state.roundId, command: { type: "play", cards: ["3S", "3S"] } },
      { commandId: "c1", roundId: state.roundId, command: { type: "play", cards: ["bad"] } },
      { commandId: "c1", roundId: state.roundId,
        command: { type: "play", cards: createDeck().slice(0, 21) } },
    ];

    for (const value of invalid) expect(api.parseCommandPayload!(value)).toBeNull();
  });
});

describe("player projections", () => {
  test("public projection exposes counts and never authoritative hands", () => {
    const projection = api.projectPublic!(state, false);
    const encoded = JSON.stringify(projection);

    expect(projection.seats.map((seat) => seat.remaining)).toEqual([17, 17, 17]);
    expect(encoded).not.toMatch(/hands?|deck|private/i);
    expect(projection.bottomCards).toEqual([]);
  });

  test("public projection includes complete public round progress", () => {
    const projection = api.projectPublic!(state, false);

    expect(projection).toMatchObject({
      roundNumber: 1,
      bidding: { stage: "call", candidate: null, acted: [] },
      consecutivePasses: 0,
      bottomCards: [],
    });
  });

  test("private projection contains only the requester hand", () => {
    const projection = api.projectPrivate!(state, "P2");
    const encoded = JSON.stringify(projection);

    expect(projection).toEqual({
      userId: "P2",
      roundId: state.roundId,
      hand: state.hands.P2,
    });
    expect(encoded).not.toContain(state.hands.P1![0]!);
    expect(encoded).not.toContain(state.hands.P3![0]!);
  });

  test("projection results are deeply isolated from reducer state", () => {
    const publicView = api.projectPublic!(state, false);
    const privateView = api.projectPrivate!(state, "P1");
    (publicView.seats as unknown as Array<{ userId: string }>)[0]!.userId = "changed";
    (privateView.hand as string[])[0] = "RJ";

    expect(state.players[0]).toBe("P1");
    expect(state.hands.P1![0]).not.toBe("RJ");
  });
});

describe("outbound serialization", () => {
  test("round-trips validated public, private, and recovery payloads", () => {
    const publicPayload = {
      eventSeq: 1,
      events: [{ type: "player.ready", player: "P1" }],
      projection: api.projectPublic!(state, false),
    };
    const privatePayload = {
      privateMessageId: "private-1",
      eventSeq: 1,
      event: { type: "hand.dealt", player: "P1", cards: state.hands.P1 },
      projection: api.projectPrivate!(state, "P1"),
    };
    const recoveryPayload = {
      privateMessageId: "recovery-1",
      eventSeq: 1,
      publicProjection: publicPayload.projection,
      privateProjection: privatePayload.projection,
    };

    expect(api.serializePublicEventPayload!(publicPayload)).toEqual(publicPayload);
    expect(api.serializePrivateUpdatePayload!(privatePayload)).toEqual(privatePayload);
    expect(api.serializeRecoveryPayload!(recoveryPayload)).toEqual(recoveryPayload);
  });

  test("rejects extra public fields that could carry private state", () => {
    const payload = {
      eventSeq: 1,
      events: [{ type: "player.ready", player: "P1" }],
      projection: { ...api.projectPublic!(state, false), hands: state.hands },
    };

    expect(() => api.serializePublicEventPayload!(payload)).toThrow();
  });
});
