import type { RoundVerdict } from "./audit.ts";

/** 本机惩罚：参数只来自本机配置（DeviceAPI.params），房间消息里的数值一律不用。 */
export const PUNISHMENT_DEVICE_ID = "punish";

export const PUNISHMENT_PARAM_LIMITS = {
  shockIntensity: { default: 12, min: 1, max: 30, step: 1 },
  shockDuration: { default: 1, min: 0.5, max: 5, step: 0.5 },
  minShockInterval: { default: 10, min: 5, max: 300, step: 1 },
} as const;

export interface PunishmentParams {
  readonly shockIntensity: number;
  readonly shockDuration: number;
  readonly minShockInterval: number;
}

export type PunishmentStatus =
  | "idle"
  | "executing"
  | "completed"
  | "not_loser"
  | "cooldown"
  | "verify_failed"
  | "unavailable"
  | "stopped";

export interface ShockDevice {
  isMapped(): boolean;
  invoke(capability: string, action: string, params: Record<string, unknown>): unknown;
}

export interface DeviceApi {
  readonly params?: Record<string, unknown>;
  device(logicalId: string): ShockDevice;
}

export interface PunishmentScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(id: unknown): void;
}

const EXECUTED_ROUND_LIMIT = 256;

/**
 * 跨房间保留的惩罚记录：上次惩罚时间与已处理过的局。
 * 由页面（runtime）持有一份，退房重进不会清空去重和最短间隔。
 */
export class PunishmentHistory {
  lastShockAt?: number;
  private readonly executed = new Set<string>();

  static key(roomSessionId: string, roundId: string): string {
    return JSON.stringify([roomSessionId, roundId]);
  }

  has(key: string): boolean { return this.executed.has(key); }

  remember(key: string): void {
    this.executed.add(key);
    if (this.executed.size > EXECUTED_ROUND_LIMIT) {
      const oldest = this.executed.values().next().value;
      if (oldest !== undefined) this.executed.delete(oldest);
    }
  }
}

export interface PunishmentControllerOptions {
  readonly userId: string;
  /** 与 roundId 一起作为每局去重的键。 */
  readonly roomSessionId?: string;
  /** 页面级共享记录；不传时只在本控制器内有效。 */
  readonly history?: PunishmentHistory;
  readonly deviceApi?: DeviceApi;
  readonly params?: Record<string, unknown>;
  readonly onStatusChange?: (status: PunishmentStatus, message: string) => void;
  readonly now?: () => number;
  readonly scheduler?: PunishmentScheduler;
}

const defaultScheduler: PunishmentScheduler = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
};

function clampParam(
  value: unknown,
  limits: { default: number; min: number; max: number; step: number },
): number {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number)) return limits.default;
  const stepped = Math.round(number / limits.step) * limits.step;
  return Math.min(limits.max, Math.max(limits.min, stepped));
}

export function readPunishmentParams(raw: Record<string, unknown> | undefined): PunishmentParams {
  const source = raw ?? {};
  return {
    shockIntensity: clampParam(source.shockIntensity, PUNISHMENT_PARAM_LIMITS.shockIntensity),
    shockDuration: clampParam(source.shockDuration, PUNISHMENT_PARAM_LIMITS.shockDuration),
    minShockInterval: clampParam(
      source.minShockInterval, PUNISHMENT_PARAM_LIMITS.minShockInterval,
    ),
  };
}

/**
 * 每个玩家在本机决定是否惩罚：只认核对通过且输家是自己的结果；
 * 每局（按局 ID）最多一次；两次之间有最短间隔；断线或离开立即归零。
 */
export class PunishmentController {
  readonly params: PunishmentParams;
  private statusValue: PunishmentStatus = "idle";
  private messageValue = "";
  private connected = false;
  private disposed = false;
  private active = false;
  private stopTimer?: unknown;
  /** 已下发但原生侧尚未完成的 start 调用数。 */
  private pendingStarts = 0;
  private readonly history: PunishmentHistory;
  private readonly scheduler: PunishmentScheduler;

