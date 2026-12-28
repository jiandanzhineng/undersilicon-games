// 遥控车分离式核心（games/rc-car/game-core.js）单测。
// 覆盖：姿态解码/转角、校准、前进后退判定、停止与按住超时、点按/按住转向、
// 升降档与电压封顶、手动电击、IMU 断线、提肛/寸止附加规则、seed 事件、参数校验、resolver 加载。
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  RcCarCore,
  PARAMS,
  decodeInt16Hex,
  decodeQuat,
  yawDeltaDeg,
} = require('../games/rc-car/game-core');
const { createCore } = require('./helpers/games');
const { available: pcHostAvailable, pcRequire, testHost } = require('./helpers/pcHost');

const CORE_DIR = path.resolve(__dirname, '..', 'games', 'rc-car');
const CORE_PATH = path.join(CORE_DIR, 'game-core.js');
const ACCEL_SCALE = 0.00478515625;
const GYRO_SCALE = 0.0625;
const STEP_MS = 50;
const CALIB_END_MS = 3000;

// ---- 合成数据 ----

function int16Hex(values) {
  return values.map((raw) => {
    const rounded = Math.round(raw);
    const unsigned = ((rounded % 65536) + 65536) % 65536;
    const low = (unsigned & 0xff).toString(16).padStart(2, '0');
    const high = ((unsigned >> 8) & 0xff).toString(16).padStart(2, '0');
    return low + high;
  }).join('');
}

function vecHex(values, scale) {
  return int16Hex(values.map((value) => value / scale));
}

// 绕世界 Z 轴旋转 deg 度的四元数（w, x, y, z → 小端 int16 hex）
function quatHex(deg) {
  const half = (deg * Math.PI) / 360;
  return int16Hex([Math.cos(half) * 32767, 0, 0, Math.sin(half) * 32767]);
}

function prop(name, value, seed) {
  return {
    type: 'device-property',
    role: name === 'pressure' ? 'sensor' : 'imu',
    deviceId: 'dev-1',
    name,
    value,
    oldValue: null,
    ...(seed ? { seed: true } : {}),
  };
}

function imuEvents(sample) {
  const rows = [
    prop('quat', quatHex(sample.deg || 0)),
    prop('accel', vecHex(sample.accel || [0, 0, 9.8], ACCEL_SCALE)),
    prop('gyro', vecHex(sample.gyro || [0, 0, 0.2], GYRO_SCALE)),
  ];
  if (sample.pressure != null) rows.push(prop('pressure', sample.pressure));
  return rows;
}

function still(extra = {}) {
  return { deg: 0, accel: [0, 0, 9.8], gyro: [0, 0, 0.2], pressure: null, ...extra };
}

// 爬行：竖直方向起伏（|accel| 标准差约 1.8 m/s²）+ 明显角速度
function crawling(t, extra = {}) {
  const wave = Math.sin(t / 100);
  return {
    deg: 0,
    accel: [0, 0, 9.8 + 2.5 * wave],
    gyro: [0, 45 * wave, 0],
    pressure: null,
    ...extra,
  };
}

// ---- 驱动 ----

function stepLoop(core, fromMs, toMs, sampleAt, opts = {}) {
  const runs = [];
  for (let t = fromMs; t <= toMs; t += STEP_MS) {
    if (opts.refill && t >= opts.refill.nextAt) {
      core.action('press', { cmd: opts.refill.cmd, seq: 1 }, t);
      opts.refill.nextAt = t + 400;
    }
    const sample = sampleAt ? sampleAt(t) : null;
    const result = core.step({ nowMs: t, events: sample ? imuEvents(sample) : [] });
    runs.push({ ts: t, result });
  }
  return runs;
}

function effectsOf(runs, type) {
  const out = [];
  for (const run of runs) {
    for (const effect of run.result.effects || []) {
      if (effect.type === type) out.push({ ts: run.ts, ...effect });
    }
  }
  return out;
}

function promptsOf(runs, fromSeq = 0) {
  const out = [];
  let last = fromSeq;
  for (const run of runs) {
    const prompt = run.result.snapshot.prompt;
    if (prompt && prompt.seq > last) {
      out.push({ ts: run.ts, ...prompt });
      last = prompt.seq;
    }
  }
  return out;
}

function calibrated(params, options = {}) {
  // 1.0.11 起开局停在 WAIT_CALIB；这里默认倒计时 0 秒并立即点开始校准，保持原测试的校准时间线
  const core = new RcCarCore({ params: { calibCountdownSec: 0, ...(params || {}) } });
  core.start(0);
  core.action('recalibrate', {}, 0);
  const pressure = options.pressure == null ? null : options.pressure;
  stepLoop(core, 50, CALIB_END_MS, () => still({ pressure }));
  return core;
}

// ---- 解码与转角 ----

describe('姿态解码与转角（纯函数）', () => {
  test('decodeInt16Hex 按小端 int16 × 比例解码，非法输入返回 null', () => {
    expect(decodeInt16Hex('0008', 1, ACCEL_SCALE)).toEqual([9.8]);
    expect(decodeInt16Hex('4006', 1, GYRO_SCALE)).toEqual([100]);
    expect(decodeInt16Hex('ffff', 1, 1)).toEqual([-1]);
    expect(decodeInt16Hex('zzzz', 1, 1)).toBeNull();
    expect(decodeInt16Hex('00', 1, 1)).toBeNull();
    expect(decodeInt16Hex('000800', 1, 1)).toBeNull();
  });

  test('decodeQuat 归一化四元数，零四元数返回 null', () => {
    const identity = decodeQuat('ff7f000000000000');
    expect(identity.w).toBeCloseTo(1, 4);
    expect(identity.x).toBeCloseTo(0, 6);
    const turned = decodeQuat(quatHex(90));
    expect(turned.w).toBeCloseTo(Math.SQRT1_2, 3);
    expect(turned.z).toBeCloseTo(Math.SQRT1_2, 3);
    expect(decodeQuat('0000000000000000')).toBeNull();
  });

  test('yawDeltaDeg：左转正、右转负、四元数取反按最短弧、大于 90° 忽略', () => {
    const axis = [0, 0, 1];
    const q0 = decodeQuat(quatHex(0));
    expect(yawDeltaDeg(q0, decodeQuat(quatHex(10)), axis)).toBeCloseTo(10, 2);
    expect(yawDeltaDeg(q0, decodeQuat(quatHex(-10)), axis)).toBeCloseTo(-10, 2);
    const flipped = { w: -q0.w, x: -q0.x, y: -q0.y, z: -q0.z };
    expect(yawDeltaDeg(flipped, decodeQuat(quatHex(10)), axis)).toBeCloseTo(10, 2);
    expect(yawDeltaDeg(q0, decodeQuat(quatHex(120)), axis)).toBeNull();
  });
});

// ---- 开局与校准 ----

describe('开局与校准', () => {
  test('start 下发 imu 上报间隔与 shock-stop，停在 WAIT_CALIB 等开始校准，校准结束进入 STOPPED', () => {
    const core = new RcCarCore({ params: { calibCountdownSec: 0 } });
    const started = core.start(0);
    expect(started.ok).toBe(true);
    expect(started.effects).toEqual([
      { type: 'device.set-report-delay', role: 'imu', ms: 50 },
      { type: 'device.shock-stop', role: 'punish' },
    ]);
    // 1.0.11：start 后不自动校准、不发 calib_start，等 B 端点开始校准
    expect(started.snapshot.phase).toBe('WAIT_CALIB');
    expect(started.snapshot.prompt).toBeNull();
    const waiting = stepLoop(core, 50, 2000, () => still());
    expect(core.snapshot().phase).toBe('WAIT_CALIB');
    expect(effectsOf(waiting, 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.violations).toBe(0);
    const recal = core.action('recalibrate', {}, 2050);
    expect(recal.snapshot.phase).toBe('CALIBRATING');
    expect(recal.snapshot.prompt).toEqual({ key: 'calib_start', seq: 1 });
    const runs = stepLoop(core, 2100, 5050, () => still());
    const snap = runs[runs.length - 1].result.snapshot;
    expect(snap.phase).toBe('STOPPED');
    expect(snap.prompt.key).toBe('calib_done');
    expect(snap.stats.violations).toBe(0);
    expect(snap.stats.shocks).toBe(0);
    expect(snap.motion.accelStd).toBeLessThan(0.1);
    expect(snap.sensorOnline).toBe(true);
  });

  test('校准期间有动作：不判违规，重新校准并再次提示保持不动', () => {
    const core = new RcCarCore({ params: { calibCountdownSec: 0 } });
    core.start(0);
    core.action('recalibrate', {}, 0);
    core.step({ nowMs: 1, events: [...imuEvents(crawling(1)), prop('pressure', 2, true)] });
    stepLoop(core, 50, CALIB_END_MS, (t) => crawling(t, { pressure: 2 }));
    let snap = core.snapshot();
    expect(snap.phase).toBe('CALIBRATING');
    expect(snap.calibRetries).toBeGreaterThan(0);
    expect(snap.prompt.key).toBe('calib_start');
    expect(snap.stats.violations).toBe(0);
    expect(snap.stats.shocks).toBe(0);
    // 静下来后满 calibSec（外加 1s 动作窗口清空）才完成，基线来自静止样本
    stepLoop(core, CALIB_END_MS + 50, CALIB_END_MS + 5000, () => still({ pressure: 2 }));
    snap = core.snapshot();
    expect(snap.phase).toBe('STOPPED');
    expect(snap.motion.moving).toBe(false);
  });

  test('校准后补发的 seed 压力不立刻判违规', () => {
    const core = calibrated({ addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 0.5 }, { pressure: 10 });
    const result = core.step({ nowMs: 3100, events: [prop('pressure', 2, true)] });
    expect(result.snapshot.stats.violations).toBe(0);
    expect(effectsOf([{ ts: 3100, result }], 'device.shock')).toEqual([]);
    expect(result.snapshot.addon.pressure).toBe(2);
  });

  test('重复 start 被拒绝，非法时间返回 INVALID_TIME', () => {
    const core = calibrated();
    expect(core.start(10).code).toBe('ALREADY_RUNNING');
    expect(new RcCarCore().start(Number.NaN).code).toBe('INVALID_TIME');
    expect(core.step({ nowMs: undefined }).code).toBe('INVALID_TIME');
  });
});

// ---- 前进 / 后退 ----

describe('前进 / 后退', () => {
  test('按住前进并持续爬行：不判违规，保持在 MOVING', () => {
    const core = calibrated();
    const pressed = core.action('press', { cmd: 'forward' }, 3500);
    const baseSeq = pressed.snapshot.prompt.seq;
    const runs = stepLoop(core, 3550, 7600, (t) => crawling(t), {
      refill: { cmd: 'forward', nextAt: 3900 },
    });
    const snap = core.snapshot();
    expect(snap.phase).toBe('MOVING');
    expect(snap.command).toMatchObject({ cmd: 'forward', held: true, status: 'ok' });
    expect(snap.stats.violations).toBe(0);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    expect(promptsOf(runs, baseSeq).map((row) => row.key)).toEqual([]);
  });

  test('按下后过了反应时间仍不动：no-start 违规并按档位电击', () => {
    const core = calibrated();
    const pressed = core.action('press', { cmd: 'forward' }, 3500);
    const baseSeq = pressed.snapshot.prompt.seq;
    const runs = stepLoop(core, 3550, 6600, () => still(), {
      refill: { cmd: 'forward', nextAt: 3900 },
    });
    const shocks = effectsOf(runs, 'device.shock');
    expect(shocks).toHaveLength(1);
    expect(shocks[0]).toMatchObject({ role: 'punish', voltage: 10, durationMs: 1000 });
    const snap = core.snapshot();
    expect(snap.lastViolation.reason).toBe('no-start');
    expect(snap.level).toBe(2);
    expect(snap.stats.violations).toBe(1);
    expect(promptsOf(runs, baseSeq).map((row) => row.key)).toEqual(['violation']);
  });

  test('爬行但朝向偏离超过容差：off-heading 违规', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 6500, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    expect(core.snapshot().stats.violations).toBe(0);
    // 6500 的第一次判定通过（deadline → 7500），随后边走边转向 60°
    const runs = stepLoop(core, 6550, 8600, (t) => crawling(t, { deg: (t - 6500) * 0.03 }), {
      refill: { cmd: 'forward', nextAt: 6900 },
    });
    expect(core.snapshot().lastViolation.reason).toBe('off-heading');
    expect(effectsOf(runs, 'device.shock')).toHaveLength(1);
  });

  test('后退与前进同判定，只是口令不同', () => {
    const core = calibrated();
    const pressed = core.action('press', { cmd: 'backward' }, 3500);
    expect(pressed.snapshot.prompt.key).toBe('cmd_backward');
    expect(pressed.snapshot.phase).toBe('MOVING');
    const runs = stepLoop(core, 3550, 4500, (t) => crawling(t), { refill: { cmd: 'backward', nextAt: 3900 } });
    expect(core.snapshot().stats.violations).toBe(0);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });

  test('新指令取代旧指令：旧指令不算完成也不算违规，发新口令', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 4500, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    const switched = core.action('press', { cmd: 'left' }, 4550);
    expect(switched.snapshot.prompt.key).toBe('cmd_left');
    expect(switched.snapshot.phase).toBe('TURNING');
    expect(switched.snapshot.stats.commands).toBe(2);
    expect(switched.snapshot.stats.completed).toBe(0);
    expect(switched.snapshot.stats.violatedCommands).toBe(0);
  });
});

// ---- 转向 ----

describe('转向', () => {
  test('点按左转，反应时间内转过 25°：完成并回到 STOPPED', () => {
    const core = calibrated();
    core.action('press', { cmd: 'left' }, 3500);
    const released = core.action('release', { cmd: 'left' }, 3900);
    // 转向松手不算「停」，不发 cmd_stop
    expect(released.snapshot.prompt.key).toBe('cmd_left');
    const runs = stepLoop(core, 3950, 6600, (t) => still({ deg: t < 5500 ? (t - 3500) * 0.0125 : 25 }));
    const snap = core.snapshot();
    expect(snap.stats.commands).toBe(1);
    expect(snap.stats.completed).toBe(1);
    expect(snap.stats.violations).toBe(0);
    expect(snap.phase).toBe('STOPPED');
    expect(snap.command).toBeNull();
    expect(snap.heading).toBeCloseTo(25, 0);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });

  test('点按右转超时：turn-timeout 违规', () => {
    const core = calibrated();
    core.action('press', { cmd: 'right' }, 3500);
    core.action('release', { cmd: 'right' }, 3900);
    const runs = stepLoop(core, 3950, 6600, () => still());
    const snap = core.snapshot();
    expect(snap.lastViolation.reason).toBe('turn-timeout');
    expect(snap.stats.completed).toBe(0);
    expect(snap.level).toBe(2);
    expect(snap.phase).toBe('STOPPED');
    expect(effectsOf(runs, 'device.shock')).toHaveLength(1);
  });

  test('turnInvert 翻转左右：同一物理转向下左转失败、右转完成', () => {
    const leftCore = calibrated({ turnInvert: true });
    leftCore.action('press', { cmd: 'left' }, 3500);
    leftCore.action('release', { cmd: 'left' }, 3900);
    stepLoop(leftCore, 3950, 6600, (t) => still({ deg: t < 5500 ? (t - 3500) * 0.0125 : 25 }));
    expect(leftCore.snapshot().lastViolation.reason).toBe('turn-timeout');

    const rightCore = calibrated({ turnInvert: true });
    rightCore.action('press', { cmd: 'right' }, 3500);
    rightCore.action('release', { cmd: 'right' }, 3900);
    stepLoop(rightCore, 3950, 6600, (t) => still({ deg: t < 5500 ? (t - 3500) * 0.0125 : 25 }));
    expect(rightCore.snapshot().stats.completed).toBe(1);
    expect(rightCore.snapshot().stats.violations).toBe(0);
  });

  test('按住转向：每个窗口都要转够，第一个窗口成功、第二个窗口超时', () => {
    const core = calibrated();
    core.action('press', { cmd: 'left' }, 3500);
    stepLoop(core, 3550, 6500, (t) => still({ deg: Math.min(25, (t - 3500) * 0.0125) }), {
      refill: { cmd: 'left', nextAt: 3900 },
    });
    expect(core.snapshot().phase).toBe('TURNING');
    expect(core.snapshot().stats.violations).toBe(0);
    const runs = stepLoop(core, 6550, 9500, () => still({ deg: 25 }), {
      refill: { cmd: 'left', nextAt: 6900 },
    });
    const snap = core.snapshot();
    expect(snap.lastViolation.reason).toBe('turn-timeout');
    expect(snap.stats.commands).toBe(1);
    expect(snap.stats.violations).toBe(1);
    expect(snap.phase).toBe('TURNING');
    expect(snap.command.held).toBe(true);
    expect(effectsOf(runs, 'device.shock')).toHaveLength(1);
  });
});

// ---- 停止 / 按住超时 ----

describe('停止与按住超时', () => {
  test('松开前进立刻发 cmd_stop，缓冲后保持静止不判违规', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 6000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    const released = core.action('release', { cmd: 'forward' }, 6050);
    expect(released.snapshot.prompt.key).toBe('cmd_stop');
    expect(released.snapshot.phase).toBe('STOPPED');
    expect(released.snapshot.command).toBeNull();
    const runs = stepLoop(core, 6100, 8300, () => still());
    expect(core.snapshot().stats.violations).toBe(0);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });

  test('松开后仍继续爬：缓冲结束判 not-stopped', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 6000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    core.action('release', { cmd: 'forward' }, 6050);
    const runs = stepLoop(core, 6100, 8300, (t) => crawling(t));
    expect(core.snapshot().lastViolation.reason).toBe('not-stopped');
    expect(effectsOf(runs, 'device.shock')).toHaveLength(1);
  });

  test('1200ms 没收到重发按松开处理', () => {
    const core = calibrated();
    const pressed = core.action('press', { cmd: 'forward' }, 3500);
    const runs = stepLoop(core, 3550, 6600, (t) => (t <= 4600 ? crawling(t) : still()));
    expect(promptsOf(runs, pressed.snapshot.prompt.seq).map((row) => row.key)).toContain('cmd_stop');
    const snap = core.snapshot();
    expect(snap.command).toBeNull();
    expect(snap.phase).toBe('STOPPED');
    expect(snap.stats.violations).toBe(0);
  });
});

// ---- 档位 / 电压 / 手动电击 / 结束 ----

describe('档位与惩罚', () => {
  test('违规升档，连续完成 deescalateAfter 条后降档', () => {
    const core = calibrated({ deescalateAfter: 2, reactionSec: 2 });
    // 两次转向超时 → 2 档、3 档
    core.action('press', { cmd: 'right' }, 3500);
    core.action('release', { cmd: 'right' }, 3600);
    stepLoop(core, 3650, 5600, () => still());
    expect(core.snapshot().level).toBe(2);
    core.action('press', { cmd: 'right' }, 5650);
    core.action('release', { cmd: 'right' }, 5750);
    stepLoop(core, 5800, 7700, () => still());
    expect(core.snapshot().level).toBe(3);

    // 两条左转点按完成 → 降到 2 档（同一秒内完成第 2 条时发 level_down）
    core.action('press', { cmd: 'left' }, 7800);
    core.action('release', { cmd: 'left' }, 7900);
    stepLoop(core, 7950, 9900, (t) => still({ deg: t < 8200 ? (t - 7800) * 0.025 : 25 }));
    expect(core.snapshot().level).toBe(3);
    expect(core.snapshot().compliantStreak).toBe(1);
    core.action('press', { cmd: 'left' }, 9950);
    core.action('release', { cmd: 'left' }, 10050);
    stepLoop(core, 10100, 12000, (t) => still({ deg: t < 10350 ? 25 + (t - 9950) * 0.025 : 50 }));
    const snap = core.snapshot();
    expect(snap.level).toBe(2);
    expect(snap.prompt.key).toBe('level_down');
    expect(snap.stats.commands).toBe(4);
    expect(snap.stats.completed).toBe(2);
    expect(snap.stats.violations).toBe(2);
    expect(snap.stats.compliance).toBe(50);
  });

  test('电压封顶 maxVoltage，档位不超过 maxLevel', () => {
    const core = calibrated({ shockVoltage: 10, voltageStep: 10, maxVoltage: 20, reactionSec: 1 });
    core.action('press', { cmd: 'forward' }, 3500);
    const runs = stepLoop(core, 3550, 9600, () => still(), {
      refill: { cmd: 'forward', nextAt: 3900 },
    });
    const shocks = effectsOf(runs, 'device.shock');
    expect(shocks).toHaveLength(6);
    expect(shocks.map((row) => row.voltage)).toEqual([10, 20, 20, 20, 20, 20]);
    const snap = core.snapshot();
    expect(snap.maxLevel).toBe(2);
    expect(snap.level).toBe(2);
    expect(snap.voltage).toBe(20);
  });

  // 1.0.6 起暂停中拒绝手动电击（见 tools/safety.test.cjs）
  test('手动电击：按当前档位、1 秒冷却；暂停中拒绝；未运行拒绝', () => {
    const core = calibrated();
    const first = core.action('shock', {}, 4000);
    expect(first.effects).toEqual([
      { type: 'device.shock', role: 'punish', voltage: 10, durationMs: 1000 },
    ]);
    const cooling = core.action('shock', {}, 4500);
    expect(cooling.effects).toEqual([]);
    const second = core.action('shock', {}, 5000);
    expect(second.effects).toHaveLength(1);
    core.pause(5100);
    const paused = core.action('shock', {}, 6200);
    expect(paused.code).toBe('PAUSED');
    expect(paused.effects).toEqual([]);
    core.stop(7000, 'manual');
    expect(core.action('shock', {}, 7100).code).toBe('NOT_RUNNING');
    expect(core.snapshot().stats.manualShocks).toBe(2);
  });

  test('到时结束：endReason=time、prompt game_end、shock-stop', () => {
    const core = new RcCarCore({ params: { durationMin: 0.1 } });
    core.start(0);
    const runs = stepLoop(core, 50, 6100, () => still());
    const snap = core.snapshot();
    expect(snap.running).toBe(false);
    expect(snap.ended).toBe(true);
    expect(snap.endReason).toBe('time');
    expect(snap.prompt.key).toBe('game_end');
    expect(snap.remainingMs).toBe(0);
    expect(effectsOf(runs, 'device.shock-stop').length).toBeGreaterThanOrEqual(1);
  });

  test('stop 使用给定 endReason，并停止所有判定', () => {
    const core = calibrated();
    const stopped = core.stop(5000, 'operator');
    expect(stopped.snapshot.ended).toBe(true);
    expect(stopped.snapshot.endReason).toBe('operator');
    expect(stopped.snapshot.prompt.key).toBe('game_end');
    const later = core.step({ nowMs: 9000, events: imuEvents(crawling(9000)) });
    expect(later.snapshot.stats.violations).toBe(0);
  });
});

// ---- 断线与唤醒 ----

describe('IMU 断线与唤醒', () => {
  test('IMU 超过 2 秒无数据：sensor_lost，暂停判定不电击', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 4200, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    const runs = stepLoop(core, 4250, 7000, () => null);
    const snap = core.snapshot();
    expect(snap.sensorOnline).toBe(false);
    expect(snap.prompt.key).toBe('sensor_lost');
    expect(snap.stats.violations).toBe(0);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });

  test('nextWakeAtMs 指向最近的截止时间，暂停时为 null', () => {
    const core = new RcCarCore({ params: { calibCountdownSec: 0 } });
    const started = core.start(0);
    // WAIT_CALIB 没有校准截止时间，只有游戏结束时间（默认 15 分钟）
    expect(started.nextWakeAtMs).toBe(15 * 60000);
    core.action('recalibrate', {}, 0);
    expect(core.snapshot().phase).toBe('CALIBRATING');
    expect(core.step({ nowMs: 50, events: [] }).nextWakeAtMs).toBe(CALIB_END_MS);
    stepLoop(core, 100, CALIB_END_MS, () => still());
    const pressed = core.action('press', { cmd: 'forward' }, 3500);
    // 按住重发超时 3500+1200 比反应截止 6500 更早
    expect(pressed.nextWakeAtMs).toBe(4700);
    core.pause(3600);
    expect(core.step({ nowMs: 3700, events: [] }).nextWakeAtMs).toBeNull();
  });
});

// ---- 附加规则：提肛 ----

describe('附加规则：提肛', () => {
  test('压力高于基线+增量：ok，不判违规', () => {
    const core = calibrated({ addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 1 }, { pressure: 10 });
    core.action('press', { cmd: 'forward' }, 3500);
    const runs = stepLoop(core, 3550, 5000, (t) => crawling(t, { pressure: 20 }), {
      refill: { cmd: 'forward', nextAt: 3900 },
    });
    const snap = core.snapshot();
    expect(snap.addon).toMatchObject({ mode: 1, baseline: 10, target: 13, ok: true });
    expect(snap.stats.violations).toBe(0);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });

  test('压力掉下去先 pelvic_remind，宽限后判 pelvic 并电击', () => {
    const core = calibrated({ addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 1 }, { pressure: 10 });
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 4500, (t) => crawling(t, { pressure: 20 }), {
      refill: { cmd: 'forward', nextAt: 3900 },
    });
    const baseSeq = core.snapshot().prompt.seq;
    const runs = stepLoop(core, 4550, 7000, (t) => crawling(t, { pressure: 8 }), {
      refill: { cmd: 'forward', nextAt: 4900 },
    });
    const keys = promptsOf(runs, baseSeq).map((row) => row.key);
    // 本段内先提醒、后违规（prompt 可能被 violation 覆盖，seq 仍递增）
    const snap = core.snapshot();
    expect(snap.lastViolation.reason).toBe('pelvic');
    expect(snap.addon.ok).toBe(false);
    // 第一次违规后再给一个宽限，持续不达标会再判一次
    expect(snap.stats.violations).toBeGreaterThanOrEqual(2);
    expect(effectsOf(runs, 'device.shock').length).toBeGreaterThanOrEqual(2);
    expect(snap.logs.some((row) => row.message.includes('提肛压力低于目标'))).toBe(true);
    expect(keys).toContain('pelvic_remind');
    expect(keys).toContain('violation');
  });

  test('pelvicOnlyMoving：静止低压力不判，开始移动后才提醒并判违规', () => {
    const core = calibrated(
      { addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 0.5, pelvicOnlyMoving: true },
      { pressure: 10 },
    );
    const idleBaseSeq = core.snapshot().prompt.seq;
    const idleRuns = stepLoop(core, 3100, 6000, () => still({ pressure: 5 }));
    expect(core.snapshot().stats.violations).toBe(0);
    expect(promptsOf(idleRuns, idleBaseSeq).map((row) => row.key)).not.toContain('pelvic_remind');
    core.action('press', { cmd: 'forward' }, 6100);
    const baseSeq = core.snapshot().prompt.seq;
    const runs = stepLoop(core, 6150, 7200, (t) => crawling(t, { pressure: 5 }), {
      refill: { cmd: 'forward', nextAt: 6500 },
    });
    const snap = core.snapshot();
    expect(snap.lastViolation.reason).toBe('pelvic');
    const keys = promptsOf(runs, baseSeq).map((row) => row.key);
    expect(keys).toContain('pelvic_remind');
    expect(keys).toContain('violation');
    expect(snap.logs.some((row) => row.message.includes('提肛压力低于目标'))).toBe(true);
  });

  test('附加规则没有 sensor 数据：校准后等 2 秒记警告，addon.ok=null 不电', () => {
    const core = calibrated({ addonMode: 1, pelvicDelta: 3 });
    expect(core.snapshot().addon.ok).toBeNull();
    const runs = stepLoop(core, 3100, 5600, () => still());
    const snap = core.snapshot();
    expect(snap.addon.ok).toBeNull();
    expect(snap.stats.violations).toBe(0);
    expect(snap.logs.some((row) => row.level === 'warn' && row.message.includes('缺少括约肌压力'))).toBe(true);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });
});

// ---- 附加规则：寸止 ----

describe('附加规则：寸止', () => {
  test('到临界电一次并锁存，回落到中间值以下才重新武装', () => {
    const core = calibrated({ addonMode: 2, edgingMid: 8, edgingCritical: 15 }, { pressure: 5 });
    const midRuns = stepLoop(core, 3100, 3500, () => still({ pressure: 10 }));
    expect(core.snapshot().addon).toMatchObject({ mode: 2, edgingPhase: 'MIDDLE', ok: true });
    expect(effectsOf(midRuns, 'device.shock')).toEqual([]);

    const baseSeq = core.snapshot().prompt.seq;
    const edgeRuns = stepLoop(core, 3550, 3900, () => still({ pressure: 16 }));
    expect(core.snapshot().addon.edgingPhase).toBe('EDGING');
    expect(core.snapshot().addon.ok).toBe(false);
    expect(effectsOf(edgeRuns, 'device.shock')).toHaveLength(1);
    expect(core.snapshot().level).toBe(1); // 寸止是附加规则，不升档
    expect(promptsOf(edgeRuns, baseSeq).map((row) => row.key)).toContain('edging_peak');

    const highRuns = stepLoop(core, 3950, 4400, () => still({ pressure: 18 }));
    expect(effectsOf(highRuns, 'device.shock')).toEqual([]); // 锁存中，不重复电

    const calmRuns = stepLoop(core, 4450, 4700, () => still({ pressure: 7 }));
    expect(core.snapshot().addon.edgingPhase).toBe('CALM');
    expect(effectsOf(calmRuns, 'device.shock')).toEqual([]);

    const againRuns = stepLoop(core, 4750, 5100, () => still({ pressure: 16 }));
    expect(effectsOf(againRuns, 'device.shock')).toHaveLength(1);
    expect(core.snapshot().stats.violations).toBe(2);
    expect(core.snapshot().lastViolation.reason).toBe('edging');
  });
});

// ---- 参数 ----

describe('参数', () => {
  test('PARAMS 的键与默认值符合接口约定', () => {
    const defaults = {};
    for (const spec of PARAMS) defaults[spec.key] = spec.default;
    expect(defaults).toEqual({
      durationMin: 15,
      reactionSec: 3,
      turnDeg: 20,
      calibSec: 3,
      calibCountdownSec: 5,
      voiceEnabled: true,
      testMode: false,
      motionAccelStd: 0.15,
      motionGyroDps: 20,
      headingTolerance: 35,
      stopGraceSec: 1.5,
      postureSec: 4,
      standAngleDeg: 55,
      proneAngleDeg: 25,
      shockVoltage: 10,
      voltageStep: 5,
      maxVoltage: 40,
      shockDurationMs: 1000,
      escalation: true,
      deescalateAfter: 5,
      addonMode: 0,
      pelvicDelta: 3,
      pelvicGraceSec: 2,
      pelvicOnlyMoving: false,
      edgingMid: 8,
      edgingCritical: 15,
      turnInvert: false,
    });
    for (const spec of PARAMS) {
      expect(spec.label).toBeTruthy();
      expect(spec.group).toBeTruthy();
      expect(['number', 'boolean']).toContain(spec.type);
      if (spec.type === 'number') {
        expect(spec.min).toBeLessThanOrEqual(spec.default);
        expect(spec.max).toBeGreaterThanOrEqual(spec.default);
      }
    }
  });

  test('setParams 严格校验（INVALID_PARAMS），边界只钳制不取整', () => {
    const core = new RcCarCore();
    expect(core.setParams(null).code).toBe('INVALID_PARAMS');
    expect(core.setParams({ reactionSec: 'abc' }).code).toBe('INVALID_PARAMS');
    expect(core.setParams({ turnInvert: 'yes' }).code).toBe('INVALID_PARAMS');
    expect(core.setParams({}).ok).toBe(true);
    expect(core.setParams({ reactionSec: 2, turnInvert: true, reactionSec2: 1 }).ok).toBe(true);
    expect(core.cfg.reactionSec).toBe(2);
    expect(core.cfg.turnInvert).toBe(true);
    const clamped = core.setParams({ reactionSec: 99, turnDeg: 1, addonMode: 9, durationMin: -5 });
    expect(clamped.ok).toBe(true);
    expect(core.cfg.reactionSec).toBe(10);
    expect(core.cfg.turnDeg).toBe(5);
    expect(core.cfg.addonMode).toBe(2);
    expect(core.cfg.durationMin).toBe(0);
  });

  test('构造参数不严格：非法值回落默认，越界值钳制', () => {
    const core = new RcCarCore({ params: { reactionSec: 'x', turnInvert: 'yes', shockDurationMs: 99999 } });
    expect(core.cfg.reactionSec).toBe(3);
    expect(core.cfg.turnInvert).toBe(false);
    expect(core.cfg.shockDurationMs).toBe(5000);
  });
});

