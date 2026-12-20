import { describe, expect, test } from "bun:test";
import type { RoundVerdict } from "../src/audit.ts";
import {
  PUNISHMENT_PARAM_LIMITS,
  PunishmentController,
  PunishmentHistory,
  type DeviceApi,
  type ShockDevice,
  readPunishmentParams,
  type PunishmentScheduler,
} from "../src/punishment.ts";
import { FakeDeviceApi } from "./helpers/fake_room.ts";

class ManualScheduler implements PunishmentScheduler {
  readonly timers = new Map<number, { callback: () => void; delay: number }>();
  private next = 1;
  setTimeout(callback: () => void, delay: number): unknown {
    const id = this.next++;
    this.timers.set(id, { callback, delay });
    return id;
  }
  clearTimeout(id: unknown): void { this.timers.delete(id as number); }
  runAll(): void {
    for (const [id, timer] of [...this.timers]) {
      this.timers.delete(id);
      timer.callback();
    }
  }
}

function lost(roundId: string, losers = ["me"]): RoundVerdict {
  return { ok: true, roundId, winner: "w", winnerSide: "landlord", losers };
}

function setup(params: Record<string, unknown> = {}) {
  let now = 1_000_000;
  const device = new FakeDeviceApi(params);
  const scheduler = new ManualScheduler();
  const controller = new PunishmentController({
    userId: "me", deviceApi: device, scheduler, now: () => now,
  });
  controller.setConnected(true);
  return { device, scheduler, controller, advance: (ms: number) => { now += ms; } };
}

describe("local punishment parameters", () => {
  test("defaults are conservative and taken from local params only", () => {
    expect(readPunishmentParams(undefined)).toEqual({
      shockIntensity: 12, shockDuration: 1, minShockInterval: 10,
    });
    expect(PUNISHMENT_PARAM_LIMITS.shockIntensity.max).toBe(30);
  });

  test("values are clamped to bounds and snapped to step", () => {
    expect(readPunishmentParams({
      shockIntensity: 99, shockDuration: 0.74, minShockInterval: 1,
    })).toEqual({ shockIntensity: 30, shockDuration: 0.5, minShockInterval: 5 });
    expect(readPunishmentParams({ shockIntensity: "abc", shockDuration: "2" }))
      .toMatchObject({ shockIntensity: 12, shockDuration: 2 });
  });
});

describe("local punishment execution", () => {
  test("only the local loser is shocked, with the local voltage and duration", () => {
    const { device, scheduler, controller } = setup({ shockIntensity: 7, shockDuration: 2 });
    controller.handleVerdict(lost("r1", ["other"]));
    expect(device.starts).toHaveLength(0);
    expect(controller.status).toBe("not_loser");
    controller.handleVerdict(lost("r2"));
    expect(device.starts).toEqual([{ action: "start", params: { voltage: 7 } }]);
    expect([...scheduler.timers.values()][0]!.delay).toBe(2000);
    scheduler.runAll();
    expect(device.stops).toHaveLength(1);
    expect(controller.status).toBe("completed");
    expect(controller.outputActive).toBe(false);
  });

  test("a failed verification never shocks and explains why", () => {
    const { device, controller } = setup();
    controller.handleVerdict({ ok: false, roundId: "r1", reason: "赢家没有出完牌" });
    expect(device.starts).toHaveLength(0);
    expect(controller.status).toBe("verify_failed");
    expect(controller.message).toContain("赢家没有出完牌");
  });

  test("each round id executes at most once", () => {
    const { device, scheduler, controller, advance } = setup();
    controller.handleVerdict(lost("r1"));
    scheduler.runAll();
    advance(60_000);
    controller.handleVerdict(lost("r1"));
    expect(device.starts).toHaveLength(1);
  });

  test("the minimum interval skips a round that comes too soon", () => {
    const { device, scheduler, controller, advance } = setup({ minShockInterval: 10 });
    controller.handleVerdict(lost("r1"));
    scheduler.runAll();
    advance(9_000);
    controller.handleVerdict(lost("r2"));
    expect(device.starts).toHaveLength(1);
    expect(controller.status).toBe("cooldown");
    advance(1_000);
    controller.handleVerdict(lost("r3"));
    expect(device.starts).toHaveLength(2);
  });

  test("losing the connection zeroes output immediately and drops results", () => {
    const { device, scheduler, controller } = setup();
    controller.handleVerdict(lost("r1"));
    expect(controller.outputActive).toBe(true);
    controller.setConnected(false);
    expect(device.stops).toHaveLength(1);
    expect(controller.outputActive).toBe(false);
    expect(controller.status).toBe("stopped");
    expect(scheduler.timers.size).toBe(0);
    controller.handleVerdict(lost("r2"));
    controller.setConnected(true);
    expect(device.starts).toHaveLength(1);
  });

  test("dispose zeroes output and ignores later results", () => {
    const { device, controller } = setup();
    controller.handleVerdict(lost("r1"));
    controller.dispose();
    expect(device.stops).toHaveLength(1);
    controller.handleVerdict(lost("r2"));
    expect(device.starts).toHaveLength(1);
  });

  test("missing or failing devices skip without throwing", () => {
    const unmapped = setup();
    unmapped.device.mapped = false;
    unmapped.controller.handleVerdict(lost("r1"));
    expect(unmapped.controller.status).toBe("unavailable");
    const failing = setup();
    failing.device.failStart = true;
    failing.controller.handleVerdict(lost("r1"));
    expect(failing.controller.status).toBe("unavailable");
    expect(failing.controller.outputActive).toBe(false);
    expect(failing.device.stops).toHaveLength(1);
  });
});

