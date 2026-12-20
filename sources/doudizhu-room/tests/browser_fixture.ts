import { renderGame, type GameView, type UiActions } from "../src/ui.ts";
import type { PublicProjection } from "../src/protocol.ts";

const actions: UiActions = {
  createRoom: async () => {}, joinRoom: async () => {}, toggleCard: () => {},
  ready: async () => {}, bid: async () => {}, play: async () => {}, pass: async () => {},
  pause: async () => {}, reconnect: async () => {}, leave: async () => {}, close: async () => {},
};

const projection: PublicProjection = {
  phase: "playing", roundId: "browser-round", roundNumber: 1,
  seats: [
    { userId: "本机玩家", role: "landlord", ready: true, remaining: 17 },
    { userId: "右侧玩家名字很长", role: "farmer", ready: true, remaining: 14 },
    { userId: "左侧玩家", role: "farmer", ready: true, remaining: 9 },
  ],
  bidding: { stage: "rob", candidate: "本机玩家", acted: ["右侧玩家名字很长"] },
  landlord: "本机玩家", turn: "本机玩家", multiplier: 8,
  bottomCards: ["2H", "BJ", "RJ"],
  currentTrick: {
    player: "右侧玩家名字很长",
    combination: {
      kind: "straight", cards: ["7S", "8H", "9C", "10D", "JS"],
      mainRank: "J", chainLength: 5, bomb: false,
    },
  },
  consecutivePasses: 0, result: null, paused: false,
};

const hand = [
  "3S", "3H", "4C", "4D", "5S", "5H", "6C", "6D", "7S",
  "8H", "9C", "10D", "JS", "QH", "KC", "AD", "2S",
] as const;

const mode = new URL(location.href).searchParams.get("state") ?? "idle";
const punishmentStatus = mode === "executing" ? "executing" as const
  : mode === "terminal" ? "verify_failed" as const
  : "idle" as const;
const view: GameView = mode === "waiting"
  ? {
    screen: "waiting", roomCode: "884422", memberCount: 2, isHost: true,
    connection: "waiting", busy: false, message: "",
  }
  : {
    screen: "room", roomCode: "884422", connection: "connected",
    localUserId: "本机玩家", isHost: true, projection,
    privateProjection: { userId: "本机玩家", roundId: "browser-round", hand },
    selectedCards: ["3S"], recoveryReady: true, busy: false, message: "",
    punishmentStatus,
  };

renderGame(document.querySelector<HTMLElement>("#app")!, view, actions);