  constructor(private readonly options: PunishmentControllerOptions) {
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.history = options.history ?? new PunishmentHistory();
    this.params = readPunishmentParams(options.params ?? options.deviceApi?.params);
  }

  get status(): PunishmentStatus { return this.statusValue; }
  get message(): string { return this.messageValue; }
  get outputActive(): boolean { return this.active; }

  private setStatus(status: PunishmentStatus, message = ""): void {
    this.statusValue = status;
    this.messageValue = message;
    this.options.onStatusChange?.(status, message);
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }

  /** 与房间的连接状态。非 connected 时立即归零，期间的结果不补执行。 */
  setConnected(connected: boolean): void {
    if (this.disposed) return;
    this.connected = connected;
    if (!connected) this.stopOutput();
  }

  handleVerdict(verdict: RoundVerdict): void {
    if (this.disposed || !this.connected) return;
    if (!verdict.ok) {
      this.setStatus("verify_failed", `本局结果核对未通过（${verdict.reason}），未执行惩罚`);
      return;
    }
    if (!verdict.losers.includes(this.options.userId)) {
      this.setStatus("not_loser");
      return;
    }
    const key = PunishmentHistory.key(this.options.roomSessionId ?? "", verdict.roundId);
    if (this.history.has(key)) return;
    this.history.remember(key);
    const now = this.now();
    const intervalMs = this.params.minShockInterval * 1000;
    const lastShockAt = this.history.lastShockAt;
    if (lastShockAt !== undefined && now - lastShockAt < intervalMs) {
      this.setStatus("cooldown", "距上次惩罚未到最短间隔，本局跳过");
      return;
    }
    const device = this.device();
    if (!device) {
      this.setStatus("unavailable", "未连接电击设备，本局跳过");
      return;
    }
    this.start(device, now);
  }

  private device(): ShockDevice | null {
    try {
      const device = this.options.deviceApi?.device(PUNISHMENT_DEVICE_ID);
      return device && device.isMapped() ? device : null;
    } catch {
      return null;
    }
  }

  private start(device: ShockDevice, now: number): void {
    this.history.lastShockAt = now;
    this.active = true;
    this.setStatus("executing");
    let result: unknown;
    try {
      result = device.invoke("shock", "start", { voltage: this.params.shockIntensity });
    } catch {
      this.failOutput();
      return;
    }
    // 原生侧 start 是异步的（先写电压再写 shock=1）。在它完成前下发的 stop
    // 可能先落地，所以 start 结束（无论成败）后若已不该输出，再补发一次 stop。
    this.pendingStarts++;
    const settled = (failed: boolean) => {
      this.pendingStarts--;
      if (failed && this.active) {
        this.failOutput();
        return;
      }
      if (!this.active) this.sendStop();
    };
    void Promise.resolve(result).then(() => settled(false), () => settled(true));
    this.stopTimer = this.scheduler.setTimeout(() => {
      this.stopTimer = undefined;
      if (!this.active) return;
      this.zeroOutput();
      this.setStatus("completed");
    }, this.params.shockDuration * 1000);
  }

  private failOutput(): void {
    if (!this.active) return;
    this.stopOutput();
    this.setStatus("unavailable", "电击设备执行失败");
  }

  private zeroOutput(): void {
    const wasActive = this.active;
    this.active = false;
    if (this.stopTimer !== undefined) this.scheduler.clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
    // 输出只由本控制器启动；没在输出、也没有未完成的 start 时不重复下发。
    if (!wasActive && this.pendingStarts === 0) return;
    this.sendStop();
  }

  private sendStop(): void {
    const device = this.device();
    if (!device) return;
    try {
      void Promise.resolve(device.invoke("shock", "stop", {})).catch(() => undefined);
    } catch {
      // 归零失败时客户端退出游戏的安全归零仍会兜底。
    }
  }

  /** 立即让输出归零（断线、离开房间、页面关闭）。 */
  stopOutput(): void {
    const wasActive = this.active;
    this.zeroOutput();
    if (wasActive) this.setStatus("stopped", "连接中断，已停止输出");
  }

  dispose(): void {
    if (this.disposed) return;
    this.stopOutput();
    this.connected = false;
    this.disposed = true;
  }
}