// ---- resolver 加载 ----

describe('gameCoreResolver 加载', () => {
  const tempDirs = [];

  afterAll(() => {
    for (const dir of tempDirs.splice(0)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  });

  test('导出形式满足 resolver（唯一 *Core 命名导出 + 必备方法）', () => {
    const mod = require('../games/rc-car/game-core');
    const coreKeys = Object.keys(mod).filter((key) => /Core$/.test(key));
    expect(coreKeys).toEqual(['RcCarCore']);
    for (const method of ['start', 'step', 'snapshot', 'pause', 'resume', 'stop', 'setParams', 'action']) {
      expect(typeof RcCarCore.prototype[method]).toBe('function');
    }
  });

  test('按真实包 manifest 加载 rc-car 核心（与双端宿主相同的构造函数识别）', () => {
    const core = createCore('rc-car');
    expect(core.snapshot().gameId).toBe('rc-car');
    expect(core.start(0).snapshot.phase).toBe('WAIT_CALIB');
  });

  testHost('PC 宿主按包内 manifest 加载 rc-car 核心并实例化', () => {
    const { GameCoreResolver } = pcRequire('game-runtime/gameCoreResolver');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-car-core-'));
    tempDirs.push(root);
    const dir = path.join(root, 'rc-car');
    fs.mkdirSync(dir, { recursive: true });
    const manifest = {
      id: 'rc-car',
      title: '遥控车',
      version: '1.0.0',
      runtime: 'host',
      events: 'v2',
      core: 'game-core.js',
      devices: [
        { id: 'imu', label: '姿态', capabilities: ['attitude'], required: true },
        { id: 'punish', label: '电击', capabilities: ['shock'], required: true },
        { id: 'sensor', label: '压力', capabilities: ['sphincterPressure'], required: false },
      ],
      params: PARAMS,
    };
    const html = `<!doctype html><html><body><script type="application/json" id="game-manifest">${JSON.stringify(manifest)}</script></body></html>`;
    fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
    fs.copyFileSync(CORE_PATH, path.join(dir, 'game-core.js'));
    const row = {
      id: 'rc-car',
      title: '遥控车',
      version: '1.0.0',
      folder: 'rc-car',
      gamePath: '/games/rc-car/index.html',
    };
    const resolver = new GameCoreResolver({
      getGameById: (id) => (id === 'rc-car' ? row : null),
      listGames: () => [row],
      getGameRoot: () => root,
      getCacheRoot: () => path.join(root, 'cache'),
      now: () => 0,
    });
    expect(resolver.isHostGame('rc-car')).toBe(true);
    const core = resolver.createCore('rc-car');
    expect(core.snapshot().gameId).toBe('rc-car');
    const started = core.start(0);
    expect(started.ok).toBe(true);
    expect(started.snapshot.phase).toBe('WAIT_CALIB');
  });

  // 真实游戏包由页面子任务并行编写：文件可能还没写完（manifest 不完整/JSON 非法），
  // 这种情况下跳过并给出明确说明，而不是把别人的中间状态算成核心回归。
  const realIndex = path.join(CORE_DIR, 'index.html');
  let realManifest = null;
  try {
    const html = fs.readFileSync(realIndex, 'utf8');
    const match = html.match(/<script[^>]*\bid\s*=\s*["\']game-manifest["\'][^>]*>([\s\S]*?)<\/script>/i);
    if (match) realManifest = JSON.parse(match[1]);
  } catch (_) {
    realManifest = null;
  }
  const realCase = realManifest ? test : test.skip;
  realCase(
    realManifest
      ? '真实游戏包 games/rc-car 可被宿主加载，参数键与核心一致'
      : '真实游戏包 index.html 尚未完成（manifest 缺失或不是合法 JSON），跳过 resolver 真实包加载测试',
    () => {
      expect(realManifest.id).toBe('rc-car');
      expect(realManifest.runtime).toBe('host');
      expect(realManifest.events).toBe('v2');
      const manifestKeys = (realManifest.params || []).map((spec) => spec.key).sort();
      const coreKeys = PARAMS.map((spec) => spec.key).sort();
      expect(manifestKeys).toEqual(coreKeys);
      // 未设置 PC_BACKEND_DIR 时用与双端宿主相同的规则直接加载
      const resolver = pcHostAvailable ? pcRequire('game-runtime/gameCoreResolver') : { clearCache() {}, createCore };
      resolver.clearCache();
      const core = resolver.createCore('rc-car');
      expect(core.snapshot().gameId).toBe('rc-car');
      expect(typeof core.start).toBe('function');
    },
  );
});

// ---- 暂停 ----

describe('暂停', () => {
  test('暂停期间不判定，继续后窗口重新起算，不按过期截止时间立刻电击', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    core.pause(3600);
    // 暂停跨过原来的反应截止时间（6500），期间即使无动作也不判
    const pausedRuns = stepLoop(core, 3650, 7000, () => still());
    expect(core.snapshot().stats.violations).toBe(0);
    expect(effectsOf(pausedRuns, 'device.shock')).toEqual([]);
    // 继续后重新给 reactionSec，静止到 10000 才判 no-start
    core.resume(7050);
    expect(core.snapshot().paused).toBe(false);
    const runs = stepLoop(core, 7100, 10100, () => still(), {
      refill: { cmd: 'forward', nextAt: 7500 },
    });
    expect(core.snapshot().lastViolation.reason).toBe('no-start');
    expect(effectsOf(runs, 'device.shock')).toHaveLength(1);
  });
});

// ---- 评审修复（2026-10-27） ----

describe('评审修复', () => {
  test('按下前进 2 秒就松开且没动：中性，不算完成、不算违规、不降档', () => {
    const core = calibrated({ deescalateAfter: 1 });
    core.rt.level = 3;
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 5400, () => still(), { refill: { cmd: 'forward', nextAt: 3900 } });
    core.action('release', { cmd: 'forward' }, 5450);
    stepLoop(core, 5500, 8000, () => still());
    const snap = core.snapshot();
    expect(snap.stats.completed).toBe(0);
    expect(snap.stats.violations).toBe(0);
    expect(snap.stats.violatedCommands).toBe(0);
    expect(snap.level).toBe(3);
  });

  test('爬过判定后松开但还在爬：not-stopped 违规，不算完成', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 8000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    core.action('release', { cmd: 'forward' }, 8050);
    stepLoop(core, 8100, 10500, (t) => crawling(t));
    const snap = core.snapshot();
    expect(snap.lastViolation.reason).toBe('not-stopped');
    expect(snap.stats.completed).toBe(0);
    expect(snap.stats.violatedCommands).toBe(1);
    expect(snap.stats.compliance).toBe(0);
  });

  test('爬过判定后松开并停下：完成', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 8000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    core.action('release', { cmd: 'forward' }, 8050);
    stepLoop(core, 8100, 11000, () => still());
    const snap = core.snapshot();
    expect(snap.stats.completed).toBe(1);
    expect(snap.stats.violations).toBe(0);
    expect(snap.stats.compliance).toBe(100);
  });

  test('校准期间按方向键被忽略，校准照常完成', () => {
    const core = new RcCarCore({ params: { calibCountdownSec: 0 } });
    core.start(0);
    core.action('recalibrate', {}, 0);
    stepLoop(core, 50, 1000, () => still());
    const res = core.action('press', { cmd: 'left' }, 1050);
    expect(res.ok).toBe(true);
    expect(res.snapshot.phase).toBe('CALIBRATING');
    expect(res.snapshot.command).toBeNull();
    stepLoop(core, 1100, CALIB_END_MS + 100, () => still());
    expect(core.snapshot().phase).toBe('STOPPED');
  });

  test('校准期间 IMU 断线：顺延到恢复后再采满 calibSec', () => {
    const core = new RcCarCore({ params: { calibCountdownSec: 0 } });
    core.start(0);
    core.action('recalibrate', {}, 0);
    stepLoop(core, 50, 300, () => still());
    stepLoop(core, 350, 3000, () => null); // 断线
    expect(core.snapshot().sensorOnline).toBe(false);
    expect(core.snapshot().phase).toBe('CALIBRATING');
    stepLoop(core, 3050, 5000, () => still());
    expect(core.snapshot().phase).toBe('CALIBRATING');
    stepLoop(core, 5050, 6200, () => still());
    expect(core.snapshot().phase).toBe('STOPPED');
  });

  test('附加规则开启时开局把 sensor 上报间隔调到 100ms', () => {
    const core = new RcCarCore({ params: { addonMode: 1 } });
    const res = core.start(0);
    expect(res.effects).toContainEqual({ type: 'device.set-report-delay', role: 'sensor', ms: 100 });
    const off = new RcCarCore().start(0);
    expect(off.effects.filter((e) => e.role === 'sensor')).toHaveLength(0);
  });

  test('校准后才来的压力：收约 1 秒样本后定基线，提肛规则生效', () => {
    const core = calibrated({ addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 1 });
    expect(core.snapshot().addon.state).toBe('waiting');
    stepLoop(core, 3050, 4500, () => still({ pressure: 5 }));
    let snap = core.snapshot();
    expect(snap.addon.state).toBe('active');
    expect(snap.addon.baseline).toBeCloseTo(5, 1);
    stepLoop(core, 4550, 7000, () => still({ pressure: 5 }));
    snap = core.snapshot();
    expect(snap.stats.violations).toBeGreaterThan(0);
    expect(snap.lastViolation.reason).toBe('pelvic');
  });

  test('一直没有压力数据：addon.state = no-sensor，不电击', () => {
    const core = calibrated({ addonMode: 1 });
    stepLoop(core, 3050, 7000, () => still());
    const snap = core.snapshot();
    expect(snap.addon.state).toBe('no-sensor');
    expect(snap.stats.shocks).toBe(0);
  });

  test('暂停中按方向键和手动电击都返回 PAUSED', () => {
    const core = calibrated();
    core.pause(3100);
    const res = core.action('press', { cmd: 'forward' }, 3200);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('PAUSED');
    const shock = core.action('shock', {}, 3300);
    expect(shock.ok).toBe(false);
    expect(shock.code).toBe('PAUSED');
    expect(shock.effects.some((e) => e.type === 'device.shock')).toBe(false);
  });

  test('附加规则违规后，动作判定通过也不把指令状态改回 ok', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    core.rt.command.violated = true;
    core.rt.command.status = 'violating';
    stepLoop(core, 3550, 7000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    expect(core.snapshot().command.status).toBe('violating');
  });

  test('参数组合：起始电压高于最高电压按最高算；每档增量 0 只有 1 档', () => {
    const a = new RcCarCore({ params: { shockVoltage: 50, maxVoltage: 20 } });
    a.start(0);
    expect(a.snapshot().maxLevel).toBe(1);
    expect(a.snapshot().voltage).toBe(20);
    const b = new RcCarCore({ params: { voltageStep: 0 } });
    b.start(0);
    expect(b.snapshot().maxLevel).toBe(1);
  });
});

// ---- v1.0.2：起趴姿态、动作阈值与急停 ----

function tiltedSample(tiltDeg, yawDeg = 0, extra = {}) {
  const { quatMul } = require('../games/rc-car/game-core');
  const halfYaw = (yawDeg * Math.PI) / 360;
  const halfPitch = (tiltDeg * Math.PI) / 360;
  const qYaw = { w: Math.cos(halfYaw), x: 0, y: 0, z: Math.sin(halfYaw) };
  const qPitch = { w: Math.cos(halfPitch), x: Math.sin(halfPitch), y: 0, z: 0 };
  const q = quatMul(qYaw, qPitch);
  const rad = (tiltDeg * Math.PI) / 180;
  return {
    quatRaw: int16Hex([q.w * 32767, q.x * 32767, q.y * 32767, q.z * 32767]),
    accel: [0, 9.8 * Math.sin(rad), 9.8 * Math.cos(rad)],
    gyro: [0, 0, 0.2],
    ...extra,
  };
}

function tiltedEvents(sample) {
  const rows = [
    prop('quat', sample.quatRaw || quatHex(sample.deg || 0)),
    prop('accel', vecHex(sample.accel || [0, 0, 9.8], ACCEL_SCALE)),
    prop('gyro', vecHex(sample.gyro || [0, 0, 0.2], GYRO_SCALE)),
  ];
  if (sample.pressure != null) rows.push(prop('pressure', sample.pressure));
  return rows;
}

function stepTilted(core, fromMs, toMs, sampleAt) {
  const runs = [];
  for (let t = fromMs; t <= toMs; t += STEP_MS) {
    const sample = sampleAt ? sampleAt(t) : null;
    const result = core.step({ nowMs: t, events: sample ? tiltedEvents(sample) : [] });
    runs.push({ ts: t, result });
  }
  return runs;
}

describe('v1.0.2 起趴姿态、动作限制与急停', () => {
  test('核心与 manifest 版本号一致，manifest 与 PARAMS 完全对齐且遵循只折叠不隐藏', () => {
    const { VERSION } = require('../games/rc-car/game-core');
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    const html = fs.readFileSync(path.join(CORE_DIR, 'index.html'), 'utf8');
    const match = html.match(/<script[^>]*\bid\s*=\s*["']game-manifest["'][^>]*>([\s\S]*?)<\/script>/i);
    expect(match).toBeTruthy();
    const manifest = JSON.parse(match[1]);
    expect(manifest.version).toBe(VERSION);
    const standardGroups = new Set(['core', 'difficulty', 'punish', 'reward', 'device', 'advanced', 'other']);
    for (const spec of [...PARAMS, ...manifest.params]) {
      expect(spec.hidden).toBeUndefined();
      expect(standardGroups.has(spec.group)).toBe(true);
    }
    const coreByKey = Object.fromEntries(PARAMS.map((p) => [p.key, p]));
    const byKey = Object.fromEntries(manifest.params.map((p) => [p.key, p]));
    for (const key of ['addonMode', 'pelvicDelta', 'pelvicGraceSec', 'pelvicOnlyMoving', 'edgingMid', 'edgingCritical']) {
      expect(coreByKey[key]).toMatchObject({ group: 'device', device: 'sensor' });
      expect(byKey[key]).toMatchObject({ group: 'device', device: 'sensor' });
    }
    expect(byKey.motionAccelStd).toMatchObject({ default: 0.15, min: 0.05, max: 5, step: 0.05, group: 'difficulty' });
    expect(byKey.postureSec).toMatchObject({ default: 4, min: 1, max: 15, step: 0.5, unit: '秒', group: 'difficulty', label: '起趴时限' });
    expect(byKey.calibCountdownSec).toMatchObject({
      default: 5, min: 0, max: 15, step: 1, unit: '秒', group: 'core', label: '校准倒计时',
    });
    expect(coreByKey.calibCountdownSec).toMatchObject({
      default: 5, min: 0, max: 15, step: 1, group: 'core', label: '校准倒计时',
    });
    expect(byKey.standAngleDeg).toMatchObject({ default: 55, min: 35, max: 85, step: 1, unit: '°', group: 'difficulty', label: '直立判定角' });
    expect(byKey.proneAngleDeg).toMatchObject({ default: 25, min: 10, max: 45, step: 1, unit: '°', group: 'difficulty', label: '趴下判定角' });
    expect(manifest.i18n.en.params).toMatchObject({
      postureSec: 'Posture time',
      standAngleDeg: 'Stand angle',
      proneAngleDeg: 'Prone angle',
    });
  });

  test('点按 stand 与 prone：release/keepalive 不取消窗口也不播 cmd_stop，达标即完成并给停止缓冲', () => {
    const core = calibrated({ postureSec: 4, standAngleDeg: 55, proneAngleDeg: 25 });
    expect(core.snapshot().posture).toBe('prone');
    expect(core.snapshot().tiltDeg).toBe(0);

    // 已在 prone 时点 prone 被忽略
    const ignoredProne = core.action('press', { cmd: 'prone' }, 3100);
    expect(ignoredProne.snapshot.stats.commands).toBe(0);

    // 点按 stand：发 cmd_stand，进入 POSTURE，release 与超过 1200ms 不取消窗口也不播 cmd_stop
    const standRes = core.action('press', { cmd: 'stand' }, 3500);
    expect(standRes.snapshot.prompt.key).toBe('cmd_stand');
    expect(standRes.snapshot.phase).toBe('POSTURE');
    expect(standRes.snapshot.command).toMatchObject({ cmd: 'stand', held: false, targetDeg: 55 });
    const relStand = core.action('release', { cmd: 'stand' }, 3600);
    expect(relStand.snapshot.phase).toBe('POSTURE');
    expect(relStand.snapshot.prompt.key).toBe('cmd_stand');

    // 超过 1200ms 仍在站起（2 秒内从 0° 升到 70°）
    const standRuns = stepTilted(core, 3650, 5600, (t) => {
      const progress = Math.min(1, (t - 3500) / 1800);
      return tiltedSample(70 * progress, 0, { gyro: progress < 1 ? [25, 0, 0] : [0, 0, 0.2] });
    });
    expect(promptsOf(standRuns, standRes.snapshot.prompt.seq).map((p) => p.key)).not.toContain('cmd_stop');
    let snap = core.snapshot();
    expect(snap.posture).toBe('standing');
    expect(snap.phase).toBe('STOPPED');
    expect(snap.stats.completed).toBe(1);
    expect(snap.stats.violations).toBe(0);
    expect(snap.tiltDeg).toBeGreaterThanOrEqual(55);

    // 缓冲期内平息动作不判 not-stopped；已在 standing 时重复 stand 被忽略
    stepTilted(core, 5650, 7500, () => tiltedSample(70));
    expect(core.snapshot().stats.violations).toBe(0);
    core.action('press', { cmd: 'stand' }, 7600);
    expect(core.snapshot().stats.commands).toBe(1);

    // 点按 prone：发 cmd_prone，趴回到 <=25° 完成并回到 prone
    const proneRes = core.action('press', { cmd: 'prone' }, 8000);
    expect(proneRes.snapshot.prompt.key).toBe('cmd_prone');
    expect(proneRes.snapshot.phase).toBe('POSTURE');
    expect(proneRes.snapshot.command.targetDeg).toBe(25);
    core.action('release', { cmd: 'prone' }, 8100);
    stepTilted(core, 8150, 10200, (t) => {
      const progress = Math.min(1, (t - 8000) / 1600);
      return tiltedSample(70 * (1 - progress));
    });
    snap = core.snapshot();
    expect(snap.posture).toBe('prone');
    expect(snap.phase).toBe('STOPPED');
    expect(snap.stats.commands).toBe(2);
    expect(snap.stats.completed).toBe(2);
    expect(snap.stats.violations).toBe(0);
  });

  test('起趴超时触发 posture-timeout 并续开窗口；违规后达标切换姿态但不计完成', () => {
    const core = calibrated({ postureSec: 2 });
    core.action('press', { cmd: 'stand' }, 3500);
    // 连续两个 2s 窗口不动 → 两次 posture-timeout，但 violatedCommands 只记 1 条
    const timeoutRuns = stepTilted(core, 3550, 7600, () => tiltedSample(5));
    let snap = core.snapshot();
    expect(snap.lastViolation.reason).toBe('posture-timeout');
    expect(snap.phase).toBe('POSTURE');
    expect(snap.command.status).toBe('violating');
    expect(snap.stats.violations).toBe(2);
    expect(snap.stats.violatedCommands).toBe(1);
    expect(effectsOf(timeoutRuns, 'device.shock')).toHaveLength(2);

    // 第 3 个窗口内终于站直：切换为 standing、回到 STOPPED，但不算 completed
    stepTilted(core, 7650, 9000, () => tiltedSample(70));
    snap = core.snapshot();
    expect(snap.posture).toBe('standing');
    expect(snap.phase).toBe('STOPPED');
    expect(snap.command).toBeNull();
    expect(snap.stats.completed).toBe(0);
  });

  test('直立姿态下禁止 forward/backward，但允许 left/right 原地转向并正常判定', () => {
    const core = calibrated({ turnDeg: 20, reactionSec: 3 });
    core.action('press', { cmd: 'stand' }, 3500);
    stepTilted(core, 3550, 4800, () => tiltedSample(70));
    expect(core.snapshot().posture).toBe('standing');
    expect(core.snapshot().stats.commands).toBe(1);

    // 直立下按 forward / backward 被忽略
    core.action('press', { cmd: 'forward' }, 5000);
    core.action('press', { cmd: 'backward' }, 5100);
    expect(core.snapshot().stats.commands).toBe(1);
    expect(core.snapshot().command).toBeNull();

    // 直立下点按 left 原地左转 25° 正常完成
    const turnRes = core.action('press', { cmd: 'left' }, 5500);
    expect(turnRes.snapshot.phase).toBe('TURNING');
    core.action('release', { cmd: 'left' }, 5600);
    stepTilted(core, 5650, 8600, (t) => tiltedSample(70, Math.min(25, (t - 5500) * 0.02)));
    const snap = core.snapshot();
    expect(snap.posture).toBe('standing');
    expect(snap.phase).toBe('STOPPED');
    expect(snap.stats.commands).toBe(2);
    expect(snap.stats.completed).toBe(2);
    expect(snap.stats.violations).toBe(0);
  });

  test('姿态保持：直立偷蹲（<40°）与趴姿擅自站起（>45°）判 posture-broken 且带 reactionSec 冷却', () => {
    const core = calibrated({ reactionSec: 3, standAngleDeg: 55, proneAngleDeg: 25 });
    // 1) 趴姿下擅自站起 > 45°
    const proneBreakRuns = stepTilted(core, 3500, 7000, () => tiltedSample(52));
    expect(core.snapshot().lastViolation.reason).toBe('posture-broken');
    // ~3.5s 跨度内：首帧触发 1 次 + 3s 冷却后触发第 2 次，不会每帧连发
    expect(effectsOf(proneBreakRuns, 'device.shock')).toHaveLength(2);

    // 回到趴姿后站起至 standing
    stepTilted(core, 7050, 8000, () => tiltedSample(5));
    core.action('press', { cmd: 'stand' }, 8100);
    stepTilted(core, 8150, 9200, () => tiltedSample(70));
    expect(core.snapshot().posture).toBe('standing');

    // 2) 直立下偷蹲 < 40°（例如蹲到 30°）
    const standBreakRuns = stepTilted(core, 9500, 13000, () => tiltedSample(30));
    expect(core.snapshot().lastViolation.reason).toBe('posture-broken');
    expect(effectsOf(standBreakRuns, 'device.shock')).toHaveLength(2);
  });

  test('校准结束尚无 accel 时在首个非空 accel 补记基线；重新校准重置为 prone', () => {
    const core = new RcCarCore({ params: { calibSec: 2, calibCountdownSec: 0 } });
    core.start(0);
    core.action('recalibrate', {}, 0);
    // 校准期只送 quat + gyro（无 accel）
    for (let t = 50; t <= 2000; t += 50) {
      core.step({ nowMs: t, events: [prop('quat', quatHex(0)), prop('gyro', vecHex([0, 0, 0.1], GYRO_SCALE))] });
    }
    expect(core.snapshot().phase).toBe('STOPPED');
    expect(core.rt.baseline.gravity).toBeNull();
    // 首个 accel 到达即补记基线
    core.step({ nowMs: 2050, events: imuEvents(still()) });
    expect(core.rt.baseline.gravity).not.toBeNull();
    expect(core.snapshot().tiltDeg).toBe(0);

    // 切到 standing 后点 recalibrate → 回到 prone 与 CALIBRATING
    core.action('press', { cmd: 'stand' }, 2100);
    stepTilted(core, 2150, 3200, () => tiltedSample(70));
    expect(core.snapshot().posture).toBe('standing');
    core.action('recalibrate', {}, 3300);
    expect(core.snapshot().phase).toBe('CALIBRATING');
    expect(core.snapshot().posture).toBe('prone');
  });

  test('motionAccelStd=0.15：纯加速度轻微爬行（std≈0.25）判在动，细微挪动（std≈0.08）仍算静止', () => {
    const core = calibrated();
    expect(core.cfg.motionAccelStd).toBe(0.15);
    // 仅加速度波动 ±0.36（std≈0.25 > 0.15），角速度为 0
    stepLoop(core, 3100, 4200, (t) => still({ accel: [0, 0, 9.8 + 0.36 * Math.sin(t / 90)], gyro: [0, 0, 0] }));
    expect(core.snapshot().motion.moving).toBe(true);
    // 微小晃动 ±0.11（std≈0.08 < 0.15），角速度为 0
    stepLoop(core, 4250, 5400, (t) => still({ accel: [0, 0, 9.8 + 0.11 * Math.sin(t / 90)], gyro: [0, 0, 0] }));
    expect(core.snapshot().motion.moving).toBe(false);
  });

  test('急停 action("stop")：任意运行阶段（含校准/暂停/起趴）立即断电并结束本局', () => {
    for (const setup of [
      (c) => { c.start(0); },
      (c) => { c.start(0); c.pause(500); },
      (c) => {
        c.start(0);
        c.action('recalibrate', {}, 0);
        stepLoop(c, 50, CALIB_END_MS, () => still());
        c.action('press', { cmd: 'stand' }, 3200);
      },
    ]) {
      const core = new RcCarCore({ params: { calibCountdownSec: 0 } });
      setup(core);
      const res = core.action('stop', {}, 4000);
      expect(res.ok).toBe(true);
      expect(res.effects).toContainEqual({ type: 'device.shock-stop', role: 'punish' });
      expect(res.snapshot.running).toBe(false);
      expect(res.snapshot.ended).toBe(true);
      expect(res.snapshot.endReason).toBe('action');
      expect(res.snapshot.prompt.key).toBe('game_end');
    }
  });

  test('页面与 i18n：包含起趴按钮、姿态倾角 HUD 与红急停按钮，且中英词条齐全', () => {
    const html = fs.readFileSync(path.join(CORE_DIR, 'index.html'), 'utf8');
    const gameJs = fs.readFileSync(path.join(CORE_DIR, 'game.js'), 'utf8');
    const i18nJs = fs.readFileSync(path.join(CORE_DIR, 'i18n.js'), 'utf8');
    for (const id of ['standBtn', 'proneBtn', 'stopBtn', 'postureValue', 'tiltValue', 'tilePosture', 'tileTilt', 'dtPosture', 'dtTilt']) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(gameJs).toContain('KeyE');
    expect(gameJs).toContain('KeyC');
    expect(gameJs).toContain('Escape');
    expect(gameJs).toContain("cmd_stand: '立起来'");
    expect(gameJs).toContain("cmd_prone: '爬下'");
    const registered = [];
    const vm = require('vm');
    vm.runInNewContext(i18nJs, { GameI18n: { register: (dict) => registered.push(dict) } });
    expect(registered).toHaveLength(1);
    expect(registered[0].en).toMatchObject({
      '起趴中': 'Changing posture',
      '趴姿': 'Prone',
      '直立': 'Standing',
      '立起来': 'Stand up',
      '爬下': 'Get down',
      '急停': 'E-Stop',
      '等待校准': 'Waiting for calibration',
      '开始校准': 'Start calibration',
      '请先校准': 'Calibrate first',
      '{n} 秒后开始校准，请趴好别动': 'Calibration starts in {n}s. Get down and hold still.',
    });
    expect(html).toContain('"key": "calibCountdownSec"');
  });

  test('game.js 运行时交互：A/B 两端急停与 Escape、起趴点按 E/C、直立锁前后键、姿态倾角渲染', () => {
    const gameJs = fs.readFileSync(path.join(CORE_DIR, 'game.js'), 'utf8');
    const vm = require('vm');

    function mountGame(mode) {
      const docListeners = {};
      const winListeners = {};
      const elements = new Map();
      const cmdBtns = ['forward', 'backward', 'left', 'right', 'stand', 'prone'].map((cmd) => {
        const listeners = {};
        const classes = new Set();
        const btn = {
          tagName: 'BUTTON',
          disabled: true,
          textContent: '',
          innerHTML: '',
          style: {},
          classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
            contains: (c) => classes.has(c),
          },
          getAttribute: (k) => (k === 'data-cmd' ? cmd : null),
          setAttribute: () => {},
          setPointerCapture: () => {},
          addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
          trigger: (ev, payload = {}) => (listeners[ev] || []).forEach((fn) => fn({ preventDefault: () => {}, ...payload })),
        };
        if (cmd === 'stand') elements.set('#standBtn', btn);
        if (cmd === 'prone') elements.set('#proneBtn', btn);
        return btn;
      });

      function makeEl(id) {
        if (elements.has(id)) return elements.get(id);
        const listeners = {};
        const classes = new Set();
        const el = {
          tagName: id.endsWith('Btn') ? 'BUTTON' : 'DIV',
          disabled: false,
          textContent: '',
          innerHTML: '',
          className: '',
          style: {},
          appendChild: () => {},
          setAttribute: () => {},
          getAttribute: () => null,
          closest: () => ({ setAttribute: () => {} }),
          classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
            contains: (c) => classes.has(c),
          },
          addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
          click: () => (listeners.click || []).forEach((fn) => fn({ preventDefault: () => {}, detail: 1 })),
        };
        elements.set(id, el);
        return el;
      }

      ['#stopBtn', '#pauseBtn', '#recalBtn', '#shockBtn', '#postureValue', '#tiltValue', '#tilePosture', '#tileTilt', '#dtPosture', '#dtTilt', '#dirPanel', '#promptBanner', '#promptText', '#connText', '#phaseText', '#modeText'].forEach(makeEl);

      const sent = [];
      let snapshotCb = null;
      const bridge = {
        mode,
        onSnapshot: (cb) => { snapshotCb = cb; },
        sendAction: (action, payload) => { sent.push({ action, payload }); return Promise.resolve(); },
        start: () => {},
      };
      const context = {
        window: {
          GameRuntimeBridge: bridge,
          addEventListener: (ev, fn) => { (winListeners[ev] = winListeners[ev] || []).push(fn); },
          matchMedia: () => ({ matches: true }),
        },
        GameI18n: { t: (zh) => zh, locale: () => 'zh', apply: () => {} },
        document: {
          readyState: 'complete',
          hidden: false,
          createElement: () => makeEl('dyn-' + Math.random()),
          createElementNS: () => makeEl('svg-' + Math.random()),
          querySelector: (sel) => makeEl(sel),
          querySelectorAll: (sel) => (sel === '[data-cmd]' ? cmdBtns : []),
          addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
          removeEventListener: () => {},
        },
        Audio: function Audio() { return { addEventListener: () => {}, removeEventListener: () => {}, play: () => Promise.resolve(), pause: () => {} }; },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        Date,
        Math,
        Number,
        String,
        Object,
        Array,
        console,
      };
      context.window.document = context.document;
      vm.runInNewContext(gameJs, context);
      return {
        sent,
        elements,
        cmdByName: Object.fromEntries(cmdBtns.map((b) => [b.getAttribute('data-cmd'), b])),
        push: (status, snap) => snapshotCb(status, snap),
        keyDown: (code) => (docListeners.keydown || []).forEach((fn) => fn({ code, key: code, repeat: false, target: { tagName: 'BODY' }, preventDefault: () => {} })),
      };
    }

    // 1) B 端（host）：校准中即可点击 #stopBtn 急停
    const hostApp = mountGame('host');
    hostApp.push({ active: true }, { running: true, ended: false, paused: false, phase: 'CALIBRATING', posture: 'prone', tiltDeg: 1.2, startedAtMs: 100 });
    expect(hostApp.elements.get('#stopBtn').disabled).toBe(false);
    hostApp.elements.get('#stopBtn').click();
    expect(hostApp.sent).toContainEqual({ action: 'stop', payload: {} });

    // 2) A 端（remote）：趴姿/直立切换时按钮状态、E/C 点按、直立禁前后键、Escape 急停
    const remoteApp = mountGame('remote');
    const cmdDisabled = (cmd) => remoteApp.cmdByName[cmd].classList.contains('is-disabled');
    remoteApp.push({ authorized: true }, { running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'prone', tiltDeg: 3.4, startedAtMs: 200 });
    expect(cmdDisabled('stand')).toBe(false);
    expect(cmdDisabled('prone')).toBe(true);
    expect(cmdDisabled('forward')).toBe(false);
    expect(remoteApp.elements.get('#postureValue').textContent).toBe('趴姿');
    expect(remoteApp.elements.get('#tiltValue').textContent).toBe('3.4°');

    remoteApp.keyDown('KeyE');
    expect(remoteApp.sent[remoteApp.sent.length - 1]).toEqual({ action: 'press', payload: { cmd: 'stand', seq: 1 } });

    // 进入直立：forward/backward/stand 禁用，W/S 按键仍会发 press 但带提示，left 与 prone 可用
    remoteApp.push({ authorized: true }, { running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'standing', tiltDeg: 70.5, startedAtMs: 200 });
    expect(cmdDisabled('forward')).toBe(true);
    expect(cmdDisabled('backward')).toBe(true);
    expect(cmdDisabled('stand')).toBe(true);
    expect(cmdDisabled('left')).toBe(false);
    expect(cmdDisabled('prone')).toBe(false);
    expect(remoteApp.elements.get('#postureValue').textContent).toBe('直立');
    expect(remoteApp.elements.get('#tiltValue').textContent).toBe('70.5°');
    expect(remoteApp.elements.get('#dtPosture').textContent).toBe('直立');
    expect(remoteApp.elements.get('#dtTilt').textContent).toBe('70.5°');

    const countBefore = remoteApp.sent.length;
    remoteApp.keyDown('KeyW');
    remoteApp.keyDown('ArrowDown');
    expect(remoteApp.sent).toHaveLength(countBefore + 2);
    expect(remoteApp.sent[remoteApp.sent.length - 1]).toEqual({
      action: 'press-ignored', payload: { cmd: 'backward', reason: 'standing' },
    });
    expect(remoteApp.elements.get('#toast').textContent).toBe('直立时不能爬行');

    remoteApp.keyDown('KeyC');
    expect(remoteApp.sent[remoteApp.sent.length - 1]).toEqual({ action: 'press', payload: { cmd: 'prone', seq: 2 } });

    remoteApp.keyDown('Escape');
    expect(remoteApp.sent[remoteApp.sent.length - 1]).toEqual({ action: 'stop', payload: {} });

    // 3) v1.0.11：远程端在 WAIT_CALIB 也能看到并点到「开始校准」，倒计时与基准失效提示可见
    remoteApp.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      tiltDeg: 0, startedAtMs: 300, calibInvalidTiltDeg: null,
    });
    expect(remoteApp.elements.get('#recalBtn').disabled).toBe(false);
    expect(remoteApp.elements.get('#recalBtn').textContent).toBe('开始校准');
    expect(remoteApp.elements.get('#phaseText').textContent).toBe('等待校准');
    expect(remoteApp.elements.get('#promptText').textContent).toContain('准备好后点「开始校准」');
    expect(cmdDisabled('forward')).toBe(true);
    expect(cmdDisabled('stand')).toBe(true);
    expect(remoteApp.elements.get('#shockBtn').disabled).toBe(true);
    remoteApp.elements.get('#recalBtn').click();
    expect(remoteApp.sent[remoteApp.sent.length - 1]).toEqual({ action: 'recalibrate', payload: {} });

    remoteApp.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'COUNTDOWN', posture: 'prone',
      tiltDeg: 0, startedAtMs: 300, calibCountdownRemainMs: 4200,
    });
    expect(remoteApp.elements.get('#recalBtn').textContent).toBe('重新校准');
    expect(remoteApp.elements.get('#promptText').textContent).toContain('秒后开始校准');
    expect(cmdDisabled('forward')).toBe(true);

    remoteApp.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      tiltDeg: 0, startedAtMs: 300, calibInvalidTiltDeg: 167.2,
    });
    expect(remoteApp.elements.get('#promptText').textContent).toContain('姿态和校准时相差太大');

    // 倾角与基准相差过大（含未满 1 秒）时电击按钮禁用
    remoteApp.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'prone',
      tiltDeg: 0, startedAtMs: 300, calibTiltOver: true,
    });
    expect(remoteApp.elements.get('#shockBtn').disabled).toBe(true);
    remoteApp.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'prone',
      tiltDeg: 167.1, startedAtMs: 300, calibTiltOver: false,
    });
    expect(remoteApp.elements.get('#shockBtn').disabled).toBe(true);
  });
});

