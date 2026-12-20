import type { CardId } from "./cards.ts";
import type { BidAction } from "./state.ts";
import type { PrivateProjection, PublicProjection } from "./protocol.ts";
import { selectLegalResponse } from "./rules.ts";
import type { PunishmentStatus } from "./punishment.ts";

export type ConnectionState = "waiting" | "connecting" | "connected" | "reconnecting" | "offline";

export type GameView =
  | { readonly screen: "lobby"; readonly busy: boolean; readonly message: string }
  | {
    readonly screen: "waiting";
    readonly roomCode: string;
    readonly memberCount: number;
    readonly isHost: boolean;
    readonly connection: ConnectionState;
    readonly busy: boolean;
    readonly message: string;
  }
  | {
    readonly screen: "room";
    readonly roomCode: string;
    readonly connection: ConnectionState;
    readonly localUserId: string;
    readonly isHost: boolean;
    readonly projection: PublicProjection;
    readonly privateProjection: PrivateProjection | null;
    readonly selectedCards: readonly CardId[];
    readonly recoveryReady: boolean;
    readonly busy: boolean;
    readonly message: string;
    readonly punishmentStatus: PunishmentStatus;
  };

export interface UiActions {
  createRoom(): Promise<void>;
  joinRoom(code: string): Promise<void>;
  toggleCard(card: CardId): void;
  ready(): Promise<void>;
  bid(action: BidAction): Promise<void>;
  play(): Promise<void>;
  pass(): Promise<void>;
  pause(): Promise<void>;
  reconnect(): Promise<void>;
  leave(): Promise<void>;
  close(): Promise<void>;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const value = document.createElement(tag);
  if (className) value.className = className;
  if (text !== undefined) value.textContent = text;
  return value;
}

function actionButton(
  label: string,
  action: string,
  disabled: boolean,
  handler: () => void,
): HTMLButtonElement {
  const button = element("button", "action-button", label);
  button.type = "button";
  button.dataset.action = action;
  button.disabled = disabled;
  button.addEventListener("click", handler);
  return button;
}

function renderLobby(root: HTMLElement, view: Extract<GameView, { screen: "lobby" }>, actions: UiActions) {
  const shell = element("section", "lobby");
  shell.append(element("h1", "game-title", "斗地主"));
  shell.append(actionButton("创建房间", "create", view.busy, () => void actions.createRoom()));
  const form = element("form", "join-form");
  form.dataset.action = "join";
  const input = element("input");
  input.name = "joinCode";
  input.placeholder = "输入房间码";
  input.autocomplete = "off";
  input.inputMode = "numeric";
  const submit = actionButton("加入房间", "join-submit", view.busy, () => {});
  submit.type = "submit";
  form.append(input, submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const code = input.value.trim();
    if (code) void actions.joinRoom(code);
  });
  shell.append(form);
  if (view.message) shell.append(element("p", "status-message", view.message));
  root.replaceChildren(shell);
}

function renderWaiting(
  root: HTMLElement,
  view: Extract<GameView, { screen: "waiting" }>,
  actions: UiActions,
) {
  const shell = element("section", "waiting-room");
  shell.dataset.waitingRoom = "";
  shell.append(element("h1", "game-title", "斗地主"));
  const codeLabel = element("span", "room-label", "房间");
  const code = element("strong", "room-code", view.roomCode);
  code.dataset.roomCode = "";
  const identity = element("div", "waiting-identity");
  identity.append(codeLabel, code);
  const count = element("strong", "member-count", `${view.memberCount} / 3`);
  count.dataset.memberCount = "";
  const connection = element("span", `connection connection-${view.connection}`,
    connectionLabels[view.connection]);
  connection.dataset.connection = "";
  const status = element("div", "waiting-status");
  status.append(identity, count, connection);
  shell.append(status);
  const controls = element("div", "waiting-actions");
  controls.append(actionButton("刷新", "reconnect", view.busy, () => void actions.reconnect()));
  controls.append(view.isHost
    ? actionButton("关闭房间", "close", view.busy, () => void actions.close())
    : actionButton("离开房间", "leave", view.busy, () => void actions.leave()));
  shell.append(controls);
  if (view.message) shell.append(element("p", "status-message", view.message));
  root.replaceChildren(shell);
}

