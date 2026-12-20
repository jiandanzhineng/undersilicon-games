import { beforeEach, expect, test } from "bun:test";
import { renderGame, type GameView, type UiActions } from "../src/ui.ts";
import type { PublicProjection } from "../src/protocol.ts";

const actions: UiActions = {
  createRoom: async () => {}, joinRoom: async () => {}, toggleCard: () => {},
  ready: async () => {}, bid: async () => {}, play: async () => {}, pass: async () => {},
  pause: async () => {}, reconnect: async () => {}, leave: async () => {}, close: async () => {},
};

function projection(overrides: Partial<PublicProjection> = {}): PublicProjection {
  return {
    phase: "waiting", roundId: "round-1", roundNumber: 1,
    seats: [
      { userId: "P1", role: "unassigned", ready: false, remaining: 17 },
      { userId: "P2", role: "unassigned", ready: false, remaining: 17 },
      { userId: "P3", role: "unassigned", ready: false, remaining: 17 },
    ],
    bidding: { stage: "call", candidate: null, acted: [] }, landlord: null,
    turn: null, multiplier: 1, bottomCards: [], currentTrick: null,
    consecutivePasses: 0, result: null, paused: false, ...overrides,
  };
}

function roomView(overrides: Partial<Extract<GameView, { screen: "room" }>> = {}): GameView {
  return {
    screen: "room", roomCode: "884422", connection: "connected", localUserId: "P1",
    isHost: false, projection: projection(), privateProjection: null, selectedCards: [],
    recoveryReady: false, busy: false, message: "", punishmentStatus: "idle", ...overrides,
  };
}

beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; });
const root = () => document.querySelector<HTMLElement>("#app")!;

test("first screen is the usable create and join room interface", () => {
  renderGame(root(), { screen: "lobby", busy: false, message: "" }, actions);

  expect(document.querySelector('[data-action="create"]')).not.toBeNull();
  expect(document.querySelector('form[data-action="join"] input')).not.toBeNull();
  expect(document.body.textContent).toContain("创建房间");
  expect(document.body.textContent).toContain("加入房间");
});

test("waiting room shows membership and only lifecycle actions", () => {
  renderGame(root(), {
    screen: "waiting", roomCode: "884422", memberCount: 2, isHost: true,
    connection: "waiting", busy: false, message: "",
  }, actions);

  expect(document.querySelector("[data-waiting-room]")).not.toBeNull();
  expect(document.querySelector("[data-room-code]")?.textContent).toBe("884422");
  expect(document.querySelector("[data-member-count]")?.textContent).toContain("2 / 3");
  expect(document.querySelector('[data-action="create"]')).toBeNull();
  expect(document.querySelector('form[data-action="join"]')).toBeNull();
  expect(document.querySelector('[data-action="reconnect"]')).not.toBeNull();
  expect(document.querySelector('[data-action="close"]')).not.toBeNull();
  expect(document.querySelector('[data-action="leave"]')).toBeNull();
});

test("private hand renders only local cards", () => {
  renderGame(root(), roomView({
    privateProjection: { userId: "P1", roundId: "round-1", hand: ["3S", "4H"] },
    recoveryReady: true,
  }), actions);

  const labels = [...document.querySelectorAll(".card-rank")].map((node) => node.textContent);
  expect(labels).toEqual(["3", "4"]);
  expect(document.querySelectorAll(".playing-card")[1]?.classList.contains("is-red")).toBe(true);
  expect(document.body.textContent).not.toContain("opponentHand");
  expect(root().dataset).not.toHaveProperty("hand");
});

test("controls remain disabled until recovery and the local turn", () => {
  renderGame(root(), roomView({
    projection: projection({ phase: "playing", turn: "P2" }),
    privateProjection: { userId: "P1", roundId: "round-1", hand: ["3S"] },
    selectedCards: ["3S"], recoveryReady: true,
  }), actions);

  expect(document.querySelector<HTMLButtonElement>('[data-action="play"]')!.disabled).toBe(true);
  expect(document.querySelector<HTMLButtonElement>('[data-action="pass"]')!.disabled).toBe(true);
});

test("selected-card play is enabled only when locally legal", () => {
  const hand = { userId: "P1", roundId: "round-1", hand: ["3S", "4H"] } as const;
  renderGame(root(), roomView({
    projection: projection({ phase: "playing", turn: "P1" }),
    privateProjection: hand, selectedCards: ["3S", "4H"], recoveryReady: true,
  }), actions);
  expect(document.querySelector<HTMLButtonElement>('[data-action="play"]')!.disabled).toBe(true);

  renderGame(root(), roomView({
    projection: projection({ phase: "playing", turn: "P1" }),
    privateProjection: hand, selectedCards: ["3S"], recoveryReady: true,
  }), actions);
  expect(document.querySelector<HTMLButtonElement>('[data-action="play"]')!.disabled).toBe(false);
});

test("room table includes operational status, seats, trick, result, and punishment", () => {
  renderGame(root(), roomView({ recoveryReady: true }), actions);

  expect(document.querySelectorAll(".seat")).toHaveLength(3);
  for (const selector of [
    "[data-room-code]", "[data-connection]", "[data-multiplier]",
    "[data-current-trick]", "[data-result]", "[data-punishment-status]",
  ]) expect(document.querySelector(selector)).not.toBeNull();
});

test("there is no remote punishment authorization control", () => {
  renderGame(root(), roomView({ recoveryReady: true }), actions);
  expect(document.querySelector('[data-action="authorize-punishment"]')).toBeNull();
  expect(document.body.textContent).not.toContain("授权");
});

test.each([
  ["idle", "待机"],
  ["executing", "执行中"],
  ["completed", "已完成"],
  ["not_loser", "本局无需惩罚"],
  ["cooldown", "间隔未到"],
  ["verify_failed", "核对未通过"],
  ["unavailable", "设备不可用"],
  ["stopped", "已停止"],
] as const)("renders local punishment state %s", (status, label) => {
  renderGame(root(), roomView({ recoveryReady: true, punishmentStatus: status }), actions);
  const element = document.querySelector<HTMLElement>("[data-punishment-status]")!;
  expect(element.dataset.punishmentStatus).toBe(status);
  expect(element.textContent).toContain(label);
});