// ---- v1.0.3：压力传感器断线隔离与快速切向防误判 ----

describe('v1.0.3 传感器断线与快速切换方向修复', () => {
  // 1.0.6 起任一已映射设备断开即结束本局（宿主复位全部映射设备），不再断线续玩
  test('提肛模式：压力传感器断线立即结束本局并停电，之后不再电击', () => {
    const core = calibrated({ addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 2 }, { pressure: 10 });
    // 先送一次低压力（8 < 13），开始计时但尚未到 2 秒宽限
    stepLoop(core, 3050, 3500, () => still({ pressure: 8 }));
    expect(core.snapshot().stats.violations).toBe(0);
    expect(core.snapshot().addon.pressure).toBe(8);

    const discRes = core.step({
      nowMs: 3550,
      events: [
        ...imuEvents(still()),
        { type: 'device-event', role: 'sensor', deviceId: 'dev-1', name: 'disconnected', payload: {} },
      ],
    });
    expect(discRes.snapshot.running).toBe(false);
    expect(core.rt.endReason).toBe('disconnected');
    expect(discRes.effects).toContainEqual({ type: 'device.shock-stop', role: 'punish' });

    const offlineRuns = stepLoop(core, 3600, 13600, () => still());
    expect(effectsOf(offlineRuns, 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.shocks).toBe(0);
  });

  test('同设备多角色：空压力值不当作 0 kPa，断线（role=imu）结束本局', () => {
    const core = calibrated({ addonMode: 2, edgingMid: 8, edgingCritical: 15 }, { pressure: 5 });
    // 同一个 deviceId 同时发 IMU 和压力
    core.step({
      nowMs: 3050,
      events: [
        ...imuEvents(still()).map((e) => ({ ...e, deviceId: 'combo-1' })),
        { type: 'device-property', role: 'imu', deviceId: 'combo-1', name: 'pressure', value: 12 },
      ],
    });
    expect(core.snapshot().addon.edgingPhase).toBe('MIDDLE');

    // 收到 null / '' / 空白 / 空数组压力属性：忽略，不当成 0 kPa 覆盖，也不覆盖已绑定的 deviceId
    core.step({
      nowMs: 3100,
      events: [
        ...imuEvents(still()).map((e) => ({ ...e, deviceId: 'combo-1' })),
        { type: 'device-property', role: 'imu', deviceId: 'bad-dev', name: 'pressure', value: null },
        { type: 'device-property', role: 'imu', deviceId: 'bad-dev', name: 'pressure', value: '   ' },
        { type: 'device-property', role: 'imu', deviceId: 'bad-dev', name: 'pressure', value: [] },
      ],
    });
    expect(core.snapshot().addon.pressure).toBe(12);

    // 该设备断开（只带 role='imu'）：1.0.6 起直接结束本局并停电；重连 seed 不会重新开局或误电
    const disc = core.step({
      nowMs: 3150,
      events: [{ type: 'device-event', role: 'imu', deviceId: 'combo-1', name: 'disconnected', payload: {} }],
    });
    expect(disc.snapshot.running).toBe(false);
    expect(disc.effects).toContainEqual({ type: 'device.shock-stop', role: 'punish' });
    const reconn = core.step({
      nowMs: 4000,
      events: [
        ...imuEvents(still()).map((e) => ({ ...e, deviceId: 'combo-1' })),
        { type: 'device-property', role: 'imu', deviceId: 'combo-1', name: 'pressure', value: 18, seed: true },
      ],
    });
    expect(reconn.snapshot.running).toBe(false);
    expect(reconn.effects.filter((e) => e.type === 'device.shock')).toEqual([]);
  });

  test('快速切换方向：前进达标后松开并立刻停止再切左转，不误判 not-stopped 违规', () => {
    const core = calibrated({ reactionSec: 3, stopGraceSec: 1.5, turnDeg: 20 });
    // 按住前进并爬行超过 reactionSec（触发 judged = true）
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 7000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    expect(core.snapshot().command).toMatchObject({ cmd: 'forward', status: 'ok' });

    // 松开前进后玩家立刻静止，200ms 后紧接着按左转（此时 1 秒滑动窗口内仍残留刚才爬行样本）
    core.action('release', { cmd: 'forward' }, 7050);
    stepLoop(core, 7100, 7250, () => still());
    expect(core.snapshot().motion.moving).toBe(true); // 确认滑窗余波仍在

    const turnRes = core.action('press', { cmd: 'left' }, 7250);
    expect(turnRes.effects.filter((e) => e.type === 'device.shock')).toEqual([]);
    expect(turnRes.snapshot.stats.violations).toBe(0);
    expect(turnRes.snapshot.stats.violatedCommands).toBe(0);
    expect(turnRes.snapshot.phase).toBe('TURNING');
    expect(turnRes.snapshot.command.cmd).toBe('left');

    // 随后正常完成左转 25°
    core.action('release', { cmd: 'left' }, 7350);
    const turnRuns = stepLoop(core, 7400, 10300, (t) => still({ deg: Math.min(25, (t - 7250) * 0.02) }));
    expect(effectsOf(turnRuns, 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.violations).toBe(0);
    expect(core.snapshot().stats.completed).toBe(1);
    expect(core.snapshot().phase).toBe('STOPPED');
  });

  test('stopGraceSec 小于 1 秒时：松开前进立刻静止，到期结算不被松开前爬行样本污染', () => {
    const core = calibrated({ reactionSec: 3, stopGraceSec: 0.5 });
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 7000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    core.action('release', { cmd: 'forward' }, 7050);
    const runs = stepLoop(core, 7100, 7800, () => still());
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.violations).toBe(0);
    expect(core.snapshot().stats.completed).toBe(1);
  });

  test('game.js：按住前进直接切左转时不先发多余 release，直接发 press(left)', () => {
    const gameJs = fs.readFileSync(path.join(CORE_DIR, 'game.js'), 'utf8');
    const vm = require('vm');
    const docListeners = {};
    const cmdBtns = ['forward', 'backward', 'left', 'right', 'stand', 'prone'].map((cmd) => ({
      tagName: 'BUTTON',
      disabled: false,
      textContent: '',
      innerHTML: '',
      style: {},
      classList: { add: () => {}, remove: () => {}, toggle: () => {} },
      getAttribute: (k) => (k === 'data-cmd' ? cmd : null),
      setAttribute: () => {},
      addEventListener: () => {},
    }));
    const dummy = {
      tagName: 'DIV',
      disabled: false,
      textContent: '',
      innerHTML: '',
      className: '',
      style: {},
      appendChild: () => {},
      setAttribute: () => {},
      getAttribute: () => null,
      closest: () => ({ setAttribute: () => {} }),
      classList: { add: () => {}, remove: () => {}, toggle: () => {} },
      addEventListener: () => {},
    };
    const sent = [];
    let snapshotCb = null;
    const context = {
      window: {
        GameRuntimeBridge: {
          mode: 'remote',
          onSnapshot: (cb) => { snapshotCb = cb; },
          sendAction: (action, payload) => { sent.push({ action, payload }); return Promise.resolve(); },
          start: () => {},
        },
        addEventListener: () => {},
        matchMedia: () => ({ matches: true }),
      },
      GameI18n: { t: (zh) => zh, locale: () => 'zh', apply: () => {} },
      document: {
        readyState: 'complete',
        hidden: false,
        createElement: () => dummy,
        createElementNS: () => dummy,
        querySelector: () => dummy,
        querySelectorAll: (sel) => (sel === '[data-cmd]' ? cmdBtns : []),
        addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
        removeEventListener: () => {},
      },
      Audio: function Audio() { return { addEventListener: () => {}, removeEventListener: () => {}, play: () => Promise.resolve(), pause: () => {} }; },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
      Date, Math, Number, String, Object, Array, console,
    };
    context.window.document = context.document;
    vm.runInNewContext(gameJs, context);
    snapshotCb({ authorized: true }, { running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'prone', startedAtMs: 100 });
    const fireKey = (code) => (docListeners.keydown || []).forEach((fn) => fn({ code, key: code, repeat: false, target: { tagName: 'BODY' }, preventDefault: () => {} }));
    fireKey('KeyW');
    fireKey('KeyA');
    expect(sent.map((row) => `${row.action}:${row.payload.cmd}`)).toEqual(['press:forward', 'press:left']);
  });

  test('前进达标后直接切左转（不经过 release）：中性取代、不误判 not-stopped', () => {
    const core = calibrated({ reactionSec: 3, stopGraceSec: 1.5, turnDeg: 20 });
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 7000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    expect(core.snapshot().command).toMatchObject({ cmd: 'forward', status: 'ok' });
    const switched = core.action('press', { cmd: 'left' }, 7050);
    expect(switched.effects.filter((e) => e.type === 'device.shock')).toEqual([]);
    expect(switched.snapshot.stats.violations).toBe(0);
    expect(switched.snapshot.phase).toBe('TURNING');
    expect(switched.snapshot.command.cmd).toBe('left');
    expect(core.rt.pendingCheck).toBeNull();
  });

  test('IMU 断线同批紧跟恢复属性：1.0.6 起仍按断线结束本局，不出电击', () => {
    const core = calibrated({ reactionSec: 3 });
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 6400, () => still(), { refill: { cmd: 'forward', nextAt: 3900 } });
    const res = core.step({
      nowMs: 6450,
      events: [
        { type: 'device-event', role: 'imu', deviceId: 'dev-1', name: 'disconnected', payload: {} },
        ...imuEvents(still()),
      ],
    });
    expect(res.snapshot.running).toBe(false);
    expect(res.snapshot.command).toBeNull();
    const after = stepLoop(core, 6500, 7000, () => still());
    expect(effectsOf(after, 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.violations).toBe(0);
  });
});

// ---- v1.0.7：世界 Z 轴 Swing-Twist 航向、四元数倾角与低磁精度保护 ----

function eulerZyxQuat(yawDeg, pitchDeg, rollDeg) {
  const cy = Math.cos((yawDeg * Math.PI) / 360);
  const sy = Math.sin((yawDeg * Math.PI) / 360);
  const cp = Math.cos((pitchDeg * Math.PI) / 360);
  const sp = Math.sin((pitchDeg * Math.PI) / 360);
  const cr = Math.cos((rollDeg * Math.PI) / 360);
  const sr = Math.sin((rollDeg * Math.PI) / 360);
  return {
    w: cy * cp * cr + sy * sp * sr,
    x: cy * cp * sr - sy * sp * cr,
    y: cy * sp * cr + sy * cp * sr,
    z: sy * cp * cr - cy * sp * sr,
  };
}

function quatObjToHex(q, flipSign = false) {
  const s = flipSign ? -32767 : 32767;
  return int16Hex([q.w * s, q.x * s, q.y * s, q.z * s]);
}

describe('v1.0.7 航向漂移修复、四元数倾角与低磁精度禁电', () => {
  test('直线爬行周期性 roll/pitch 摆动 + 强线性加速度：不累积漂移、不误判 off-heading 或 posture-broken', () => {
    const { quatMul, quatConj, rotateVec } = require('../games/rc-car/game-core');
    const mount = eulerZyxQuat(35, 22, -48);
    const core = new RcCarCore({ params: { calibSec: 2, calibCountdownSec: 0, reactionSec: 3, headingTolerance: 35 } });
    core.start(0);
    core.action('recalibrate', {}, 0);
    const baseGravity = rotateVec(quatConj(mount), [0, 0, 9.8]);
    for (let t = 50; t <= 2000; t += 50) {
      core.step({
        nowMs: t,
        events: [
          prop('quat', quatObjToHex(mount)),
          prop('accel', vecHex(baseGravity, ACCEL_SCALE)),
          prop('gyro', vecHex([0, 0, 0.2], GYRO_SCALE)),
          prop('mag_accuracy', 3),
        ],
      });
    }
    expect(core.snapshot().phase).toBe('STOPPED');
    core.action('press', { cmd: 'forward' }, 2100);

    const runs = [];
    let nextRefill = 2500;
    // 连续 10 秒直线爬行：22° roll + 14° pitch 90° 相位差摆动 + 4 m/s² 脚步线性加速度冲击
    for (let t = 2150; t <= 12150; t += 50) {
      if (t >= nextRefill) {
        core.action('press', { cmd: 'forward', seq: 1 }, t);
        nextRefill = t + 400;
      }
      const sec = (t - 2100) / 1000;
      const roll = 22 * Math.sin(2 * Math.PI * 1.0 * sec);
      const pitch = 14 * Math.cos(2 * Math.PI * 1.0 * sec);
      const q = quatMul(eulerZyxQuat(0, pitch, roll), mount);
      const gBody = rotateVec(quatConj(q), [0, 0, 9.8]);
      const accelShock = [
        gBody[0] + 4.5 * Math.sin(2 * Math.PI * 2.0 * sec),
        gBody[1] + 3.5 * Math.cos(2 * Math.PI * 1.0 * sec),
        gBody[2] + 4.0 * Math.sin(2 * Math.PI * 2.0 * sec),
      ];
      const res = core.step({
        nowMs: t,
        events: [
          prop('quat', quatObjToHex(q)),
          prop('accel', vecHex(accelShock, ACCEL_SCALE)),
          prop('gyro', vecHex([25 * Math.cos(sec * 6), 20 * Math.sin(sec * 6), 5], GYRO_SCALE)),
        ],
      });
      runs.push({ ts: t, result: res });
    }
    const snap = core.snapshot();
    expect(snap.stats.violations).toBe(0);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    expect(Math.abs(snap.headingDelta)).toBeLessThan(10);
    expect(snap.headingConfidence).toBe('high');
  });

  test('四元数符号翻转（q/-q）与连续跨 ±180°：累计转角连续不跳变', () => {
    const core = calibrated();
    let flip = false;
    for (let i = 1; i <= 40; i += 1) {
      const deg = i * 10; // 连续左转 400°，跨过 +180° 与 +360°
      flip = !flip;
      const q = eulerZyxQuat(deg, 0, 0);
      core.step({
        nowMs: 3000 + i * 80,
        events: [
          prop('quat', quatObjToHex(q, flip)),
          prop('accel', vecHex([0, 0, 9.8], ACCEL_SCALE)),
          prop('gyro', vecHex([0, 0, 0.2], GYRO_SCALE)),
        ],
      });
    }
    expect(core.snapshot().heading).toBeCloseTo(400, 0);
    expect(core.snapshot().headingConfidence).toBe('high');
  });

  test('低磁精度（mag_accuracy < 2）：禁止 off-heading 电击，但 no-start 仍生效，恢复后滞回重锚', () => {
    const core = calibrated({ reactionSec: 3, headingTolerance: 35 });
    core.action('press', { cmd: 'forward' }, 3500);

    // 1) 强磁干扰下爬行且四元数漂偏 70°：不得触发 off-heading 电击
    let nextRefill = 3900;
    const lowMagRuns = [];
    for (let t = 3550; t <= 7200; t += 50) {
      if (t >= nextRefill) {
        core.action('press', { cmd: 'forward', seq: 1 }, t);
        nextRefill = t + 400;
      }
      const drift = Math.min(70, (t - 3500) * 0.03);
      const sample = crawling(t, { deg: drift });
      const res = core.step({
        nowMs: t,
        events: [...imuEvents(sample), prop('mag_accuracy', 0)],
      });
      lowMagRuns.push({ ts: t, result: res });
    }
    expect(core.snapshot().headingConfidence).toBe('low');
    expect(core.snapshot().headingConfidenceReason).toBe('mag');
    expect(core.snapshot().magAccuracy).toBe(0);
    expect(effectsOf(lowMagRuns, 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.violations).toBe(0);

    // 2) 磁精度恢复到 3，连续稳定 6 帧后恢复 high 并刷新 headingRef（不因恢复前累计漂移被电）
    const recoverRuns = [];
    for (let t = 7250; t <= 8600; t += 50) {
      if (t >= nextRefill) {
        core.action('press', { cmd: 'forward', seq: 1 }, t);
        nextRefill = t + 400;
      }
      const sample = crawling(t, { deg: 70 });
      const res = core.step({
        nowMs: t,
        events: [...imuEvents(sample), prop('mag_accuracy', 3)],
      });
      recoverRuns.push({ ts: t, result: res });
    }
    expect(core.snapshot().headingConfidence).toBe('high');
    expect(effectsOf(recoverRuns, 'device.shock')).toEqual([]);

    // 3) 再次进入低磁精度，但完全不动：no-start / no-move 仍正常判违规
    core.action('release', { cmd: 'forward' }, 8650);
    stepLoop(core, 8700, 10500, () => still({ deg: 70 }));
    core.action('press', { cmd: 'forward' }, 10600);
    const noStartRuns = [];
    nextRefill = 11000;
    for (let t = 10650; t <= 13800; t += 50) {
      if (t >= nextRefill) {
        core.action('press', { cmd: 'forward', seq: 2 }, t);
        nextRefill = t + 400;
      }
      const res = core.step({
        nowMs: t,
        events: [...imuEvents(still({ deg: 70 })), prop('mag_accuracy', 1)],
      });
      noStartRuns.push({ ts: t, result: res });
    }
    expect(core.snapshot().lastViolation.reason).toBe('no-start');
    expect(effectsOf(noStartRuns, 'device.shock')).toHaveLength(1);
  });

  test('单帧异常跳变：冻结航向且不拿坏帧重锚，稳定后恢复', () => {
    const core = calibrated({ reactionSec: 3 });
    // 先正常左转 15°
    stepLoop(core, 3050, 3400, (t) => still({ deg: Math.min(15, (t - 3000) * 0.05) }));
    expect(core.snapshot().heading).toBeCloseTo(15, 0);

    // 突现一帧 130° 异常跳变 → 冻结在 15°，进入 low/jump
    core.step({ nowMs: 3450, events: imuEvents(still({ deg: 145 })) });
    expect(core.snapshot().heading).toBeCloseTo(15, 0);
    expect(core.snapshot().headingConfidence).toBe('low');
    expect(core.snapshot().headingConfidenceReason).toBe('jump');

    // 随后回到真实 15° 连续稳定 6 帧 → 恢复 high，航向保持 15°
    stepLoop(core, 3500, 3900, () => still({ deg: 15 }));
    expect(core.snapshot().headingConfidence).toBe('high');
    expect(core.snapshot().heading).toBeCloseTo(15, 0);
  });

  test('80ms 轮询与静止去重间隔：80ms 下正常转向完成，静止间隔后微动不误判 gap', () => {
    const core = calibrated({ turnDeg: 20, reactionSec: 3 });
    // 模拟 1.8s 无变化（宿主去重），随后微动 2° 不触发 gap 冻结
    core.step({ nowMs: 4900, events: imuEvents(still({ deg: 2 })) });
    expect(core.snapshot().headingConfidence).toBe('high');
    expect(core.snapshot().heading).toBeCloseTo(2, 0);

    // 80ms 轮询间隔下点按左转 25° 正常完成
    core.action('press', { cmd: 'left' }, 5000);
    core.action('release', { cmd: 'left' }, 5080);
    for (let t = 5080; t <= 8100; t += 80) {
      const deg = 2 + Math.min(25, ((t - 5000) / 1600) * 25);
      core.step({ nowMs: t, events: imuEvents(still({ deg })) });
    }
    expect(core.snapshot().stats.completed).toBe(1);
    expect(core.snapshot().stats.violations).toBe(0);
  });

  test('前端页面与 i18n：低磁精度时展示警告条与置信状态', () => {
    const html = fs.readFileSync(path.join(CORE_DIR, 'index.html'), 'utf8');
    const gameJs = fs.readFileSync(path.join(CORE_DIR, 'game.js'), 'utf8');
    const i18nJs = fs.readFileSync(path.join(CORE_DIR, 'i18n.js'), 'utf8');
    expect(html).toContain('id="headingWarn"');
    expect(html).toContain('id="dtHeadingConf"');
    expect(i18nJs).toContain('磁场受干扰或未校准，方向偏离判定已暂停');

    const vm = require('vm');
    const elements = new Map();
    function makeEl(id) {
      if (elements.has(id)) return elements.get(id);
      const classes = new Set();
      const el = {
        tagName: 'DIV',
        disabled: false,
        textContent: '',
        innerHTML: '',
        className: '',
        style: {},
        appendChild: () => {},
        setAttribute: () => {},
        getAttribute: () => null,
        closest: () => ({ setAttribute: () => {} }),
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
          contains: (c) => classes.has(c),
        },
        addEventListener: () => {},
      };
      elements.set(id, el);
      return el;
    }
    let snapshotCb = null;
    const context = {
      window: {
        GameRuntimeBridge: {
          mode: 'host',
          onSnapshot: (cb) => { snapshotCb = cb; },
          sendAction: () => Promise.resolve(),
          start: () => {},
        },
        addEventListener: () => {},
        matchMedia: () => ({ matches: true }),
      },
      GameI18n: { t: (zh) => zh, locale: () => 'zh', apply: () => {} },
      document: {
        readyState: 'complete',
        hidden: false,
        createElement: () => makeEl('dyn-' + Math.random()),
        createElementNS: () => makeEl('svg-' + Math.random()),
        querySelector: (sel) => makeEl(sel),
        querySelectorAll: () => [],
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      Audio: function Audio() { return { addEventListener: () => {}, removeEventListener: () => {}, play: () => Promise.resolve(), pause: () => {} }; },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
      Date, Math, Number, String, Object, Array, console,
    };
    context.window.document = context.document;
    vm.runInNewContext(gameJs, context);

    snapshotCb({ active: true }, { running: true, ended: false, paused: false, phase: 'MOVING', posture: 'prone', magAccuracy: 0, headingConfidence: 'low', headingConfidenceReason: 'mag', startedAtMs: 100 });
    expect(elements.get('#headingWarn').classList.contains('show')).toBe(true);
    expect(elements.get('#headingWarn').textContent).toContain('磁场受干扰或未校准');
    expect(elements.get('#dtHeadingConf').textContent).toBe('0/3 · 低');

    snapshotCb({ active: true }, { running: true, ended: false, paused: false, phase: 'MOVING', posture: 'prone', magAccuracy: 3, headingConfidence: 'high', headingConfidenceReason: '', startedAtMs: 100 });
    expect(elements.get('#headingWarn').classList.contains('show')).toBe(false);
    expect(elements.get('#dtHeadingConf').textContent).toBe('3/3 · 高');
  });

  test('单帧 90° pitch 坏帧：不误触发 posture-broken 电击，恢复后姿态正常', () => {
    const core = calibrated({ reactionSec: 3, standAngleDeg: 55, proneAngleDeg: 25 });
    // 注入单帧 90° pitch 异常四元数
    const spike = core.step({ nowMs: 3050, events: tiltedEvents(tiltedSample(90)) });
    expect(spike.effects.filter((e) => e.type === 'device.shock')).toEqual([]);
    expect(spike.snapshot.stats.violations).toBe(0);
    expect(spike.snapshot.tiltDeg).toBeLessThan(10);
    // 下一帧恢复到 0°
    const back = stepLoop(core, 3100, 3600, () => still());
    expect(effectsOf(back, 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.violations).toBe(0);
    expect(core.snapshot().headingConfidence).toBe('high');
  });

  test('低磁精度下点按转向：到期后中性退出回到 STOPPED，不卡死也不电击', () => {
    const core = calibrated({ turnDeg: 20, reactionSec: 2 });
    core.step({ nowMs: 3050, events: [...imuEvents(still()), prop('mag_accuracy', 0)] });
    expect(core.snapshot().headingConfidence).toBe('low');

    core.action('press', { cmd: 'left' }, 3100);
    core.action('release', { cmd: 'left' }, 3200);
    expect(core.snapshot().phase).toBe('TURNING');

    const runs = stepLoop(core, 3250, 5300, () => still());
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    expect(core.snapshot().phase).toBe('STOPPED');
    expect(core.snapshot().command).toBeNull();
    expect(core.snapshot().stats.violations).toBe(0);
    expect(core.snapshot().stats.completed).toBe(0);
  });

  test('1600ms 稀疏稳定帧：在 IMU 在线窗口内低置信度可正常滞回恢复', () => {
    const core = calibrated({ reactionSec: 3 });
    core.step({ nowMs: 3050, events: [...imuEvents(still()), prop('mag_accuracy', 0)] });
    expect(core.snapshot().headingConfidence).toBe('low');

    // 磁精度恢复后，每 1600ms 送一帧稳定姿态（< IMU_OFFLINE_MS=2000ms），连续 6 帧应恢复 high
    core.step({ nowMs: 3100, events: [prop('mag_accuracy', 3)] });
    for (let i = 1; i <= 7; i += 1) {
      core.step({ nowMs: 3100 + i * 1600, events: imuEvents(still()) });
    }
    expect(core.snapshot().sensorOnline).toBe(true);
    expect(core.snapshot().headingConfidence).toBe('high');
  });

  test('纯函数边界：relativeYawZDeg 与 gravityFromQuat 在零/翻转/任意安装角下准确', () => {
    const { relativeYawZDeg, gravityFromQuat, quatMul } = require('../games/rc-car/game-core');
    expect(relativeYawZDeg(null, eulerZyxQuat(0, 0, 0))).toBeNull();
    expect(gravityFromQuat(null)).toBeNull();

    const q0 = eulerZyxQuat(20, 30, -40);
    const qLeft45 = quatMul(eulerZyxQuat(45, 0, 0), q0);
    const r = relativeYawZDeg(q0, qLeft45);
    expect(r.deg).toBeCloseTo(45, 2);
    expect(r.twistNorm).toBeCloseTo(1, 3);

    // 180° 翻转奇点：twistNorm ≈ 0
    const qFlip = quatMul({ w: 0, x: 1, y: 0, z: 0 }, q0);
    expect(relativeYawZDeg(q0, qFlip).twistNorm).toBeCloseTo(0, 3);

    // 平放四元数重力向量为 [0, 0, 1]
    const gFlat = gravityFromQuat({ w: 1, x: 0, y: 0, z: 0 });
    expect(gFlat[0]).toBeCloseTo(0, 5);
    expect(gFlat[1]).toBeCloseTo(0, 5);
    expect(gFlat[2]).toBeCloseTo(1, 5);
  });
});

// ---- v1.0.8：诊断日志 detail、违规原因与传感器健康提示 ----

describe('v1.0.8 诊断日志与传感器健康', () => {
  function logsOf(runs) {
    const out = [];
    for (const run of runs) out.push(...(run.result.logs || []));
    return out;
  }

  function violationLogs(runs) {
    return logsOf(runs).filter((row) => row.detail && row.detail.event === 'violation');
  }

  test('开局与校准 info 日志带配置摘要与各项基线 detail', () => {
    const core = new RcCarCore({
      params: { addonMode: 1, shockVoltage: 10, voltageStep: 5, maxVoltage: 40, reactionSec: 2, calibSec: 3, calibCountdownSec: 0 },
    });
    const started = core.start(0);
    const startLog = started.logs.find((row) => row.detail && row.detail.event === 'start');
    expect(startLog).toBeTruthy();
    expect(startLog.message).toContain('遥控车启动');
    expect(startLog.message).toContain('附加规则 提肛');
    expect(startLog.detail).toMatchObject({
      event: 'start', addonMode: 1, shockVoltage: 10, voltageStep: 5, maxVoltage: 40,
      maxLevel: 7, reactionSec: 2, turnDeg: 20, calibSec: 3, calibCountdownSec: 0,
      shockDurationMs: 1000, escalation: true,
    });
    core.action('recalibrate', {}, 0);
    let calibLog = null;
    for (let t = 50; t <= CALIB_END_MS; t += 50) {
      const res = core.step({
        nowMs: t,
        events: [...imuEvents(still({ pressure: 7 })), prop('mag_accuracy', 3)],
      });
      const row = res.logs.find((entry) => entry.detail && entry.detail.event === 'calibration');
      if (row) calibLog = row;
    }
    expect(calibLog).toBeTruthy();
    expect(calibLog.message).toContain('校准完成');
    expect(calibLog.detail).toMatchObject({
      event: 'calibration', hasGravity: true, hasQuatGravity: true, magAccuracy: 3,
    });
    expect(calibLog.detail.pressureBaseline).toBeCloseTo(7, 1);
    expect(typeof calibLog.detail.accelStd).toBe('number');
    expect(typeof calibLog.detail.gyroMean).toBe('number');
  });

  test('手动电击日志带 manual-shock detail；result.logs 有 detail 而快照 logs 不含 detail', () => {
    const core = calibrated();
    const res = core.action('shock', {}, 4000);
    const shockLog = res.logs.find((row) => row.detail && row.detail.event === 'manual-shock');
    expect(shockLog).toBeTruthy();
    expect(shockLog.message).toBe('手动电击 10V');
    expect(shockLog.detail).toEqual({ event: 'manual-shock', voltage: 10, durationMs: 1000 });
    const snap = core.snapshot();
    expect(snap.logs.length).toBeGreaterThan(0);
    for (const row of snap.logs) {
      expect(row.detail).toBeUndefined();
      expect(Object.keys(row).sort()).toEqual(['atMs', 'level', 'message']);
    }
  });

  test('pelvic 违规日志带中文原因与判定数值 detail', () => {
    const core = calibrated({ addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 0.5 }, { pressure: 10 });
    const runs = stepLoop(core, 3050, 3800, () => still({ pressure: 8 }));
    const logs = violationLogs(runs);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe('不服从（要求提肛压力 ≥ 13.0 kPa，实际8.0 kPa），电击 10V');
    expect(logs[0].detail).toMatchObject({
      event: 'violation', reason: 'pelvic', cmd: null, phase: 'STOPPED', posture: 'prone',
      level: 1, voltage: 10, durationMs: 1000, escalated: true,
      pressure: 8, baseline: 10, target: 13, graceSec: 0.5, onlyMoving: false,
    });
    expect(logs[0].detail.merged).toBeUndefined();
    for (const row of core.snapshot().logs) expect(row.detail).toBeUndefined();
  });

  test('edging 违规日志带 pressure/mid/critical，且不升档', () => {
    const core = calibrated({ addonMode: 2, edgingMid: 8, edgingCritical: 15 }, { pressure: 5 });
    const runs = stepLoop(core, 3050, 3200, () => still({ pressure: 16 }));
    const logs = violationLogs(runs);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe('不服从（要求压力低于 15.0 kPa，实际16.0 kPa），电击 10V');
    expect(logs[0].detail).toMatchObject({
      reason: 'edging', cmd: null, phase: 'STOPPED', level: 1, voltage: 10,
      durationMs: 1000, escalated: false, pressure: 16, mid: 8, critical: 15,
    });
  });

  test('no-start 违规日志带加速度/角速度实测值、基线与阈值', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    const runs = stepLoop(core, 3550, 6700, () => still(), { refill: { cmd: 'forward', nextAt: 3900 } });
    const logs = violationLogs(runs);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe('不服从（要求前进，实际没动），电击 10V');
    expect(logs[0].message).toContain('电击 10V');
    expect(logs[0].detail).toMatchObject({
      reason: 'no-start', cmd: 'forward', phase: 'MOVING', posture: 'prone',
      level: 1, voltage: 10, durationMs: 1000, escalated: true,
      accelThreshold: 0.15, gyroThreshold: 20.19, accelDelta: 0.15, gyroDelta: 20,
    });
    for (const key of ['accelStd', 'gyroMean', 'baselineAccelStd', 'baselineGyroMean']) {
      expect(typeof logs[0].detail[key]).toBe('number');
    }
  });

  test('no-move 违规日志带动作统计 detail', () => {
    const core = calibrated({ reactionSec: 1 });
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 4600, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    expect(core.snapshot().stats.violations).toBe(0);
    const runs = stepLoop(core, 4650, 7600, () => still(), { refill: { cmd: 'forward', nextAt: 4650 } });
    const logs = violationLogs(runs);
    expect(logs.length).toBeGreaterThanOrEqual(1);
    expect(logs[0].message).toBe('不服从（要求一直前进，实际中途停了），电击 10V');
    expect(logs[0].detail).toMatchObject({
      reason: 'no-move', cmd: 'forward', phase: 'MOVING', level: 1, voltage: 10,
      durationMs: 1000, escalated: true, accelThreshold: 0.15, gyroThreshold: 20.19,
      accelDelta: 0.15, gyroDelta: 20,
    });
  });

  test('not-stopped 违规日志带动作统计 detail', () => {
    const core = calibrated({ stopGraceSec: 1.5 });
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 6000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    core.action('release', { cmd: 'forward' }, 6050);
    const runs = stepLoop(core, 6100, 8200, (t) => crawling(t));
    const logs = violationLogs(runs);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe('不服从（要求停下别动，实际还在动），电击 10V');
    expect(logs[0].detail).toMatchObject({
      reason: 'not-stopped', cmd: null, phase: 'STOPPED', posture: 'prone',
      level: 1, voltage: 10, durationMs: 1000, escalated: true, accelThreshold: 0.15,
      gyroThreshold: 20.19, accelDelta: 0.15, gyroDelta: 20,
    });
    for (const key of ['accelStd', 'gyroMean', 'baselineAccelStd', 'baselineGyroMean']) {
      expect(typeof logs[0].detail[key]).toBe('number');
    }
  });

  test('off-heading 违规日志带航向偏差、容差与方向置信度', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 6500, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    expect(core.snapshot().stats.violations).toBe(0);
    const runs = stepLoop(core, 6550, 8600, (t) => crawling(t, { deg: (t - 6500) * 0.03 }), {
      refill: { cmd: 'forward', nextAt: 6900 },
    });
    const logs = violationLogs(runs);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toContain('要求直着前进（偏差 ≤ 35°），实际偏了');
    expect(logs[0].message).toContain('电击 10V');
    expect(logs[0].detail).toMatchObject({
      reason: 'off-heading', cmd: 'forward', phase: 'MOVING', level: 1, voltage: 10,
      durationMs: 1000, escalated: true, tolerance: 35, confidence: 'high',
      windowMs: 3000, refSource: 'window', offHeadingCount: 1,
    });
    for (const key of ['refHeading', 'currentHeading', 'headingDelta']) {
      expect(typeof logs[0].detail[key]).toBe('number');
    }
    expect(Math.abs(logs[0].detail.headingDelta)).toBeGreaterThan(35);
  });

  test('turn-timeout 违规日志带已转角度与要求角度', () => {
    const core = calibrated();
    core.action('press', { cmd: 'right' }, 3500);
    core.action('release', { cmd: 'right' }, 3900);
    const runs = stepLoop(core, 3950, 6600, () => still());
    const logs = violationLogs(runs);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe('不服从（要求右转 20°，实际只转了 0°），电击 10V');
    expect(logs[0].detail).toMatchObject({
      reason: 'turn-timeout', cmd: 'right', phase: 'TURNING', level: 1, voltage: 10,
      durationMs: 1000, escalated: true, progressDeg: 0, targetDeg: 20,
    });
  });

  test('posture-timeout 与 posture-broken 日志带当前倾角与判定角', () => {
    const timeoutCore = calibrated({ postureSec: 2 });
    timeoutCore.action('press', { cmd: 'stand' }, 3500);
    const timeoutRuns = stepTilted(timeoutCore, 3550, 5700, () => tiltedSample(5));
    const timeoutLogs = violationLogs(timeoutRuns);
    expect(timeoutLogs).toHaveLength(1);
    expect(timeoutLogs[0].message).toContain('要求立起来（倾角 ≥ 55°），实际还没立起来，倾角');
    expect(timeoutLogs[0].detail).toMatchObject({
      reason: 'posture-timeout', cmd: 'stand', phase: 'POSTURE', posture: 'prone',
      level: 1, voltage: 10, durationMs: 1000, escalated: true, thresholdDeg: 55,
    });
    expect(timeoutLogs[0].detail.tiltDeg).toBeCloseTo(5, 1);

    const brokenCore = calibrated({ reactionSec: 3 });
    const brokenRuns = stepTilted(brokenCore, 3500, 3600, () => tiltedSample(52));
    const brokenLogs = violationLogs(brokenRuns);
    expect(brokenLogs).toHaveLength(1);
    expect(brokenLogs[0].message).toContain('要求保持趴姿，实际身体抬起来了，倾角');
    expect(brokenLogs[0].detail).toMatchObject({
      reason: 'posture-broken', cmd: null, phase: 'STOPPED', posture: 'prone',
      level: 1, voltage: 10, durationMs: 1000, escalated: true, thresholdDeg: 45,
    });
    expect(brokenLogs[0].detail.tiltDeg).toBeGreaterThan(45);
  });

  test('同一回合多条违规合并：被合并条目带 detail 与 merged:true，只电一次', () => {
    const core = calibrated(
      { addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 0.5, pelvicOnlyMoving: true, reactionSec: 3 },
      { pressure: 10 },
    );
    core.action('press', { cmd: 'forward' }, 3500);
    // 3550 起压力低于目标并处于 MOVING；倾角缓慢抬到 40°（不触发 posture-broken）
    stepTilted(core, 3550, 4000, (t) => tiltedSample((t - 3500) * 0.08, 0, { pressure: 8 }));
    expect(core.snapshot().stats.violations).toBe(0);
    // 4050：宽限到期判 pelvic，同一步倾角 50° > 45° 判 posture-broken → 合并
    const merged = core.step({
      nowMs: 4050,
      events: tiltedEvents(tiltedSample(50, 0, { pressure: 8 })),
    });
    const logs = merged.logs.filter((row) => row.detail && row.detail.event === 'violation');
    expect(logs).toHaveLength(2);
    expect(logs[0].detail).toMatchObject({ reason: 'pelvic', voltage: 10, level: 1, escalated: true });
    expect(logs[0].detail.merged).toBeUndefined();
    expect(logs[1].detail).toMatchObject({
      reason: 'posture-broken', voltage: 10, level: 1, escalated: false, merged: true,
    });
    expect(logs[1].message).toContain('合并为一次电击');
    expect(merged.effects.filter((e) => e.type === 'device.shock')).toHaveLength(1);
  });

  test('附加规则开启时压力 10 秒几乎不变只 warn 一次，恢复变化后 info 一次', () => {
    const core = calibrated({ addonMode: 2, edgingMid: 8, edgingCritical: 15 }, { pressure: 5 });
    const runs = stepLoop(core, 3050, 20000, () => still({ pressure: 5 }));
    const stallLogs = logsOf(runs).filter(
      (row) => row.level === 'warn' && row.message.includes('压力读数 10 秒未变化'),
    );
    expect(stallLogs).toHaveLength(1);
    expect(stallLogs[0].message).toBe('压力读数 10 秒未变化（5.0kPa），可能传感器没接好');
    expect(core.snapshot().stats.violations).toBe(0);

    const recoverRes = core.step({ nowMs: 20050, events: imuEvents(still({ pressure: 6 })) });
    const recoverLogs = recoverRes.logs.filter(
      (row) => row.level === 'info' && row.message.includes('压力读数恢复变化'),
    );
    expect(recoverLogs).toHaveLength(1);
    expect(recoverLogs[0].message).toBe('压力读数恢复变化（6.0kPa）');
    expect(core.snapshot().stats.violations).toBe(0);
  });

  test('IMU 离线/恢复健康日志只在状态切换时写，同类两次至少间隔 5 秒', () => {
    const core = calibrated();
    const logs = [];
    const run = (from, to, sampleAt) => {
      const runs = stepLoop(core, from, to, sampleAt);
      logs.push(...logsOf(runs));
    };
    run(3050, 5050, null); // 5050 首次离线 → warn
    run(5100, 5150, () => still()); // 5100 恢复 → info
    run(5200, 7200, null); // 7200 再次离线（距上次 2.1s）被 5s 限频
    run(7250, 7300, () => still()); // 7250 再次恢复，被 5s 限频
    run(7350, 10100, () => still());
    run(10150, 12150, null); // 12150 离线（距首次 >5s）→ warn
    run(12200, 12200, () => still()); // 12200 恢复（距首次 >5s）→ info

    const offline = logs.filter((row) => row.message === 'IMU 数据中断，暂停判定');
    const online = logs.filter((row) => row.message === 'IMU 数据恢复');
    expect(offline).toHaveLength(2);
    expect(online).toHaveLength(2);
    expect(offline.map((row) => row.atMs)).toEqual([5050, 12150]);
    expect(online.map((row) => row.atMs)).toEqual([5100, 12200]);
  });

  test('方向置信度高低切换日志带原因 detail（mag）', () => {
    const core = calibrated();
    const low = core.step({
      nowMs: 3100,
      events: [...imuEvents(still()), prop('mag_accuracy', 0)],
    });
    const lowLog = low.logs.find((row) => row.detail && row.detail.event === 'heading-confidence');
    expect(lowLog).toBeTruthy();
    expect(lowLog.level).toBe('warn');
    expect(lowLog.message).toContain('磁场受干扰');
    expect(lowLog.detail).toEqual({ event: 'heading-confidence', confidence: 'low', reason: 'mag' });

    core.step({ nowMs: 3150, events: [prop('mag_accuracy', 3)] });
    let highLog = null;
    for (let i = 1; i <= 8; i += 1) {
      const res = core.step({ nowMs: 3150 + i * 50, events: imuEvents(still()) });
      const found = res.logs.find(
        (row) => row.detail && row.detail.event === 'heading-confidence' && row.detail.confidence === 'high',
      );
      if (found) highLog = found;
    }
    expect(highLog).toBeTruthy();
    expect(highLog.level).toBe('info');
    expect(highLog.message).toContain('磁场信号稳定');
    expect(highLog.detail).toEqual({ event: 'heading-confidence', confidence: 'high', reason: 'mag' });
  });

  test('起趴姿态方向置信度低/恢复日志带 posture 原因', () => {
    const core = calibrated({ postureSec: 4 });
    core.action('press', { cmd: 'stand' }, 3500);
    const lowRuns = stepTilted(core, 3550, 3550, () => tiltedSample(5));
    const lowLog = logsOf(lowRuns).find((row) => row.detail && row.detail.event === 'heading-confidence');
    expect(lowLog).toBeTruthy();
    expect(lowLog.level).toBe('warn');
    expect(lowLog.message).toContain('起趴姿态');
    expect(lowLog.detail).toEqual({ event: 'heading-confidence', confidence: 'low', reason: 'posture' });

    // 1800ms 内站直到 70°，姿态完成后连续稳定帧让置信度恢复
    const standRuns = stepTilted(core, 3600, 5600, (t) => {
      const progress = Math.min(1, (t - 3500) / 1800);
      return tiltedSample(70 * progress, 0, { gyro: progress < 1 ? [25, 0, 0] : [0, 0, 0.2] });
    });
    const highLog = logsOf(standRuns).find(
      (row) => row.detail && row.detail.event === 'heading-confidence' && row.detail.confidence === 'high',
    );
    expect(highLog).toBeTruthy();
    expect(highLog.level).toBe('info');
    expect(highLog.message).toContain('已恢复方向判定');
    expect(highLog.detail).toEqual({ event: 'heading-confidence', confidence: 'high', reason: 'posture' });
  });

  test('非 POSTURE 阶段倾角突跳健康日志记为 tilt-jump，判定状态仍保持 posture', () => {
    const core = calibrated();
    const runs = stepTilted(core, 3500, 3500, () => tiltedSample(52));
    const log = logsOf(runs).find((row) => row.detail && row.detail.event === 'heading-confidence');
    expect(log).toBeTruthy();
    expect(log.level).toBe('warn');
    expect(log.message).toBe('姿态突变，方向判定暂停');
    expect(log.message).not.toContain('起趴姿态');
    expect(log.detail).toEqual({ event: 'heading-confidence', confidence: 'low', reason: 'tilt-jump' });
    expect(core.rt.headingLowReason).toBe('posture');
  });

  test('健康日志被 5 秒限频挡住后，间隔到了且状态未变会补写一条', () => {
    const core = calibrated();
    const logs = [];
    const run = (from, to, sampleAt) => {
      const runs = stepLoop(core, from, to, sampleAt);
      logs.push(...logsOf(runs));
    };
    run(3050, 5050, null); // 5050 首次离线 → warn
    run(5100, 5150, () => still()); // 5100 恢复 → info，最后 IMU 数据在 5150
    run(5200, 10100, null); // 7200 再次离线被限频，保持离线到 10050 后补写
    const offline = logs.filter((row) => row.message === 'IMU 数据中断，暂停判定');
    const online = logs.filter((row) => row.message === 'IMU 数据恢复');
    expect(offline.map((row) => row.atMs)).toEqual([5050, 10050]);
    expect(online.map((row) => row.atMs)).toEqual([5100]);
  });

  test('健康日志待补不新增唤醒点（避免改变按 nextWakeAtMs 调度的判罚节奏），下次 step 补写', () => {
    const core = calibrated();
    stepLoop(core, 3050, 5050, null); // 5050 首次离线
    stepLoop(core, 5100, 5150, () => still()); // 5100 恢复
    const offlineAgain = core.step({ nowMs: 7200, events: [] }); // 再次离线被限频
    expect(offlineAgain.nextWakeAtMs).not.toBe(10050);
    const later = core.step({ nowMs: 10100, events: [] });
    expect(later.logs.map((row) => row.message)).toContain('IMU 数据中断，暂停判定');
  });

  test('健康日志待补状态在间隔到来前已变回去则不补写', () => {
    const core = calibrated();
    const logs = [];
    const run = (from, to, sampleAt) => {
      const runs = stepLoop(core, from, to, sampleAt);
      logs.push(...logsOf(runs));
    };
    run(3050, 5050, null); // 5050 首次离线 → warn
    run(5100, 5150, () => still()); // 5100 恢复 → info
    run(5200, 7200, null); // 7200 再次离线被限频
    run(7250, 11000, () => still()); // 7250 恢复：待补状态变回在线，到 10050 不补离线
    const offline = logs.filter((row) => row.message === 'IMU 数据中断，暂停判定');
    const online = logs.filter((row) => row.message === 'IMU 数据恢复');
    expect(offline.map((row) => row.atMs)).toEqual([5050]);
    expect(online.map((row) => row.atMs)).toEqual([5100]);
  });

  test('校准阶段不检查压力读数卡死，校准完成后重新计时', () => {
    const core = new RcCarCore({ params: { addonMode: 2, calibSec: 10, calibCountdownSec: 0, edgingMid: 8, edgingCritical: 15 } });
    core.start(0);
    core.action('recalibrate', {}, 0);
    const calibLogs = [];
    for (let t = 50; t <= 10000; t += 50) {
      const res = core.step({ nowMs: t, events: imuEvents(still({ pressure: 5 })) });
      calibLogs.push(...(res.logs || []));
    }
    expect(core.snapshot().phase).toBe('STOPPED');
    expect(calibLogs.some((row) => row.message.includes('压力读数 10 秒未变化'))).toBe(false);

    const beforeDue = stepLoop(core, 10050, 19950, () => still({ pressure: 5 }));
    expect(logsOf(beforeDue).some((row) => row.message.includes('压力读数 10 秒未变化'))).toBe(false);
    const due = core.step({ nowMs: 20000, events: imuEvents(still({ pressure: 5 })) });
    expect(due.logs.some((row) => row.message.includes('压力读数 10 秒未变化'))).toBe(true);
  });
});

// ---- v1.0.9：调试期判定通过 / 指令生命周期 / 状态摘要日志 ----

describe('v1.0.9 判定通过与状态日志', () => {
  function logsOf(runs) {
    const out = [];
    for (const run of runs) out.push(...(run.result.logs || []));
    return out;
  }

  function detailLogs(runs, event, extra = {}) {
    return logsOf(runs).filter((row) => row.detail && row.detail.event === event
      && Object.keys(extra).every((key) => row.detail[key] === extra[key]));
  }

  test('judge-pass(motion)：动作判定通过带实测值与阈值，2 秒限频且下一条带 skipped', () => {
    const core = calibrated({ reactionSec: 3 });
    core.action('press', { cmd: 'forward' }, 3500);
    const runs = stepLoop(core, 3550, 9600, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    const logs = detailLogs(runs, 'judge-pass', { check: 'motion' });
    // 6500/7500/8500/9500 四次通过：7500 与 9500 被 2 秒限频，8500 带 skipped:1
    expect(logs.map((row) => row.atMs)).toEqual([6500, 8500]);
    expect(logs[0].level).toBe('info');
    expect(logs[0].detail).toMatchObject({
      event: 'judge-pass', check: 'motion', cmd: 'forward', confidence: 'high',
      accelDelta: 0.15, gyroDelta: 20, tolerance: 35,
    });
    for (const key of ['accelStd', 'gyroMean', 'baselineAccelStd', 'baselineGyroMean',
      'accelThreshold', 'gyroThreshold', 'headingDelta']) {
      expect(typeof logs[0].detail[key]).toBe('number');
    }
    expect(logs[0].detail.skipped).toBeUndefined();
    expect(logs[1].detail.skipped).toBe(1);
  });

  test('judge-pass(turn)：转向窗口达标带已转角度与要求角度', () => {
    const core = calibrated({ reactionSec: 2 });
    core.action('press', { cmd: 'left' }, 3500);
    core.action('release', { cmd: 'left' }, 3900);
    const runs = stepLoop(core, 3950, 5700, (t) => still({ deg: Math.min(40, (t - 3500) * 0.02) }));
    const logs = detailLogs(runs, 'judge-pass', { check: 'turn' });
    expect(logs).toHaveLength(1);
    expect(logs[0].atMs).toBe(5500);
    expect(logs[0].level).toBe('info');
    expect(logs[0].detail).toMatchObject({
      event: 'judge-pass', check: 'turn', cmd: 'left', targetDeg: 20,
    });
    expect(logs[0].detail.progressDeg).toBeGreaterThanOrEqual(20);
    const endLogs = detailLogs(runs, 'command', { action: 'end', cmd: 'left', reason: 'complete' });
    expect(endLogs).toHaveLength(1);
  });

  test('judge-pass(posture)：起趴达标带倾角与判定角', () => {
    const core = calibrated({ postureSec: 4 });
    core.action('press', { cmd: 'stand' }, 3500);
    const runs = stepTilted(core, 3550, 4700, (t) => tiltedSample(Math.min(60, (t - 3500) * 0.06)));
    const logs = detailLogs(runs, 'judge-pass', { check: 'posture' });
    expect(logs).toHaveLength(1);
    expect(logs[0].level).toBe('info');
    expect(logs[0].detail).toMatchObject({
      event: 'judge-pass', check: 'posture', cmd: 'stand', thresholdDeg: 55,
    });
    expect(logs[0].detail.tiltDeg).toBeGreaterThanOrEqual(55);
    expect(core.snapshot().posture).toBe('standing');
    expect(detailLogs(runs, 'command', { action: 'end', cmd: 'stand', reason: 'complete' })).toHaveLength(1);
  });

  test('judge-pass(stop)：停止检查通过带动作统计，指令完成写 command end', () => {
    const core = calibrated({ reactionSec: 1 });
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 4700, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    core.action('release', { cmd: 'forward' }, 4700);
    const runs = stepLoop(core, 4750, 6300, () => still());
    const logs = detailLogs(runs, 'judge-pass', { check: 'stop' });
    expect(logs).toHaveLength(1);
    expect(logs[0].atMs).toBe(6200);
    expect(logs[0].detail).toMatchObject({
      event: 'judge-pass', check: 'stop', cmd: 'forward',
      accelDelta: 0.15, gyroDelta: 20,
    });
    for (const key of ['accelStd', 'gyroMean', 'baselineAccelStd', 'baselineGyroMean',
      'accelThreshold', 'gyroThreshold']) {
      expect(typeof logs[0].detail[key]).toBe('number');
    }
    const endLogs = detailLogs(runs, 'command', { action: 'end', cmd: 'forward', reason: 'complete' });
    expect(endLogs).toHaveLength(1);
  });

  test('command 日志：开始/replaced/release/keepalive/timeout 都写 info 并带 detail', () => {
    const core = calibrated({ reactionSec: 2 });
    const started = core.action('press', { cmd: 'forward' }, 3500);
    const startLog = started.logs.find((row) => row.detail && row.detail.event === 'command'
      && row.detail.action === 'start');
    expect(startLog.level).toBe('info');
    expect(startLog.message).toBe('指令：前进');
    expect(startLog.detail).toMatchObject({
      event: 'command', action: 'start', cmd: 'forward', phase: 'MOVING',
      posture: 'prone', level: 1, held: true, windowMs: 2000, deadlineMs: 5500,
    });
    const released = core.action('release', { cmd: 'forward' }, 3800);
    expect(released.logs.find((row) => row.detail && row.detail.action === 'end').detail)
      .toMatchObject({ event: 'command', action: 'end', cmd: 'forward', reason: 'release', outcome: 'unjudged' });
    core.action('press', { cmd: 'left' }, 3900);
    const replaced = core.action('press', { cmd: 'forward' }, 4000);
    expect(replaced.logs.find((row) => row.detail && row.detail.action === 'end').detail)
      .toMatchObject({ event: 'command', action: 'end', cmd: 'left', reason: 'replaced' });
    const runs = stepLoop(core, 4050, 5250, () => still());
    const keepalive = detailLogs(runs, 'command', { action: 'end', cmd: 'forward', reason: 'keepalive' });
    expect(keepalive).toHaveLength(1);
    expect(keepalive[0].detail).toMatchObject({ outcome: 'unjudged', violated: false, judged: false });

    const timeoutCore = calibrated({ reactionSec: 1 });
    timeoutCore.action('press', { cmd: 'right' }, 3500);
    timeoutCore.action('release', { cmd: 'right' }, 3700);
    const timeoutRuns = stepLoop(timeoutCore, 3750, 4600, () => still());
    const timeout = detailLogs(timeoutRuns, 'command', { action: 'end', cmd: 'right', reason: 'timeout' });
    expect(timeout).toHaveLength(1);
    expect(timeout[0].detail).toMatchObject({ violated: true });
  });

  test('command 忽略日志：校准中/姿态不符写 info，同类 2 秒限一次并带 skipped', () => {
    const core = new RcCarCore({ params: { calibSec: 5, calibCountdownSec: 0 } });
    core.start(0);
    core.action('recalibrate', {}, 0);
    const first = core.action('press', { cmd: 'forward' }, 500);
    expect(first.logs).toHaveLength(1);
    expect(first.logs[0]).toMatchObject({ level: 'info', message: '校准中，忽略方向指令' });
    expect(first.logs[0].detail).toMatchObject({
      event: 'command', action: 'ignore', cmd: 'forward', reason: 'calibrating', phase: 'CALIBRATING',
    });
    const second = core.action('press', { cmd: 'left' }, 1000);
    expect(second.logs.filter((row) => row.detail && row.detail.action === 'ignore')).toHaveLength(0);
    const third = core.action('press', { cmd: 'left' }, 2600);
    const thirdLog = third.logs.find((row) => row.detail && row.detail.action === 'ignore');
    expect(thirdLog.detail).toMatchObject({ cmd: 'left', reason: 'calibrating', skipped: 1 });
  });

  test('state 摘要每 5 秒一条，字段齐全，且不新增/改变 nextWakeAtMs', () => {
    const core = calibrated({ addonMode: 1, pelvicDelta: 3 }, { pressure: 14 });
    const runs = stepLoop(core, 3050, 16000, () => still({ pressure: 14 }));
    const logs = detailLogs(runs, 'state');
    expect(logs.map((row) => row.atMs)).toEqual([5000, 10000, 15000]);
    expect(logs[0].level).toBe('info');
    expect(logs[0].detail).toMatchObject({
      event: 'state', phase: 'STOPPED', cmd: null, posture: 'prone', level: 1,
      compliantStreak: 0, headingConfidence: 'high', headingConfidenceReason: '',
      addonState: 'active', addonTarget: 17, imuOnline: true, magAccuracy: null,
    });
    expect(logs[0].detail.pressure).toBeCloseTo(14, 1);
    for (const key of ['accelStd', 'gyroMean', 'heading', 'tiltDeg']) {
      expect(typeof logs[0].detail[key]).toBe('number');
    }
    // 5000 时状态日志到期，但 nextWakeAtMs 仍只由既有候选决定（4500 结算后下次停止检查 5500）
    for (const ts of [5000, 10000, 15000]) {
      const due = runs.find((run) => run.ts === ts);
      expect(due.result.logs.some((row) => row.detail && row.detail.event === 'state')).toBe(true);
      expect(due.result.nextWakeAtMs).toBe(ts + 500);
    }
  });

  test('校准开始/结束、暂停/继续、参数更新都写 info 并带 detail', () => {
    const core = calibrated();
    const recali = core.action('recalibrate', {}, 3100);
    const calibStart = recali.logs.find((row) => row.detail && row.detail.event === 'calibration');
    expect(calibStart).toMatchObject({ level: 'info', message: '重新校准，请保持不动' });
    expect(calibStart.detail).toMatchObject({
      event: 'calibration', action: 'start', calibSec: 3, calibEndMs: 6100, retries: 0,
    });
    let calibEnd = null;
    for (let t = 3150; t <= 6200; t += 50) {
      const res = core.step({ nowMs: t, events: imuEvents(still()) });
      const row = res.logs.find((entry) => entry.detail && entry.detail.event === 'calibration'
        && entry.detail.action === 'end');
      if (row) calibEnd = row;
    }
    expect(calibEnd).toBeTruthy();

    const paused = core.action('pause', {}, 6300);
    expect(paused.logs[0]).toMatchObject({ level: 'info', message: '已暂停' });
    expect(paused.logs[0].detail).toMatchObject({ event: 'pause', action: 'pause', phase: 'STOPPED' });
    const resumed = core.action('resume', {}, 6500);
    expect(resumed.logs[0]).toMatchObject({ level: 'info', message: '已继续' });
    expect(resumed.logs[0].detail).toMatchObject({ event: 'pause', action: 'resume', phase: 'STOPPED' });

    const updated = core.setParams({ reactionSec: 2, shockVoltage: 20 });
    const paramsLog = updated.logs.find((row) => row.detail && row.detail.event === 'params');
    expect(paramsLog).toMatchObject({ level: 'info', message: '参数已更新' });
    expect(paramsLog.detail.changes).toEqual({
      reactionSec: { from: 3, to: 2 },
      shockVoltage: { from: 10, to: 20 },
    });
  });

  test('持续按住转向 60 秒：info 日志总量不超过约 60 条/分钟（违规除外）', () => {
    const core = new RcCarCore({ params: { reactionSec: 1, turnDeg: 20, durationMin: 0, calibCountdownSec: 0 } });
    const logs = [];
    const collect = (res) => { logs.push(...(res.logs || [])); };
    collect(core.start(0));
    collect(core.action('recalibrate', {}, 0));
    let nextPressAt = 4000;
    for (let t = 50; t <= 60000; t += 50) {
      if (t >= 4000 && t >= nextPressAt) {
        collect(core.action('press', { cmd: 'left' }, t));
        nextPressAt = t + 400;
      }
      const deg = t >= 4000 ? (t - 4000) * 0.03 : 0;
      collect(core.step({ nowMs: t, events: imuEvents(still({ deg })) }));
    }
    const infoLogs = logs.filter((row) => row.level === 'info'
      && !(row.detail && row.detail.event === 'violation'));
    expect(core.snapshot().stats.violations).toBe(0);
    expect(infoLogs.length).toBeLessThanOrEqual(60);
    const turnPass = infoLogs.filter((row) => row.detail && row.detail.event === 'judge-pass'
      && row.detail.check === 'turn');
    expect(turnPass.length).toBeGreaterThan(20);
    expect(turnPass.length).toBeLessThanOrEqual(30);
    expect(turnPass.some((row) => row.detail.skipped >= 1)).toBe(true);
    const stateLogs = infoLogs.filter((row) => row.detail && row.detail.event === 'state');
    expect(stateLogs).toHaveLength(12);
  });
});

// ---- v1.0.10：off-heading 滑动窗口判定 ----

describe('v1.0.10 off-heading 滑动窗口判定', () => {
  function logsOf(runs) {
    const out = [];
    for (const run of runs) out.push(...(run.result.logs || []));
    return out;
  }

  function violationLogs(runs) {
    return logsOf(runs).filter((row) => row.detail && row.detail.event === 'violation');
  }

  test('持续慢漂：60 秒匀速漂 90°（3 秒窗口仅约 4.5°）不电', () => {
    const core = calibrated({ reactionSec: 3, headingTolerance: 35 });
    core.action('press', { cmd: 'forward' }, 3500);
    const runs = stepLoop(core, 3550, 63500, (t) => crawling(t, { deg: (t - 3500) * 0.0015 }), {
      refill: { cmd: 'forward', nextAt: 3900 },
    });
    expect(core.snapshot().stats.violations).toBe(0);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    const passes = logsOf(runs).filter((row) => row.detail && row.detail.event === 'judge-pass'
      && row.detail.check === 'motion');
    expect(passes.length).toBeGreaterThan(10);
    const windowPass = passes.find((row) => row.detail.refSource === 'window');
    expect(windowPass).toBeTruthy();
    expect(windowPass.detail.windowMs).toBe(3000);
    expect(Math.abs(windowPass.detail.headingDelta)).toBeLessThan(10);
  });

  test('3 秒内急转 50° 电 1 次，之后同一偏离不再重复电', () => {
    const core = calibrated({ reactionSec: 3, headingTolerance: 35 });
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 6500, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    expect(core.snapshot().stats.violations).toBe(0);
    const runs = stepLoop(core, 6550, 12500, (t) => crawling(t, {
      deg: t <= 7000 ? (t - 6500) * 0.1 : 50,
    }), { refill: { cmd: 'forward', nextAt: 6900 } });
    expect(effectsOf(runs, 'device.shock')).toHaveLength(1);
    const logs = violationLogs(runs);
    expect(logs).toHaveLength(1);
    expect(logs[0].atMs).toBe(7500);
    expect(logs[0].detail).toMatchObject({
      reason: 'off-heading', refSource: 'window', windowMs: 3000, offHeadingCount: 1,
    });
    expect(logs[0].detail.headingDelta).toBeGreaterThan(35);
    expect(logs[0].detail.currentHeading - logs[0].detail.refHeading)
      .toBeCloseTo(logs[0].detail.headingDelta, 0);
  });

  test('同一指令三次明显偏转：每次窗口内偏转都照常电击（共 3 次）', () => {
    const core = calibrated({ reactionSec: 3, headingTolerance: 35 });
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 6500, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    const degAt = (t) => {
      if (t <= 7000) return (t - 6500) * 0.1;
      if (t < 7600) return 50;
      if (t <= 8100) return 50 + (t - 7600) * 0.1;
      if (t < 10600) return 100;
      if (t <= 11100) return 100 + (t - 10600) * 0.1;
      return 150;
    };
    const runs = stepLoop(core, 6550, 15500, (t) => crawling(t, { deg: degAt(t) }), {
      refill: { cmd: 'forward', nextAt: 6900 },
    });
    expect(effectsOf(runs, 'device.shock')).toHaveLength(3);
    const logs = violationLogs(runs);
    expect(logs.map((row) => row.atMs)).toEqual([7500, 10500, 13500]);
    expect(logs.map((row) => row.detail.offHeadingCount)).toEqual([1, 2, 3]);
    // 后续违规的参考就是上一次判定的当前航向（reset epoch）
    for (let i = 1; i < logs.length; i += 1) {
      expect(logs[i].detail.refSource).toBe('reset');
      expect(logs[i].detail.refHeading).toBe(logs[i - 1].detail.currentHeading);
    }
  });

  test('首判（历史不足一个窗口）用指令起始朝向，与旧逻辑一致', () => {
    const core = calibrated({ reactionSec: 1, headingTolerance: 35 });
    core.action('press', { cmd: 'forward' }, 3500);
    // reactionSec=1 → 首判在 4500，窗口 2000ms 但指令只过了 1000ms，历史不足 → 回落 command-start
    const runs = stepLoop(core, 3550, 4600, (t) => crawling(t, {
      deg: Math.min(60, (t - 3500) * 0.3),
    }), { refill: { cmd: 'forward', nextAt: 3900 } });
    const logs = violationLogs(runs);
    expect(logs).toHaveLength(1);
    expect(logs[0].atMs).toBe(4500);
    expect(logs[0].detail).toMatchObject({
      reason: 'off-heading', refSource: 'command-start', refHeading: 0, windowMs: 2000, offHeadingCount: 1,
    });
    expect(logs[0].detail.headingDelta).toBeCloseTo(60, 0);
  });

  test('方向置信度低时，窗口内急转也不判 off-heading', () => {
    const core = calibrated({ reactionSec: 3, headingTolerance: 35 });
    core.action('press', { cmd: 'forward' }, 3500);
    let nextRefill = 3900;
    const runs = [];
    for (let t = 3550; t <= 9000; t += 50) {
      if (t >= nextRefill) {
        core.action('press', { cmd: 'forward', seq: 1 }, t);
        nextRefill = t + 400;
      }
      const deg = t <= 6500 ? 0 : Math.min(60, (t - 6500) * 0.1);
      const res = core.step({
        nowMs: t,
        events: [...imuEvents(crawling(t, { deg })), prop('mag_accuracy', 0)],
      });
      runs.push({ ts: t, result: res });
    }
    expect(core.snapshot().headingConfidence).toBe('low');
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.violations).toBe(0);
  });

  test('转向到 120° 后同 tick 切前进：不因转向末段平滑样本误电', () => {
    const core = calibrated({ reactionSec: 3, headingTolerance: 35 });
    core.action('press', { cmd: 'left' }, 3500);
    core.action('release', { cmd: 'left' }, 3900);
    stepLoop(core, 3950, 5950, () => still());
    stepLoop(core, 6000, 6450, (t) => crawling(t, { deg: (t - 5900) * 0.2 }));
    // 6500 转向达标完成，同 tick 切前进并在 6500 再走一步（含 120° 四元数）
    core.step({ nowMs: 6500, events: imuEvents(crawling(6500, { deg: 120 })) });
    core.action('press', { cmd: 'forward' }, 6500);
    const runs = [];
    let nextRefill = 6900;
    for (let t = 6500; t <= 11000; t += 50) {
      if (t >= nextRefill) {
        core.action('press', { cmd: 'forward', seq: 1 }, t);
        nextRefill = t + 400;
      }
      const res = core.step({ nowMs: t, events: imuEvents(crawling(t, { deg: 120 })) });
      runs.push({ ts: t, result: res });
    }
    expect(core.snapshot().heading).toBeCloseTo(120, 0);
    expect(violationLogs(runs)).toEqual([]);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });

  test('暂停期间转到 72° 后继续：不因暂停前平滑样本误电', () => {
    const core = calibrated({ reactionSec: 3, headingTolerance: 35 });
    core.action('press', { cmd: 'forward' }, 3500);
    let nextRefill = 3900;
    const runs = [];
    for (let t = 3550; t <= 11000; t += 50) {
      if (t === 4000) core.action('pause', {}, t);
      if (t === 4400) core.action('resume', {}, t);
      const paused = t >= 4000 && t < 4400;
      if (t >= nextRefill && !paused) {
        core.action('press', { cmd: 'forward', seq: 1 }, t);
        nextRefill = t + 400;
      }
      const deg = t < 4150 ? 0 : Math.min(72, (t - 4150) * 0.3);
      const res = core.step({ nowMs: t, events: imuEvents(crawling(t, { deg })) });
      runs.push({ ts: t, result: res });
    }
    expect(core.snapshot().heading).toBeCloseTo(72, 0);
    expect(violationLogs(runs)).toEqual([]);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });

  test('IMU 断线恢复后开新 epoch：不用断线前样本作窗口参考，不误电', () => {
    const core = calibrated({ reactionSec: 1, headingTolerance: 35 });
    core.action('press', { cmd: 'forward' }, 3500);
    let nextRefill = 3900;
    const runs = [];
    const gyroCrawl = (t, deg) => crawling(t, { deg, gyro: [0, 45, 0] });
    for (let t = 3550; t <= 24500; t += 50) {
      if (t >= nextRefill) {
        core.action('press', { cmd: 'forward', seq: 1 }, t);
        nextRefill = t + 400;
      }
      const res = core.step({ nowMs: t, events: imuEvents(gyroCrawl(t, (t - 3500) * 0.0015)) });
      runs.push({ ts: t, result: res });
    }
    // IMU 断线：24500 后不再有 IMU 事件，26550 判定离线（断线前慢漂到约 31.5°）
    core.action('press', { cmd: 'forward', seq: 1 }, 24900);
    runs.push({ ts: 25500, result: core.step({ nowMs: 25500, events: [] }) });
    core.action('press', { cmd: 'forward', seq: 1 }, 25900);
    runs.push({ ts: 26550, result: core.step({ nowMs: 26550, events: [] }) });
    expect(core.snapshot().sensorOnline).toBe(false);
    // 恢复时航向 20°，随后 600ms 内转到 -10°
    nextRefill = 26900;
    for (let t = 27000; t <= 30000; t += 50) {
      if (t >= nextRefill) {
        core.action('press', { cmd: 'forward', seq: 1 }, t);
        nextRefill = t + 400;
      }
      const deg = t < 27600 ? 20 - (t - 27000) * 0.05 : -10;
      const res = core.step({ nowMs: t, events: imuEvents(gyroCrawl(t, deg)) });
      runs.push({ ts: t, result: res });
    }
    expect(core.snapshot().heading).toBeCloseTo(-10, 0);
    expect(violationLogs(runs)).toEqual([]);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });

  test('稀疏唤醒（按 nextWakeAtMs 调度、IMU 帧 500ms）下急转仍能判出 off-heading', () => {
    const core = calibrated({ reactionSec: 3, headingTolerance: 35 });
    const pressed = core.action('press', { cmd: 'forward' }, 3500);
    let wake = pressed.nextWakeAtMs;
    let nextImu = 4000;
    let nextRefill = 3900;
    const runs = [];
    let frames = 0;
    for (let guard = 0; guard < 200; guard += 1) {
      const t = Math.min(nextImu, nextRefill, wake);
      if (t > 12000) break;
      while (t >= nextRefill) {
        core.action('press', { cmd: 'forward', seq: 1 }, t);
        nextRefill += 400;
      }
      const hasImu = t === nextImu;
      if (hasImu) {
        nextImu += 500;
        frames += 1;
      }
      const deg = t < 7000 ? 0 : 50;
      const res = core.step({ nowMs: t, events: hasImu ? imuEvents(crawling(t, { deg })) : [] });
      runs.push({ ts: t, result: res });
      wake = res.nextWakeAtMs;
    }
    expect(frames).toBe(17);
    const logs = violationLogs(runs);
    expect(logs).toHaveLength(1);
    expect(logs[0].detail).toMatchObject({
      reason: 'off-heading', refSource: 'window', windowMs: 3000, offHeadingCount: 1,
    });
    expect(logs[0].detail.headingDelta).toBeGreaterThan(35);
    expect(effectsOf(runs, 'device.shock')).toHaveLength(1);
  });
});

// ---- v1.0.11：主动开始校准、校准倒计时、姿态基准失效保护 ----

describe('v1.0.11 主动校准、倒计时与基准失效保护', () => {
  function logsOf(runs) {
    const out = [];
    for (const run of runs) out.push(...(run.result.logs || []));
    return out;
  }

  test('start 后停在 WAIT_CALIB：不判定不电击、不发 calib_start', () => {
    const core = new RcCarCore();
    const started = core.start(0);
    expect(started.snapshot.phase).toBe('WAIT_CALIB');
    expect(started.snapshot.prompt).toBeNull();
    expect(started.snapshot.calibCountdownRemainMs).toBeNull();
    expect(started.snapshot.calibInvalidTiltDeg).toBeNull();
    const runs = stepLoop(core, 50, 5000, () => still());
    const snap = core.snapshot();
    expect(snap.phase).toBe('WAIT_CALIB');
    expect(snap.stats.shocks).toBe(0);
    expect(snap.stats.violations).toBe(0);
    expect(snap.prompt).toBeNull();
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    // 等待期间把腕带戴好（倾角大幅变化）也不判 posture-broken、不触发基准失效
    const tilted = stepTilted(core, 5050, 8000, () => tiltedSample(167));
    expect(core.snapshot().phase).toBe('WAIT_CALIB');
    expect(effectsOf(tilted, 'device.shock')).toEqual([]);
  });

  test('WAIT_CALIB 时方向键与起趴键都按 wait-calib 忽略（提示请先校准）', () => {
    const core = new RcCarCore();
    core.start(0);
    stepLoop(core, 50, 500, () => still());
    const res = core.action('press', { cmd: 'forward' }, 550);
    expect(res.ok).toBe(true);
    expect(res.snapshot.command).toBeNull();
    expect(res.snapshot.phase).toBe('WAIT_CALIB');
    expect(res.snapshot.stats.commands).toBe(0);
    const log = res.logs.find((row) => row.detail && row.detail.event === 'command');
    expect(log).toMatchObject({ level: 'info', message: '请先校准' });
    expect(log.detail).toMatchObject({
      event: 'command', action: 'ignore', cmd: 'forward', reason: 'wait-calib', phase: 'WAIT_CALIB',
    });
    for (const cmd of ['stand', 'prone', 'left']) {
      const r = core.action('press', { cmd }, 560);
      expect(r.snapshot.command).toBeNull();
      expect(r.snapshot.stats.commands).toBe(0);
    }
    expect(core.snapshot().stats.shocks).toBe(0);
  });

  test('recalibrate 先倒计时 5 秒：倒计时期间不采样、动不重启，结束后才 calib_start 并校准', () => {
    const core = new RcCarCore();
    core.start(0);
    stepLoop(core, 50, 1000, () => still());
    const recal = core.action('recalibrate', {}, 1000);
    expect(recal.snapshot.phase).toBe('COUNTDOWN');
    expect(recal.snapshot.calibCountdownRemainMs).toBe(5000);
    expect(recal.snapshot.prompt).toBeNull();
    const countdownLog = recal.logs.find((row) => row.detail && row.detail.action === 'countdown');
    expect(countdownLog).toMatchObject({ level: 'info' });
    expect(countdownLog.detail).toMatchObject({
      event: 'calibration', action: 'countdown', countdownSec: 5, countdownEndMs: 6000,
    });
    // 倒计时期间大幅动作：不采样、不重启、不电
    const moveRuns = stepLoop(core, 1050, 3500, (t) => crawling(t));
    expect(core.snapshot().phase).toBe('COUNTDOWN');
    expect(core.snapshot().calibRetries).toBe(0);
    expect(core.snapshot().prompt).toBeNull();
    expect(effectsOf(moveRuns, 'device.shock')).toEqual([]);
    stepLoop(core, 3550, 5950, () => still());
    expect(core.snapshot().phase).toBe('COUNTDOWN');
    const atEnd = core.step({ nowMs: 6000, events: imuEvents(still()) });
    expect(atEnd.snapshot.phase).toBe('CALIBRATING');
    expect(atEnd.snapshot.prompt).toEqual({ key: 'calib_start', seq: 1 });
    expect(atEnd.snapshot.calibCountdownRemainMs).toBeNull();
    // 倒计时期间的动作不污染校准动作窗口
    expect(atEnd.snapshot.calibRetries).toBe(0);
    stepLoop(core, 6050, 8950, () => still());
    expect(core.snapshot().phase).toBe('CALIBRATING');
    stepLoop(core, 9000, 9050, () => still());
    const snap = core.snapshot();
    expect(snap.phase).toBe('STOPPED');
    expect(snap.prompt.key).toBe('calib_done');
    expect(snap.stats.shocks).toBe(0);
    expect(snap.stats.violations).toBe(0);
  });

  test('倒计时期间暂停：继续后重新倒计时', () => {
    const core = new RcCarCore();
    core.start(0);
    core.action('recalibrate', {}, 1000);
    stepLoop(core, 1050, 2000, () => still());
    core.pause(2000);
    const pausedRuns = stepLoop(core, 2050, 8000, () => still());
    expect(core.snapshot().phase).toBe('COUNTDOWN');
    expect(effectsOf(pausedRuns, 'device.shock')).toEqual([]);
    core.resume(8000);
    expect(core.snapshot().calibCountdownRemainMs).toBe(5000);
    stepLoop(core, 8050, 12950, () => still());
    expect(core.snapshot().phase).toBe('COUNTDOWN');
    const atEnd = core.step({ nowMs: 13000, events: imuEvents(still()) });
    expect(atEnd.snapshot.phase).toBe('CALIBRATING');
    expect(atEnd.snapshot.prompt.key).toBe('calib_start');
  });

  test('复现事故：平放校准后倾角 167° 持续 2 分钟 → 0 次电击，提示并进入 WAIT_CALIB', () => {
    const core = calibrated({ reactionSec: 3, standAngleDeg: 55, proneAngleDeg: 25 });
    // 校准基准是平放（tilt 0），随后戴上腕带趴下，相对基准倾角 167°
    const runs = stepTilted(core, 3050, 123050, () => tiltedSample(167));
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    const snap = core.snapshot();
    expect(snap.stats.shocks).toBe(0);
    expect(snap.stats.violations).toBe(0);
    expect(snap.phase).toBe('WAIT_CALIB');
    expect(snap.calibInvalidTiltDeg).toBeCloseTo(167, 0);
    const invalidLogs = logsOf(runs)
      .filter((row) => row.detail && row.detail.event === 'calibration' && row.detail.action === 'invalid');
    expect(invalidLogs).toHaveLength(1);
    expect(invalidLogs[0].level).toBe('warn');
    expect(invalidLogs[0].message).toMatch(/^姿态和校准时相差太大（.+°），请趴好后重新校准$/);
    expect(invalidLogs[0].detail).toMatchObject({ event: 'calibration', action: 'invalid', thresholdDeg: 120 });
    expect(invalidLogs[0].detail.tiltDeg).toBeGreaterThan(120);
    // 持续超过 1 秒才确认；进入 WAIT_CALIB 时停电一次
    const stopEffects = effectsOf(runs, 'device.shock-stop');
    expect(stopEffects).toHaveLength(1);
    expect(stopEffects[0].ts).toBeGreaterThanOrEqual(3050 + 1000);
    const viol = logsOf(runs).filter((row) => row.detail && row.detail.event === 'violation');
    expect(viol).toEqual([]);
  });

  test('倾角约 90° 的站立不触发基准失效（不进入 WAIT_CALIB）', () => {
    const core = calibrated({ reactionSec: 3, standAngleDeg: 55, proneAngleDeg: 25 });
    core.action('press', { cmd: 'stand' }, 3500);
    const runs = stepTilted(core, 3550, 14000, () => tiltedSample(90));
    const snap = core.snapshot();
    expect(snap.posture).toBe('standing');
    expect(snap.phase).toBe('STOPPED');
    expect(snap.stats.violations).toBe(0);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    expect(logsOf(runs).some((row) => row.detail && row.detail.action === 'invalid')).toBe(false);
    expect(snap.calibInvalidTiltDeg).toBeNull();

    // 没下 stand 指令擅自站到 90° 仍按 posture-broken 处理，但同样不触发基准失效
    const raw = calibrated({ reactionSec: 3, standAngleDeg: 55, proneAngleDeg: 25 });
    const rawRuns = stepTilted(raw, 3500, 8000, () => tiltedSample(90));
    expect(raw.snapshot().lastViolation.reason).toBe('posture-broken');
    expect(raw.snapshot().phase).not.toBe('WAIT_CALIB');
    expect(raw.snapshot().calibInvalidTiltDeg).toBeNull();
    expect(logsOf(rawRuns).some((row) => row.detail && row.detail.action === 'invalid')).toBe(false);
  });

  test('姿态失效时结束当前指令（reason calib-invalid），清空基线且不电击', () => {
    const core = calibrated({ reactionSec: 3, standAngleDeg: 55, proneAngleDeg: 25 });
    core.action('press', { cmd: 'stand' }, 3500);
    const runs = stepTilted(core, 3550, 6000, () => tiltedSample(167));
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    const snap = core.snapshot();
    expect(snap.phase).toBe('WAIT_CALIB');
    expect(snap.command).toBeNull();
    expect(snap.stats.violations).toBe(0);
    const endLogs = logsOf(runs).filter((row) => row.detail && row.detail.event === 'command'
      && row.detail.action === 'end');
    expect(endLogs.some((row) => row.detail.reason === 'calib-invalid' && row.detail.cmd === 'stand')).toBe(true);
    expect(core.rt.baseline.quatGravity).toBeNull();
    expect(core.rt.baseline.gravity).toBeNull();
    // 重新校准后清掉失效提示
    const recal = core.action('recalibrate', {}, 6100);
    expect(recal.snapshot.phase).toBe('CALIBRATING');
    expect(recal.snapshot.calibInvalidTiltDeg).toBeNull();
  });

  test('calibCountdownSec=0：点开始校准立即进入 CALIBRATING 并采样', () => {
    const core = new RcCarCore({ params: { calibCountdownSec: 0 } });
    core.start(0);
    const res = core.action('recalibrate', {}, 500);
    expect(res.snapshot.phase).toBe('CALIBRATING');
    expect(res.snapshot.prompt).toEqual({ key: 'calib_start', seq: 1 });
    expect(res.snapshot.calibCountdownRemainMs).toBeNull();
    const startLog = res.logs.find((row) => row.detail && row.detail.event === 'calibration'
      && row.detail.action === 'start');
    expect(startLog.detail).toMatchObject({ calibSec: 3, calibEndMs: 3500 });
    stepLoop(core, 550, 3450, () => still());
    expect(core.snapshot().phase).toBe('CALIBRATING');
    stepLoop(core, 3500, 3550, () => still());
    expect(core.snapshot().phase).toBe('STOPPED');
  });

  test('校准流程与倾角超限未满 1 秒期间拒绝手动电击：ok + 日志，不产生 device.shock', () => {
    const core = new RcCarCore();
    core.start(0);
    const waiting = core.action('shock', {}, 100);
    expect(waiting.ok).toBe(true);
    expect(waiting.effects.filter((e) => e.type === 'device.shock')).toEqual([]);
    expect(waiting.logs[0]).toMatchObject({ level: 'info', message: '校准中，不能手动电击' });
    expect(waiting.logs[0].detail).toMatchObject({
      event: 'command', action: 'ignore', cmd: 'shock', reason: 'calibrating', phase: 'WAIT_CALIB',
    });
    core.action('recalibrate', {}, 1000);
    expect(core.snapshot().phase).toBe('COUNTDOWN');
    expect(core.action('shock', {}, 3000).effects.filter((e) => e.type === 'device.shock')).toEqual([]);
    stepLoop(core, 6050, 8000, () => still());
    expect(core.snapshot().phase).toBe('CALIBRATING');
    expect(core.action('shock', {}, 8000).effects.filter((e) => e.type === 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.manualShocks).toBe(0);

    // 校准完成后：倾角突变 167°，第 1 帧（未满 1 秒）也拒绝手动电击
    const done = calibrated({ reactionSec: 3 });
    const tiltRes = done.step({ nowMs: 3050, events: tiltedEvents(tiltedSample(167)) });
    expect(tiltRes.snapshot.calibTiltOver).toBe(true);
    const blocked = done.action('shock', {}, 3050);
    expect(blocked.ok).toBe(true);
    expect(blocked.effects.filter((e) => e.type === 'device.shock')).toEqual([]);
    expect(blocked.logs.some((row) => row.detail && row.detail.cmd === 'shock'
      && row.detail.reason === 'calib-tilt')).toBe(true);
  });

  test('倾角保护：停止缓冲期内倾角 167° 时按指令被忽略，不经 _resolveStopCheck 误电 not-stopped', () => {
    const core = calibrated({ reactionSec: 3, stopGraceSec: 1.5, standAngleDeg: 55, proneAngleDeg: 25 });
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 6600, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    expect(core.snapshot().phase).toBe('MOVING');
    core.action('release', { cmd: 'forward' }, 6650);
    expect(core.snapshot().phase).toBe('STOPPED');
    expect(core.rt.pendingCheck).not.toBeNull();
    // 停止缓冲期内倾角跳到 167°（未满 1 秒），此时按左转/立起来
    stepTilted(core, 6700, 6700, () => tiltedSample(167));
    const pressed = core.action('press', { cmd: 'left' }, 6700);
    expect(pressed.ok).toBe(true);
    expect(pressed.effects.filter((e) => e.type === 'device.shock')).toEqual([]);
    expect(pressed.snapshot.command).toBeNull();
    expect(pressed.snapshot.stats.violations).toBe(0);
    expect(pressed.snapshot.stats.commands).toBe(1);
    expect(pressed.logs.find((row) => row.detail && row.detail.action === 'ignore').detail)
      .toMatchObject({ cmd: 'left', reason: 'calib-tilt', phase: 'STOPPED' });
    const stand = core.action('press', { cmd: 'stand' }, 6750);
    expect(stand.snapshot.command).toBeNull();
    expect(stand.snapshot.stats.commands).toBe(1);
    // 满 1 秒确认基准失效进入 WAIT_CALIB，全程 0 次电击
    const runs = stepTilted(core, 6750, 8000, () => tiltedSample(167));
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    expect(core.snapshot().phase).toBe('WAIT_CALIB');
    expect(core.snapshot().stats.violations).toBe(0);
  });

  test('重新校准立即下发 shock-stop，避免长电击在倒计时期间继续', () => {
    const core = calibrated();
    const res = core.action('recalibrate', {}, 3100);
    expect(res.effects).toContainEqual({ type: 'device.shock-stop', role: 'punish' });
  });

  test('寸止：开局 seed 16kPa 锁存，重新校准后不因旧读数电击', () => {
    const core = new RcCarCore({ params: { addonMode: 2, edgingMid: 8, edgingCritical: 15, calibCountdownSec: 0 } });
    core.start(0);
    core.step({ nowMs: 1, events: [...imuEvents(still()), prop('pressure', 16, true)] });
    core.action('recalibrate', {}, 50);
    const runs = stepLoop(core, 100, 3200, () => still()); // 校准及之后不再有新压力样本
    expect(core.snapshot().phase).toBe('STOPPED');
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.shocks).toBe(0);
    expect(core.snapshot().stats.violations).toBe(0);
    expect(core.rt.edgingLatched).toBe(true);
    // 回落到中间值以下才重新武装，再升到临界才电
    stepLoop(core, 3250, 4500, () => still({ pressure: 5 }));
    expect(core.snapshot().stats.shocks).toBe(0);
    const rise = stepLoop(core, 4550, 4700, () => still({ pressure: 16 }));
    expect(effectsOf(rise, 'device.shock')).toHaveLength(1);
  });

  test('校准后单帧四元数突变 167° 且不再上报：候选倾角触发保护，0 电击并 1 秒后进入 WAIT_CALIB', () => {
    const core = calibrated({ reactionSec: 3, standAngleDeg: 55, proneAngleDeg: 25 });
    core.action('press', { cmd: 'stand' }, 3500);
    const sample = tiltedSample(167);
    const first = core.step({ nowMs: 3550, events: tiltedEvents(sample) });
    expect(first.effects.filter((e) => e.type === 'device.shock')).toEqual([]);
    expect(first.snapshot.calibTiltOver).toBe(true);
    // 之后宿主去重不再上报 quat，只有 gyro/accel 继续
    const runs = [];
    for (let t = 3600; t <= 6000; t += 50) {
      const res = core.step({
        nowMs: t,
        events: [
          prop('accel', vecHex(sample.accel, ACCEL_SCALE)),
          prop('gyro', vecHex(sample.gyro, GYRO_SCALE)),
        ],
      });
      runs.push({ ts: t, result: res });
    }
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    const snap = core.snapshot();
    expect(snap.stats.violations).toBe(0);
    expect(snap.stats.shocks).toBe(0);
    expect(snap.phase).toBe('WAIT_CALIB');
    expect(snap.calibInvalidTiltDeg).toBeCloseTo(167, 0);
  });

  test('基准失效与重新校准清空压力基线：无新样本时不判不电，补收样本后恢复判定', () => {
    const core = calibrated({ addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 1 }, { pressure: 15 });
    expect(core.snapshot().addon.baseline).toBeCloseTo(15, 1);
    // 倾角 167° 持续 1 秒 → 基准失效：清空压力基线，不按旧基线判 pelvic
    const tiltRuns = stepTilted(core, 3050, 4500, () => tiltedSample(167));
    expect(core.snapshot().phase).toBe('WAIT_CALIB');
    expect(core.rt.baseline.pressure).toBeNull();
    expect(effectsOf(tiltRuns, 'device.shock')).toEqual([]);
    // 重新校准（倒计时 0），校准期间不再有压力样本
    const recal = core.action('recalibrate', {}, 4550);
    expect(recal.snapshot.phase).toBe('CALIBRATING');
    expect(core.rt.baseline.pressure).toBeNull();
    stepTilted(core, 4600, 7600, () => tiltedSample(0));
    expect(core.snapshot().phase).toBe('STOPPED');
    expect(core.snapshot().addon.state).toBe('waiting');
    const idle = stepLoop(core, 7650, 10000, () => still());
    expect(core.snapshot().stats.violations).toBe(0);
    expect(effectsOf(idle, 'device.shock')).toEqual([]);
    // 新压力样本到来：补收约 1 秒样本定基线后恢复判定
    stepLoop(core, 10050, 13000, () => still({ pressure: 5 }));
    expect(core.snapshot().addon.baseline).toBeCloseTo(5, 1);
    expect(core.snapshot().stats.violations).toBeGreaterThan(0);
  });
});

describe('v1.0.12 醒目校准浮层与复用上次校准', () => {
  function savedCalib(extra = {}) {
    return {
      version: 1,
      savedAtMs: 1700000000000,
      quatGravity: [0, 0, 1],
      gravity: [0, 0, 1],
      accelStd: 0.01,
      gyroMean: 0.2,
      ...extra,
    };
  }
  function startWaiting(params = {}) {
    const core = new RcCarCore({ params });
    core.start(0);
    return core;
  }

  test('lastCalibration 快照字段：version/savedAtMs/数值保留 4 位小数且为副本', () => {
    const core = calibrated();
    const snap = core.snapshot();
    expect(Object.keys(snap.lastCalibration).sort()).toEqual(
      ['accelStd', 'gravity', 'gyroMean', 'quatGravity', 'savedAtMs', 'version'],
    );
    expect(snap.lastCalibration).toMatchObject({ version: 1, savedAtMs: 3000 });
    expect(snap.lastCalibration.accelStd).toBeCloseTo(0, 4);
    expect(snap.lastCalibration.gyroMean).toBeCloseTo(0.1875, 4);
    expect(snap.lastCalibration.quatGravity).toEqual([0, 0, 1]);
    expect(snap.lastCalibration.gravity).toEqual([0, 0, 1]);
    const copy = core.snapshot();
    copy.lastCalibration.quatGravity[0] = 9;
    expect(core.snapshot().lastCalibration.quatGravity[0]).toBe(0);
    expect(startWaiting().snapshot().lastCalibration).toBeNull();
  });

  test('offer/use-saved-calib：0 次校准采样直接进入 STOPPED，基线取保存值且 120° 保护照常', () => {
    const core = startWaiting();
    core.step({ nowMs: 50, events: imuEvents(still()) });
    const offer = core.action('offer-saved-calib', { calibration: savedCalib() }, 100);
    expect(offer.ok).toBe(true);
    expect(offer.snapshot.savedCalibAvailable).toBe(true);
    expect(offer.snapshot.savedCalibAtMs).toBe(1700000000000);
    expect(offer.logs[0]).toMatchObject({ level: 'info', message: '已收到上次校准数据' });
    expect(offer.logs[0].detail).toMatchObject({ event: 'calibration', action: 'offer', savedAtMs: 1700000000000 });

    const use = core.action('use-saved-calib', {}, 150);
    expect(use.ok).toBe(true);
    expect(use.snapshot.phase).toBe('STOPPED');
    expect(use.snapshot.prompt).toEqual({ key: 'calib_done', seq: 1 });
    expect(use.snapshot.posture).toBe('prone');
    expect(use.snapshot.calibRetries).toBe(0);
    expect(core.rt.calibAccel).toEqual([]);
    expect(core.rt.calibEndMs).toBe(0);
    expect(core.rt.baseline).toMatchObject({
      accelStd: 0.01, gyroMean: 0.2, quatGravity: [0, 0, 1], gravity: [0, 0, 1], pressure: null,
    });
    const reuseLog = use.logs.find((row) => row.detail && row.detail.action === 'reuse');
    expect(reuseLog).toMatchObject({ level: 'info', message: '已使用上次校准' });
    expect(reuseLog.detail).toMatchObject({
      event: 'calibration', action: 'reuse', savedAtMs: 1700000000000, tiltDeg: 0,
    });
    // 复用后 120° 基准失效保护照常生效
    const runs = stepTilted(core, 200, 3000, () => tiltedSample(130));
    expect(core.snapshot().phase).toBe('WAIT_CALIB');
    expect(core.snapshot().calibInvalidTiltDeg).toBeGreaterThan(120);
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });

  test('use-saved-calib 姿态不一致：savedCalibRejected=true、warn 日志且不改变阶段', () => {
    const core = startWaiting();
    core.action('offer-saved-calib', { calibration: savedCalib() }, 50);
    core.step({ nowMs: 100, events: tiltedEvents(tiltedSample(60)) });
    const res = core.action('use-saved-calib', {}, 150);
    expect(res.ok).toBe(true);
    expect(res.snapshot.phase).toBe('WAIT_CALIB');
    expect(res.snapshot.savedCalibRejected).toBe(true);
    expect(res.snapshot.savedCalibAvailable).toBe(true);
    expect(core.rt.baseline.quatGravity).toBeNull();
    const warn = res.logs.find((row) => row.detail && row.detail.action === 'reuse-rejected');
    expect(warn.level).toBe('warn');
    expect(warn.message).toMatch(/^当前姿态和上次校准不一致（.+°），请重新校准$/);
    expect(warn.detail).toMatchObject({
      event: 'calibration', action: 'reuse-rejected', thresholdDeg: 45, savedAtMs: 1700000000000,
    });
    expect(warn.detail.tiltDeg).toBeGreaterThan(45);
    // 点开始校准清掉拒绝标记
    const recal = core.action('recalibrate', {}, 200);
    expect(recal.snapshot.savedCalibRejected).toBe(false);
    expect(recal.snapshot.phase).toBe('COUNTDOWN');
  });

  test('offer/use-saved-calib：非 WAIT_CALIB 阶段拒绝、非法数据拒绝、IMU 未就绪拒绝', () => {
    const done = calibrated();
    expect(done.action('offer-saved-calib', { calibration: savedCalib() }, 3100).ok).toBe(false);
    expect(done.action('use-saved-calib', {}, 3100).ok).toBe(false);
    const waiting = startWaiting();
    waiting.action('recalibrate', {}, 100);
    expect(waiting.action('offer-saved-calib', { calibration: savedCalib() }, 150).ok).toBe(false);
    expect(waiting.snapshot().savedCalibAvailable).toBe(false);

    const core = startWaiting();
    const bads = [
      null,
      {},
      savedCalib({ version: 2 }),
      savedCalib({ savedAtMs: 0 }),
      savedCalib({ quatGravity: [0, 0], gravity: null }),
      savedCalib({ quatGravity: [0, 0, '1'] }),
      savedCalib({ quatGravity: [0, 0, 0.1], gravity: null }),
      savedCalib({ quatGravity: null, gravity: null }),
      savedCalib({ quatGravity: null }),
      savedCalib({ accelStd: -1 }),
      savedCalib({ gyroMean: Number.NaN }),
    ];
    for (const calibration of bads) {
      const r = core.action('offer-saved-calib', { calibration }, 100);
      expect(r.ok).toBe(false);
      expect(r.code).toBe('INVALID_ACTION');
    }
    expect(core.snapshot().savedCalibAvailable).toBe(false);
    expect(core.action('use-saved-calib', {}, 100).ok).toBe(false);
    core.action('offer-saved-calib', { calibration: savedCalib() }, 150);
    const noImu = core.action('use-saved-calib', {}, 200);
    expect(noImu.ok).toBe(false);
    expect(noImu.code).toBe('INVALID_STATE');
    expect(noImu.logs[0]).toMatchObject({ level: 'warn', message: '姿态数据未就绪，请稍候再试' });
    expect(noImu.logs[0].detail).toMatchObject({ reason: 'imu-not-ready', sensorOnline: false });
    // 只有 accel 的数据被拒；带 quat 的数据在收到 quat 后可复用
    const accelOnly = core.action('offer-saved-calib', { calibration: savedCalib({ quatGravity: null }) }, 250);
    expect(accelOnly.ok).toBe(false);
    expect(accelOnly.code).toBe('INVALID_ACTION');
    core.step({ nowMs: 300, events: imuEvents(still()) });
    const useReady = core.action('use-saved-calib', {}, 350);
    expect(useReady.ok).toBe(true);
    expect(useReady.snapshot.phase).toBe('STOPPED');
  });

  test('暂停时按方向键：返回 PAUSED 并写 command ignore 日志（reason=paused）', () => {
    const core = calibrated();
    core.pause(3100);
    const res = core.action('press', { cmd: 'forward' }, 3200);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('PAUSED');
    expect(res.logs).toHaveLength(1);
    expect(res.logs[0]).toMatchObject({ level: 'info', message: '已暂停，忽略指令' });
    expect(res.logs[0].detail).toMatchObject({
      event: 'command', action: 'ignore', cmd: 'forward', reason: 'paused', phase: 'STOPPED',
    });
    expect(core.snapshot().logs[0].message).toBe('已暂停，忽略指令');
    expect(core.snapshot().stats.commands).toBe(0);
  });

  test('use-saved-calib 姿态数据未就绪（旧 quat 或待确认突跳）拒绝并记录原因', () => {
    const core = startWaiting();
    core.action('offer-saved-calib', { calibration: savedCalib() }, 50);
    core.step({ nowMs: 50, events: imuEvents(still()) });
    const stale = core.action('use-saved-calib', {}, 400);
    expect(stale.ok).toBe(true);
    expect(stale.snapshot.phase).toBe('WAIT_CALIB');
    expect(stale.snapshot.savedCalibRejected).toBe(false);
    expect(core.rt.baseline.quatGravity).toBeNull();
    const warn = stale.logs.find((row) => row.detail && row.detail.action === 'reuse-rejected');
    expect(warn).toMatchObject({ level: 'warn', message: '姿态数据未就绪，请稍候再试' });
    expect(warn.detail).toMatchObject({ reason: 'imu-not-ready' });
    expect(warn.detail.quatAgeMs).toBeGreaterThan(300);

    // 新 quat 到了，但下一帧疑似突跳（quatGravity 未确认，lastQuatGravity 已更新）
    core.step({ nowMs: 450, events: imuEvents(still()) });
    core.step({ nowMs: 500, events: tiltedEvents(tiltedSample(30)) });
    const jump = core.action('use-saved-calib', {}, 520);
    expect(jump.snapshot.phase).toBe('WAIT_CALIB');
    expect(jump.snapshot.savedCalibRejected).toBe(false);
    const jumpWarn = jump.logs.find((row) => row.detail && row.detail.action === 'reuse-rejected');
    expect(jumpWarn.message).toBe('姿态数据未就绪，请稍候再试');
    expect(jumpWarn.detail.reason).toBe('imu-not-ready');
    expect(jumpWarn.detail.jumpDeg).toBeGreaterThanOrEqual(5);
    // 下一帧同姿态确认后（无突跳）夹角 30° 在阈值内，复用成功
    core.step({ nowMs: 550, events: tiltedEvents(tiltedSample(30)) });
    const ok = core.action('use-saved-calib', {}, 570);
    expect(ok.snapshot.phase).toBe('STOPPED');
    expect(ok.snapshot.savedCalibRejected).toBe(false);
  });

  test('只有 accel 的数据不可复用；复用后立即左转 30° 判定通过且不电击', () => {
    const core = startWaiting({ reactionSec: 3, turnDeg: 20 });
    const accelOnly = core.action('offer-saved-calib', {
      calibration: savedCalib({ quatGravity: null }),
    }, 50);
    expect(accelOnly.ok).toBe(false);
    expect(accelOnly.code).toBe('INVALID_ACTION');
    expect(accelOnly.snapshot.savedCalibAvailable).toBe(false);

    core.step({ nowMs: 50, events: imuEvents(still()) });
    core.action('offer-saved-calib', { calibration: savedCalib() }, 100);
    const use = core.action('use-saved-calib', {}, 150);
    expect(use.ok).toBe(true);
    expect(use.snapshot.phase).toBe('STOPPED');
    expect(core.rt.headingAnchorQuat).not.toBeNull();
    const press = core.action('press', { cmd: 'left' }, 200);
    expect(press.snapshot.phase).toBe('TURNING');
    stepLoop(core, 250, 1700, (t) => still({ deg: Math.min(30, (t - 200) * 0.03) }));
    core.action('release', { cmd: 'left' }, 1750);
    const runs = stepLoop(core, 1800, 5200, (t) => still({ deg: Math.min(30, (t - 200) * 0.03) }));
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    const snap = core.snapshot();
    expect(snap.stats.violations).toBe(0);
    expect(snap.stats.completed).toBe(1);
    expect(snap.phase).toBe('STOPPED');
  });

  test('press-ignored 只记 ui- 前缀日志：不建立指令、不改状态、不出 effects（暂停中也可记录）', () => {
    const core = calibrated();
    const before = JSON.stringify(core.snapshot().stats);
    const res = core.action('press-ignored', { cmd: 'forward', reason: 'standing' }, 3100);
    expect(res.ok).toBe(true);
    expect(res.effects).toEqual([]);
    expect(res.snapshot.command).toBeNull();
    expect(JSON.stringify(res.snapshot.stats)).toBe(before);
    expect(res.logs[0]).toMatchObject({ level: 'info', message: '忽略指令' });
    expect(res.logs[0].detail).toMatchObject({
      event: 'command', action: 'ignore', cmd: 'forward', reason: 'ui-standing', phase: 'STOPPED',
    });
    expect(core.action('press-ignored', { cmd: 'fly', reason: 'x' }, 3200).ok).toBe(false);
    core.pause(3300);
    const paused = core.action('press-ignored', { cmd: 'stand', reason: 'paused' }, 3400);
    expect(paused.ok).toBe(true);
    expect(paused.logs[0].detail).toMatchObject({ cmd: 'stand', reason: 'ui-paused' });
    expect(paused.snapshot.command).toBeNull();
    expect(paused.effects).toEqual([]);
  });

  test('附加规则开启时不提供复用：savedCalibAvailable=false、savedCalibBlockedReason=addon、use 被拒', () => {
    const core = startWaiting({ addonMode: 1 });
    expect(core.snapshot().savedCalibBlockedReason).toBe('addon');
    expect(core.snapshot().savedCalibAvailable).toBe(false);
    core.step({ nowMs: 50, events: imuEvents(still({ pressure: 10 })) });
    const offer = core.action('offer-saved-calib', { calibration: savedCalib() }, 100);
    expect(offer.ok).toBe(true);
    expect(offer.snapshot.savedCalibAvailable).toBe(false);
    expect(offer.snapshot.savedCalibBlockedReason).toBe('addon');
    const use = core.action('use-saved-calib', {}, 150);
    expect(use.ok).toBe(false);
    expect(use.code).toBe('INVALID_STATE');
    expect(use.snapshot.phase).toBe('WAIT_CALIB');
    expect(core.rt.baseline.quatGravity).toBeNull();
    // 关闭附加规则后恢复可用
    core.setParams({ addonMode: 0 });
    expect(core.snapshot().savedCalibAvailable).toBe(true);
    expect(core.snapshot().savedCalibBlockedReason).toBeNull();
    expect(core.action('use-saved-calib', {}, 200).snapshot.phase).toBe('STOPPED');
  });
});

describe('v1.0.12 页面：校准浮层、复用上次校准与按键提示', () => {
  const gameJs = fs.readFileSync(path.join(CORE_DIR, 'game.js'), 'utf8');
  const vm = require('vm');

  function mountPage(mode, options = {}) {
    const docListeners = {};
    const elements = new Map();
    const store = new Map(Object.entries(options.storage || {}));
    const localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    };
    function makeEl(id) {
      if (elements.has(id)) return elements.get(id);
      const listeners = {};
      const classes = new Set();
      const attrs = {};
      const el = {
        tagName: id.endsWith('Btn') ? 'BUTTON' : 'DIV',
        disabled: false,
        textContent: '',
        innerHTML: '',
        className: '',
        style: {},
        appendChild: () => {},
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
        hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
        closest: () => ({ setAttribute: () => {} }),
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          toggle: (c, on) => {
            const next = on === undefined ? !classes.has(c) : !!on;
            if (next) classes.add(c); else classes.delete(c);
            return next;
          },
          contains: (c) => classes.has(c),
        },
        addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
        trigger: (ev, payload = {}) => (listeners[ev] || []).forEach((fn) => fn({ preventDefault: () => {}, ...payload })),
        click: () => (listeners.click || []).forEach((fn) => fn({ preventDefault: () => {}, detail: 1 })),
      };
      elements.set(id, el);
      return el;
    }
    const cmdBtns = ['forward', 'backward', 'left', 'right', 'stand', 'prone'].map((cmd) => {
      const btn = makeEl('#cmd-' + cmd);
      const baseGet = btn.getAttribute;
      btn.getAttribute = (k) => (k === 'data-cmd' ? cmd : baseGet(k));
      return btn;
    });
    const sent = [];
    let snapshotCb = null;
    const bridge = {
      mode,
      onSnapshot: (cb) => { snapshotCb = cb; },
      sendAction: (action, payload) => { sent.push({ action, payload }); return Promise.resolve(); },
      start: () => {},
    };
    const t = (zh, vars) => String(zh).replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] != null ? String(vars[k]) : m));
    const context = {
      window: {
        GameRuntimeBridge: bridge,
        localStorage,
        addEventListener: () => {},
        matchMedia: () => ({ matches: true }),
      },
      GameI18n: { t, locale: () => 'zh', apply: () => {} },
      document: {
        readyState: 'complete',
        hidden: false,
        createElement: () => makeEl('dyn-' + Math.random()),
        createElementNS: () => makeEl('svg-' + Math.random()),
        querySelector: (sel) => makeEl(sel),
        querySelectorAll: (sel) => (sel === '[data-cmd]' ? cmdBtns : []),
        addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
        removeEventListener: () => {},
      },
      Audio: function Audio() { return { addEventListener: () => {}, removeEventListener: () => {}, play: () => Promise.resolve(), pause: () => {} }; },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
      Date, Math, Number, String, Object, Array, JSON, console,
    };
    context.window.document = context.document;
    if (options.brokenStorage) {
      Object.defineProperty(context.window, 'localStorage', {
        get() { throw new Error('storage denied'); },
      });
    }
    vm.runInNewContext(gameJs, context);
    return {
      sent,
      store,
      cmdByName: Object.fromEntries(cmdBtns.map((b) => [b.getAttribute('data-cmd'), b])),
      el: (sel) => makeEl(sel),
      push: (status, snap) => snapshotCb(status, snap),
      keyDown: (code) => (docListeners.keydown || []).forEach((fn) => fn({ code, key: code, repeat: false, target: { tagName: 'BODY' }, preventDefault: () => {} })),
    };
  }

  test('WAIT_CALIB 显示浮层与两个按钮，点击发出对应动作，警示条按状态显示', () => {
    const app = mountPage('remote');
    app.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      startedAtMs: 500, calibInvalidTiltDeg: null, savedCalibAvailable: true,
      savedCalibAtMs: 1700000000000, savedCalibRejected: false,
    });
    expect(app.el('#calibOverlay').classList.contains('hidden')).toBe(false);
    expect(app.el('#calibWaitView').classList.contains('hidden')).toBe(false);
    expect(app.el('#calibCountdownView').classList.contains('hidden')).toBe(true);
    expect(app.el('#calibCalibratingView').classList.contains('hidden')).toBe(true);
    expect(app.el('#calibSavedWrap').classList.contains('hidden')).toBe(false);
    expect(app.el('#calibUseSavedBtn').textContent).toMatch(/^使用上次校准（\d{2}-\d{2} \d{2}:\d{2}）$/);
    expect(app.el('#calibUseSavedBtn').disabled).toBe(false);
    expect(app.el('#calibStartBtn').disabled).toBe(false);
    expect(app.el('#calibTiltWarn').classList.contains('hidden')).toBe(true);
    expect(app.el('#calibRejectWarn').classList.contains('hidden')).toBe(true);
    app.el('#calibStartBtn').click();
    expect(app.sent[app.sent.length - 1]).toEqual({ action: 'recalibrate', payload: {} });
    app.el('#calibUseSavedBtn').click();
    expect(app.sent[app.sent.length - 1]).toEqual({ action: 'use-saved-calib', payload: {} });

    // 没有可用上次校准时隐藏次按钮
    app.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      startedAtMs: 500, calibInvalidTiltDeg: 167.2, savedCalibAvailable: false, savedCalibRejected: true,
    });
    expect(app.el('#calibSavedWrap').classList.contains('hidden')).toBe(true);
    expect(app.el('#calibTiltWarn').classList.contains('hidden')).toBe(false);
    expect(app.el('#calibTiltWarn').textContent).toContain('姿态和校准时相差太大（167.2°），请重新校准');
    expect(app.el('#calibRejectWarn').classList.contains('hidden')).toBe(false);
    // 原有 promptBanner 文案保留
    expect(app.el('#promptText').textContent).toContain('姿态和校准时相差太大');
  });

  test('COUNTDOWN 显示大数字、CALIBRATING 显示进度与重试提示、STOPPED 隐藏浮层', () => {
    const app = mountPage('remote');
    app.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'COUNTDOWN', posture: 'prone',
      startedAtMs: 500, calibCountdownRemainMs: 4200,
    });
    expect(app.el('#calibOverlay').classList.contains('hidden')).toBe(false);
    expect(app.el('#calibCountdownView').classList.contains('hidden')).toBe(false);
    expect(app.el('#calibWaitView').classList.contains('hidden')).toBe(true);
    expect(app.el('#calibCountdownNum').textContent).toBe('5');
    expect(app.el('#promptText').textContent).toContain('秒后开始校准');
    app.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'COUNTDOWN', posture: 'prone',
      startedAtMs: 500, calibCountdownRemainMs: 1900,
    });
    expect(app.el('#calibCountdownNum').textContent).toBe('2');

    app.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'CALIBRATING', posture: 'prone',
      startedAtMs: 500, calibRemainMs: 2000, calibTotalMs: 3000, calibRetries: 1,
    });
    expect(app.el('#calibCalibratingView').classList.contains('hidden')).toBe(false);
    expect(app.el('#calibProgressBar').style.width).toBe('33.3%');
    expect(app.el('#calibRetryText').classList.contains('hidden')).toBe(false);
    app.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'CALIBRATING', posture: 'prone',
      startedAtMs: 500, calibRemainMs: 500, calibTotalMs: 3000, calibRetries: 0,
    });
    expect(app.el('#calibProgressBar').style.width).toBe('83.3%');
    expect(app.el('#calibRetryText').classList.contains('hidden')).toBe(true);

    app.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'prone', startedAtMs: 500,
    });
    expect(app.el('#calibOverlay').classList.contains('hidden')).toBe(true);
  });

  test('禁用的方向键点击/按键只发送一次 press-ignored 并显示对应提示；未授权完全不发', () => {
    const remote = mountPage('remote');
    // 未收到授权快照前：不发
    remote.keyDown('KeyW');
    expect(remote.sent).toEqual([]);
    remote.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone', startedAtMs: 500,
    });
    const fwd = remote.cmdByName.forward;
    expect(fwd.classList.contains('is-disabled')).toBe(true);
    expect(fwd.getAttribute('aria-disabled')).toBe('true');
    expect(fwd.disabled).toBe(false);
    fwd.trigger('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1 });
    expect(remote.sent[remote.sent.length - 1]).toEqual({
      action: 'press-ignored', payload: { cmd: 'forward', reason: 'wait-calib' },
    });
    expect(remote.el('#toast').textContent).toBe('请先完成校准');
    expect(remote.el('#toast').classList.contains('show')).toBe(true);
    // 不建立按住状态：后续不会定时重发
    remote.keyDown('KeyW');
    expect(remote.el('#toast').textContent).toBe('请先完成校准');

    remote.push({ authorized: true }, {
      running: true, ended: false, paused: true, phase: 'STOPPED', posture: 'prone', startedAtMs: 500,
    });
    remote.cmdByName.left.trigger('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 2 });
    expect(remote.sent[remote.sent.length - 1]).toEqual({
      action: 'press-ignored', payload: { cmd: 'left', reason: 'paused' },
    });
    expect(remote.el('#toast').textContent).toBe('已暂停');

    remote.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'standing', startedAtMs: 500,
    });
    remote.cmdByName.forward.trigger('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 3 });
    expect(remote.sent[remote.sent.length - 1]).toEqual({
      action: 'press-ignored', payload: { cmd: 'forward', reason: 'standing' },
    });
    expect(remote.el('#toast').textContent).toBe('直立时不能爬行');
    remote.keyDown('KeyE');
    expect(remote.sent[remote.sent.length - 1]).toEqual({
      action: 'press-ignored', payload: { cmd: 'stand', reason: 'already-standing' },
    });
    expect(remote.el('#toast').textContent).toBe('已经直立了');
    // 禁用按键从未发出过 press
    expect(remote.sent.filter((row) => row.action === 'press')).toEqual([]);
  });

  test('浮层右上角固定暂停/急停按钮：暂停时显示继续，点击发出对应动作', () => {
    const app = mountPage('remote');
    app.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      startedAtMs: 500, calibInvalidTiltDeg: null, savedCalibAvailable: false,
    });
    expect(app.el('#calibOverlay').classList.contains('hidden')).toBe(false);
    expect(app.el('#calibStopBtn').disabled).toBe(false);
    expect(app.el('#calibPauseBtn').disabled).toBe(false);
    expect(app.el('#calibPauseBtn').textContent).toBe('暂停');
    expect(app.el('#calibPausedRow').classList.contains('hidden')).toBe(true);
    app.el('#calibPauseBtn').click();
    expect(app.sent[app.sent.length - 1]).toEqual({ action: 'pause', payload: {} });
    app.el('#calibStopBtn').click();
    expect(app.sent[app.sent.length - 1]).toEqual({ action: 'stop', payload: {} });

    app.push({ authorized: true }, {
      running: true, ended: false, paused: true, phase: 'COUNTDOWN', posture: 'prone',
      startedAtMs: 500, calibCountdownRemainMs: 3000,
    });
    expect(app.el('#calibPausedRow').classList.contains('hidden')).toBe(false);
    expect(app.el('#calibPauseBtn').textContent).toBe('继续');
    app.el('#calibPauseBtn').click();
    expect(app.sent[app.sent.length - 1]).toEqual({ action: 'resume', payload: {} });

    const html = fs.readFileSync(path.join(CORE_DIR, 'index.html'), 'utf8');
    expect(html).toContain('overflow-y:auto');
    expect(html).toContain('margin:auto');
    expect(html).toContain('env(safe-area-inset-top)');
    expect(html).toContain('env(safe-area-inset-right)');
    expect(html.indexOf('id="calibPauseBtn"')).toBeLessThan(html.indexOf('class="calib-card"'));
    expect(html.indexOf('id="calibStopBtn"')).toBeLessThan(html.indexOf('class="calib-card"'));
  });

  test('主机端保存 lastCalibration 到 localStorage，进入 WAIT_CALIB 时 offer 一次；远程端不读写', () => {
    const cal = {
      version: 1, savedAtMs: 1700000000000, quatGravity: [0, 0, 1], gravity: [0, 0, 1],
      accelStd: 0.01, gyroMean: 0.2,
    };
    const host = mountPage('host');
    host.push({}, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      startedAtMs: 1000, savedCalibAvailable: false, savedCalibAtMs: null,
    });
    expect(host.sent.filter((row) => row.action === 'offer-saved-calib')).toEqual([]);
    host.push({}, {
      running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'prone',
      startedAtMs: 1000, lastCalibration: cal,
    });
    expect(JSON.parse(host.store.get('rc-car:lastCalibration'))).toEqual(cal);
    // 下一局进入 WAIT_CALIB：发一次 offer
    host.push({}, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      startedAtMs: 2000, savedCalibAvailable: false, savedCalibAtMs: null,
    });
    let offers = host.sent.filter((row) => row.action === 'offer-saved-calib');
    expect(offers).toHaveLength(1);
    expect(offers[0].payload).toEqual({ calibration: cal });
    // 同一局重复 WAIT_CALIB 快照不重复发
    host.push({}, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      startedAtMs: 2000, savedCalibAvailable: false, savedCalibAtMs: null,
    });
    offers = host.sent.filter((row) => row.action === 'offer-saved-calib');
    expect(offers).toHaveLength(1);
    // 核心已确认收到同样的 savedAtMs 时不再 offer
    host.push({}, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      startedAtMs: 3000, savedCalibAvailable: true, savedCalibAtMs: 1700000000000,
    });
    offers = host.sent.filter((row) => row.action === 'offer-saved-calib');
    expect(offers).toHaveLength(1);

    // 远程端：即使快照带 lastCalibration 也不写 localStorage、不发 offer
    const remote = mountPage('remote');
    remote.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'prone',
      startedAtMs: 1000, lastCalibration: cal,
    });
    expect(remote.store.has('rc-car:lastCalibration')).toBe(false);
    remote.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      startedAtMs: 2000, savedCalibAvailable: false, savedCalibAtMs: null,
    });
    expect(remote.sent.filter((row) => row.action === 'offer-saved-calib')).toEqual([]);
    expect(remote.store.size).toBe(0);
  });

  test('localStorage 不可用时退回内存保存，同一会话内仍能 offer 上次校准', () => {
    const cal = {
      version: 1, savedAtMs: 1700000000000, quatGravity: [0, 0, 1], gravity: [0, 0, 1],
      accelStd: 0.01, gyroMean: 0.2,
    };
    const host = mountPage('host', { brokenStorage: true });
    host.push({}, {
      running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'prone',
      startedAtMs: 1000, lastCalibration: cal,
    });
    host.push({}, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      startedAtMs: 2000, savedCalibAvailable: false, savedCalibAtMs: null,
    });
    const offers = host.sent.filter((row) => row.action === 'offer-saved-calib');
    expect(offers).toHaveLength(1);
    expect(offers[0].payload).toEqual({ calibration: cal });
  });

  test('页面认为暂停但核心已恢复：按 E/A 只发 press-ignored，核心不建立指令也不电击', () => {
    const app = mountPage('remote');
    app.push({ authorized: true }, {
      running: true, ended: false, paused: true, phase: 'STOPPED', posture: 'prone', startedAtMs: 500,
    });
    app.keyDown('KeyE');
    app.keyDown('KeyA');
    const actions = app.sent.slice(-2);
    expect(actions).toEqual([
      { action: 'press-ignored', payload: { cmd: 'stand', reason: 'paused' } },
      { action: 'press-ignored', payload: { cmd: 'left', reason: 'paused' } },
    ]);
    expect(app.sent.some((row) => row.action === 'press')).toBe(false);

    // 核心实际已经恢复：回放页面发出的动作不会建立指令、不会电击
    const core = calibrated();
    core.pause(3100);
    core.resume(3150);
    const runs = [];
    actions.forEach((row, index) => {
      const res = core.action(row.action, row.payload, 3200 + index * 50);
      runs.push({ ts: 3200 + index * 50, result: res });
    });
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    const snap = core.snapshot();
    expect(snap.command).toBeNull();
    expect(snap.stats.commands).toBe(0);
    expect(snap.stats.shocks).toBe(0);
    expect(runs[0].result.logs[0].detail).toMatchObject({ action: 'ignore', cmd: 'stand', reason: 'ui-paused' });
  });

  test('附加规则开启时浮层次按钮变灰说明且点击无效；主机端不发 offer', () => {
    const cal = {
      version: 1, savedAtMs: 1700000000000, quatGravity: [0, 0, 1], gravity: [0, 0, 1],
      accelStd: 0.01, gyroMean: 0.2,
    };
    const app = mountPage('remote');
    app.push({ authorized: true }, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      startedAtMs: 500, savedCalibAvailable: false, savedCalibAtMs: 1700000000000,
      savedCalibBlockedReason: 'addon', addon: { mode: 1 },
    });
    expect(app.el('#calibSavedWrap').classList.contains('hidden')).toBe(false);
    const btn = app.el('#calibUseSavedBtn');
    expect(btn.disabled).toBe(true);
    expect(btn.classList.contains('is-blocked')).toBe(true);
    expect(btn.textContent).toBe('附加规则开启时需要重新校准（采压力基线）');
    expect(app.el('#calibSavedNote').classList.contains('hidden')).toBe(true);
    btn.click();
    expect(app.sent.filter((row) => row.action === 'use-saved-calib')).toEqual([]);

    const host = mountPage('host', {
      storage: { 'rc-car:lastCalibration': JSON.stringify(cal) },
    });
    host.push({}, {
      running: true, ended: false, paused: false, phase: 'WAIT_CALIB', posture: 'prone',
      startedAtMs: 1000, savedCalibAvailable: false, savedCalibBlockedReason: 'addon', addon: { mode: 1 },
    });
    expect(host.sent.filter((row) => row.action === 'offer-saved-calib')).toEqual([]);
  });
});