const connectionLabels: Record<ConnectionState, string> = {
  waiting: "等待玩家", connecting: "连接中", connected: "已连接",
  reconnecting: "重连中", offline: "已离线",
};

function seatElement(
  seat: PublicProjection["seats"][number],
  localUserId: string,
  turn: string | null,
): HTMLElement {
  const item = element("article", `seat${turn === seat.userId ? " is-turn" : ""}`);
  const identity = seat.userId === localUserId ? "我" : seat.userId;
  item.append(element("strong", "seat-name", identity));
  if (seat.role === "landlord") item.append(element("span", "landlord-marker", "地主"));
  item.append(element("span", "seat-count", `${seat.remaining} 张`));
  item.append(element("span", `seat-ready${seat.ready ? " is-ready" : ""}`, seat.ready ? "已准备" : "未准备"));
  return item;
}

function cardRank(card: CardId): string {
  if (card === "BJ") return "小王";
  if (card === "RJ") return "大王";
  return card.slice(0, -1);
}

function cardSuit(card: CardId): string {
  if (card === "BJ" || card === "RJ") return "王";
  return ({ S: "♠", H: "♥", C: "♣", D: "♦" } as const)[card.slice(-1) as "S" | "H" | "C" | "D"];
}

function handElement(view: Extract<GameView, { screen: "room" }>, actions: UiActions) {
  const hand = element("section", "hand-zone");
  hand.append(element("h2", "section-heading", "我的手牌"));
  const cards = element("div", "hand-cards");
  if (!view.privateProjection) {
    cards.append(element("span", "hand-pending", "等待主机同步"));
  } else {
    for (const card of view.privateProjection.hand) {
      const selected = view.selectedCards.includes(card);
      const red = card !== "BJ" && card !== "RJ" && /[HD]$/.test(card);
      const button = element("button", [
        "playing-card", selected ? "is-selected" : "", red ? "is-red" : "",
      ].filter(Boolean).join(" "));
      button.type = "button";
      button.setAttribute("aria-pressed", String(selected));
      button.append(element("span", "card-rank", cardRank(card)));
      button.append(element("span", "card-suit", cardSuit(card)));
      button.addEventListener("click", () => actions.toggleCard(card));
      cards.append(button);
    }
  }
  hand.append(cards);
  return hand;
}

function selectedPlayIsLegal(view: Extract<GameView, { screen: "room" }>): boolean {
  const hand = view.privateProjection?.hand;
  if (!hand || view.selectedCards.length === 0) return false;
  if (!view.selectedCards.every((card) => hand.includes(card))) return false;
  return selectLegalResponse(
    view.selectedCards,
    view.projection.currentTrick?.combination ?? null,
  ) !== null;
}

const punishmentLabels: Record<PunishmentStatus, string> = {
  idle: "待机",
  executing: "执行中",
  completed: "已完成",
  not_loser: "本局无需惩罚",
  cooldown: "间隔未到，已跳过",
  verify_failed: "核对未通过，未执行",
  unavailable: "设备不可用，已跳过",
  stopped: "已停止",
};