/**
 * 模拟原生侧：stop 立即落地（shock=0）；start 先写电压，到 finish() 时才写 shock=1。
 * output 表示设备最终是否处于输出状态。
 */
class SlowStartDevice implements DeviceApi {
  readonly calls: string[] = [];
  output = false;
  private readonly pending: Array<{ finish: () => void; fail: () => void }> = [];

  device(): ShockDevice {
    return {
      isMapped: () => true,
      invoke: (_capability, action) => {
        this.calls.push(action);
        if (action === "stop") {
          this.output = false;
          return Promise.resolve({ ok: true });
        }
        return new Promise((resolve, reject) => {
          this.pending.push({
            finish: () => { this.output = true; resolve({ ok: true }); },
            fail: () => reject(new Error("write failed")),
          });
        });
      },
    };
  }

  async finishStart(failed = false): Promise<void> {
    const start = this.pending.shift()!;
    if (failed) start.fail(); else start.finish();
    for (let index = 0; index < 5; index++) await Promise.resolve();
  }
}

function slowSetup() {
  const device = new SlowStartDevice();
  const scheduler = new ManualScheduler();
  const controller = new PunishmentController({ userId: "me", deviceApi: device, scheduler });
  controller.setConnected(true);
  return { device, scheduler, controller };
}

describe("stop always wins over a slow start", () => {
  test("disconnect while start is pending leaves the device stopped", async () => {
    const { device, controller } = slowSetup();
    controller.handleVerdict(lost("r1"));
    controller.setConnected(false);
    expect(device.calls).toEqual(["start", "stop"]);
    await device.finishStart();
    expect(device.calls.at(-1)).toBe("stop");
    expect(device.calls).toEqual(["start", "stop", "stop"]);
    expect(device.output).toBe(false);
  });

  test("duration ending before start completes still ends stopped", async () => {
    const { device, scheduler, controller } = slowSetup();
    controller.handleVerdict(lost("r1"));
    scheduler.runAll();
    expect(controller.status).toBe("completed");
    await device.finishStart();
    expect(device.calls.at(-1)).toBe("stop");
    expect(device.output).toBe(false);
  });

  test("a start that fails after stop is followed by another stop", async () => {
    const { device, controller } = slowSetup();
    controller.handleVerdict(lost("r1"));
    controller.dispose();
    await device.finishStart(true);
    expect(device.calls).toEqual(["start", "stop", "stop"]);
  });

  test("a start that completes while still active keeps output until the timer", async () => {
    const { device, scheduler, controller } = slowSetup();
    controller.handleVerdict(lost("r1"));
    await device.finishStart();
    expect(device.calls).toEqual(["start"]);
    expect(device.output).toBe(true);
    scheduler.runAll();
    expect(device.calls).toEqual(["start", "stop"]);
    expect(device.output).toBe(false);
  });

  test("an async start failure while active stops and reports", async () => {
    const { device, controller } = slowSetup();
    controller.handleVerdict(lost("r1"));
    await device.finishStart(true);
    expect(controller.status).toBe("unavailable");
    expect(device.calls.at(-1)).toBe("stop");
  });
});

describe("history shared across rooms", () => {
  function controllerWith(history: PunishmentHistory, device: FakeDeviceApi, now: () => number,
    roomSessionId = "room-a:1") {
    const controller = new PunishmentController({
      userId: "me", deviceApi: device, history, roomSessionId,
      scheduler: new ManualScheduler(), now,
    });
    controller.setConnected(true);
    return controller;
  }

  test("a new controller keeps round dedupe and the minimum interval", () => {
    let now = 1_000_000;
    const history = new PunishmentHistory();
    const device = new FakeDeviceApi();
    const first = controllerWith(history, device, () => now);
    first.handleVerdict(lost("r1"));
    first.dispose();
    now += 60_000;
    const second = controllerWith(history, device, () => now);
    second.handleVerdict(lost("r1"));
    expect(device.starts).toHaveLength(1);
    expect(second.status).toBe("idle");
    second.handleVerdict(lost("r2"));
    expect(device.starts).toHaveLength(2);
    second.dispose();
    now += 3_000;
    const third = controllerWith(history, device, () => now);
    third.handleVerdict(lost("r3"));
    expect(third.status).toBe("cooldown");
    expect(device.starts).toHaveLength(2);
  });

  test("the same round id in another room session is a different round", () => {
    const history = new PunishmentHistory();
    const device = new FakeDeviceApi();
    let now = 1_000_000;
    controllerWith(history, device, () => now, "room-a:1").handleVerdict(lost("r1"));
    now += 60_000;
    controllerWith(history, device, () => now, "room-b:1").handleVerdict(lost("r1"));
    expect(device.starts).toHaveLength(2);
  });
});