describe('v1.0.13 测试模式与最近判定', () => {
  test('纯预测模式忽略遥控和手动电击，自由动作不计违规', () => {
    const core = calibrated({ testMode: true });
    expect(core.snapshot().testMode).toBe(true);
    expect(core.action('press', { cmd: 'forward' }, 3500).snapshot.command).toBeNull();
    expect(core.action('shock', {}, 3510).effects).toEqual([]);
    const runs = stepLoop(core, 3550, 6600, (t) => crawling(t));
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
    expect(core.snapshot().judge.activity).toMatchObject({ key: 'crawling', turn: null });
    expect(core.snapshot().stats).toMatchObject({ violations: 0, shocks: 0, manualShocks: 0 });
    expect(core.snapshot().recentResults).toEqual([]);
  });

  test('正常模式 lastViolation 字段齐全且有电压，并升档电击', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    const runs = stepLoop(core, 3550, 6600, () => still(), { refill: { cmd: 'forward', nextAt: 3900 } });
    expect(effectsOf(runs, 'device.shock')).toHaveLength(1);
    const snap = core.snapshot();
    expect(snap.testMode).toBe(false);
    expect(snap.level).toBe(2);
    expect(snap.stats.shocks).toBe(1);
    expect(snap.lastViolation).toEqual({
      reason: 'no-start',
      label: '未起步',
      message: '要求前进，实际没动',
      want: '前进',
      actual: '没动',
      detail: expect.stringContaining('m/s²'),
      atMs: expect.any(Number),
      cmd: 'forward',
      level: 1,
      voltage: 10,
      durationMs: 1000,
      test: false,
    });
    expect(snap.lastViolation.merged).toBeUndefined();
  });

  test('recentResults 记录完成与违规（最新在前，上限 8）', () => {
    const core = calibrated({ deescalateAfter: 50 });
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 7000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    core.action('release', { cmd: 'forward' }, 7050);
    stepLoop(core, 7100, 9300, () => still());
    let snap = core.snapshot();
    expect(snap.recentResults).toHaveLength(1);
    expect(snap.recentResults[0]).toMatchObject({
      kind: 'complete', cmd: 'forward', label: '完成', message: '前进 完成',
    });
    expect(snap.recentResults[0].atMs).toBeGreaterThanOrEqual(8500);
    let t = 9350;
    for (let i = 0; i < 5; i += 1) {
      core.action('press', { cmd: 'right' }, t);
      core.action('release', { cmd: 'right' }, t + 50);
      stepLoop(core, t + 100, t + 3100, () => still());
      t += 3200;
    }
    snap = core.snapshot();
    expect(snap.stats.violations).toBe(5);
    expect(snap.recentResults).toHaveLength(6);
    expect(snap.recentResults[0]).toMatchObject({
      kind: 'violation', cmd: 'right', reason: 'turn-timeout', label: '转向不足', test: false,
      want: '右转 20°', actual: '只转了 0°',
    });
    expect(snap.recentResults[0].message).toBe('要求右转 20°，实际只转了 0°');
    expect(snap.recentResults[0].detail).toContain('转向不足 0.0/20.0°');
    expect(snap.recentResults[0].voltage).toBeGreaterThanOrEqual(10);
    expect(snap.recentResults[5]).toMatchObject({ kind: 'complete', cmd: 'forward' });
    for (let i = 0; i < 4; i += 1) {
      core.action('press', { cmd: 'right' }, t);
      core.action('release', { cmd: 'right' }, t + 50);
      stepLoop(core, t + 100, t + 3100, () => still());
      t += 3200;
    }
    snap = core.snapshot();
    expect(snap.recentResults).toHaveLength(8);
    expect(snap.recentResults.every((row) => row.kind === 'violation')).toBe(true);
    expect(snap.recentResults[0].atMs).toBeGreaterThan(snap.recentResults[7].atMs);
    // 重新开局清空
    core.stop(999999, 'stop');
    core.start(1000000);
    expect(core.snapshot().recentResults).toEqual([]);
    expect(core.snapshot().lastViolation).toBeNull();
  });

  test('合并违规：lastViolation 更新为最新一条并带 merged:true，电压用本 tick 那次；测试模式不进行判罚', () => {
    const build = (testMode) => {
      const core = calibrated(
        { addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 0.5, pelvicOnlyMoving: true, reactionSec: 3, testMode },
        { pressure: 10 },
      );
      core.action('press', { cmd: 'forward' }, 3500);
      stepTilted(core, 3550, 4000, (t) => tiltedSample((t - 3500) * 0.08, 0, { pressure: 8 }));
      const merged = core.step({
        nowMs: 4050,
        events: tiltedEvents(tiltedSample(50, 0, { pressure: 8 })),
      });
      return { core, merged };
    };
    const normal = build(false);
    expect(normal.merged.effects.filter((e) => e.type === 'device.shock')).toHaveLength(1);
    expect(normal.core.snapshot().lastViolation).toMatchObject({
      reason: 'posture-broken', merged: true, voltage: 10, level: 1, test: false,
    });
    expect(normal.core.snapshot().lastViolation.label).toBe('姿态失守');
    const test = build(true);
    expect(test.merged.effects.filter((e) => e.type === 'device.shock')).toHaveLength(0);
    expect(test.core.snapshot().stats.violations).toBe(0);
    expect(test.core.snapshot().stats.shocks).toBe(0);
    expect(test.core.snapshot().lastViolation).toBeNull();
  });

  test('judge 快照：未开局/无 IMU 不抛错；校准、待命、前进、转向、起趴、停止各期望与字段齐全', () => {
    const fresh = new RcCarCore();
    expect(() => fresh.snapshot()).not.toThrow();
    let snap = fresh.snapshot();
    expect(snap.judge).toMatchObject({
      motion: { moving: false, accelStd: 0, accelLimit: 0.15, gyroMean: 0, gyroLimit: 20 },
      heading: { tolerance: 35, confidence: 'high' },
      posture: { posture: 'prone', tiltDeg: 0, standAngleDeg: 55, proneAngleDeg: 25 },
      imuAgeMs: null,
      expect: 'idle',
      expectDeadlineMs: null,
    });
    expect(snap.recentResults).toEqual([]);
    expect(snap.testMode).toBe(false);

    const core = new RcCarCore({ params: { calibCountdownSec: 0 } });
    core.start(0);
    snap = core.snapshot();
    expect(snap.judge.expect).toBe('calibrate');
    expect(snap.judge.expectDeadlineMs).toBeNull();
    expect(snap.judge.imuAgeMs).toBeNull();
    core.action('recalibrate', {}, 0);
    core.step({ nowMs: 50, events: imuEvents(still()) });
    expect(core.snapshot().judge.imuAgeMs).toBe(0);
    stepLoop(core, 100, CALIB_END_MS, () => still());
    snap = core.snapshot();
    expect(snap.judge.expect).toBe('stop');
    expect(snap.judge.expectDeadlineMs).toBe(CALIB_END_MS + 1500);
    expect(snap.judge.motion.accelLimit).toBeCloseTo(0.15, 1);
    expect(snap.judge.motion.gyroLimit).toBeGreaterThanOrEqual(20);
    expect(snap.judge.motion.gyroLimit).toBeLessThan(20.5);

    // 前进：move + 指令 deadline；在动、朝向偏差与容差
    core.action('press', { cmd: 'forward' }, 3100);
    const moving = stepLoop(core, 3150, 3500, (t) => crawling(t));
    snap = moving[moving.length - 1].result.snapshot;
    expect(snap.judge.expect).toBe('move');
    expect(snap.judge.expectDeadlineMs).toBe(6100);
    expect(snap.judge.motion.moving).toBe(true);
    expect(snap.judge.heading).toMatchObject({ tolerance: 35, confidence: 'high' });
    expect(typeof snap.judge.heading.delta).toBe('number');
    core.action('release', { cmd: 'forward' }, 3550);
    snap = core.snapshot();
    expect(snap.judge.expect).toBe('stop');
    expect(snap.judge.expectDeadlineMs).toBe(5050);

    // 转向：turn + deadline
    core.action('press', { cmd: 'right' }, 5100);
    snap = core.snapshot();
    expect(snap.judge.expect).toBe('turn');
    expect(snap.judge.expectDeadlineMs).toBe(8100);
    core.action('release', { cmd: 'right' }, 5150);
    stepLoop(core, 5200, 8100, () => still());
    // 起趴：stand / prone + deadline
    core.action('press', { cmd: 'stand' }, 8200);
    snap = core.snapshot();
    expect(snap.judge.expect).toBe('stand');
    expect(snap.judge.expectDeadlineMs).toBe(8200 + 4000);
    stepTilted(core, 8250, 9500, (t) => tiltedSample(Math.min(70, (t - 8200) * 0.1)));
    snap = core.snapshot();
    expect(snap.judge.posture.posture).toBe('standing');
    expect(snap.judge.posture.tiltDeg).toBeGreaterThanOrEqual(55);
    expect(snap.judge.expect).toBe('stop');
    core.action('press', { cmd: 'prone' }, 9600);
    snap = core.snapshot();
    expect(snap.judge.expect).toBe('prone');
    expect(snap.judge.expectDeadlineMs).toBe(9600 + 4000);
  });

  test('setParams 中途开关 testMode 立即生效：普通模式判罚、测试模式暂停判罚、关闭后恢复', () => {
    const core = calibrated();
    core.action('press', { cmd: 'right' }, 3500);
    core.action('release', { cmd: 'right' }, 3600);
    const first = stepLoop(core, 3650, 6700, () => still());
    expect(effectsOf(first, 'device.shock')).toHaveLength(1);
    expect(core.snapshot().testMode).toBe(false);
    expect(core.snapshot().level).toBe(2);

    expect(core.setParams({ testMode: true }).ok).toBe(true);
    expect(core.snapshot().testMode).toBe(true);
    core.action('press', { cmd: 'right' }, 6750);
    core.action('release', { cmd: 'right' }, 6800);
    const second = stepLoop(core, 6850, 9900, () => still());
    expect(effectsOf(second, 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.violations).toBe(1);
    expect(core.snapshot().command).toBeNull();
    expect(core.snapshot().level).toBe(2);
    expect(core.snapshot().stats.shocks).toBe(1);

    // 退出纯预测先重新校准，校准完成后才恢复判罚
    expect(core.setParams({ testMode: false }).ok).toBe(true);
    expect(core.snapshot().phase).toBe('CALIBRATING');
    stepLoop(core, 9950, 12950, () => still());
    expect(core.snapshot().phase).toBe('STOPPED');
    core.action('press', { cmd: 'right' }, 13000);
    core.action('release', { cmd: 'right' }, 13050);
    const third = stepLoop(core, 13100, 16150, () => still());
    expect(effectsOf(third, 'device.shock')).toHaveLength(1);
    expect(effectsOf(third, 'device.shock')[0].voltage).toBe(15);
    expect(core.snapshot().level).toBe(3);
    expect(core.snapshot().lastViolation).toMatchObject({ test: false, voltage: 15, level: 2 });
  });
});