function controlsElement(view: Extract<GameView, { screen: "room" }>, actions: UiActions) {
  const controls = element("section", "game-controls");
  const state = view.projection;
  const available = view.recoveryReady && view.connection === "connected"
    && !view.busy && !state.paused;
  const localTurn = state.turn === view.localUserId;
  const localSeat = state.seats.find((seat) => seat.userId === view.localUserId);
  controls.append(actionButton("准备", "ready", !available || state.phase !== "waiting"
    || Boolean(localSeat?.ready), () => void actions.ready()));
  const bidTurn = available && state.phase === "bidding" && localTurn;
  controls.append(actionButton("叫地主", "call", !bidTurn || state.bidding.stage !== "call",
    () => void actions.bid("call")));
  controls.append(actionButton("抢地主", "rob", !bidTurn || state.bidding.stage !== "rob",
    () => void actions.bid("rob")));
  controls.append(actionButton("不叫 / 不抢", "bid-pass", !bidTurn,
    () => void actions.bid("pass")));
  const playTurn = available && state.phase === "playing" && localTurn;
  controls.append(actionButton("出牌", "play", !playTurn || !selectedPlayIsLegal(view),
    () => void actions.play()));
  const canPass = playTurn && state.currentTrick !== null
    && state.currentTrick.player !== view.localUserId;
  controls.append(actionButton("不要", "pass", !canPass, () => void actions.pass()));
  return controls;
}

function trickText(projection: PublicProjection): string {
  const trick = projection.currentTrick;
  if (!trick) return "等待出牌";
  return `${trick.player} · ${trick.combination.cards.map(cardRank).join(" ")}`;
}

function resultText(projection: PublicProjection): string {
  if (!projection.result) return "本局进行中";
  const winner = projection.result.winnerSide === "landlord" ? "地主胜" : "农民胜";
  const spring = projection.result.spring === "spring" ? " · 春天"
    : projection.result.spring === "anti-spring" ? " · 反春" : "";
  return `${winner}${spring}`;
}

function roomHeader(view: Extract<GameView, { screen: "room" }>, actions: UiActions) {
  const header = element("header", "room-header");
  const title = element("div", "room-identity");
  title.append(element("span", "room-label", "房间"));
  const code = element("strong", "room-code", view.roomCode);
  code.dataset.roomCode = "";
  title.append(code);
  const connection = element("span", `connection connection-${view.connection}`,
    connectionLabels[view.connection]);
  connection.dataset.connection = "";
  header.append(title, connection);
  const lifecycle = element("div", "lifecycle-controls");
  lifecycle.append(actionButton("重连", "reconnect", view.busy, () => void actions.reconnect()));
  if (view.isHost) {
    lifecycle.append(actionButton(view.projection.paused ? "继续" : "暂停", "pause", view.busy,
      () => void actions.pause()));
    lifecycle.append(actionButton("关闭", "close", view.busy, () => void actions.close()));
  } else {
    lifecycle.append(actionButton("离开", "leave", view.busy, () => void actions.leave()));
  }
  header.append(lifecycle);
  return header;
}

function tableCenter(view: Extract<GameView, { screen: "room" }>) {
  const center = element("section", "table-center");
  const multiplier = element("strong", "multiplier", `×${view.projection.multiplier}`);
  multiplier.dataset.multiplier = "";
  const trick = element("div", "current-trick", trickText(view.projection));
  trick.dataset.currentTrick = "";
  const result = element("div", "result-status", resultText(view.projection));
  result.dataset.result = "";
  const punishment = element(
    "div", "punishment-status", `惩罚：${punishmentLabels[view.punishmentStatus]}`,
  );
  punishment.dataset.punishmentStatus = view.punishmentStatus;
  center.append(multiplier, trick, result, punishment);
  return center;
}

function renderRoom(root: HTMLElement, view: Extract<GameView, { screen: "room" }>, actions: UiActions) {
  const shell = element("div", "game-shell");
  shell.append(roomHeader(view, actions));
  const table = element("main", "game-table");
  const seats = element("section", "seats");
  for (const seat of view.projection.seats) {
    seats.append(seatElement(seat, view.localUserId, view.projection.turn));
  }
  table.append(seats, tableCenter(view), handElement(view, actions), controlsElement(view, actions));
  if (view.message) table.append(element("p", "status-message", view.message));
  shell.append(table);
  root.replaceChildren(shell);
}

export function renderGame(root: HTMLElement, view: GameView, actions: UiActions): void {
  if (view.screen === "lobby") renderLobby(root, view, actions);
  else if (view.screen === "waiting") renderWaiting(root, view, actions);
  else renderRoom(root, view, actions);
}