describe('v1.0.13 页面：测试面板与最近判定', () => {
  const gameJs = fs.readFileSync(path.join(CORE_DIR, 'game.js'), 'utf8');
  const vm = require('vm');

  function mount() {
    const elements = new Map();
    const sent = [];
    let snapshotCb = null;
    function makeEl(sel) {
      if (elements.has(sel)) return elements.get(sel);
      const classes = new Set();
      const attrs = {};
      const listeners = {};
      const el = {
        tagName: 'DIV', disabled: false, textContent: '', innerHTML: '', className: '', style: {},
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
        closest: () => ({ setAttribute: () => {} }),
        appendChild: () => {},
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          toggle: (c, on) => {
            const next = on === undefined ? !classes.has(c) : !!on;
            if (next) classes.add(c); else classes.delete(c);
            return next;
          },
          contains: (c) => classes.has(c),
        },
        addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
        click: () => (listeners.click || []).forEach((fn) => fn({ preventDefault: () => {}, detail: 1 })),
      };
      elements.set(sel, el);
      return el;
    }
    const bridge = {
      mode: 'host',
      onSnapshot: (cb) => { snapshotCb = cb; },
      sendAction: (action, payload) => { sent.push({ action, payload }); return Promise.resolve(); },
      start: () => {},
    };
    const t = (zh, vars) => String(zh).replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] != null ? String(vars[k]) : m));
    const context = {
      window: {
        GameRuntimeBridge: bridge,
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        addEventListener: () => {},
        matchMedia: () => ({ matches: true }),
      },
      GameI18n: { t, locale: () => 'zh', apply: () => {} },
      document: {
        readyState: 'complete',
        hidden: false,
        createElement: () => makeEl('dyn-' + Math.random()),
        createElementNS: () => makeEl('svg-' + Math.random()),
        querySelector: (sel) => makeEl(sel),
        querySelectorAll: () => [],
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      Audio: function Audio() {
        return { addEventListener: () => {}, removeEventListener: () => {}, play: () => Promise.resolve(), pause: () => {} };
      },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
      Date, Math, Number, String, Object, Array, JSON, console,
    };
    context.window.document = context.document;
    vm.runInNewContext(gameJs, context);
    return { sent, el: (sel) => makeEl(sel), push: (status, snap) => snapshotCb(status, snap) };
  }

  const baseSnap = {
    running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'prone',
    startedAtMs: 1000, elapsedMs: 4000, voiceEnabled: false, sensorOnline: true,
    stats: { shocks: 0, violations: 0 }, recentResults: [], lastViolation: null,
  };

  test('正常模式：隐藏测试面板与 pill；最近判定显示惩罚原因、相对时间与记录列表，新违规弹 toast', () => {
    const app = mount();
    app.push({}, baseSnap);
    expect(app.el('#testPanel').classList.contains('hidden')).toBe(true);
    expect(app.el('#testModePill').classList.contains('hidden')).toBe(true);
    expect(app.el('#driveControls').classList.contains('hidden')).toBe(false);
    expect(app.el('#lastViolationMsg').textContent).toBe('还没有惩罚');
    expect(app.el('#recentResults').innerHTML).toContain('暂无判定记录');

    const violation = {
      reason: 'no-start', label: '未起步', message: '要求前进，实际没动',
      want: '前进', actual: '没动', detail: '加速度波动 0.02/0.15m/s²，角速度 0.2/20.0°/s',
      atMs: 2500, cmd: 'forward', level: 1, voltage: 10, durationMs: 1000, test: false,
    };
    const snap = {
      ...baseSnap,
      lastViolation: violation,
      recentResults: [
        {
          kind: 'violation', atMs: 2500, cmd: 'forward', reason: 'no-start', label: '未起步',
          message: violation.message, want: violation.want, actual: violation.actual, detail: violation.detail,
          voltage: 10, test: false,
        },
        { kind: 'complete', atMs: 2000, cmd: 'forward', label: '完成', message: '前进 完成' },
      ],
    };
    app.push({}, snap);
    expect(app.el('#lastViolationMsg').textContent).toBe(violation.message);
    expect(app.el('#lastViolationMeta').textContent).toBe('2 秒前 · 前进 · 电击 10V');
    expect(app.el('#toast').textContent).toBe(violation.message);
    expect(app.el('#toast').classList.contains('show')).toBe(true);
    const listHtml = app.el('#recentResults').innerHTML;
    expect(listHtml).toContain('rr-item violation');
    expect(listHtml).toContain('rr-item complete');
    expect(listHtml).toContain('00:01');
    expect(listHtml).toContain('前进 完成');
    expect(listHtml).toContain('要求前进，实际没动');
    expect(listHtml).toContain('rr-detail');
    expect(listHtml).toContain('加速度波动 0.02/0.15m/s²');
    app.push({}, { ...snap, prompt: { key: 'violation', seq: 1 } });
    expect(app.el('#promptText').textContent).toBe('没有照做 · 要求前进，实际没动');
    // 同一 atMs 的后续快照不重复弹 toast
    app.el('#toast').classList.remove('show');
    app.push({}, snap);
    expect(app.el('#toast').classList.contains('show')).toBe(false);
  });

  test('测试模式：显示 pill 与测试面板、纯预测状态与详细数据、测试违规 banner，隐藏遥控并保留重新校准', () => {
    const app = mount();
    const judge = {
      motion: { moving: true, accelStd: 1.8, accelLimit: 0.15, gyroMean: 31.8, gyroLimit: 20.2 },
      heading: { delta: -4.5, tolerance: 35, confidence: 'high', reason: '' },
      posture: { posture: 'prone', tiltDeg: 2, standAngleDeg: 55, proneAngleDeg: 25 },
      imuAgeMs: 40,
      expect: 'move',
      expectDeadlineMs: 8000,
      activity: { key: 'crawling', turn: null, moving: true },
      verdict: 'ok',
    };
    app.push({}, {
      ...baseSnap,
      testMode: true,
      phase: 'MOVING',
      magAccuracy: 3,
      command: { cmd: 'forward', held: true, sinceMs: 3000, deadlineMs: 8000, progressDeg: 0, targetDeg: 0, status: 'pending' },
      judge,
    });
    expect(app.el('#testPanel').classList.contains('hidden')).toBe(false);
    expect(app.el('#testModePill').classList.contains('hidden')).toBe(false);
    expect(app.el('#driveControls').classList.contains('hidden')).toBe(true);
    expect(app.el('#tpSensorVal').textContent).toBe('在线');
    expect(app.el('#tpSensorDetail').textContent).toBe('数据间隔 40 ms · 磁精度 3/3');
    expect(app.el('#tpActivityVal').textContent).toBe('前进或后退');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpSensorLight').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpCalibVal').textContent).toBe('已校准');
    expect(app.el('#tpMotionVal').textContent).toContain('在动');
    expect(app.el('#tpMotionVal').textContent).toContain('1.80/0.15 m/s²');
    expect(app.el('#tpAccelBar').classList.contains('over')).toBe(true);
    expect(app.el('#tpPostureVal').textContent).toContain('趴姿');
    expect(app.el('#tpPostureVal').textContent).toContain('2.0°');
    expect(app.el('#tpHeadingVal').textContent).toBe('偏差 -4.5° / 容差 35.0° · 置信度高');
    expect(app.el('#testRecalBtn').disabled).toBe(false);
    app.el('#testRecalBtn').click();
    expect(app.sent[app.sent.length - 1]).toEqual({ action: 'recalibrate', payload: {} });

    // 低置信度显示原因；测试模式违规 banner 区分文字；状态灯只看 activity 不看 verdict
    app.push({}, {
      ...baseSnap,
      testMode: true,
      phase: 'STOPPED',
      magAccuracy: 1,
      prompt: { key: 'violation', seq: 3 },
      lastViolation: {
        reason: 'not-stopped', label: '未停止', message: '要求停下别动，实际还在动',
        want: '停下别动', actual: '还在动', detail: '加速度波动 0.02/0.15m/s²，角速度 0.2/20.0°/s',
        atMs: 4500, cmd: null, level: 1, voltage: 10, durationMs: 1000, test: true,
      },
      judge: {
        ...judge,
        heading: { delta: 0, tolerance: 35, confidence: 'low', reason: 'mag' },
        motion: { moving: false, accelStd: 0.02, accelLimit: 0.15, gyroMean: 0.2, gyroLimit: 20.2 },
        expect: 'stop',
        expectDeadlineMs: 5500,
        activity: { key: 'still', turn: null, moving: false },
        verdict: 'ok',
      },
    });
    expect(app.el('#tpSensorLight').getAttribute('data-tone')).toBe('warn');
    expect(app.el('#tpHeadingLight').getAttribute('data-tone')).toBe('warn');
    expect(app.el('#tpHeadingSub').textContent).toContain('磁场受干扰或未校准');
    expect(app.el('#tpHeadingSub').classList.contains('hidden')).toBe(false);
    expect(app.el('#tpActivityVal').textContent).toBe('趴着不动');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#promptText').textContent).toBe('违规（测试，未电击） · 要求停下别动，实际还在动');
    expect(app.el('#lastViolationMeta').textContent).toBe('0 秒前 · 未停止 · 测试模式 未电击');
  });
});

describe('v1.0.14 违规原因（要求 / 实际）', () => {
  test('no-start 前进/后退：要求当前指令，实际没动；detail 保留数字说明', () => {
    const fwd = calibrated();
    fwd.action('press', { cmd: 'forward' }, 3500);
    stepLoop(fwd, 3550, 6600, () => still(), { refill: { cmd: 'forward', nextAt: 3900 } });
    let lv = fwd.snapshot().lastViolation;
    expect(lv).toMatchObject({
      reason: 'no-start', label: '未起步', want: '前进', actual: '没动', message: '要求前进，实际没动',
    });
    expect(lv.detail).toContain('加速度波动');
    expect(lv.detail).toContain('角速度');
    expect(lv.detail).toContain('m/s²');
    const back = calibrated();
    back.action('press', { cmd: 'backward' }, 3500);
    stepLoop(back, 3550, 6600, () => still(), { refill: { cmd: 'backward', nextAt: 3900 } });
    lv = back.snapshot().lastViolation;
    expect(lv).toMatchObject({
      reason: 'no-start', want: '后退', actual: '没动', message: '要求后退，实际没动',
    });
  });

  test('no-move 与 not-stopped：要求一直动/停下别动，实际中途停了/还在动', () => {
    const movingCore = calibrated({ reactionSec: 1 });
    movingCore.action('press', { cmd: 'forward' }, 3500);
    stepLoop(movingCore, 3550, 4600, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    stepLoop(movingCore, 4650, 7600, () => still(), { refill: { cmd: 'forward', nextAt: 4650 } });
    let lv = movingCore.snapshot().lastViolation;
    expect(lv).toMatchObject({
      reason: 'no-move', label: '未继续移动', want: '一直前进', actual: '中途停了',
      message: '要求一直前进，实际中途停了',
    });
    expect(lv.detail).toContain('加速度波动');
    const stopCore = calibrated({ stopGraceSec: 1.5 });
    stopCore.action('press', { cmd: 'forward' }, 3500);
    stepLoop(stopCore, 3550, 6000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    stopCore.action('release', { cmd: 'forward' }, 6050);
    stepLoop(stopCore, 6100, 8200, (t) => crawling(t));
    lv = stopCore.snapshot().lastViolation;
    expect(lv).toMatchObject({
      reason: 'not-stopped', label: '未停止', want: '停下别动', actual: '还在动',
      message: '要求停下别动，实际还在动',
    });
    expect(lv.detail).toContain('角速度');
  });

  test('off-heading 与 turn-timeout：偏差/转角和容差/目标一眼看懂', () => {
    const head = calibrated();
    head.action('press', { cmd: 'forward' }, 3500);
    stepLoop(head, 3550, 6500, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    stepLoop(head, 6550, 8600, (t) => crawling(t, { deg: (t - 6500) * 0.03 }), {
      refill: { cmd: 'forward', nextAt: 6900 },
    });
    let lv = head.snapshot().lastViolation;
    expect(lv).toMatchObject({
      reason: 'off-heading', label: '朝向偏离', want: '直着前进（偏差 ≤ 35°）',
    });
    expect(lv.actual).toMatch(/^偏了 [\d.]+°$/);
    expect(lv.message).toBe(`要求${lv.want}，实际${lv.actual}`);
    expect(lv.detail).toContain('超过容差 35.0°');
    const turn = calibrated();
    turn.action('press', { cmd: 'left' }, 3500);
    turn.action('release', { cmd: 'left' }, 3900);
    stepLoop(turn, 3950, 6600, () => still());
    lv = turn.snapshot().lastViolation;
    expect(lv).toMatchObject({
      reason: 'turn-timeout', label: '转向不足', want: '左转 20°', actual: '只转了 0°',
      message: '要求左转 20°，实际只转了 0°',
    });
    expect(lv.detail).toBe('转向不足 0.0/20.0°');
  });
});

describe('v1.0.14 违规原因（姿态与附加规则）', () => {
  test('posture-timeout：立起来/爬下分别给出要求倾角与实际倾角', () => {
    const stand = calibrated({ postureSec: 2 });
    stand.action('press', { cmd: 'stand' }, 3500);
    stepTilted(stand, 3550, 5700, () => tiltedSample(5));
    let lv = stand.snapshot().lastViolation;
    expect(lv).toMatchObject({
      reason: 'posture-timeout', label: '起趴超时',
      want: '立起来（倾角 ≥ 55°）', actual: '还没立起来，倾角 5°',
      message: '要求立起来（倾角 ≥ 55°），实际还没立起来，倾角 5°',
    });
    expect(lv.detail).toContain('起趴超时，倾角 5.0°/判定角 55.0°');
    const prone = calibrated({ postureSec: 2 });
    prone.action('press', { cmd: 'stand' }, 3100);
    stepTilted(prone, 3150, 4000, (t) => tiltedSample(Math.min(70, (t - 3100) * 0.1)));
    expect(prone.snapshot().posture).toBe('standing');
    prone.action('press', { cmd: 'prone' }, 4100);
    stepTilted(prone, 4150, 6400, () => tiltedSample(40));
    lv = prone.snapshot().lastViolation;
    expect(lv).toMatchObject({
      reason: 'posture-timeout', label: '起趴超时',
      want: '爬下（倾角 ≤ 25°）', actual: '还没趴下，倾角 40°',
      message: '要求爬下（倾角 ≤ 25°），实际还没趴下，倾角 40°',
    });
    expect(lv.detail).toContain('判定角 25.0°');
  });

  test('posture-broken：趴姿抬起来/直立趴下去分别说明', () => {
    const proneCore = calibrated({ reactionSec: 3 });
    stepTilted(proneCore, 3500, 3600, () => tiltedSample(52));
    let lv = proneCore.snapshot().lastViolation;
    expect(lv).toMatchObject({ reason: 'posture-broken', label: '姿态失守', want: '保持趴姿' });
    expect(lv.actual).toMatch(/^身体抬起来了，倾角 [\d.]+°$/);
    expect(lv.message).toBe(`要求${lv.want}，实际${lv.actual}`);
    expect(lv.detail).toContain('姿态失守，倾角');
    const standCore = calibrated();
    standCore.action('press', { cmd: 'stand' }, 3500);
    stepTilted(standCore, 3550, 5000, (t) => tiltedSample(Math.min(70, (t - 3500) * 0.1)));
    expect(standCore.snapshot().posture).toBe('standing');
    stepTilted(standCore, 5050, 5300, () => tiltedSample(20));
    lv = standCore.snapshot().lastViolation;
    expect(lv).toMatchObject({ reason: 'posture-broken', label: '姿态失守', want: '保持直立' });
    expect(lv.actual).toMatch(/^趴下去了，倾角 [\d.]+°$/);
    expect(lv.message).toBe(`要求${lv.want}，实际${lv.actual}`);
  });

  test('pelvic 与 edging：要求压力阈值，实际当前压力', () => {
    const pelvicCore = calibrated({ addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 0.5 }, { pressure: 10 });
    stepLoop(pelvicCore, 3050, 3800, () => still({ pressure: 8 }));
    let lv = pelvicCore.snapshot().lastViolation;
    expect(lv).toMatchObject({
      reason: 'pelvic', label: '提肛压力不足',
      want: '提肛压力 ≥ 13.0 kPa', actual: '8.0 kPa',
      message: '要求提肛压力 ≥ 13.0 kPa，实际8.0 kPa',
    });
    expect(lv.detail).toBe('提肛压力不足 8.0/13.0kPa');
    const edgeCore = calibrated({ addonMode: 2, edgingMid: 8, edgingCritical: 15 }, { pressure: 5 });
    stepLoop(edgeCore, 3050, 3200, () => still({ pressure: 16 }));
    lv = edgeCore.snapshot().lastViolation;
    expect(lv).toMatchObject({
      reason: 'edging', label: '寸止压力超临界',
      want: '压力低于 15.0 kPa', actual: '16.0 kPa',
      message: '要求压力低于 15.0 kPa，实际16.0 kPa',
    });
    expect(lv.detail).toBe('寸止压力 16.0kPa 达到临界 15.0kPa');
  });
});

describe('v1.0.14 状态估计（activity）与结论（verdict）', () => {
  test('activity：still/crawling/turning(left/right)/rising/standing/calibrating/offline，turnInvert 与低置信度', () => {
    const fresh = new RcCarCore();
    expect(fresh.snapshot().judge.activity).toEqual({ key: 'offline', turn: null, moving: false });
    expect(fresh.snapshot().judge.verdict).toBeNull();

    const calib = new RcCarCore({ params: { calibCountdownSec: 0 } });
    calib.start(0);
    calib.action('recalibrate', {}, 0);
    calib.step({ nowMs: 50, events: imuEvents(still()) });
    expect(calib.snapshot().judge.activity).toEqual({ key: 'calibrating', turn: null, moving: false });
    expect(calib.snapshot().judge.verdict).toBe('ok');
    calib.step({ nowMs: 100, events: imuEvents(crawling(100)) });
    expect(calib.snapshot().judge.activity).toEqual({ key: 'calibrating', turn: null, moving: true });
    expect(calib.snapshot().judge.verdict).toBe('bad');

    const core = calibrated();
    expect(core.snapshot().judge.activity).toEqual({ key: 'still', turn: null, moving: false });
    core.action('press', { cmd: 'forward' }, 3100);
    const runs = stepLoop(core, 3150, 3500, (t) => crawling(t));
    expect(runs[runs.length - 1].result.snapshot.judge.activity)
      .toEqual({ key: 'crawling', turn: null, moving: true });
    core.action('release', { cmd: 'forward' }, 3550);
    core.action('press', { cmd: 'left' }, 3600);
    const leftRuns = stepLoop(core, 3650, 4700, (t) => still({ deg: (t - 3650) * 0.02 }));
    let snap = leftRuns[leftRuns.length - 1].result.snapshot;
    expect(snap.judge.activity).toMatchObject({ key: 'turning', turn: 'left' });
    expect(snap.judge.verdict).toBe('ok');
    core.action('release', { cmd: 'left' }, 4750);
    core.action('press', { cmd: 'right' }, 4800);
    const rightRuns = stepLoop(core, 4850, 5900, (t) => still({ deg: 10.5 - (t - 4850) * 0.01 }));
    snap = rightRuns[rightRuns.length - 1].result.snapshot;
    expect(snap.judge.activity).toMatchObject({ key: 'turning', turn: 'right' });

    const postureCore = calibrated();
    postureCore.action('press', { cmd: 'stand' }, 3100);
    let pRuns = stepTilted(postureCore, 3150, 3500, () => tiltedSample(40));
    expect(pRuns[pRuns.length - 1].result.snapshot.judge.activity.key).toBe('rising');
    pRuns = stepTilted(postureCore, 3550, 4300, (t) => tiltedSample(Math.min(70, 40 + (t - 3500) * 0.08)));
    snap = pRuns[pRuns.length - 1].result.snapshot;
    expect(snap.posture).toBe('standing');
    expect(snap.judge.activity.key).toBe('standing');

    const inv = calibrated({ turnInvert: true });
    inv.action('press', { cmd: 'right' }, 3100);
    const invRuns = stepLoop(inv, 3150, 4200, (t) => still({ deg: (t - 3150) * 0.02 }));
    snap = invRuns[invRuns.length - 1].result.snapshot;
    expect(snap.judge.activity).toMatchObject({ key: 'turning', turn: 'right' });
    expect(snap.judge.verdict).toBe('ok');

    const low = calibrated();
    low.step({ nowMs: 3050, events: [prop('mag_accuracy', 0)] });
    low.action('press', { cmd: 'left' }, 3100);
    let lowSnap = null;
    for (let t = 3150; t <= 4200; t += 50) {
      lowSnap = low.step({
        nowMs: t,
        events: [...imuEvents(still({ deg: (t - 3150) * 0.01 })), prop('mag_accuracy', 0)],
      }).snapshot;
    }
    expect(lowSnap.judge.heading.confidence).toBe('low');
    expect(lowSnap.judge.activity.key).not.toBe('turning');

    const offlineCore = calibrated();
    stepLoop(offlineCore, 3050, 5200, () => null);
    snap = offlineCore.snapshot();
    expect(snap.judge.activity).toEqual({ key: 'offline', turn: null, moving: false });
    expect(snap.judge.verdict).toBeNull();
  });

  test('verdict：move/turn/stand/prone/stop 的 ok、bad、wait', () => {
    const move = calibrated();
    move.action('press', { cmd: 'forward' }, 3100);
    move.step({ nowMs: 3150, events: imuEvents(still()) });
    expect(move.snapshot().judge.verdict).toBe('wait');
    const moveRuns = stepLoop(move, 3200, 3500, (t) => crawling(t));
    expect(moveRuns[moveRuns.length - 1].result.snapshot.judge.verdict).toBe('ok');

    const turn = calibrated();
    turn.action('press', { cmd: 'left' }, 3100);
    const early = stepLoop(turn, 3150, 3300, (t) => still({ deg: (t - 3150) * 0.01 }));
    expect(early[early.length - 1].result.snapshot.judge.verdict).toBe('wait');
    const wrong = stepLoop(turn, 3350, 4500, (t) => still({ deg: 1.5 - (t - 3350) * 0.01 }));
    expect(wrong[wrong.length - 1].result.snapshot.judge.activity.turn).toBe('right');
    expect(wrong[wrong.length - 1].result.snapshot.judge.verdict).toBe('wait');

    const stand = calibrated();
    stand.action('press', { cmd: 'stand' }, 3100);
    expect(stand.snapshot().judge.verdict).toBe('bad');
    const rising = stepTilted(stand, 3150, 3500, () => tiltedSample(40));
    expect(rising[rising.length - 1].result.snapshot.judge.verdict).toBe('wait');
    stepTilted(stand, 3550, 4300, (t) => tiltedSample(Math.min(70, 40 + (t - 3500) * 0.08)));
    expect(stand.snapshot().posture).toBe('standing');
    stand.action('press', { cmd: 'prone' }, 4400);
    expect(stand.snapshot().judge.expect).toBe('prone');
    expect(stand.snapshot().judge.verdict).toBe('bad');
    stand.action('press', { cmd: 'stand' }, 4450);
    expect(stand.snapshot().judge.expect).toBe('stand');
    expect(stand.snapshot().judge.verdict).toBe('ok');

    stand.action('press', { cmd: 'prone' }, 4500);
    expect(stand.snapshot().judge.expect).toBe('prone');
    expect(stand.snapshot().judge.verdict).toBe('bad');
    const down = stepTilted(stand, 4550, 4700, () => tiltedSample(40));
    expect(down[down.length - 1].result.snapshot.judge.verdict).toBe('wait');
    stepTilted(stand, 4750, 5500, () => tiltedSample(10));
    expect(stand.snapshot().posture).toBe('prone');
    stand.action('press', { cmd: 'stand' }, 5600);
    expect(stand.snapshot().judge.expect).toBe('stand');
    expect(stand.snapshot().judge.verdict).toBe('bad');
    stand.action('press', { cmd: 'prone' }, 5650);
    expect(stand.snapshot().judge.expect).toBe('prone');
    expect(stand.snapshot().judge.verdict).toBe('ok');

    const stop = calibrated({ stopGraceSec: 1.5 });
    stop.action('press', { cmd: 'forward' }, 3100);
    stepLoop(stop, 3150, 4800, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3500 } });
    stop.action('release', { cmd: 'forward' }, 4850);
    const badStop = stepLoop(stop, 4900, 5400, (t) => crawling(t));
    expect(badStop[badStop.length - 1].result.snapshot.judge.expect).toBe('stop');
    expect(badStop[badStop.length - 1].result.snapshot.judge.verdict).toBe('bad');
    const okStop = calibrated();
    expect(okStop.snapshot().judge.expect).toBe('stop');
    expect(okStop.snapshot().judge.verdict).toBe('ok');

    // 待命趴姿时擅自抬起来：游戏会判姿态失守，面板也必须显示不符合
    const idleUp = calibrated();
    const up = stepTilted(idleUp, 3100, 3400, () => tiltedSample(65));
    const upSnap = up[up.length - 1].result.snapshot;
    expect(upSnap.judge.activity.key).toBe('standing');
    expect(upSnap.judge.verdict).toBe('bad');
  });
});

describe('v1.0.14 判定一致性修复（测试面板只读）', () => {
  test('move verdict：反应窗口内没动 wait、真动 ok；原地慢转/偏航/姿态失守都 bad', () => {
    const start = calibrated();
    start.action('press', { cmd: 'forward' }, 3100);
    start.step({ nowMs: 3150, events: imuEvents(still()) });
    expect(start.snapshot().judge.verdict).toBe('wait');
    const crawlRuns = stepLoop(start, 3200, 3500, (t) => crawling(t));
    expect(crawlRuns[crawlRuns.length - 1].result.snapshot.judge.verdict).toBe('ok');

    const spin = calibrated();
    spin.action('press', { cmd: 'forward' }, 3100);
    const spinRuns = stepLoop(spin, 3150, 6200, (t) => still({ deg: (t - 3150) * 0.02 }), {
      refill: { cmd: 'forward', nextAt: 3500 },
    });
    const spinSnap = spinRuns[spinRuns.length - 1].result.snapshot;
    expect(spinSnap.lastViolation.reason).toBe('no-start');
    expect(spinSnap.judge.motion.moving).toBe(false);
    expect(spinSnap.judge.verdict).toBe('bad');

    const head = calibrated();
    head.action('press', { cmd: 'forward' }, 3100);
    const headRuns = stepLoop(head, 3150, 6100, (t) => crawling(t, { deg: (t - 3150) * 0.03 }), {
      refill: { cmd: 'forward', nextAt: 3500 },
    });
    const beforeDeadline = headRuns.find((row) => row.ts === 6000).result.snapshot;
    expect(beforeDeadline.judge.motion.moving).toBe(true);
    expect(beforeDeadline.judge.verdict).toBe('bad');
    expect(head.snapshot().lastViolation.reason).toBe('off-heading');

    const up = calibrated();
    up.action('press', { cmd: 'forward' }, 3100);
    stepLoop(up, 3150, 3600, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3500 } });
    let upSnap = null;
    for (let t = 3650; t <= 4000; t += 50) {
      if (t === 3900) up.action('press', { cmd: 'forward', seq: 1 }, t);
      upSnap = up.step({ nowMs: t, events: tiltedEvents(tiltedSample(50)) }).snapshot;
    }
    expect(upSnap.lastViolation.reason).toBe('posture-broken');
    expect(upSnap.judge.motion.moving).toBe(true);
    expect(upSnap.judge.verdict).toBe('bad');
  });

  test('姿态 verdict 与 _isPostureBroken 阈值一致：临界内 ok、越界 bad；起趴中间 wait', () => {
    const hold = calibrated();
    const okRuns = stepTilted(hold, 3100, 3300, () => tiltedSample(44));
    expect(okRuns[okRuns.length - 1].result.snapshot.judge.verdict).toBe('ok');
    expect(hold.snapshot().lastViolation).toBeNull();

    const broken = calibrated();
    const badRuns = stepTilted(broken, 3100, 3300, () => tiltedSample(46));
    expect(badRuns[badRuns.length - 1].result.snapshot.lastViolation.reason).toBe('posture-broken');
    expect(badRuns[badRuns.length - 1].result.snapshot.judge.verdict).toBe('bad');

    const stand = calibrated();
    stand.action('press', { cmd: 'stand' }, 3100);
    stepTilted(stand, 3150, 5000, (t) => tiltedSample(Math.min(70, (t - 3100) * 0.1)));
    expect(stand.snapshot().posture).toBe('standing');
    const stillUp = stepTilted(stand, 5050, 5400, () => tiltedSample(41));
    expect(stillUp[stillUp.length - 1].result.snapshot.judge.verdict).toBe('ok');
    const dropped = stepTilted(stand, 5450, 5800, () => tiltedSample(39));
    const dropSnap = dropped[dropped.length - 1].result.snapshot;
    expect(dropSnap.lastViolation.reason).toBe('posture-broken');
    expect(dropSnap.judge.verdict).toBe('bad');

    const rising = calibrated();
    rising.action('press', { cmd: 'stand' }, 3100);
    const midRuns = stepTilted(rising, 3150, 3400, () => tiltedSample(40));
    expect(midRuns[midRuns.length - 1].result.snapshot.judge.verdict).toBe('wait');
  });

  test('turn verdict 以本窗口累计转角为准：够了 ok、未到 wait、超时不足 bad、低置信度不判', () => {
    const enough = calibrated();
    enough.action('press', { cmd: 'left' }, 3100);
    const okRuns = stepLoop(enough, 3150, 4000, (t) => still({ deg: (t - 3150) * 0.03 }));
    expect(okRuns[okRuns.length - 1].result.snapshot.judge.verdict).toBe('ok');

    const partial = calibrated();
    partial.action('press', { cmd: 'left' }, 3100);
    const waitRuns = stepLoop(partial, 3150, 4000, (t) => still({ deg: (t - 3150) * 0.01 }));
    expect(waitRuns[waitRuns.length - 1].result.snapshot.judge.verdict).toBe('wait');

    const timeout = calibrated();
    timeout.action('press', { cmd: 'left' }, 3100);
    const timeoutRuns = stepLoop(timeout, 3150, 6100, (t) => still({ deg: (t - 3150) * 0.005 }));
    const timeoutSnap = timeoutRuns[timeoutRuns.length - 1].result.snapshot;
    expect(timeoutSnap.lastViolation.reason).toBe('turn-timeout');
    expect(timeoutSnap.judge.verdict).toBe('bad');
    const afterTimeout = timeout.step({ nowMs: 6150, events: imuEvents(still({ deg: 14.75 })) }).snapshot;
    expect(afterTimeout.judge.expect).toBe('stop');
    expect(afterTimeout.judge.verdict).toBe('ok');

    // 暂停时窗口过期仍未转够：保留 TURNING 状态以观察「到了还不够」分支
    const late = calibrated();
    late.action('press', { cmd: 'left' }, 3100);
    late.pause(3150);
    const lateSnap = late.step({ nowMs: 6200, events: imuEvents(still()) }).snapshot;
    expect(lateSnap.phase).toBe('TURNING');
    expect(lateSnap.judge.expect).toBe('turn');
    expect(lateSnap.judge.verdict).toBe('bad');

    const low = calibrated();
    low.step({ nowMs: 3050, events: [prop('mag_accuracy', 0)] });
    low.action('press', { cmd: 'left' }, 3100);
    let lowSnap = null;
    for (let t = 3150; t <= 4000; t += 50) {
      lowSnap = low.step({
        nowMs: t,
        events: [...imuEvents(still({ deg: (t - 3150) * 0.03 })), prop('mag_accuracy', 0)],
      }).snapshot;
    }
    expect(lowSnap.judge.heading.confidence).toBe('low');
    expect(lowSnap.judge.verdict).toBeNull();
  });

  test('附加规则生效且压力触发违规时 verdict 为 bad（动作本身没问题也一样）', () => {
    const edge = calibrated({ addonMode: 2, edgingMid: 8, edgingCritical: 15 }, { pressure: 5 });
    const edgeRuns = stepLoop(edge, 3050, 3200, () => still({ pressure: 16 }));
    let snap = edgeRuns[edgeRuns.length - 1].result.snapshot;
    expect(snap.addon.state).toBe('active');
    expect(snap.lastViolation.reason).toBe('edging');
    expect(snap.judge.verdict).toBe('bad');

    const middle = calibrated({ addonMode: 2, edgingMid: 8, edgingCritical: 15 }, { pressure: 5 });
    const midRuns = stepLoop(middle, 3050, 3200, () => still({ pressure: 10 }));
    snap = midRuns[midRuns.length - 1].result.snapshot;
    expect(snap.addon.edgingPhase).toBe('MIDDLE');
    expect(snap.judge.verdict).toBe('ok');

    const pelvic = calibrated({ addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 2 }, { pressure: 10 });
    const lowRuns = stepLoop(pelvic, 3050, 3200, () => still({ pressure: 8 }));
    expect(lowRuns[lowRuns.length - 1].result.snapshot.judge.verdict).toBe('bad');
    const enoughRuns = stepLoop(pelvic, 3250, 3400, () => still({ pressure: 14 }));
    expect(enoughRuns[enoughRuns.length - 1].result.snapshot.judge.verdict).toBe('ok');

    const onlyMove = calibrated({ addonMode: 1, pelvicDelta: 3, pelvicGraceSec: 2, pelvicOnlyMoving: true }, { pressure: 10 });
    const idleRuns = stepLoop(onlyMove, 3050, 3200, () => still({ pressure: 8 }));
    expect(idleRuns[idleRuns.length - 1].result.snapshot.judge.verdict).toBe('ok');

    const calib = new RcCarCore({ params: { calibCountdownSec: 0, addonMode: 2, edgingMid: 8, edgingCritical: 15 } });
    calib.start(0);
    calib.action('recalibrate', {}, 0);
    calib.step({ nowMs: 50, events: imuEvents(still({ pressure: 16 })) });
    snap = calib.snapshot();
    expect(snap.addon.state).toBe('active');
    expect(snap.judge.expect).toBe('calibrate');
    expect(snap.judge.verdict).toBe('ok');
  });

  test('离线阈值与核心一致（IMU_OFFLINE_MS=2000ms）', () => {
    const core = calibrated();
    stepLoop(core, 3050, 4900, () => null);
    let snap = core.snapshot();
    expect(snap.judge.imuAgeMs).toBe(1900);
    expect(snap.sensorOnline).toBe(true);
    expect(snap.judge.activity.key).not.toBe('offline');
    expect(snap.judge.verdict).not.toBeNull();
    stepLoop(core, 4950, 5100, () => null);
    snap = core.snapshot();
    expect(snap.judge.imuAgeMs).toBe(2100);
    expect(snap.sensorOnline).toBe(false);
    expect(snap.judge.activity).toEqual({ key: 'offline', turn: null, moving: false });
    expect(snap.judge.verdict).toBeNull();
  });

  test('违规文案：四舍五入不显得达标；反向转向写明往另一侧转', () => {
    const almost = calibrated();
    almost.action('press', { cmd: 'left' }, 3100);
    stepLoop(almost, 3150, 6100, (t) => still({ deg: ((t - 3150) / (6100 - 3150)) * 19.98 }));
    let lv = almost.snapshot().lastViolation;
    expect(lv.reason).toBe('turn-timeout');
    expect(lv.want).toBe('左转 20°');
    expect(lv.actual).toBe('只转了 19.98°');

    const reverse = calibrated();
    reverse.action('press', { cmd: 'left' }, 3100);
    stepLoop(reverse, 3150, 6100, (t) => still({ deg: -((t - 3150) / (6100 - 3150)) * 30 }));
    lv = reverse.snapshot().lastViolation;
    expect(lv.reason).toBe('turn-timeout');
    expect(lv.actual).toBe('往右转了 30°');

    const drift = calibrated();
    drift.action('press', { cmd: 'forward' }, 3100);
    stepLoop(drift, 3150, 6100, (t) => crawling(t, { deg: Math.min(35.02, (t - 3150) * 0.03) }), {
      refill: { cmd: 'forward', nextAt: 3500 },
    });
    lv = drift.snapshot().lastViolation;
    expect(lv.reason).toBe('off-heading');
    expect(lv.want).toBe('直着前进（偏差 ≤ 35°）');
    expect(lv.actual).toBe('偏了 35.02°');

    const stand = calibrated({ postureSec: 2, standAngleDeg: 55 });
    stand.action('press', { cmd: 'stand' }, 3100);
    stepTilted(stand, 3150, 5200, () => tiltedSample(54.98));
    lv = stand.snapshot().lastViolation;
    expect(lv.reason).toBe('posture-timeout');
    expect(lv.want).toBe('立起来（倾角 ≥ 55°）');
    expect(lv.actual).toBe('还没立起来，倾角 54.98°');
  });
});

describe('v1.0.14 页面：测试面板重排', () => {
  const gameJs = fs.readFileSync(path.join(CORE_DIR, 'game.js'), 'utf8');
  const html = fs.readFileSync(path.join(CORE_DIR, 'index.html'), 'utf8');
  const vm = require('vm');

  function mount() {
    const elements = new Map();
    const sent = [];
    const docListeners = {};
    let snapshotCb = null;
    function makeEl(sel) {
      if (elements.has(sel)) return elements.get(sel);
      const classes = new Set();
      const attrs = {};
      const listeners = {};
      const el = {
        tagName: 'DIV', disabled: false, textContent: '', innerHTML: '', className: '', style: {},
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
        closest: () => ({ setAttribute: () => {} }),
        appendChild: () => {},
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          toggle: (c, on) => {
            const next = on === undefined ? !classes.has(c) : !!on;
            if (next) classes.add(c); else classes.delete(c);
            return next;
          },
          contains: (c) => classes.has(c),
        },
        addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
        click: () => (listeners.click || []).forEach((fn) => fn({ preventDefault: () => {}, detail: 1 })),
      };
      elements.set(sel, el);
      return el;
    }
    const bridge = {
      mode: 'host',
      onSnapshot: (cb) => { snapshotCb = cb; },
      sendAction: (action, payload) => { sent.push({ action, payload }); return Promise.resolve(); },
      start: () => {},
    };
    const t = (zh, vars) => String(zh).replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] != null ? String(vars[k]) : m));
    const context = {
      window: {
        GameRuntimeBridge: bridge,
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        addEventListener: () => {},
        matchMedia: () => ({ matches: true }),
      },
      GameI18n: { t, locale: () => 'zh', apply: () => {} },
      document: {
        readyState: 'complete', hidden: false,
        createElement: () => makeEl('dyn-' + Math.random()),
        createElementNS: () => makeEl('svg-' + Math.random()),
        querySelector: (sel) => makeEl(sel),
        querySelectorAll: () => [],
        addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
        removeEventListener: () => {},
      },
      Audio: function Audio() {
        return { addEventListener: () => {}, removeEventListener: () => {}, play: () => Promise.resolve(), pause: () => {} };
      },
      setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
      Date, Math, Number, String, Object, Array, JSON, console,
    };
    context.window.document = context.document;
    vm.runInNewContext(gameJs, context);
    return {
      el: (sel) => makeEl(sel),
      push: (status, snap) => snapshotCb(status, snap),
      sent,
      keyDown: (code, target) => (docListeners.keydown || []).forEach((fn) => fn({
        code, key: code, repeat: false, target: target || { tagName: 'BODY' }, preventDefault: () => {},
      })),
    };
  }

  const baseSnap = {
    running: true, ended: false, paused: false, phase: 'STOPPED', posture: 'prone',
    startedAtMs: 1000, elapsedMs: 4000, voiceEnabled: false, sensorOnline: true,
    stats: { shocks: 0, violations: 0 }, recentResults: [], lastViolation: null,
  };

  test('HTML 结构：纯预测状态在顶部，细数据默认折叠，移除要求/结论/当前判定，控件容器 id=driveControls，英文词条齐全', () => {
    const topIdx = html.indexOf('id="tpActivityVal"');
    const detailsIdx = html.indexOf('<details class="tp-details">');
    const motionIdx = html.indexOf('id="tpMotionVal"');
    expect(topIdx).toBeGreaterThan(0);
    expect(detailsIdx).toBeGreaterThan(topIdx);
    expect(motionIdx).toBeGreaterThan(detailsIdx);
    expect(html).not.toContain('<details class="tp-details" open');
    for (const id of ['tpRequireVal', 'tpVerdictBadge', 'tpVerdictHint', 'tpExpectVal']) {
      expect(html).not.toContain(`id="${id}"`);
    }
    expect(html).toContain('id="testRecalBtn"');
    expect(html).toContain('id="tpSensorDetail"');
    const controlsIdx = html.indexOf('id="driveControls"');
    expect(controlsIdx).toBeGreaterThan(0);
    expect(html.indexOf('id="dpad"')).toBeGreaterThan(controlsIdx);
    expect(html.indexOf('id="posturePad"')).toBeGreaterThan(controlsIdx);
    const registered = [];
    vm.runInNewContext(fs.readFileSync(path.join(CORE_DIR, 'i18n.js'), 'utf8'), {
      GameI18n: { register: (dict) => registered.push(dict) },
    });
    expect(registered[0].en).toMatchObject({
      '趴着不动': 'Prone, still',
      '趴着在左转': 'Prone, turning left',
      '趴着在右转': 'Prone, turning right',
      '正在起身或趴下': 'Getting up or getting down',
      '传感器没数据': 'No sensor data',
      '站着': 'Standing',
    });
    expect(typeof registered[0].en['前进或后退']).toBe('string');
    expect(registered[0].en['前进或后退'].trim().length).toBeGreaterThan(0);
  });

  test('状态卡：activity 文案与 tone 只按预测状态着色，状态卡同 tone；传感器与校准保留', () => {
    const app = mount();
    const baseJudge = {
      motion: { moving: false, accelStd: 0.02, accelLimit: 0.15, gyroMean: 0.2, gyroLimit: 20.2 },
      heading: { delta: 0, tolerance: 35, confidence: 'high', reason: '' },
      posture: { posture: 'prone', tiltDeg: 2, standAngleDeg: 55, proneAngleDeg: 25 },
      imuAgeMs: 40, expect: 'move', expectDeadlineMs: 8000,
    };
    app.push({}, {
      ...baseSnap, testMode: true, phase: 'MOVING', magAccuracy: 3,
      command: { cmd: 'forward', held: true, sinceMs: 3000, deadlineMs: 8000, progressDeg: 0, targetDeg: 0, status: 'pending' },
      judge: { ...baseJudge, activity: { key: 'crawling', turn: null, moving: true }, verdict: 'ok' },
    });
    expect(app.el('#tpActivityVal').textContent).toBe('前进或后退');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpSensorVal').textContent).toBe('在线');
    expect(app.el('#tpCalibVal').textContent).toBe('已校准');
    expect(app.el('#tpSensorDetail').textContent).toBe('数据间隔 40 ms · 磁精度 3/3');

    // 即使 verdict 为 bad，状态灯与状态卡仍按 activity（still）显示 ok
    app.push({}, {
      ...baseSnap, testMode: true, phase: 'MOVING', magAccuracy: 3,
      command: { cmd: 'forward', held: true, sinceMs: 3000, deadlineMs: 8000, progressDeg: 0, targetDeg: 0, status: 'pending' },
      judge: { ...baseJudge, activity: { key: 'still', turn: null, moving: false }, verdict: 'bad' },
    });
    expect(app.el('#tpActivityVal').textContent).toBe('趴着不动');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('ok');

    app.push({}, {
      ...baseSnap, testMode: true, phase: 'TURNING', magAccuracy: 3,
      command: { cmd: 'left', held: true, sinceMs: 3000, deadlineMs: 8000, progressDeg: 10, targetDeg: 20, status: 'pending' },
      judge: { ...baseJudge, expect: 'turn', activity: { key: 'turning', turn: 'left', moving: false }, verdict: 'ok' },
    });
    expect(app.el('#tpActivityVal').textContent).toBe('趴着在左转');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('ok');
    app.push({}, {
      ...baseSnap, testMode: true, phase: 'TURNING', magAccuracy: 3,
      command: { cmd: 'right', held: true, sinceMs: 3000, deadlineMs: 8000, progressDeg: 0, targetDeg: 20, status: 'pending' },
      judge: { ...baseJudge, expect: 'turn', activity: { key: 'turning', turn: 'right', moving: false }, verdict: 'bad' },
    });
    expect(app.el('#tpActivityVal').textContent).toBe('趴着在右转');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('ok');

    app.push({}, {
      ...baseSnap, testMode: true, phase: 'POSTURE', magAccuracy: 3,
      command: { cmd: 'stand', held: false, sinceMs: 3000, deadlineMs: 7000, progressDeg: 30, targetDeg: 55, status: 'pending' },
      judge: { ...baseJudge, expect: 'stand', activity: { key: 'rising', turn: null, moving: false }, verdict: 'wait' },
    });
    expect(app.el('#tpActivityVal').textContent).toBe('正在起身或趴下');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('warn');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('warn');
  });

  test('offline / calibrate / stop / prone：activity 文案与 tone（offline bad、calibrating warn、其余 ok），状态卡同 tone', () => {
    const app = mount();
    const baseJudge = {
      motion: { moving: false, accelStd: 0.02, accelLimit: 0.15, gyroMean: 0.2, gyroLimit: 20.2 },
      heading: { delta: 0, tolerance: 35, confidence: 'high', reason: '' },
      posture: { posture: 'prone', tiltDeg: 2, standAngleDeg: 55, proneAngleDeg: 25 },
      imuAgeMs: null, expect: 'idle', expectDeadlineMs: null,
      activity: { key: 'offline', turn: null, moving: false }, verdict: null,
    };
    app.push({}, { ...baseSnap, testMode: true, sensorOnline: false, judge: baseJudge });
    expect(app.el('#tpActivityVal').textContent).toBe('传感器没数据');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('bad');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('bad');

    app.push({}, {
      ...baseSnap, testMode: true, phase: 'CALIBRATING',
      judge: {
        ...baseJudge, imuAgeMs: 40, expect: 'calibrate', expectDeadlineMs: 6000,
        activity: { key: 'calibrating', turn: null, moving: true }, verdict: 'bad',
      },
    });
    expect(app.el('#tpActivityVal').textContent).toBe('校准中');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('warn');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('warn');

    app.push({}, {
      ...baseSnap, testMode: true, phase: 'STOPPED',
      judge: {
        ...baseJudge, imuAgeMs: 40, expect: 'stop', expectDeadlineMs: 5500,
        activity: { key: 'crawling', turn: null, moving: true }, verdict: 'bad',
      },
    });
    expect(app.el('#tpActivityVal').textContent).toBe('前进或后退');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('ok');

    app.push({}, {
      ...baseSnap, testMode: true, phase: 'POSTURE',
      command: { cmd: 'prone', held: false, sinceMs: 3000, deadlineMs: 7000, progressDeg: 30, targetDeg: 25, status: 'pending' },
      judge: {
        ...baseJudge, imuAgeMs: 40, expect: 'prone', expectDeadlineMs: 7000,
        posture: { posture: 'standing', tiltDeg: 70, standAngleDeg: 55, proneAngleDeg: 25 },
        activity: { key: 'standing', turn: null, moving: false }, verdict: 'bad',
      },
    });
    expect(app.el('#tpActivityVal').textContent).toBe('站着');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('ok');
  });

  test('turn 低置信度：verdict 为 null 时仍按 activity 显示状态与 ok tone，不出现结论元素', () => {
    const app = mount();
    app.push({}, {
      ...baseSnap, testMode: true, phase: 'TURNING', magAccuracy: 0,
      command: { cmd: 'left', held: true, sinceMs: 3000, deadlineMs: 6000, progressDeg: 5, targetDeg: 20, status: 'pending' },
      judge: {
        motion: { moving: false, accelStd: 0.02, accelLimit: 0.15, gyroMean: 0.2, gyroLimit: 20.2 },
        heading: { delta: 5, tolerance: 35, confidence: 'low', reason: 'mag' },
        posture: { posture: 'prone', tiltDeg: 2, standAngleDeg: 55, proneAngleDeg: 25 },
        imuAgeMs: 40, expect: 'turn', expectDeadlineMs: 6000,
        activity: { key: 'still', turn: null, moving: false }, verdict: null,
      },
    });
    expect(app.el('#tpActivityVal').textContent).toBe('趴着不动');
    expect(app.el('#tpActivityLight').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpState').getAttribute('data-tone')).toBe('ok');
    expect(app.el('#tpHeadingLight').getAttribute('data-tone')).toBe('warn');
  });

  test('空格在 summary/details/button/a 上保留原生行为，不触发手动电击；焦点不在交互元素时仍能电击', () => {
    const app = mount();
    const shockCount = () => app.sent.filter((row) => row.action === 'shock').length;
    app.keyDown('Space', { tagName: 'SUMMARY' });
    app.keyDown('Space', { tagName: 'DETAILS' });
    app.keyDown('Space', { tagName: 'BUTTON' });
    app.keyDown('Space', { tagName: 'A' });
    app.keyDown('Space', { tagName: 'SPAN', closest: (sel) => (sel.includes('summary') ? { tagName: 'SUMMARY' } : null) });
    expect(shockCount()).toBe(0);
    app.keyDown('Space', { tagName: 'BODY' });
    expect(shockCount()).toBe(1);
  });

  test('测试模式：隐藏 #driveControls 并禁用键盘遥控；正常模式恢复', () => {
    const app = mount();
    app.push({}, { ...baseSnap, testMode: true, phase: 'MOVING' });
    expect(app.el('#driveControls').classList.contains('hidden')).toBe(true);
    ['KeyW', 'ArrowUp', 'KeyS', 'ArrowDown', 'KeyA', 'ArrowLeft', 'KeyD', 'ArrowRight', 'KeyE', 'KeyC']
      .forEach((code) => app.keyDown(code));
    expect(app.sent).toEqual([]);

    app.push({}, { ...baseSnap, testMode: false, phase: 'MOVING' });
    expect(app.el('#driveControls').classList.contains('hidden')).toBe(false);
    app.keyDown('KeyW');
    expect(app.sent.some((row) => row.action === 'press' && row.payload.cmd === 'forward')).toBe(true);
  });
});

describe('v1.0.15 开关测试模式不误电击', () => {
  const toggle = (core) => {
    const on = core.setParams({ testMode: true });
    expect(on.effects.some((e) => e.type === 'device.shock-stop')).toBe(true);
    expect(core.snapshot().command).toBeNull();
    return on;
  };
  test('停止缓冲中切入测试模式自由爬行，退出后不结算旧的停止检查', () => {
    const core = calibrated();
    core.action('press', { cmd: 'forward' }, 3500);
    stepLoop(core, 3550, 5000, (t) => crawling(t), { refill: { cmd: 'forward', nextAt: 3900 } });
    core.action('release', { cmd: 'forward' }, 5050);
    toggle(core);
    const free = stepLoop(core, 5100, 7000, (t) => crawling(t));
    expect(effectsOf(free, 'device.shock')).toEqual([]);
    core.setParams({ testMode: false });
    const after = stepLoop(core, 7050, 10100, () => still());
    core.action('press', { cmd: 'left' }, 10150);
    after.push(...stepLoop(core, 10200, 10600, () => still()));
    expect(effectsOf(after, 'device.shock')).toEqual([]);
    expect(core.snapshot().stats.violations).toBe(0);
  });
  test('寸止压力一直高于临界：开关测试模式后不重复电击', () => {
    const core = calibrated({ addonMode: 2, edgingMid: 8, edgingCritical: 15 }, { pressure: 16 });
    toggle(core);
    core.setParams({ testMode: false });
    const runs = stepLoop(core, 3050, 6100, () => still({ pressure: 16 }));
    runs.push({ ts: 6150, result: core.step({ nowMs: 6150, events: [] }) });
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });
  test('测试模式里站起来，退出时不按旧姿态判失守', () => {
    const core = calibrated();
    toggle(core);
    stepTilted(core, 3050, 4000, () => tiltedSample(70));
    expect(core.snapshot().judge.activity.key).toBe('standing');
    core.setParams({ testMode: false });
    const runs = stepTilted(core, 4050, 4600, () => tiltedSample(70));
    expect(effectsOf(runs, 'device.shock')).toEqual([]);
  });
});

describe('v1.0.15 测试面板：当前状态大字醒目', () => {
  const html = fs.readFileSync(path.join(CORE_DIR, 'index.html'), 'utf8');
  test('状态卡只包住你现在与大号状态，移除要求/结论/当前判定，且大字字号足够', () => {
    const card = html.slice(html.indexOf('id="tpState"'), html.indexOf('<div class="tp-row tp-compact">'));
    expect(card).toContain('id="tpActivityVal"');
    expect(card).not.toContain('id="tpRequireVal"');
    expect(card).not.toContain('id="tpVerdictBadge"');
    expect(card).not.toContain('id="tpVerdictHint"');
    expect(html).not.toContain('id="tpExpectVal"');
    const size = Number((html.match(/\.tp-hero-val\{font:\d+ (\d+)px/) || [])[1]);
    expect(size).toBeGreaterThanOrEqual(28);
    const reason = Number((html.match(/\.lv-main\{font:\d+ (\d+)px/) || [])[1]);
    expect(reason).toBeGreaterThanOrEqual(18);
  });
});
