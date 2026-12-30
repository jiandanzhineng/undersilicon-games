// 雷达追猎分离式核心（games/radar-hunt/game-core.js）单测。
// 同时兼容 Jest（npm test）与 node --test tests/radarHuntCore.test.js。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, test } = typeof jest !== 'undefined' ? { describe: global.describe, test: global.test } : require('node:test');

const {
  RadarHuntCore,
  GAME_ID,
  VERSION,
  PARAMS,
  DEVICE_SLOTS,
  PHASE,
  MAX_VOLTAGE_HARD,
  haversineMeters,
  bearingDeg,
} = require('../games/radar-hunt/game-core');
const { manifestOf, GAME_I18N } = require('./helpers/games');

const M_PER_DEG = (6371000 * Math.PI) / 180;
const latFor = (meters) => meters / M_PER_DEG;
const strengthOf = (pct, maxPct = 100) => Math.round((pct / 100) * (maxPct / 100) * 255);

class Hunt {
  constructor(params = {}, random = () => 0.5) {
    this.core = new RadarHuntCore({
      params: { hideMin: 1, huntMin: 30, ...params },
      random,
    });
    this.t = 0;
    this.m = { lat: 0, lon: 0, acc: 5 };
    this.s = { lat: latFor(150), lon: 0, acc: 5 };
    this.rows = [];
    this.effects = [];
    this.seedBattery = 80;
  }

  record(res, t = this.t) {
    this.rows.push({ t, res });
    for (const e of res.effects || []) this.effects.push({ t, ...e });
  }

  action(name, payload, t = this.t) {
    const data = { ...(payload || {}) };
    // 测试便捷：未显式给 _origin 时按 who 模拟宿主注入（授权专项用例显式传 _origin 或用 core 直调）
    if (data._origin === undefined) {
      if (data.who === 'm') data._origin = 'host';
      else if (data.who === 's') data._origin = 'remote';
    }
    const res = this.core.action(name, data, t);
    this.record(res, t);
    return res;
  }

  start() {
    const res = this.core.start(0);
    this.record(res, 0);
    this.t = 80;
    const seed = [];
    if (this.seedBattery != null) seed.push(prop('restraint', 'battery', this.seedBattery, { seed: true, deviceId: 'L1' }));
    const first = this.core.step({ nowMs: this.t, events: seed });
    this.record(first);
    return first;
  }

  pushPositions(times = 1) {
    for (let i = 0; i < times; i++) {
      this.action('pos', { who: 'm', lat: this.m.lat, lon: this.m.lon, acc: this.m.acc });
      this.action('pos', { who: 's', lat: this.s.lat, lon: this.s.lon, acc: this.s.acc });
    }
  }

  place(distM, acc) {
    this.m = { lat: 0, lon: 0, acc: acc == null ? 5 : acc };
    this.s = { lat: latFor(distM), lon: 0, acc: 5 };
    this.pushPositions(3);
  }

  setM(metersNorth, acc) {
    this.m = { lat: latFor(metersNorth), lon: 0, acc: acc == null ? 5 : acc };
  }

  step(events = [], opts = {}) {
    if (opts.refresh !== false && this.core.rt.running) {
      if (opts.refreshM !== false) this.action('pos', { who: 'm', lat: this.m.lat, lon: this.m.lon, acc: this.m.acc });
      if (opts.refreshS !== false) this.action('pos', { who: 's', lat: this.s.lat, lon: this.s.lon, acc: this.s.acc });
    }
    const res = this.core.step({ nowMs: this.t, events });
    this.record(res);
    return res;
  }

  advance(ms, stepMs = 100, onTick, opts = {}) {
    const end = this.t + ms;
    while (this.t < end) {
      this.t = Math.min(end, this.t + stepMs);
      const events = onTick ? onTick(this.t, this) : [];
      this.step(events || [], opts);
    }
    return this;
  }

  advanceTo(target, stepMs = 1000, onTick, opts = {}) {
    while (this.t < target) {
      this.t = Math.min(target, this.t + stepMs);
      const events = onTick ? onTick(this.t, this) : [];
      this.step(events || [], opts);
    }
    return this;
  }

  toHunt(distM = 150) {
    this.start();
    this.place(distM);
    this.advanceTo(60000, 1000);
    this.t = 60100;
    this.step([]);
    return this;
  }

  effectsOf(type, from = -Infinity, to = Infinity) {
    return this.effects.filter((e) => e.type === type && e.t >= from && e.t <= to);
  }

  snap() {
    return this.core.snapshot();
  }
}

function prop(role, name, value, extra = {}) {
  return { type: 'device-property', role, name, value, ...extra };
}

function posEvents(role, lat, lon, acc, seed) {
  const extra = seed ? { seed: true } : {};
  return [
    prop(role, 'latitude', lat, extra),
    prop(role, 'longitude', lon, extra),
    prop(role, 'accuracy', acc, extra),
  ];
}

// ---- 纯函数与 manifest 一致性 ----

describe('radar-hunt 纯函数与元数据', () => {
  test('haversineMeters：同点为 0，纬度 1 度约 111.19km，100 米误差极小', () => {
    assert.equal(haversineMeters(0, 0, 0, 0), 0);
    assert.ok(Math.abs(haversineMeters(0, 0, 1, 0) - 111194.9) < 1);
    assert.ok(Math.abs(haversineMeters(30, 120, 30 + latFor(100), 120) - 100) < 0.1);
    assert.ok(Math.abs(haversineMeters(0, 0, 0, latFor(250)) - 250) < 0.2);
  });

  test('bearingDeg：北 0、东 90、南 180、西 270', () => {
    assert.ok(bearingDeg(0, 0, 1, 0) < 0.01 || Math.abs(bearingDeg(0, 0, 1, 0) - 360) < 0.01);
    assert.ok(Math.abs(bearingDeg(0, 0, 0, 1) - 90) < 0.01);
    assert.ok(Math.abs(bearingDeg(0, 0, -1, 0) - 180) < 0.01);
    assert.ok(Math.abs(bearingDeg(0, 0, 0, -1) - 270) < 0.01);
  });

  test('核心与 manifest 版本、设备槽、参数完全对齐且禁止 hidden', () => {
    const manifest = manifestOf('radar-hunt');
    assert.equal(GAME_ID, 'radar-hunt');
    assert.equal(VERSION, '1.0.0');
    assert.equal(manifest.id, GAME_ID);
    assert.equal(manifest.version, VERSION);
    assert.equal(manifest.runtime, 'host');
    assert.equal(manifest.events, 'v2');
    assert.equal(manifest.maxVoltage, 36);
    assert.equal(MAX_VOLTAGE_HARD, 36);
    assert.deepEqual(manifest.devices.map((d) => ({ id: d.id, capabilities: d.capabilities, required: d.required })),
      DEVICE_SLOTS.map((d) => ({ id: d.id, capabilities: d.capabilities, required: d.required })));
    assert.deepEqual(manifest.devices.map((d) => d.id), ['toy', 'shock', 'restraint']);
    assert.equal(manifest.devices.find((d) => d.id === 'toy').required, true);
    assert.equal(manifest.devices.find((d) => d.id === 'shock').required, false);
    assert.equal(manifest.devices.find((d) => d.id === 'restraint').required, false);
    assert.equal(manifest.params.length, PARAMS.length);
    assert.deepEqual(manifest.params.map((p) => p.key), PARAMS.map((p) => p.key));
    for (const spec of PARAMS) {
      const row = manifest.params.find((p) => p.key === spec.key);
      assert.equal(row.type, spec.type, spec.key);
      assert.equal(row.default, spec.default, spec.key);
      assert.equal(row.required, spec.required === true, spec.key);
      assert.equal(row.hidden, undefined, spec.key);
      assert.ok(row.label, spec.key);
      assert.ok(row.description, spec.key);
      if (spec.type === 'number') {
        assert.equal(row.min, spec.min, spec.key);
        assert.equal(row.max, spec.max, spec.key);
        assert.equal(row.step, spec.step, spec.key);
      }
      assert.ok(manifest.i18n.en.params[spec.key], `en param ${spec.key}`);
    }
    const requiredKeys = manifest.params.filter((p) => p.required).map((p) => p.key);
    assert.deepEqual(requiredKeys, ['fenceRadiusM', 'hideMin', 'huntMin', 'shockEnabled', 'shockVoltage', 'vibeMaxPct']);
    assert.ok(manifest.i18n.en.devices.toy && manifest.i18n.en.devices.shock && manifest.i18n.en.devices.restraint);
    assert.ok(manifest.permissions.includes('location'));
  });

  test('导出与核心方法契约、snapshot 可序列化', () => {
    const mod = require('../games/radar-hunt/game-core');
    const coreKeys = Object.keys(mod).filter((k) => /Core$/.test(k) && typeof mod[k] === 'function');
    assert.deepEqual(coreKeys, ['RadarHuntCore']);
    const core = new RadarHuntCore({ params: {}, random: () => 0.5 });
    for (const m of ['start', 'step', 'snapshot', 'pause', 'resume', 'stop', 'setParams', 'action']) {
      assert.equal(typeof core[m], 'function', m);
    }
    JSON.stringify(core.snapshot());
    core.start(1000);
    core.step({ nowMs: 1080, events: [] });
    JSON.stringify(core.snapshot());
    core.stop(1160, 'lint-check');
  });

  test('构造参数宽容：非法回落默认，越界钳制，电压硬上限 36', () => {
    const core = new RadarHuntCore({ params: { hideMin: 'oops', shockVoltage: 99, vibeMaxPct: 500, scanMaxCount: -5 }, random: () => 0.5 });
    assert.equal(core.cfg.hideMin, 3);
    assert.equal(core.cfg.shockVoltage, 36);
    assert.equal(core.cfg.vibeMaxPct, 100);
    assert.equal(core.cfg.scanMaxCount, 0);
    assert.equal(core.snapshot().shockVoltage, 36);
  });
});

// ---- 距离档震动 ----

describe('距离档震动', () => {
  test('>200 米完全不震', () => {
    const h = new Hunt();
    h.toHunt(220);
    assert.equal(h.snap().zone, 'silent');
    h.advance(12000, 200);
    assert.equal(h.snap().zone, 'silent');
    const vib = h.effectsOf('device.set-strength', 60100).concat(h.effectsOf('device.stop-strength', 60100));
    assert.equal(vib.length, 0);
  });

  test('200~120 米间隔震动：强度固定 30%，每下 0.6 秒，间隔随距离连续变短', () => {
    const h = new Hunt();
    h.toHunt(160);
    assert.equal(h.snap().zone, 'far');
    h.advance(13000, 100);
    const set = h.effectsOf('device.set-strength', 60100);
    const ons = set.filter((e) => e.value > 0);
    const offs = set.filter((e) => e.value === 0);
    assert.ok(ons.length >= 2, '至少两次脉冲');
    assert.ok(ons.every((e) => e.value === strengthOf(30)), '间隔段强度固定 30%');
    const gaps = [];
    for (let i = 1; i < ons.length; i++) gaps.push(ons[i].t - ons[i - 1].t);
    // 160m: 10 + (1.5-10) * (200-160)/(200-120) = 5.75s
    assert.ok(gaps.every((g) => Math.abs(g - 5750) <= 250), `间隔约 5.75s: ${gaps}`);
    const firstOn = ons[0].t;
    const firstOff = offs.find((e) => e.t > firstOn);
    assert.ok(firstOff && Math.abs((firstOff.t - firstOn) - 600) <= 150, '每下持续约 600ms');
  });

  test('间隔段边界：200 米 10 秒、120 米 1.5 秒、119 米转持续 30%', () => {
    const h200 = new Hunt();
    h200.toHunt(200);
    assert.equal(h200.snap().zone, 'far');
    h200.advance(11000, 100);
    const on200 = h200.effectsOf('device.set-strength', 60100).filter((e) => e.value > 0);
    assert.ok(on200.length >= 2);
    assert.ok(Math.abs((on200[1].t - on200[0].t) - 10000) <= 250, '200m 间隔 10s');

    const h120 = new Hunt();
    h120.toHunt(120);
    assert.equal(h120.snap().zone, 'far');
    h120.advance(4000, 100);
    const on120 = h120.effectsOf('device.set-strength', 60100).filter((e) => e.value > 0);
    assert.ok(on120.length >= 3, '120m 约每 1.5s 一下');
    const gap = on120[1].t - on120[0].t;
    assert.ok(Math.abs(gap - 1500) <= 200, `120m 间隔约 1.5s: ${gap}`);

    const h119 = new Hunt();
    h119.toHunt(150);
    h119.advance(500, 100);
    assert.equal(h119.snap().zone, 'far');
    h119.place(119);
    h119.t += 100;
    h119.step([]);
    assert.equal(h119.snap().zone, 'mid');
    const set = h119.effectsOf('device.set-strength', 60100);
    assert.ok(set.some((e) => e.value === strengthOf(30)), '从间隔段进入持续段保持 30% 衔接');
    assert.ok(!set.some((e) => e.value === 0), '衔接时不应先归零再跳回');
  });

  test('<120 米持续震动递增且平滑，到 5 米 100%', () => {
    const h = new Hunt();
    h.toHunt(100);
    h.advance(3600, 100);
    const at100 = h.snap().vibStrength;
    assert.ok(Math.abs(at100 - strengthOf(42.1739)) <= 2, `100m 强度约 108，实际 ${at100}`);
    const seq100 = h.effectsOf('device.set-strength', 60100).map((e) => e.value);
    for (let i = 1; i < seq100.length; i++) assert.ok(seq100[i] >= seq100[i - 1], '单调不降');
    assert.ok(seq100[0] <= strengthOf(30) + 2, '从 30% 起平滑上升，不直接跳到目标');

    h.place(50);
    h.advance(3600, 100);
    const at50 = h.snap().vibStrength;
    assert.ok(Math.abs(at50 - strengthOf(72.6087)) <= 2, `50m 强度约 185，实际 ${at50}`);
    assert.ok(at50 > at100);

    h.place(5);
    h.advance(3600, 100);
    assert.equal(h.snap().vibStrength, 255, '5m 达到 100%');

    h.place(20);
    h.advance(3600, 100);
    const at20 = h.snap().vibStrength;
    assert.ok(Math.abs(at20 - strengthOf(90.8696)) <= 2, `20m 强度约 232，实际 ${at20}`);

    // 平滑：任意相邻 200ms 输出跳变不超过 40
    const all = h.effectsOf('device.set-strength', 60100).map((e) => e.value);
    for (let i = 1; i < all.length; i++) assert.ok(Math.abs(all[i] - all[i - 1]) <= 40, '强度渐变不跳变');
  });

  test('震动上限 vibeMaxPct 缩放所有百分比；强度曲线 fast 更慢起步', () => {
    const h = new Hunt({ vibeMaxPct: 50 });
    h.toHunt(100);
    h.advance(3600, 100);
    assert.ok(Math.abs(h.snap().vibStrength - strengthOf(42.1739, 50)) <= 2, '50% 上限下 100m 约 54');

    const lin = new Hunt({ strengthCurve: 'linear' });
    lin.toHunt(60);
    lin.advance(3600, 100);
    const fast = new Hunt({ strengthCurve: 'fast' });
    fast.toHunt(60);
    fast.advance(3600, 100);
    assert.ok(fast.snap().vibStrength < lin.snap().vibStrength, 'fast 曲线中段更慢');
    assert.ok(Math.abs(lin.snap().vibStrength - strengthOf(66.5217)) <= 2);
    assert.ok(Math.abs(fast.snap().vibStrength - strengthOf(49.05)) <= 2);
  });
});

// ---- 电击规则 ----

describe('电击：进入提醒、定时间隔、开关与电压', () => {
  test('首次进入 120 米提醒一次 1 秒；120~60 每 10 秒、<60 每 5 秒电一次 0.5 秒', () => {
    const h = new Hunt({ shockEnabled: true });
    h.toHunt(150);
    h.place(100);
    h.advance(32000, 100);
    const shocks = h.effectsOf('device.shock', 60100);
    assert.equal(shocks.length, 4, `提醒 + 3 次定时，实际 ${shocks.length}`);
    assert.deepEqual({ v: shocks[0].voltage, d: shocks[0].durationMs }, { v: 15, d: 1000 });
    const entryT = shocks[0].t;
    const distShocks = shocks.slice(1);
    for (const s of distShocks) assert.deepEqual({ v: s.voltage, d: s.durationMs }, { v: 15, d: 500 });
    for (let i = 1; i < distShocks.length; i++) {
      assert.ok(Math.abs((distShocks[i].t - distShocks[i - 1].t) - 10000) <= 250, '120~60 间隔 10 秒');
    }
    assert.ok(Math.abs((distShocks[0].t - entryT) - 10000) <= 250);
    // 每次电击后核心显式 shock-stop
    const stops = h.effectsOf('device.shock-stop', 60100);
    assert.ok(stops.length >= 4, '每次电击都有 shock-stop');

    // 进入 <60 米：每 5 秒
    const tMove = h.t;
    h.place(50);
    h.advance(17000, 100);
    const nearShocks = h.effectsOf('device.shock', tMove + 100).filter((e) => e.durationMs === 500);
    assert.ok(nearShocks.length >= 3, `近段至少 3 次，实际 ${nearShocks.length}`);
    for (let i = 1; i < nearShocks.length; i++) {
      assert.ok(Math.abs((nearShocks[i].t - nearShocks[i - 1].t) - 5000) <= 250, '近段间隔 5 秒');
    }
  });

  test('进入提醒默认每局一次；entryReminderRepeat 回到 150 米外重新武装', () => {
    const h = new Hunt({ shockEnabled: true });
    h.toHunt(150);
    h.place(100);
    h.advance(1200, 100);
    assert.equal(h.effectsOf('device.shock', 60100).filter((e) => e.durationMs === 1000).length, 1);
    h.place(160);
    h.advance(500, 100);
    h.place(100);
    h.advance(1200, 100);
    assert.equal(h.effectsOf('device.shock', 60100).filter((e) => e.durationMs === 1000).length, 1, '默认不重复提醒');

    const r = new Hunt({ shockEnabled: true, entryReminderRepeat: true });
    r.toHunt(150);
    r.place(100);
    r.advance(1200, 100);
    assert.equal(r.effectsOf('device.shock', 60100).filter((e) => e.durationMs === 1000).length, 1);
    r.place(160);
    r.advance(500, 100);
    r.place(100);
    r.advance(1200, 100);
    assert.equal(r.effectsOf('device.shock', 60100).filter((e) => e.durationMs === 1000).length, 2, '重复模式再次提醒');
  });

  test('entryReminderEnabled=false 不发提醒，定时电击仍生效', () => {
    const h = new Hunt({ shockEnabled: true, entryReminderEnabled: false });
    h.toHunt(150);
    h.place(100);
    h.advance(12000, 100);
    const shocks = h.effectsOf('device.shock', 60100);
    assert.equal(shocks.filter((e) => e.durationMs === 1000).length, 0);
    assert.equal(shocks.length, 1);
    assert.equal(shocks[0].durationMs, 500);
    assert.ok(Math.abs((shocks[0].t - 60200) - 10000) <= 300);
  });

  test('电击关闭时任何距离都不电，S 的电击干扰被拒绝', () => {
    const h = new Hunt({ shockEnabled: false });
    h.toHunt(100);
    h.advance(20000, 100);
    assert.equal(h.effectsOf('device.shock', 60100).length, 0);
    const jam = h.action('jam-shock', { who: 's' });
    assert.equal(jam.ok, false);
    assert.equal(jam.code, 'SHOCK_DISABLED');
    assert.equal(h.snap().lastError.code, 'SHOCK_DISABLED');
    assert.equal(h.snap().lastError.action, 'jam-shock');
    // M 开启后立即按进入提醒生效
    const on = h.action('set-shock-enabled', { who: 'm', enabled: true });
    assert.equal(on.ok, true);
    assert.equal(h.snap().shockEnabled, true);
    h.advance(400, 100);
    const shocks = h.effectsOf('device.shock', h.t - 400);
    assert.ok(shocks.length >= 1 && shocks[0].durationMs === 1000);
  });

  test('电压钳制 0..36：参数与 action 都封顶，非法值拒绝', () => {
    const h = new Hunt({ shockEnabled: true, shockVoltage: 99 });
    h.toHunt(100);
    h.advance(500, 100);
    const first = h.effectsOf('device.shock', 60100)[0];
    assert.equal(first.voltage, 36);
    assert.equal(h.snap().shockVoltage, 36);
    h.action('set-shock-level', { who: 'm', value: 50 });
    assert.equal(h.snap().shockVoltage, 36);
    h.action('set-shock-level', { who: 'm', value: -5 });
    assert.equal(h.snap().shockVoltage, 0);
    h.action('set-shock-level', { who: 'm', value: 22 });
    assert.equal(h.snap().shockVoltage, 22);
    const bad = h.action('set-shock-level', { who: 'm', value: 'abc' });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'INVALID_VALUE');
    const badBool = h.action('set-shock-enabled', { who: 'm', enabled: 'yes' });
    assert.equal(badBool.ok, false);
    assert.equal(badBool.code, 'INVALID_VALUE');
    // 下一次电击立即用新值
    h.place(100);
    h.advance(12000, 100);
    const later = h.effectsOf('device.shock', h.t - 12000).filter((e) => e.durationMs === 500);
    assert.ok(later.length >= 1);
    assert.equal(later[later.length - 1].voltage, 22);
  });

  test('震动上限与跑动保护可随时改', () => {
    const h = new Hunt({ shockEnabled: false });
    h.toHunt(100);
    h.advance(3600, 100);
    const before = h.snap().vibStrength;
    h.action('set-vibe-max', { who: 'm', value: 50 });
    assert.equal(h.snap().vibeMaxPct, 50);
    h.advance(3600, 100);
    assert.ok(h.snap().vibStrength < before, '上限降低后强度下降');
    h.action('set-vibe-max', { who: 'm', value: 5 });
    assert.equal(h.snap().vibeMaxPct, 10);
    h.action('set-vibe-max', { who: 'm', value: 300 });
    assert.equal(h.snap().vibeMaxPct, 100);
    const rg = h.action('set-run-guard', { who: 'm', enabled: false });
    assert.equal(rg.ok, true);
    assert.equal(h.snap().runGuard, false);
    assert.equal(h.action('set-run-guard', { who: 'm', enabled: 1 }).code, 'INVALID_VALUE');
    // 运行中 setParams 只允许 M 随时四项
    const blocked = h.core.setParams({ fenceRadiusM: 300 }, 'host');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'INVALID_PARAMS');
    const allowed = h.core.setParams({ shockVoltage: 20, vibeMaxPct: 80 }, 'host');
    assert.equal(allowed.ok, true);
    assert.equal(h.snap().shockVoltage, 20);
    assert.equal(h.snap().vibeMaxPct, 80);
  });

  test('跑动保护：跑动时跳过定时电击，停下后恢复', () => {
    const h = new Hunt({ shockEnabled: true, farShockIntervalSec: 3, runGuard: true });
    h.toHunt(150);
    h.place(100);
    // 立刻标记 M 在跑（非 seed）
    h.advance(200, 100, () => [prop('selfM', 'running', true)]);
    h.advance(15000, 100);
    assert.equal(h.effectsOf('device.shock', 60200).length, 0, '跑动期间不发任何距离电击');
    // 停下
    h.advance(100, 100, () => [prop('selfM', 'running', false)]);
    h.advance(400, 100);
    const shocks = h.effectsOf('device.shock', h.t - 500);
    assert.ok(shocks.length >= 1, '停下后恢复提醒/定时电击');
  });
});

// ---- 扫描 ----

function runPositions(h, from, to, posAt, { stepMs = 500, posEvery = 2000 } = {}) {
  let last = -Infinity;
  for (let t = from; t <= to; t += stepMs) {
    h.t = t;
    if (t - last >= posEvery) {
      const p = posAt(t);
      h.m = p.m;
      h.s = p.s;
      h.pushPositions(1);
      last = t;
    }
    const res = h.core.step({ nowMs: t, events: [] });
    h.record(res, t);
  }
}

describe('扫描', () => {
  test('返回延迟前的位置、相对方位/米数，有冷却且快照不泄露米数', () => {
    const h = new Hunt({ hideMin: 1, huntMin: 30, scanDelaySec: 60, scanCooldownSec: 120, scanMaxCount: 8, fenceRadiusM: 600 });
    h.start();
    const posAt = (t) => ({
      m: { lat: latFor(t / 1000), lon: 0, acc: 5 },
      s: { lat: 0, lon: 0, acc: 5 },
    });
    runPositions(h, 500, 120000, posAt);
    const snapBefore = h.snap();
    assert.equal(snapBefore.phase, 'hunt');
    assert.equal(snapBefore.mPos, null, '狩猎期快照不给 M 坐标');
    assert.equal(snapBefore.sPos, null, '狩猎期快照不给 S 坐标');
    assert.equal(snapBefore.distM, null, '狩猎期快照不给米数');

    const scan = h.action('scan', { who: 's' }, 120000);
    assert.equal(scan.ok, true);
    const last = scan.snapshot.scan.last;
    assert.equal(last.live, false);
    assert.equal(last.delaySec, 60);
    assert.equal(last.scannedAgoMs, 0);
    assert.ok(last.ageMs >= 60000 && last.ageMs <= 62000, `age ${last.ageMs}`);
    // 60 秒前 M 在约 58.5m 处，S 在原点 → 方位 0°（北）
    assert.ok(last.distM >= 50 && last.distM <= 70, `dist ${last.distM}`);
    assert.ok(last.bearingDeg <= 1 || last.bearingDeg >= 359, `bearing ${last.bearingDeg}`);
    assert.equal(last.accuracyM, 5);
    assert.equal(scan.snapshot.scan.used, 1);
    assert.equal(h.snap().scanPing.seq, 1);
    assert.equal(scan.snapshot.scan.cooldownRemainingMs, 120000);
    assert.equal(last.lat, undefined);
    assert.equal(last.lon, undefined);

    const again = h.action('scan', { who: 's' }, 120000);
    assert.equal(again.ok, false);
    assert.equal(again.code, 'SCAN_COOLDOWN');
    assert.equal(h.snap().lastError.code, 'SCAN_COOLDOWN');

    // 冷却期间持续保留上次扫描结果，且 scannedAgoMs 随时间递增
    h.advance(15000, 1000);
    const midSnap = h.core.remoteSnapshot();
    assert.ok(midSnap.scan.last, '冷却期间保留上次扫描结果');
    assert.equal(midSnap.scan.last.seq, 1);
    assert.ok(midSnap.scan.last.scannedAgoMs >= 14500 && midSnap.scan.last.scannedAgoMs <= 16000, `scannedAgoMs ${midSnap.scan.last.scannedAgoMs}`);

    runPositions(h, 120500, 240500, posAt);
    const third = h.action('scan', { who: 's' }, 240500);
    assert.equal(third.ok, true);
    assert.equal(third.snapshot.scan.used, 2);
    assert.equal(h.snap().scanPing.seq, 2);
  });

  test('每局次数用完拒绝；躲藏期不能扫描', () => {
    const h = new Hunt({ hideMin: 1, huntMin: 30, scanCooldownSec: 30, scanMaxCount: 2 });
    h.start();
    h.place(150);
    h.advanceTo(60000, 1000);
    h.t = 60100;
    h.step([]);
    assert.equal(h.action('scan', { who: 's' }).ok, true);
    h.advance(30100, 1000);
    assert.equal(h.action('scan', { who: 's' }).ok, true);
    h.advance(30100, 1000);
    const third = h.action('scan', { who: 's' });
    assert.equal(third.ok, false);
    assert.equal(third.code, 'SCAN_EXHAUSTED');

    const hide = new Hunt({ hideMin: 1 });
    hide.start();
    hide.place(150);
    const r = hide.action('scan', { who: 's' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'NOT_HUNTING');
  });

  test('最后 5 分钟扫描延迟与冷却减半', () => {
    const h = new Hunt({ hideMin: 1, huntMin: 10, scanDelaySec: 60, scanCooldownSec: 120, fenceRadiusM: 600 });
    h.start();
    const posAt = (t) => ({
      m: { lat: latFor(t / 1000), lon: 0, acc: 5 },
      s: { lat: 0, lon: 0, acc: 5 },
    });
    // 狩猎期 60000~660000，最后 5 分钟从 360000 开始
    runPositions(h, 500, 400000, posAt, { stepMs: 1000, posEvery: 2000 });
    assert.equal(h.snap().scan.lastFive, true);
    assert.equal(h.snap().scan.delaySec, 30);
    assert.equal(h.snap().scan.cooldownSec, 60);
    const scan = h.action('scan', { who: 's' }, 400000);
    assert.equal(scan.ok, true);
    assert.equal(scan.snapshot.scan.last.delaySec, 30);
    assert.ok(scan.snapshot.scan.last.ageMs >= 30000 && scan.snapshot.scan.last.ageMs <= 33000);
    assert.equal(scan.snapshot.scan.cooldownRemainingMs, 60000);
  });
});

// ---- 干扰 ----

describe('S 的两种干扰', () => {
  test('震动干扰 15 秒 30%~100% 随机跳变，冷却 45 秒，期间不能叠加另一种', () => {
    const h = new Hunt({ shockEnabled: true });
    h.toHunt(150);
    const t0 = h.t;
    const res = h.action('jam-vibe', { who: 's' });
    assert.equal(res.ok, true);
    assert.equal(res.snapshot.jamVibe.active, true);
    assert.equal(res.snapshot.jamVibe.cooldownRemainingMs, 45000);
    const first = res.effects.find((e) => e.type === 'device.set-strength');
    assert.equal(first.value, strengthOf(65), 'random=0.5 → 65%');
    const busy = h.action('jam-shock', { who: 's' });
    assert.equal(busy.ok, false);
    assert.equal(busy.code, 'JAM_ACTIVE');
    h.advance(15000, 100);
    const jamSets = h.effectsOf('device.set-strength', t0, t0 + 15000);
    assert.ok(jamSets.length >= 30, `400ms 一跳，实际 ${jamSets.length}`);
    for (const e of jamSets) {
      assert.ok(e.value >= strengthOf(30) && e.value <= strengthOf(100), `范围 30%~100%: ${e.value}`);
    }
    assert.equal(h.snap().jamVibe.active, false);
    const cd = h.action('jam-vibe', { who: 's' });
    assert.equal(cd.ok, false);
    assert.equal(cd.code, 'JAM_VIBE_COOLDOWN');
    // 冷却独立：震动干扰冷却中，电击干扰仍可立即使用
    const js = h.action('jam-shock', { who: 's' });
    assert.equal(js.ok, true);
  });

  test('电击干扰 10 秒内随机 3 次、每次 0.5 秒，暂停距离电击并在结束后恢复，冷却 90 秒', () => {
    const h = new Hunt({ shockEnabled: true, farShockIntervalSec: 10 });
    h.toHunt(150);
    h.place(100);
    h.advance(1000, 100); // 进入提醒（1000ms）已触发
    const tJam = h.t;
    const res = h.action('jam-shock', { who: 's' });
    assert.equal(res.ok, true);
    assert.equal(res.snapshot.jamShock.active, true);
    assert.equal(res.snapshot.jamShock.cooldownRemainingMs, 90000);
    h.advance(10100, 100);
    const jamShocks = h.effectsOf('device.shock', tJam, tJam + 10100);
    assert.equal(jamShocks.length, 3, `窗口内 3 次，实际 ${jamShocks.length}`);
    for (const s of jamShocks) {
      assert.equal(s.durationMs, 500);
      assert.equal(s.voltage, 15);
    }
    // random=0.5：槽 3.333s，偏移 1.417s → 1.42s / 4.75s / 8.08s
    const offsets = jamShocks.map((s) => s.t - tJam);
    assert.ok(Math.abs(offsets[0] - 1417) <= 200, `第一次偏移 ${offsets[0]}`);
    assert.ok(Math.abs(offsets[1] - 4750) <= 200, `第二次偏移 ${offsets[1]}`);
    assert.ok(Math.abs(offsets[2] - 8083) <= 200, `第三次偏移 ${offsets[2]}`);
    assert.equal(h.snap().jamShock.active, false);
    const cd = h.action('jam-shock', { who: 's' });
    assert.equal(cd.ok, false);
    assert.equal(cd.code, 'JAM_SHOCK_COOLDOWN');
    // 干扰结束后恢复距离定时电击（从结束时刻起算 10 秒）
    const tEnd = tJam + 10000;
    h.advance(12000, 100);
    const distAfter = h.effectsOf('device.shock', tEnd, tEnd + 12000);
    assert.ok(distAfter.length >= 1, '干扰结束后恢复距离电击');
    assert.ok(Math.abs((distAfter[0].t - tEnd) - 10000) <= 300, `恢复后约 10 秒: ${distAfter[0].t - tEnd}`);
  });
});

// ---- 围栏 ----

describe('围栏与出界', () => {
  test('接近边界预警；连续 15 秒出界才确认；出界 100% 震动 + 每 5 秒电击；回界内立即停', () => {
    const h = new Hunt({ shockEnabled: true, fenceRadiusM: 250, fenceWarnDistM: 30, outOfBoundsGraceSec: 15, outOfBoundsShockIntervalSec: 5 });
    h.toHunt(150);
    h.setM(230, 5);
    h.advance(300, 100);
    let snap = h.snap();
    assert.equal(snap.fence.status, 'inside');
    assert.equal(snap.fence.warn, true);
    assert.equal(snap.fencePing.kind, 'warn');

    h.setM(300, 5);
    h.advance(14500, 100);
    snap = h.snap();
    assert.equal(snap.fence.outOfBounds, false, '15 秒内不确认出界');
    assert.equal(snap.fence.status, 'pending');
    assert.equal(snap.mPos, null, '未确认出界不共享坐标');

    h.advance(1000, 100);
    snap = h.snap();
    assert.equal(snap.fence.outOfBounds, true);
    assert.equal(snap.zone, 'out');
    assert.ok(snap.mPos && snap.mPos.lat > 0, '出界共享 M 坐标');
    assert.ok(snap.live && snap.live.distM > 100, '出界共享相对位置');
    assert.equal(snap.fencePing.kind, 'out');
    const tConfirm = snap.fencePing.atMs;

    h.advance(4000, 100);
    assert.equal(h.snap().vibStrength, 255, '出界 100% 持续震动');

    // 出界电击：确认后每 5 秒一次
    h.advanceTo(tConfirm + 5200, 100);
    const outShocks = h.effectsOf('device.shock', tConfirm, tConfirm + 5200);
    assert.equal(outShocks.length, 1, `出界 5 秒一次，实际 ${outShocks.length}`);
    assert.equal(outShocks[0].durationMs, 500);
    assert.equal(outShocks[0].voltage, 15);
    assert.ok(Math.abs((outShocks[0].t - tConfirm) - 5000) <= 200);

    // 电击进行中回到界内：立即停
    h.setM(100, 5);
    const tBack = h.t + 100;
    h.advance(100, 100);
    snap = h.snap();
    assert.equal(snap.fence.outOfBounds, false);
    assert.equal(snap.mPos, null);
    assert.ok(h.effectsOf('device.shock-stop', tBack - 50, tBack + 50).length >= 1, '回界内立即停出界电击');
  });

  test('定位误差超过 40 米时不判围栏', () => {
    const h = new Hunt({ fenceRadiusM: 250, outOfBoundsGraceSec: 15 });
    h.toHunt(150);
    h.setM(300, 50);
    h.advance(20000, 200);
    assert.equal(h.snap().fence.status, 'lowAccuracy');
    assert.equal(h.snap().fence.outOfBounds, false);
  });

  test('出界持续判负 → 惩罚环节（S 胜）→ 集合解锁', () => {
    const h = new Hunt({ shockEnabled: true, outOfBoundsGraceSec: 15, outOfBoundsLoseSec: 30, punishSec: 10, punishMaxShocks: 2 });
    h.toHunt(150);
    h.setM(300, 5);
    let guard = 0;
    while (h.snap().phase === 'hunt' && guard < 600) {
      h.advance(100, 100);
      guard += 1;
    }
    const snap = h.snap();
    assert.equal(snap.phase, 'punish');
    assert.equal(snap.winner, 's');
    assert.equal(snap.locked, true, '惩罚环节内保持上锁');
    assert.equal(h.effectsOf('device.lock', 0, h.t).filter((e) => e.open === true).length, 0, '惩罚期间尚未解锁');

    const p1 = h.action('punish-shock', { who: 's' });
    assert.equal(p1.ok, true);
    assert.ok(p1.effects.some((e) => e.type === 'device.shock' && e.voltage === 15 && e.durationMs === 1000));
    const p2 = h.action('punish-shock', { who: 's' });
    assert.equal(p2.ok, false);
    assert.equal(p2.code, 'PUNISH_COOLDOWN');
    h.advance(3100, 100);
    const p3 = h.action('punish-shock', { who: 's' });
    assert.equal(p3.ok, true);
    h.advance(3100, 100);
    const p4 = h.action('punish-shock', { who: 's' });
    assert.equal(p4.ok, false);
    assert.equal(p4.code, 'PUNISH_LIMIT');

    const tPunishEnd = h.t + 4000;
    h.advance(4100, 100);
    const g = h.snap();
    assert.equal(g.phase, 'gather');
    assert.equal(g.locked, false);
    assert.ok(h.effectsOf('device.lock', tPunishEnd - 200, h.t).some((e) => e.open === true));
    assert.ok(h.effectsOf('device.stop-all', tPunishEnd - 200, h.t).length >= 1);
    void snap;
  });
});

// ---- 暂停 ----

describe('暂停', () => {
  test('暂停停输出、隐藏信息、拒绝 S 操作、计时顺延与次数限制', () => {
    const h = new Hunt({ shockEnabled: true });
    h.toHunt(100);
    h.advance(300, 100);
    const before = h.snap();
    const tPause = h.t;
    const res = h.action('request-pause', { who: 'm' });
    assert.equal(res.ok, true);
    const types = res.effects.map((e) => e.type);
    assert.ok(types.includes('device.stop-strength'));
    assert.ok(types.includes('device.shock-stop'));
    assert.equal(res.snapshot.paused, true);
    assert.equal(res.snapshot.zone, null);
    assert.equal(res.snapshot.scan.last, null);
    assert.equal(res.snapshot.pauseCount, 1);
    assert.equal(h.action('scan', { who: 's' }).code, 'PAUSED');
    assert.equal(h.action('jam-vibe', { who: 's' }).code, 'PAUSED');
    assert.equal(h.action('caught', { who: 's' }).code, 'PAUSED');

    h.advance(10000, 500);
    const pausedOut = h.effects.filter((e) => e.t > tPause && (e.type === 'device.set-strength' || e.type === 'device.shock'));
    assert.equal(pausedOut.length, 0, '暂停期间无输出');
    assert.equal(h.snap().paused, true);
    assert.ok(h.snap().pauseRemainingMs >= 169000 && h.snap().pauseRemainingMs <= 180000);

    const resume = h.action('request-resume', { who: 'm' });
    assert.equal(resume.ok, true);
    assert.equal(resume.snapshot.paused, false);
    assert.ok(Math.abs(resume.snapshot.huntRemainingMs - before.huntRemainingMs) <= 200,
      `倒计时顺延 10 秒: ${resume.snapshot.huntRemainingMs} vs ${before.huntRemainingMs}`);

    // 第二次暂停
    assert.equal(h.action('request-pause', { who: 'm' }).ok, true);
    h.advance(500, 100);
    assert.equal(h.action('request-resume', { who: 'm' }).ok, true);
    const third = h.action('request-pause', { who: 'm' });
    assert.equal(third.ok, false);
    assert.equal(third.code, 'PAUSE_LIMIT');
  });

  test('暂停超时自动恢复；宿主 pause()/resume() 不占次数', () => {
    const h = new Hunt({ pauseMaxSec: 60 });
    h.toHunt(150);
    h.action('request-pause', { who: 'm' });
    h.advance(61000, 1000);
    assert.equal(h.snap().paused, false);
    assert.ok(h.snap().logs.some((row) => row.event === 'resume' && row.by === 'pause-timeout'));

    const h2 = new Hunt();
    h2.start();
    const p = h2.core.pause(200);
    assert.equal(p.snapshot.paused, true);
    assert.equal(p.snapshot.pauseCount, 0);
    assert.ok(p.effects.some((e) => e.type === 'device.stop-strength'));
    const r = h2.core.resume(300);
    assert.equal(r.snapshot.paused, false);
    assert.equal(r.snapshot.pauseCount, 0);
  });

  test('unlockOnPause：暂停开锁、恢复重新上锁', () => {
    const h = new Hunt({ unlockOnPause: true });
    h.start();
    assert.equal(h.snap().locked, true);
    const p = h.action('request-pause', { who: 'm' });
    assert.ok(p.effects.some((e) => e.type === 'device.lock' && e.open === true));
    assert.equal(p.snapshot.locked, false);
    const r = h.action('request-resume', { who: 'm' });
    assert.ok(r.effects.some((e) => e.type === 'device.lock' && e.open === false));
    assert.equal(r.snapshot.locked, true);
  });
});

// ---- GPS 失效 ----

describe('GPS 失效', () => {
  test('超过 gpsStaleSec 未更新：停震动与距离电击，快照标出，恢复后继续', () => {
    const h = new Hunt({ shockEnabled: true, gpsStaleSec: 5 });
    h.toHunt(100);
    h.advance(2000, 100);
    assert.ok(h.snap().vibStrength > 50);
    const tStop = h.t;
    for (let i = 0; i < 160; i++) {
      h.t += 100;
      h.step([], { refresh: false });
    }
    const snap = h.snap();
    assert.equal(snap.gpsStale, true);
    assert.equal(snap.gpsStaleWho, 'both');
    assert.equal(snap.zone, 'stale');
    const staleOnset = tStop + 5100;
    assert.ok(h.effectsOf('device.stop-strength', tStop + 100, h.t).length >= 1, 'GPS 失效停震动');
    assert.equal(h.effectsOf('device.set-strength', staleOnset + 100, h.t).length, 0, '失效期间不再震动');
    assert.equal(h.effectsOf('device.shock', tStop + 100, h.t).length, 0, '失效期间不再电击');
    h.place(100);
    h.advance(600, 100);
    assert.equal(h.snap().gpsStale, false);
    assert.ok(h.effectsOf('device.set-strength', h.t - 500).length >= 1, '恢复后重新震动');
  });

  test('S 定位失效时中断正在进行的距离电击', () => {
    const h = new Hunt({ shockEnabled: true, gpsStaleSec: 5, entryReminderEnabled: false, farShockIntervalSec: 3, shockDurationMs: 2000 });
    h.start();
    h.place(100);
    // 躲藏期里保持位置到 58900，之后 S 不再更新
    h.advanceTo(58900, 100);
    h.advanceTo(60000, 100, null, { refreshS: false });
    h.t = 60100;
    h.step([], { refreshS: false });
    // 60100 起算 3 秒：63100 电击 2 秒（到 65100）；S 位置 58900 → 63901 起失效
    h.advance(4000, 100, null, { refreshS: false });
    const shocks = h.effectsOf('device.shock', 60000, h.t);
    assert.ok(shocks.length >= 1, '电击已开始');
    const stopAt = h.effectsOf('device.shock-stop', 63100, h.t);
    assert.ok(stopAt.length >= 1, 'GPS 失效立即 shock-stop');
    assert.equal(h.snap().gpsStale, true);
    assert.equal(h.snap().gpsStaleWho, 's');
    assert.ok(stopAt[0].t < 65100, '在自然到期前提前停止');
  });
});

// ---- 自动锁 ----

describe('自动锁', () => {
  test('开局上锁、低电量不上锁、useLock=false 不上锁', () => {
    const a = new Hunt();
    const first = a.start();
    assert.ok(first.effects.some((e) => e.type === 'device.lock' && e.role === 'restraint' && e.open === false));
    assert.equal(a.snap().locked, true);

    const b = new Hunt();
    b.core.start(0);
    const stepB = b.core.step({ nowMs: 80, events: [prop('restraint', 'battery', 30, { seed: true })] });
    assert.ok(!stepB.effects.some((e) => e.type === 'device.lock'), '电量 <50 不上锁');
    assert.equal(stepB.snapshot.locked, false);
    assert.equal(stepB.snapshot.lockWarning, 'low-battery');
    assert.equal(stepB.snapshot.lockBattery, 30);

    const c = new Hunt();
    c.core.start(0);
    const stepC = c.core.step({ nowMs: 80, events: [prop('restraint', 'battery', 80, { seed: true })] });
    assert.ok(stepC.effects.some((e) => e.type === 'device.lock' && e.open === false));
    assert.equal(stepC.snapshot.lockWarning, null);
    assert.equal(stepC.snapshot.lockBattery, 80);

    const d = new Hunt({ useLock: false });
    const stepD = d.start();
    assert.ok(!stepD.effects.some((e) => e.type === 'device.lock'));
    assert.equal(d.snap().locked, false);
  });

  test('stop()、进入集合、M 手动停止一律开锁并发 stop-all；设备断连不结束游戏', () => {
    const e = new Hunt();
    e.start();
    const stop = e.core.stop(1000, 'test');
    assert.ok(stop.effects.some((x) => x.type === 'device.lock' && x.open === true));
    assert.ok(stop.effects.some((x) => x.type === 'device.stop-all'));
    assert.equal(stop.snapshot.ended, true);

    const f = new Hunt();
    f.start();
    const disc = f.core.step({ nowMs: 200, events: [{ type: 'device-event', role: 'toy', deviceId: 'T1', name: 'disconnected' }] });
    assert.equal(disc.snapshot.ended, false, '设备断连不结束游戏');
    assert.equal(disc.snapshot.phase, 'hiding', '阶段不变');
    assert.equal(disc.snapshot.anyDeviceOffline, true);
    assert.equal(disc.snapshot.devices.toy.online, false);
    assert.ok(!disc.effects.some((x) => x.type === 'device.stop-all'), '断连不主动 stop-all');
    assert.ok(!disc.effects.some((x) => x.type === 'device.lock' && x.open === true), '断连不主动开锁');

    const g = new Hunt();
    g.toHunt(150);
    const stopM = g.action('stop', { who: 'm' });
    assert.equal(stopM.snapshot.phase, 'gather');
    assert.equal(stopM.snapshot.locked, false);
    assert.ok(stopM.effects.some((x) => x.type === 'device.lock' && x.open === true));
    assert.ok(stopM.effects.some((x) => x.type === 'device.stop-all'));
  });
});

// ---- 集合、惩罚、抓到 ----

describe('集合、惩罚与抓到', () => {
  test('集合阶段扫描实时无冷却不耗次数，gathered 结束并清空位置', () => {
    const h = new Hunt();
    h.toHunt(150);
    const stop = h.action('stop', { who: 'm' });
    assert.equal(stop.snapshot.phase, 'gather');
    assert.ok(stop.snapshot.mPos && stop.snapshot.sPos);
    assert.ok(Math.abs(stop.snapshot.distM - 150) < 1);
    const beforeUsed = stop.snapshot.scan.used;
    for (let i = 0; i < 3; i++) {
      const scan = h.action('scan', { who: 's' });
      assert.equal(scan.ok, true);
      const last = scan.snapshot.scan.last;
      assert.equal(last.live, true);
      assert.equal(last.delaySec, 0);
      assert.equal(last.ageMs, 0);
      assert.ok(Math.abs(last.distM - 150) < 1);
      assert.ok(Math.abs(last.bearingDeg - 180) <= 1, `S 在 M 北边，回看 M 是南 180°: ${last.bearingDeg}`);
      assert.equal(scan.snapshot.scan.used, beforeUsed);
      assert.equal(scan.snapshot.scan.cooldownRemainingMs, 0);
    }
    const done = h.action('gathered', { who: 's' });
    assert.equal(done.ok, true);
    assert.equal(done.snapshot.phase, 'ended');
    assert.equal(done.snapshot.ended, true);
    assert.equal(done.snapshot.mPos, null);
    assert.equal(done.snapshot.sPos, null);
    assert.equal(done.snapshot.distM, null);
    assert.ok(done.effects.some((x) => x.type === 'device.stop-all'));
    assert.ok(done.effects.some((x) => x.type === 'device.lock' && x.open === true));
  });

  test('集合超时结束；集合中 M 再按停止关闭共享；接近 3 秒结束', () => {
    const h = new Hunt({ gatherMaxMin: 1 });
    h.toHunt(150);
    h.action('stop', { who: 'm' });
    h.advance(61000, 1000);
    assert.equal(h.snap().phase, 'ended');

    const h2 = new Hunt();
    h2.toHunt(150);
    h2.action('stop', { who: 'm' });
    const closed = h2.action('stop', { who: 'm' });
    assert.equal(closed.snapshot.phase, 'ended');
    assert.equal(closed.snapshot.mPos, null);

    const h3 = new Hunt();
    h3.toHunt(150);
    h3.action('stop', { who: 'm' });
    h3.t += 100;
    h3.step([prop('selfS', 'near', true)]);
    h3.advance(3100, 100);
    assert.equal(h3.snap().phase, 'ended');
  });

  test('抓到（有蓝牙）：需接近持续 3 秒；不在附近点按无效并冷却；成功后惩罚环节', () => {
    const h = new Hunt({ shockEnabled: true, punishSec: 10, punishMaxShocks: 10 });
    h.toHunt(150);
    h.t += 100;
    h.step([prop('selfS', 'near', false)]);
    assert.equal(h.snap().caught.bluetooth, true);
    const notNear = h.action('caught', { who: 's' });
    assert.equal(notNear.ok, false);
    assert.equal(notNear.code, 'NOT_NEAR');
    assert.ok(notNear.snapshot.caught.cooldownRemainingMs > 0);
    assert.equal(h.action('caught', { who: 's' }).code, 'CAUGHT_COOLDOWN');
    h.advance(10100, 100);
    h.t += 100;
    h.step([prop('selfS', 'near', true)]);
    assert.equal(h.snap().caught.near, true);
    const armed = h.action('caught', { who: 's' });
    assert.equal(armed.ok, true);
    assert.equal(armed.snapshot.caught.armed, true);
    h.advance(3100, 100);
    assert.equal(h.snap().phase, 'punish');
    assert.equal(h.snap().winner, 's');

    const p1 = h.action('punish-shock', { who: 's' });
    assert.equal(p1.ok, true);
    assert.ok(p1.effects.some((e) => e.type === 'device.shock' && e.voltage === 15 && e.durationMs === 1000));
    assert.equal(h.action('punish-shock', { who: 's' }).code, 'PUNISH_COOLDOWN');
    h.advance(3100, 100);
    assert.equal(h.action('punish-shock', { who: 's' }).ok, true);
    h.advance(7000, 100);
    assert.equal(h.snap().phase, 'gather');
    assert.equal(h.snap().locked, false);
  });

  test('抓到判定中离开附近：取消并冷却', () => {
    const h = new Hunt();
    h.toHunt(150);
    h.t += 100;
    h.step([prop('selfS', 'near', false)]);
    h.t += 100;
    h.step([prop('selfS', 'near', true)]);
    assert.equal(h.action('caught', { who: 's' }).ok, true);
    h.t += 100;
    h.step([prop('selfS', 'near', false)]);
    assert.equal(h.snap().caught.armed, false);
    assert.ok(h.snap().caught.cooldownRemainingMs > 0);
    h.advance(3000, 100);
    assert.equal(h.snap().phase, 'hunt');
  });

  test('惩罚电击次数上限', () => {
    const h = new Hunt({ shockEnabled: true, punishSec: 20, punishMaxShocks: 1 });
    h.toHunt(150);
    h.t += 100;
    h.step([prop('selfS', 'near', false)]);
    h.t += 100;
    h.step([prop('selfS', 'near', true)]);
    h.action('caught', { who: 's' });
    h.advance(3100, 100);
    assert.equal(h.snap().phase, 'punish');
    assert.equal(h.action('punish-shock', { who: 's' }).ok, true);
    h.advance(3100, 100);
    const second = h.action('punish-shock', { who: 's' });
    assert.equal(second.ok, false);
    assert.equal(second.code, 'PUNISH_LIMIT');
  });
});

// ---- 无蓝牙抓到确认（平台不提供 near） ----

describe('无蓝牙抓到确认（proximitySeen=false）', () => {
  test('无蓝牙：S 点抓到进入待 M 确认，倒计时递减，M 确认后 S 胜进入惩罚环节', () => {
    const h = new Hunt({ shockEnabled: true, punishSec: 10, punishMaxShocks: 10 });
    h.toHunt(10);
    assert.equal(h.snap().caught.bluetooth, false);
    const res = h.action('caught', { who: 's' });
    assert.equal(res.ok, true);
    assert.equal(res.snapshot.phase, 'hunt');
    assert.equal(res.snapshot.caught.pendingConfirm, true);
    assert.equal(res.snapshot.caught.armed, false);
    assert.ok(res.snapshot.caught.pendingRemainingMs > 29000 && res.snapshot.caught.pendingRemainingMs <= 30000,
      `剩余时长应接近 30 秒，实际 ${res.snapshot.caught.pendingRemainingMs}`);
    assert.ok(res.snapshot.logs.some((row) => row.event === 'caught-pending'));
    assert.equal(h.action('caught', { who: 's' }).code, 'CAUGHT_PENDING');

    h.advance(1000, 100);
    const mid = h.snap();
    assert.equal(mid.caught.pendingConfirm, true);
    assert.ok(mid.caught.pendingRemainingMs > 28000 && mid.caught.pendingRemainingMs <= 29000,
      `1 秒后剩余应接近 29 秒，实际 ${mid.caught.pendingRemainingMs}`);

    const confirm = h.action('confirm-caught', { who: 'm', accept: true });
    assert.equal(confirm.ok, true);
    assert.equal(confirm.snapshot.phase, 'punish');
    assert.equal(confirm.snapshot.winner, 's');
    assert.equal(confirm.snapshot.caught.pendingConfirm, false);
    assert.ok(confirm.snapshot.logs.some((row) => row.event === 'caught-confirm'));
    assert.ok(confirm.snapshot.logs.some((row) => row.event === 'hunt-end' && row.reason === 'caught' && row.winner === 's'));
  });

  test('无蓝牙：M 否认抓到取消并进入冷却，冷却后可再次点抓', () => {
    const h = new Hunt();
    h.toHunt(10);
    assert.equal(h.action('caught', { who: 's' }).ok, true);
    const deny = h.action('confirm-caught', { who: 'm', accept: false });
    assert.equal(deny.ok, true);
    assert.equal(deny.snapshot.phase, 'hunt');
    assert.equal(deny.snapshot.caught.pendingConfirm, false);
    assert.ok(deny.snapshot.caught.cooldownRemainingMs > 0);
    assert.ok(deny.snapshot.logs.some((row) => row.event === 'caught-deny'));
    assert.equal(h.action('caught', { who: 's' }).code, 'CAUGHT_COOLDOWN');
    h.advance(10100, 100);
    const again = h.action('caught', { who: 's' });
    assert.equal(again.ok, true);
    assert.equal(again.snapshot.caught.pendingConfirm, true);
  });

  test('无蓝牙：30 秒未确认自动取消并冷却', () => {
    const h = new Hunt();
    h.toHunt(10);
    h.action('caught', { who: 's' });
    h.advance(29900, 100);
    assert.equal(h.snap().caught.pendingConfirm, true, '未满 30 秒仍在等待');
    h.advance(100, 100);
    const snap = h.snap();
    assert.equal(snap.phase, 'hunt');
    assert.equal(snap.caught.pendingConfirm, false);
    assert.ok(snap.caught.cooldownRemainingMs > 0);
    assert.ok(snap.logs.some((row) => row.event === 'caught-cancel' && row.reason === 'timeout'));
  });

  test('无蓝牙：待确认期间 GPS 距离超过 30 米自动拒绝并记日志；GPS 失效时不自动拒绝', () => {
    const h = new Hunt();
    h.toHunt(10);
    h.action('caught', { who: 's' });
    h.place(50);
    h.t += 100;
    h.step([]);
    const snap = h.snap();
    assert.equal(snap.phase, 'hunt');
    assert.equal(snap.caught.pendingConfirm, false);
    assert.ok(snap.caught.cooldownRemainingMs > 0);
    const row = snap.logs.find((r) => r.event === 'caught-cancel' && r.reason === 'too-far');
    assert.ok(row, '应记录距离过远自动拒绝日志');
    assert.equal(row.level, 'warn');
    assert.ok(row.distM > 30);

    // 距离远但 GPS 失效：不自动拒绝
    const h2 = new Hunt();
    h2.toHunt(10);
    h2.action('caught', { who: 's' });
    h2.advance(16000, 1000, null, { refresh: false });
    assert.equal(h2.snap().gpsStale, true);
    h2.core.rt.smoothedDistM = 50;
    h2.t += 100;
    h2.step([], { refresh: false });
    assert.equal(h2.snap().caught.pendingConfirm, true, 'GPS 失效时不按距离自动拒绝');
    assert.equal(h2.snap().caught.cooldownRemainingMs, 0);
  });

  test('无蓝牙：只允许 M 确认；无待确认、非布尔 accept、暂停中均被拒', () => {
    const h = new Hunt();
    h.toHunt(10);
    assert.equal(h.action('confirm-caught', { who: 'm', accept: true }).code, 'NO_CAUGHT_PENDING');
    assert.equal(h.action('caught', { who: 's' }).ok, true);
    assert.equal(h.action('confirm-caught', { who: 's', accept: true }).code, 'INVALID_ORIGIN');
    assert.equal(h.action('confirm-caught', { accept: true }).code, 'INVALID_ORIGIN');
    assert.equal(h.action('confirm-caught', { who: 'm', accept: 'yes' }).code, 'INVALID_VALUE');
    assert.equal(h.action('confirm-caught', { who: 'm' }).code, 'INVALID_VALUE');
    assert.equal(h.snap().caught.pendingConfirm, true, '被拒后待确认状态保留');
    assert.equal(h.action('request-pause', { who: 'm' }).ok, true);
    assert.equal(h.action('confirm-caught', { who: 'm', accept: true }).code, 'PAUSED');
    assert.equal(h.snap().caught.pendingConfirm, false, '暂停时快照隐藏待确认');
    h.action('request-resume', { who: 'm' });
    assert.equal(h.snap().caught.pendingConfirm, true, '恢复后待确认仍在');
    const ok = h.action('confirm-caught', { who: 'm', accept: true });
    assert.equal(ok.ok, true);
    assert.equal(ok.snapshot.winner, 's');
  });

  test('无蓝牙：seed near 不置 proximitySeen；收到非 seed near 后恢复原蓝牙逻辑', () => {
    const h = new Hunt();
    h.toHunt(10);
    h.t += 100;
    h.step([prop('selfS', 'near', true, { seed: true })]);
    assert.equal(h.snap().caught.bluetooth, false, 'seed near 不算收到过 near');
    // 无蓝牙时点抓不再 NOT_NEAR，而是进入待确认
    const pending = h.action('caught', { who: 's' });
    assert.equal(pending.ok, true);
    assert.equal(pending.snapshot.caught.pendingConfirm, true);
    // stop 清理待确认
    const stopped = h.action('stop', { who: 'm' });
    assert.equal(stopped.snapshot.phase, 'gather');
    assert.equal(stopped.snapshot.caught.pendingConfirm, false);

    const h2 = new Hunt();
    h2.toHunt(150);
    h2.t += 100;
    h2.step([prop('selfS', 'near', false)]);
    assert.equal(h2.snap().caught.bluetooth, true);
    const notNear = h2.action('caught', { who: 's' });
    assert.equal(notNear.ok, false);
    assert.equal(notNear.code, 'NOT_NEAR');
    assert.equal(notNear.snapshot.caught.pendingConfirm, false);
    assert.ok(notNear.snapshot.caught.cooldownRemainingMs > 0);
    h2.advance(10100, 100);
    h2.t += 100;
    h2.step([prop('selfS', 'near', true)]);
    const armed = h2.action('caught', { who: 's' });
    assert.equal(armed.ok, true);
    assert.equal(armed.snapshot.caught.armed, true);
    assert.equal(armed.snapshot.caught.pendingConfirm, false);
    h2.advance(3100, 100);
    assert.equal(h2.snap().phase, 'punish');
    assert.equal(h2.snap().winner, 's');
  });
});

// ---- stop() 与 seed ----

describe('stop() 与 seed 事件', () => {
  test('stop() 必发 stop-all 与开锁，清空位置与历史，未运行时也发安全复位', () => {
    const h = new Hunt({ shockEnabled: true });
    h.toHunt(100);
    h.advance(300, 100);
    const t = h.t;
    const res = h.core.stop(t, 'host-stop');
    const types = res.effects.map((e) => e.type);
    assert.ok(types.includes('device.stop-strength'));
    assert.ok(types.includes('device.shock-stop'));
    assert.ok(types.includes('device.stop-all'));
    assert.ok(res.effects.some((e) => e.type === 'device.lock' && e.role === 'restraint' && e.open === true));
    assert.equal(res.snapshot.ended, true);
    assert.equal(res.snapshot.running, false);
    assert.equal(res.snapshot.phase, 'ended');
    assert.equal(res.snapshot.mPos, null);
    assert.equal(res.snapshot.scan.last, null);
    assert.equal(h.core.rt.posHistory.length, 0);
    assert.equal(h.core.rt.distSamples.length, 0);
    const after = h.core.step({ nowMs: t + 100, events: [] });
    assert.equal(after.effects.length, 0);
    const again = h.core.stop(t + 200, 'again');
    assert.ok(again.effects.some((e) => e.type === 'device.stop-all'));
    assert.ok(again.effects.some((e) => e.type === 'device.lock' && e.open === true));
  });

  test('seed 事件只建基线，不发电击/震动/抓到/出界判定', () => {
    const core = new RadarHuntCore({ params: { hideMin: 1, huntMin: 30, shockEnabled: true } });
    core.start(0);
    const events = [
      prop('restraint', 'battery', 80, { seed: true }),
      ...posEvents('selfM', 0, 0, 5, true),
      ...posEvents('selfS', latFor(150), 0, 5, true),
      prop('selfS', 'near', true, { seed: true }),
      prop('selfM', 'running', true, { seed: true }),
    ];
    const step = core.step({ nowMs: 80, events });
    assert.ok(step.effects.some((e) => e.type === 'device.lock' && e.open === false));
    assert.ok(!step.effects.some((e) => e.type === 'device.shock'));
    assert.ok(!step.effects.some((e) => e.type === 'device.set-strength'));
    assert.equal(step.snapshot.phase, 'hiding');
    assert.equal(step.snapshot.caught.armed, false);
    assert.equal(step.snapshot.caught.bluetooth, false, 'seed 接近不算收到过 near');
    assert.equal(step.snapshot.fence.outOfBounds, false);
    assert.equal(step.snapshot.lockBattery, 80);
    for (let t = 1000; t <= 60000; t += 1000) {
      const evs = [];
      if (t % 2000 === 0) evs.push(...posEvents('selfM', 0, 0, 5), ...posEvents('selfS', latFor(150), 0, 5));
      core.step({ nowMs: t, events: evs });
    }
    const hunt = core.step({ nowMs: 60100, events: [] });
    assert.equal(hunt.snapshot.phase, 'hunt');
    const z = core.step({ nowMs: 60200, events: [] });
    assert.equal(z.snapshot.zone, 'far');
    core.step({ nowMs: 63000, events: [] });
    assert.equal(core.snapshot().phase, 'hunt', 'seed 接近不自动抓到');
    assert.equal(core.snapshot().caught.armed, false);
    assert.equal(core.snapshot().caught.bluetooth, false, 'seed 接近不置 proximitySeen');
  });

  test('位置输入兼容 device-property（selfM/selfS latitude/longitude/accuracy）', () => {
    const core = new RadarHuntCore({ params: { hideMin: 1, huntMin: 30, gpsStaleSec: 60 } });
    core.start(0);
    core.step({ nowMs: 80, events: [...posEvents('selfM', 0, 0, 5), ...posEvents('selfS', latFor(160), 0, 5)] });
    for (let t = 1000; t <= 60000; t += 1000) {
      const events = t % 2000 === 0 ? [...posEvents('selfM', 0, 0, 5), ...posEvents('selfS', latFor(160), 0, 5)] : [];
      core.step({ nowMs: t, events });
    }
    assert.equal(core.step({ nowMs: 60100, events: [] }).snapshot.phase, 'hunt');
    const z = core.step({ nowMs: 60200, events: [] });
    assert.equal(z.snapshot.zone, 'far');
    core.step({ nowMs: 60300, events: [prop('selfS', 'latitude', latFor(100))] });
    assert.ok(core.rt.smoothedDistM < 160, '位置属性更新后距离随之变化');
  });
});

// ---- 权限与页面 ----

describe('action 权限与页面', () => {
  test('action 权限：按 _origin 授权，who 可伪造无效，缺 _origin 按 remote 处理', () => {
    const h = new Hunt({ shockEnabled: true });
    h.toHunt(150);
    // 伪造 who=m 但来源是 remote → M 专属操作被拒
    assert.equal(h.action('set-shock-enabled', { who: 'm', _origin: 'remote', enabled: true }).code, 'INVALID_ORIGIN');
    assert.equal(h.action('set-shock-level', { who: 'm', _origin: 'remote', value: 30 }).code, 'INVALID_ORIGIN');
    assert.equal(h.action('set-vibe-max', { who: 'm', _origin: 'remote', value: 50 }).code, 'INVALID_ORIGIN');
    assert.equal(h.action('set-run-guard', { who: 'm', _origin: 'remote', enabled: false }).code, 'INVALID_ORIGIN');
    assert.equal(h.action('request-pause', { who: 'm', _origin: 'remote' }).code, 'INVALID_ORIGIN');
    assert.equal(h.action('confirm-caught', { who: 'm', _origin: 'remote', accept: true }).code, 'INVALID_ORIGIN');
    assert.equal(h.action('lock', { who: 'm', _origin: 'remote' }).code, 'INVALID_ORIGIN');
    assert.equal(h.action('stop', { who: 'm', _origin: 'remote' }).code, 'INVALID_ORIGIN');
    // 缺 _origin 按 remote：M 专属拒绝
    assert.equal(h.core.action('set-shock-enabled', { who: 'm', enabled: true }, h.t).code, 'INVALID_ORIGIN');
    assert.equal(h.core.action('request-pause', { who: 'm' }, h.t).code, 'INVALID_ORIGIN');
    // S 专属需要 remote：host 来源拒绝
    assert.equal(h.action('scan', { who: 's', _origin: 'host' }).code, 'INVALID_ORIGIN');
    assert.equal(h.action('jam-vibe', { who: 's', _origin: 'host' }).code, 'INVALID_ORIGIN');
    assert.equal(h.action('caught', { who: 's', _origin: 'host' }).code, 'INVALID_ORIGIN');
    // 缺 _origin 按 remote：S 操作可用（who 不参与授权）
    const scan = h.core.action('scan', { who: 'm' }, h.t);
    assert.equal(scan.ok, true);
    // pos 的 who 必须与来源一致，S 不能伪造 M 位置
    assert.equal(h.action('pos', { who: 'm', _origin: 'remote', lat: 0, lon: 0, acc: 1 }).code, 'INVALID_WHO');
    assert.equal(h.action('pos', { who: 's', _origin: 'host', lat: 0, lon: 0, acc: 1 }).code, 'INVALID_WHO');
    assert.equal(h.action('pos', { who: 'x', lat: 0, lon: 0, acc: 1 }).code, 'INVALID_WHO');
    assert.equal(h.action('pos', { who: 's', lat: 200, lon: 0, acc: 1 }).code, 'INVALID_POS');
    assert.equal(h.action('nope', { who: 's' }).code, 'UNKNOWN_ACTION');
    assert.equal(h.action('gathered', { who: 'm' }).code, 'NOT_GATHER');
    assert.equal(h.snap().lastError.code, 'NOT_GATHER');
    // M 来源（host）操作可用
    h.action('request-pause', { who: 'm', _origin: 'host' });
    assert.equal(h.action('set-shock-level', { who: 'm', _origin: 'host', value: 20 }).ok, true);
    assert.equal(h.action('request-pause', { who: 'm', _origin: 'host' }).code, 'ALREADY_PAUSED');
    assert.equal(h.action('scan', { who: 's', _origin: 'remote' }).code, 'PAUSED');
  });

  test('页面与 i18n：M/S 双视图、reportPosition 入口、无 navigator.geolocation、英文词条齐全', () => {
    const dir = path.resolve(__dirname, '..', 'games', 'radar-hunt');
    const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
    const js = fs.readFileSync(path.join(dir, 'game.js'), 'utf8');
    const i18n = fs.readFileSync(path.join(dir, 'i18n.js'), 'utf8');
    assert.ok(html.includes('id="viewS"') && html.includes('id="viewM"'));
    assert.ok(html.includes('id="mConfirmCard"') && html.includes('S 说抓到你了'));
    assert.ok(html.includes('id="confirmCaughtBtn"') && html.includes('id="denyCaughtBtn"'));
    assert.ok(html.includes('id="lockBtn"'));
    assert.ok(html.includes('id="mDevicesText"'));
    assert.ok(html.includes('跑动保护（实验）') && html.includes('本版不生效'));
    assert.ok(html.includes('随时点【停止】全停') && !html.includes('安全词'));
    assert.ok(!html.includes('id="sHero"') && html.includes('id="rScale1"') && html.includes('id="rScale3"') && html.includes('id="radarHeading"'));
    assert.ok(html.includes('"version": "1.0.0"'));
    assert.ok(!html.includes('SM 狩猎') && !html.includes('SM狩猎') && !html.includes('SM Hunt'));
    assert.ok(html.includes('"shockMinGapMs"') && html.includes('"default": 800'));
    assert.ok(html.includes('"deviceReconnectHintSec"') && html.includes('"default": 10'));
    assert.ok(html.includes('/bridge-api/game-runtime-bridge.js'));
    assert.ok(html.includes('/bridge-api/device-api-bridge.js'));
    assert.ok(js.includes('window.reportPosition'));
    assert.ok(js.includes("send('pos'"));
    assert.ok(!/navigator\.geolocation/.test(js));
    assert.ok(js.includes("mode === 'remote'"));
    const context = {
      DeviceAPI: { locale: 'en' },
      location: { search: '' },
      URLSearchParams,
      document: { documentElement: { lang: '' }, querySelector: () => null, querySelectorAll: () => [] },
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(GAME_I18N, 'utf8'), context);
    vm.runInContext(i18n, context);
    const keys = new Set();
    const re = /\bt\(\s*'((?:[^'\\]|\\.)*)'/g;
    let m;
    while ((m = re.exec(js))) keys.add(m[1]);
    const missing = [];
    for (const key of keys) {
      const out = context.GameI18n.t(key);
      if (out === key && !/^[\x00-\x7F]+$/.test(key)) missing.push(key);
    }
    assert.deepEqual(missing, [], `缺少英文翻译: ${missing.join(', ')}`);
  });
});

// ---- 安全修复专项 ----

describe('安全：来源授权与 setParams', () => {
  test('远程 setParams 不能开电击/改电压/震动上限/跑动保护；可设开局参数；运行中远程被拒', () => {
    const core = new RadarHuntCore({ params: { hideMin: 1, huntMin: 30, shockEnabled: false, shockVoltage: 15, vibeMaxPct: 100, runGuard: true } });
    const r1 = core.setParams({ shockEnabled: true, shockVoltage: 36, vibeMaxPct: 10, runGuard: false }, 'remote');
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'INVALID_PARAMS');
    assert.equal(core.cfg.shockEnabled, false);
    assert.equal(core.cfg.shockVoltage, 15);
    assert.equal(core.cfg.vibeMaxPct, 100);
    assert.equal(core.cfg.runGuard, true);
    const r2 = core.setParams({ shockEnabled: true, _origin: 'remote' });
    assert.equal(r2.ok, false);
    assert.equal(core.cfg.shockEnabled, false);
    const r3 = core.setParams({ shockVoltage: 30 });
    assert.equal(r3.ok, false);
    assert.equal(core.cfg.shockVoltage, 15);
    const r4 = core.setParams({ hideMin: 2, fenceRadiusM: 300 }, 'remote');
    assert.equal(r4.ok, true);
    assert.equal(core.cfg.hideMin, 2);
    assert.equal(core.cfg.fenceRadiusM, 300);
    const r5 = core.setParams({ shockEnabled: true, shockVoltage: 20, vibeMaxPct: 80, runGuard: false }, 'host');
    assert.equal(r5.ok, true);
    assert.equal(core.cfg.shockEnabled, true);
    assert.equal(core.cfg.shockVoltage, 20);
    core.start(0);
    core.step({ nowMs: 80, events: [] });
    assert.equal(core.setParams({ fenceRadiusM: 320 }, 'remote').ok, false);
    assert.equal(core.setParams({ shockEnabled: false }, 'remote').ok, false);
    assert.equal(core.setParams({ shockVoltage: 10 }, 'remote').ok, false);
    assert.equal(core.setParams({ fenceRadiusM: 320 }, 'host').ok, false);
    const hostOk = core.setParams({ shockVoltage: 25, vibeMaxPct: 60 }, 'host');
    assert.equal(hostOk.ok, true);
    assert.equal(core.cfg.shockVoltage, 25);
    assert.equal(core.cfg.vibeMaxPct, 60);
  });

  test('宿主明确传 remote 时忽略 params._origin=host；传 host 时 params._origin 不干扰', () => {
    const core = new RadarHuntCore({ params: { hideMin: 1, huntMin: 30, shockEnabled: false } });
    const r = core.setParams({ shockEnabled: true, _origin: 'host' }, 'remote');
    assert.equal(r.ok, false);
    assert.equal(core.cfg.shockEnabled, false);
    const r2 = core.setParams({ shockEnabled: true, _origin: 'remote' }, 'host');
    assert.equal(r2.ok, true);
    assert.equal(core.cfg.shockEnabled, true);
  });
});

describe('安全：GPS 失效全局停机、冻结与 3 分钟结束', () => {
  test('默认阈值 10 秒：失效停一切输出（震动干扰/电击干扰/惩罚电击）并拒绝 S 操作', () => {
    assert.equal(PARAMS.find((p) => p.key === 'gpsStaleSec').default, 10);
    const h = new Hunt({ shockEnabled: true, gpsStaleSec: 10, entryReminderEnabled: false });
    h.toHunt(100);
    assert.equal(h.action('jam-vibe', { who: 's' }).ok, true);
    h.advance(1000, 100);
    const tLast = h.t;
    h.advance(9900, 100, null, { refresh: false });
    assert.equal(h.snap().gpsStale, false);
    h.advance(200, 100, null, { refresh: false });
    const snap = h.snap();
    assert.equal(snap.gpsStale, true);
    assert.equal(snap.zone, 'stale');
    const onset = tLast + 10000;
    assert.ok(h.effectsOf('device.stop-strength', onset, h.t).length >= 1, '失效显式 stop-strength');
    assert.equal(h.effectsOf('device.set-strength', onset, h.t).length, 0, '失效期间无 set-strength');
    assert.equal(h.core.rt.activeJam, '', '失效取消震动干扰');
    assert.equal(h.action('jam-vibe', { who: 's' }).code, 'GPS_STALE');

    const h2 = new Hunt({ shockEnabled: true, gpsStaleSec: 5, entryReminderEnabled: false, jamShockCount: 1, jamShockWindowSec: 10, shockDurationMs: 500 });
    h2.toHunt(150);
    assert.equal(h2.action('jam-shock', { who: 's' }).ok, true);
    h2.advance(5100, 100, null, { refresh: false });
    assert.equal(h2.snap().gpsStale, true);
    assert.ok(h2.effectsOf('device.shock-stop', 65100, h2.t).length >= 1, '失效显式 shock-stop');
    assert.equal(h2.effectsOf('device.shock', h2.t, h2.t).length, 0);
    assert.equal(h2.core.rt.activeJam, '', '失效取消电击干扰');
    assert.equal(h2.action('jam-shock', { who: 's' }).code, 'GPS_STALE');

    const h3 = new Hunt({ shockEnabled: true, gpsStaleSec: 10, punishSec: 60, punishMaxShocks: 10, entryReminderEnabled: false });
    h3.toHunt(10);
    h3.action('caught', { who: 's' });
    h3.action('confirm-caught', { who: 'm', accept: true });
    assert.equal(h3.snap().phase, 'punish');
    h3.advance(1000, 100);
    h3.advance(9900, 100, null, { refresh: false });
    const p = h3.action('punish-shock', { who: 's' });
    assert.equal(p.ok, true);
    h3.advance(200, 100, null, { refresh: false });
    assert.equal(h3.snap().gpsStale, true);
    assert.ok(h3.effectsOf('device.shock-stop', 71100, h3.t).length >= 1, '惩罚电击被失效打断');
    assert.equal(h3.action('punish-shock', { who: 's' }).code, 'GPS_STALE');
  });

  test('GPS 失效期间冻结比赛倒计时与出界计时；恢复后继续', () => {
    const h = new Hunt({ hideMin: 1, huntMin: 30, gpsStaleSec: 5, entryReminderEnabled: false });
    h.toHunt(150);
    h.advance(5200, 100, null, { refresh: false });
    assert.equal(h.snap().gpsStale, true);
    const atStale = h.snap();
    const remStale = atStale.huntRemainingMs;
    const staleLeft = atStale.gpsStaleRemainingMs;
    h.advance(20000, 100, null, { refresh: false });
    const later = h.snap();
    assert.equal(later.gpsStale, true);
    assert.ok(Math.abs(later.huntRemainingMs - remStale) <= 200, `倒计时应冻结: ${remStale} -> ${later.huntRemainingMs}`);
    assert.ok(later.gpsStaleRemainingMs < staleLeft - 19000, '失效剩余时长继续走');
    h.place(150);
    h.advance(200, 100);
    assert.equal(h.snap().gpsStale, false);
  });

  test('任一方 GPS 持续失效超 3 分钟：无胜负结束、stop-all、开锁、快照说明原因', () => {
    const h = new Hunt({ shockEnabled: true, gpsStaleSec: 5, useLock: true });
    h.toHunt(150);
    assert.equal(h.snap().locked, true);
    h.advance(5200, 100, null, { refresh: false });
    assert.equal(h.snap().gpsStale, true);
    const tStale = h.t;
    h.advance(179000, 100, null, { refresh: false });
    assert.equal(h.snap().ended, false, '未满 3 分钟不结束');
    assert.equal(h.snap().phase, 'hunt');
    h.advance(1100, 100, null, { refresh: false });
    const snap = h.snap();
    assert.equal(snap.ended, true);
    assert.equal(snap.running, false);
    assert.equal(snap.phase, 'ended');
    assert.equal(snap.endReason, 'gps-stale');
    assert.equal(snap.winner, null);
    assert.equal(snap.gpsStaleTimeout, true);
    assert.equal(snap.gpsStale, true);
    assert.equal(snap.gpsStaleWho, 'both');
    assert.equal(snap.locked, false);
    assert.equal(snap.mPos, null);
    assert.ok(h.effectsOf('device.lock', tStale + 179000, h.t).some((e) => e.open === true), '结束开锁');
    assert.ok(h.effectsOf('device.stop-all', tStale + 179000, h.t).length >= 1, '结束 stop-all');
    assert.ok(snap.logs.some((row) => row.event === 'gps-stale-end'));
  });
});

describe('安全：暂停恢复与自动锁', () => {
  test('暂停不推进位置时间戳；暂停久了恢复即 GPS 失效，不复活旧定位、不基于旧距离电击', () => {
    const h = new Hunt({ shockEnabled: true, gpsStaleSec: 5, entryReminderEnabled: false, farShockIntervalSec: 3, shockDurationMs: 2000, pauseMaxSec: 600 });
    h.toHunt(100);
    h.advance(3000, 100);
    const posTsBefore = h.core.rt.mPos.ts;
    const pauseAt = h.t;
    assert.equal(h.action('request-pause', { who: 'm' }).ok, true);
    const huntRemBefore = h.snap().huntRemainingMs;
    h.advance(8000, 100);
    assert.equal(h.snap().paused, true);
    assert.equal(h.core.rt.mPos.ts, posTsBefore, '暂停期间不推进位置时间戳');
    const resumed = h.action('request-resume', { who: 'm' });
    assert.equal(resumed.ok, true);
    assert.ok(h.snap().huntRemainingMs >= huntRemBefore - 200, '暂停期间倒计时顺延');
    h.advance(100, 100, null, { refresh: false });
    const snap = h.snap();
    assert.equal(snap.gpsStale, true, '暂停超过阈值恢复即失效');
    assert.equal(snap.zone, 'stale');
    assert.equal(h.effectsOf('device.shock', pauseAt + 50, h.t).length, 0, '恢复后不基于旧距离发电击');
    assert.equal(h.effectsOf('device.set-strength', pauseAt + 50, h.t).length, 0, '恢复后不基于旧距离震动');
    h.place(100);
    h.advance(100, 100);
    assert.equal(h.snap().gpsStale, false);
  });

  test('unlockOnPause：暂停超时自动恢复不自动上锁，等 M 手动上锁；手动恢复仍重新上锁', () => {
    const h = new Hunt({ unlockOnPause: true, pauseMaxSec: 60 });
    h.start();
    assert.equal(h.snap().locked, true);
    assert.equal(h.action('request-pause', { who: 'm' }).ok, true);
    assert.equal(h.snap().locked, false);
    h.advance(60100, 100);
    const snap = h.snap();
    assert.equal(snap.paused, false);
    assert.equal(snap.locked, false);
    assert.equal(snap.lockNeedsRelock, true);
    assert.equal(snap.lockWarning, 'manual-relock');
    assert.equal(h.effectsOf('device.lock', h.t - 100, h.t).filter((e) => e.open === false).length, 0, '超时恢复不自动重新上锁');
    assert.ok(snap.logs.some((row) => row.event === 'lock' && row.reason === 'manual-relock'));
    const locked = h.action('lock', { who: 'm' });
    assert.equal(locked.ok, true);
    assert.ok(locked.effects.some((e) => e.type === 'device.lock' && e.open === false));
    assert.equal(locked.snapshot.locked, true);
    assert.equal(locked.snapshot.lockNeedsRelock, false);
    assert.equal(locked.snapshot.lockWarning, null);

    const h2 = new Hunt({ unlockOnPause: true, pauseMaxSec: 60 });
    h2.start();
    h2.action('request-pause', { who: 'm' });
    const r = h2.action('request-resume', { who: 'm' });
    assert.ok(r.effects.some((e) => e.type === 'device.lock' && e.open === false));
    assert.equal(r.snapshot.locked, true);
    assert.equal(r.snapshot.lockNeedsRelock, false);
  });
});

describe('安全：电击最小断电间隔与震动上限', () => {
  test('任意两次电击之间强制断电不小于 shockMinGapMs（含干扰/出界），且有 tick shockActive=false', () => {
    const h = new Hunt({
      shockEnabled: true, entryReminderEnabled: false, shockDurationMs: 200, shockMinGapMs: 800,
      farShockIntervalSec: 3, nearShockIntervalSec: 2, jamShockCount: 10, jamShockWindowSec: 10, gpsStaleSec: 60,
    });
    h.toHunt(100);
    assert.equal(h.action('jam-shock', { who: 's' }).ok, true);
    h.advance(15000, 100);
    const shocks = h.effectsOf('device.shock');
    assert.ok(shocks.length >= 3, `应发生多次电击，实际 ${shocks.length}`);
    let lastStopAt = null;
    for (const ev of h.effects) {
      if (ev.type === 'device.shock') {
        if (lastStopAt != null) {
          assert.ok(ev.t - lastStopAt >= 800, `电击间隔不足: stop@${lastStopAt} shock@${ev.t}`);
        }
      } else if (ev.type === 'device.shock-stop') {
        lastStopAt = ev.t;
      }
    }
    let sawShock = false;
    let sawInactiveAfterShock = false;
    for (const row of h.rows) {
      if (!row.res || !row.res.snapshot) continue;
      if (row.res.effects && row.res.effects.some((e) => e.type === 'device.shock')) sawShock = true;
      if (sawShock && !row.res.snapshot.shockActive) sawInactiveAfterShock = true;
    }
    assert.ok(sawInactiveAfterShock, '电击后应至少有一个 tick shockActive=false');
    const low = new Hunt({ shockMinGapMs: 10 });
    assert.equal(low.core.cfg.shockMinGapMs, 500, '参数下限 500ms');

    const h2 = new Hunt({
      shockEnabled: true, entryReminderEnabled: false, fenceRadiusM: 250, outOfBoundsGraceSec: 0,
      outOfBoundsLoseSec: 300, outOfBoundsShockIntervalSec: 2, shockDurationMs: 2000, shockMinGapMs: 800, gpsStaleSec: 60,
    });
    h2.toHunt(150);
    h2.setM(300, 5);
    h2.advance(12000, 100);
    const outShocks = h2.effectsOf('device.shock');
    assert.ok(outShocks.length >= 2, `出界应多次电击，实际 ${outShocks.length}`);
    let outStop = null;
    for (const ev of h2.effects) {
      if (ev.type === 'device.shock') {
        if (outStop != null) assert.ok(ev.t - outStop >= 800, `出界电击间隔不足: stop@${outStop} shock@${ev.t}`);
      } else if (ev.type === 'device.shock-stop') {
        outStop = ev.t;
      }
    }
  });

  test('调低震动上限立即钳制当前输出；setParams 关电击立即停电', () => {
    const h = new Hunt({ shockEnabled: false });
    h.toHunt(100);
    h.advance(3600, 100);
    const before = h.snap().vibStrength;
    assert.ok(before > 80, `初始应高震动: ${before}`);
    const r = h.action('set-vibe-max', { who: 'm', value: 20 });
    const maxVal = Math.round((20 / 100) * 255);
    assert.ok(r.snapshot.vibStrength <= maxVal, `立即钳制到 ${maxVal}，实际 ${r.snapshot.vibStrength}`);
    assert.ok(r.effects.some((e) => e.type === 'device.set-strength' && e.value <= maxVal && e.value > 0), '立即下发钳制后的强度');
    const p = h.core.setParams({ vibeMaxPct: 10 }, 'host');
    assert.equal(p.ok, true);
    const maxVal10 = Math.round((10 / 100) * 255);
    assert.ok(p.snapshot.vibStrength <= maxVal10);
    assert.ok(p.effects.some((e) => e.type === 'device.set-strength' && e.value <= maxVal10));

    const h2 = new Hunt({ shockEnabled: true, entryReminderEnabled: true, entryReminderMs: 1000 });
    h2.toHunt(100);
    assert.equal(h2.snap().shockActive, true, '进入提醒电击中');
    const off = h2.core.setParams({ shockEnabled: false }, 'host');
    assert.equal(off.ok, true);
    assert.equal(off.snapshot.shockActive, false);
    assert.ok(off.effects.some((e) => e.type === 'device.shock-stop'), '关电击立即 shock-stop');
    h2.advance(2000, 100);
    assert.equal(h2.effectsOf('device.shock', h2.t - 1900, h2.t).length, 0);
  });
});

describe('安全：围栏抗漂移', () => {
  test('精度不足冻结出界计时、不发出界电击；恢复精度后才继续累计', () => {
    const h = new Hunt({ fenceRadiusM: 250, outOfBoundsGraceSec: 15, outOfBoundsLoseSec: 30, gpsStaleSec: 60, shockEnabled: true, outOfBoundsShockIntervalSec: 2, shockDurationMs: 200 });
    h.toHunt(150);
    h.setM(300, 5);
    h.advance(10000, 100);
    assert.equal(h.snap().fence.outOfBounds, false);
    assert.equal(h.snap().fence.status, 'pending');
    const tLow = h.t;
    h.setM(300, 50);
    h.advance(30000, 100);
    const low = h.snap();
    assert.equal(low.fence.status, 'lowAccuracy');
    assert.equal(low.fence.outOfBounds, false, '精度不足不累计出界');
    assert.equal(h.effectsOf('device.shock', tLow, h.t).length, 0, '精度不足不发出界电击');
    h.setM(300, 5);
    h.advance(4000, 100);
    assert.equal(h.snap().fence.outOfBounds, false, '恢复后未满剩余宽限不确认');
    h.advance(1500, 100);
    assert.equal(h.snap().fence.outOfBounds, true, '连续新鲜且够精度才累计确认');
  });

  test('已确认出界后精度不足：冻结判负计时且停止出界电击', () => {
    const h = new Hunt({ fenceRadiusM: 250, outOfBoundsGraceSec: 0, outOfBoundsLoseSec: 30, gpsStaleSec: 60, shockEnabled: true, outOfBoundsShockIntervalSec: 2, shockDurationMs: 2000, shockMinGapMs: 500 });
    h.toHunt(150);
    h.setM(300, 5);
    h.advance(100, 100);
    assert.equal(h.snap().fence.outOfBounds, true);
    h.advance(2500, 100);
    const tLow = h.t;
    const loseBefore = h.snap().fence.loseRemainingMs;
    h.setM(300, 50);
    h.advance(15000, 100);
    const snap = h.snap();
    assert.equal(snap.fence.status, 'lowAccuracy');
    assert.equal(snap.fence.outOfBounds, true);
    assert.ok(Math.abs(snap.fence.loseRemainingMs - loseBefore) <= 300, `判负计时应冻结: ${loseBefore} -> ${snap.fence.loseRemainingMs}`);
    assert.equal(h.effectsOf('device.shock', tLow + 100, h.t).length, 0, '精度不足不发出界电击');
    assert.ok(h.effectsOf('device.shock-stop', tLow, h.t).length >= 1, '精度不足停止进行中的出界电击');
    h.setM(300, 5);
    h.advance(1000, 100);
    assert.ok(h.snap().fence.loseRemainingMs < loseBefore - 500, '恢复后计时继续');
  });
});

describe('安全：S 快照脱敏与扫描历史', () => {
  test('S 快照不含电压/精确距离/坐标/敏感日志；M 快照保留细节', () => {
    const h = new Hunt({ shockEnabled: true, shockVoltage: 22, hideMin: 1, huntMin: 30, fenceRadiusM: 600 });
    h.toHunt(150);
    h.advance(1000, 100);
    h.place(100);
    h.advance(2000, 100);
    h.action('set-vibe-max', { who: 'm', value: 80 });
    h.action('stop', { who: 'm' });
    const host = h.snap();
    assert.equal(host.shockVoltage, 22);
    assert.ok(host.mPos && host.sPos);
    assert.ok(Math.abs(host.distM - 100) < 5);
    assert.ok(host.live && host.live.distM > 0);
    assert.ok(host.logs.some((row) => row.event === 'shock' && row.voltage === 22));
    assert.ok(host.logs.some((row) => row.event === 'setting'));
    const remote = h.core.snapshot('remote');
    assert.equal('shockVoltage' in remote, false);
    assert.equal('vibeMaxPct' in remote, false);
    assert.equal('runGuard' in remote, false);
    assert.equal('vibStrength' in remote, false);
    assert.equal('vibPct' in remote, false);
    assert.equal('lockBattery' in remote, false);
    assert.equal('locks' in remote, false);
    assert.equal(remote.mPos, null);
    assert.equal(remote.sPos, null);
    assert.equal(remote.hasMPos, true);
    assert.ok(remote.distM % 10 === 0, `S 距离应近似到 10 米: ${remote.distM}`);
    assert.ok(remote.live && remote.live.distM % 10 === 0);
    assert.ok(remote.logs.length > 0);
    for (const row of remote.logs) {
      assert.equal('voltage' in row, false);
      assert.equal('distM' in row, false);
      assert.equal('lat' in row, false);
      assert.equal('lon' in row, false);
      assert.equal('changes' in row, false);
      assert.ok(!/\d+V/.test(String(row.message)), `日志不应含电压: ${row.message}`);
    }
    assert.ok(remote.logs.some((row) => row.event === 'shock' && row.message === '电击'));

    const h2 = new Hunt({ hideMin: 1, huntMin: 30, scanDelaySec: 60, scanCooldownSec: 120, scanMaxCount: 8, fenceRadiusM: 600 });
    h2.start();
    const posAt = (t) => ({ m: { lat: latFor(t / 1000), lon: 0, acc: 5 }, s: { lat: 0, lon: 0, acc: 5 } });
    runPositions(h2, 500, 120000, posAt);
    const scan = h2.action('scan', { who: 's' }, 120000);
    assert.equal(scan.ok, true);
    assert.equal('shockVoltage' in scan.snapshot, false);
    assert.ok(scan.snapshot.scan.last.distM % 10 === 0);
    assert.ok(h2.snap().scan.last.distM > 0);
  });

  test('扫描历史不足 delay 要求：拒绝并返还次数，不返回过新位置', () => {
    const h = new Hunt({ hideMin: 1, huntMin: 30, scanDelaySec: 180, scanCooldownSec: 120, scanMaxCount: 8 });
    h.toHunt(150);
    const res = h.action('scan', { who: 's' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'NO_EARLIER_POSITION');
    assert.ok(res.message.includes('暂无更早位置'));
    assert.equal(res.snapshot.scan.used, 0, '不消耗次数');
    assert.equal(res.snapshot.scan.cooldownRemainingMs, 0, '不进入冷却');
    assert.equal(res.snapshot.scan.last, null, '不返回过新位置');
    assert.equal(h.snap().lastError.code, 'NO_EARLIER_POSITION');
  });
});

describe('安全：自动锁电量与解锁确认', () => {
  test('开局电量未知不立即上锁，拿到电量再决定；低电量不上锁；之后低电量纠正', () => {
    const core = new RadarHuntCore({ params: { hideMin: 1, huntMin: 30, useLock: true } });
    core.start(0);
    const s1 = core.step({ nowMs: 80, events: [] });
    assert.ok(!s1.effects.some((e) => e.type === 'device.lock'), '电量未知不上锁');
    assert.equal(s1.snapshot.locked, false);
    assert.equal(s1.snapshot.lockWarning, 'battery-unknown');
    assert.equal(core.rt.pendingLock, true);
    const s2 = core.step({ nowMs: 160, events: [prop('restraint', 'battery', 80, { seed: true, deviceId: 'L1' })] });
    assert.ok(s2.effects.some((e) => e.type === 'device.lock' && e.open === false));
    assert.equal(s2.snapshot.locked, true);
    assert.equal(s2.snapshot.lockWarning, null);
    assert.equal(s2.snapshot.lockBattery, 80);
    const s3 = core.step({ nowMs: 240, events: [prop('restraint', 'battery', 30, { deviceId: 'L1' })] });
    assert.ok(s3.effects.some((e) => e.type === 'device.lock' && e.open === true), '低电量纠正开锁');
    assert.equal(s3.snapshot.locked, false);
    assert.equal(s3.snapshot.lockWarning, 'low-battery');

    const b = new RadarHuntCore({ params: { hideMin: 1, huntMin: 30, useLock: true } });
    b.start(0);
    const sb = b.step({ nowMs: 80, events: [prop('restraint', 'battery', 30, { seed: true, deviceId: 'L1' })] });
    assert.ok(!sb.effects.some((e) => e.type === 'device.lock'));
    assert.equal(sb.snapshot.lockWarning, 'low-battery');
    assert.equal(b.rt.pendingLock, false);
  });

  test('多把锁分别记录电量，任一 <50 不满足；锁上后出现低电量锁会开锁', () => {
    const core = new RadarHuntCore({ params: { hideMin: 1, huntMin: 30, useLock: true } });
    core.start(0);
    const s1 = core.step({ nowMs: 80, events: [
      prop('restraint', 'battery', 80, { seed: true, deviceId: 'A' }),
      prop('restraint', 'battery', 30, { seed: true, deviceId: 'B' }),
    ] });
    assert.ok(!s1.effects.some((e) => e.type === 'device.lock'));
    assert.equal(s1.snapshot.lockWarning, 'low-battery');
    assert.equal(s1.snapshot.lockBattery, 30);
    assert.equal(s1.snapshot.locks.length, 2);
    assert.deepEqual(s1.snapshot.locks.map((l) => l.battery).sort((a, b) => a - b), [30, 80]);

    const c2 = new RadarHuntCore({ params: { hideMin: 1, huntMin: 30, useLock: true } });
    c2.start(0);
    const s2 = c2.step({ nowMs: 80, events: [
      prop('restraint', 'battery', 80, { seed: true, deviceId: 'A' }),
      prop('restraint', 'battery', 70, { seed: true, deviceId: 'B' }),
    ] });
    assert.ok(s2.effects.some((e) => e.type === 'device.lock' && e.open === false));
    assert.equal(s2.snapshot.locked, true);
    assert.equal(s2.snapshot.lockBattery, 70);
    const s3 = c2.step({ nowMs: 160, events: [prop('restraint', 'battery', 40, { deviceId: 'B' })] });
    assert.ok(s3.effects.some((e) => e.type === 'device.lock' && e.open === true));
    assert.equal(s3.snapshot.locked, false);
    assert.equal(s3.snapshot.lockWarning, 'low-battery');
  });

  test('开锁下发 open:true 后未确认会重试并警示；确认后清除；结束快照不谎报已开锁', () => {
    const h = new Hunt({ gatherMaxMin: 10 });
    h.toHunt(150);
    const tStop = h.t;
    const stop = h.action('stop', { who: 'm' });
    assert.equal(stop.snapshot.phase, 'gather');
    assert.equal(stop.snapshot.locked, false);
    assert.equal(stop.snapshot.lockUnconfirmed, true, '未确认开锁不能谎报');
    assert.equal(stop.snapshot.lockWarning, 'unlock-unconfirmed');
    assert.ok(stop.effects.some((e) => e.type === 'device.lock' && e.open === true));
    h.advance(1100, 100);
    assert.ok(h.effectsOf('device.lock', tStop + 900, h.t).some((e) => e.open === true), '未确认重试开锁');
    h.t += 100;
    h.step([prop('restraint', 'open', 1, { deviceId: 'L1' })]);
    const ack = h.snap();
    assert.equal(ack.lockUnconfirmed, false);
    assert.equal(ack.lockWarning, null);
    const countAtAck = h.effectsOf('device.lock', 0, h.t).length;
    h.advance(2200, 100);
    assert.equal(h.effectsOf('device.lock', 0, h.t).length, countAtAck, '确认后不再重试');

    const h2 = new Hunt();
    h2.toHunt(150);
    const ended = h2.core.stop(h2.t, 'test');
    assert.equal(ended.snapshot.ended, true);
    assert.equal(ended.snapshot.locked, false);
    assert.equal(ended.snapshot.lockUnconfirmed, true);
    assert.equal(ended.snapshot.lockWarning, 'unlock-unconfirmed');
    assert.ok(ended.effects.some((e) => e.type === 'device.lock' && e.open === true));
  });
});

describe('安全：间隔转持续强制下发', () => {
  test('间隔段切到持续段时强制发一次起始强度，设备真收到 set-strength', () => {
    const h = new Hunt({ shockEnabled: false, silentDistM: 200, continuousStartM: 120, baseVibePct: 30, maxVibeDistM: 5, fenceRadiusM: 600 });
    h.toHunt(160);
    h.advance(500, 100);
    const baseVal = Math.round((30 / 100) * 255);
    h.place(100);
    h.t += 100;
    h.step([]);
    const tickEffects = h.effectsOf('device.set-strength', h.t, h.t);
    assert.ok(tickEffects.some((e) => e.value === baseVal), `切换时应强制发起始强度 ${baseVal}，实际 ${JSON.stringify(tickEffects)}`);
    assert.ok(h.snap().vibStrength >= baseVal);
  });
});

describe('设备断连与重连', () => {
  test('设备断连不结束、计时继续；重连 seed 强制重新下发当前震动强度', () => {
    assert.equal(PARAMS.find((p) => p.key === 'deviceReconnectHintSec').default, 10);
    const h = new Hunt({ shockEnabled: false, fenceRadiusM: 600 });
    h.toHunt(100);
    h.advance(600, 100);
    const before = h.snap();
    assert.equal(before.zone, 'mid');
    assert.ok(before.vibStrength > 0);
    h.t += 100;
    const disc = h.step([{ type: 'device-event', role: 'toy', deviceId: 'T1', name: 'disconnected' }]);
    assert.equal(disc.snapshot.ended, false, '断连不结束游戏');
    assert.equal(disc.snapshot.phase, 'hunt');
    assert.equal(disc.snapshot.devices.toy.online, false);
    assert.equal(disc.snapshot.anyDeviceOffline, true);
    assert.ok(disc.snapshot.logs.some((row) => row.event === 'device-offline'));
    assert.ok(!disc.effects.some((e) => e.type === 'device.stop-all'), '断连不主动 stop-all');
    assert.ok(!disc.effects.some((e) => e.type === 'device.lock' && e.open === true), '断连不主动开锁');
    const rem0 = disc.snapshot.huntRemainingMs;
    h.advance(1000, 100);
    const later = h.snap();
    assert.equal(later.phase, 'hunt');
    assert.equal(later.ended, false);
    assert.equal(later.devices.toy.online, false);
    assert.ok(later.huntRemainingMs <= rem0 - 800, '比赛倒计时继续推进');
    assert.ok(later.vibStrength > 0, '断连不改变逻辑输出意图');
    assert.equal(later.deviceReconnectHint, false);
    h.advance(10000, 100);
    assert.equal(h.snap().deviceReconnectHint, true, '超过提示阈值仅提示，不结束');
    assert.equal(h.snap().ended, false);
    h.t += 50;
    const rec = h.step([prop('toy', 'battery', 90, { seed: true, deviceId: 'T1' })]);
    assert.equal(rec.snapshot.devices.toy.online, true);
    assert.equal(rec.snapshot.anyDeviceOffline, false);
    assert.equal(rec.snapshot.deviceReconnectHint, false);
    assert.ok(rec.effects.some((e) => e.type === 'device.set-strength' && e.role === 'toy' && e.value === rec.snapshot.vibStrength),
      '重连强制重发当前强度');
    assert.ok(rec.snapshot.logs.some((row) => row.event === 'device-online'));
  });

  test('电击设备断连逻辑电击不归零，重连 seed 重发剩余电击；已结束则重发 shock-stop', () => {
    const h = new Hunt({ shockEnabled: true, entryReminderEnabled: true, entryReminderMs: 2000, gpsStaleSec: 60 });
    h.toHunt(150);
    h.place(100);
    h.t += 100;
    h.step([]);
    assert.equal(h.snap().shockActive, true, '进入提醒电击进行中');
    const disc = h.step([{ type: 'device-event', role: 'shock', deviceId: 'S1', name: 'disconnected' }]);
    assert.equal(disc.snapshot.ended, false);
    assert.equal(disc.snapshot.devices.shock.online, false);
    assert.equal(disc.snapshot.shockActive, true, '逻辑电击状态保持');
    assert.ok(!disc.effects.some((e) => e.type === 'device.shock-stop'), '断连不主动停电');
    h.t += 100;
    const rec = h.step([prop('shock', 'battery', 80, { seed: true, deviceId: 'S1' })]);
    assert.equal(rec.snapshot.devices.shock.online, true);
    const shock = rec.effects.find((e) => e.type === 'device.shock' && e.role === 'shock');
    assert.ok(shock, '重连重发当前电击');
    assert.equal(shock.voltage, 15);
    assert.ok(shock.durationMs > 0 && shock.durationMs <= 2000, '重发剩余时长');
    assert.equal(rec.snapshot.shockActive, true);

    const h2 = new Hunt({ shockEnabled: true, entryReminderEnabled: true, entryReminderMs: 500, gpsStaleSec: 60 });
    h2.toHunt(150);
    h2.place(100);
    h2.t += 100;
    h2.step([]);
    assert.equal(h2.snap().shockActive, true);
    h2.step([{ type: 'device-event', role: 'shock', deviceId: 'S1', name: 'disconnected' }]);
    h2.advance(700, 100);
    assert.equal(h2.snap().shockActive, false, '离线期间电击按逻辑时长结束');
    h2.t += 100;
    const rec2 = h2.step([prop('shock', 'battery', 80, { seed: true, deviceId: 'S1' })]);
    assert.ok(rec2.effects.some((e) => e.type === 'device.shock-stop' && e.role === 'shock'), '重连后确保电击关闭');
  });

  test('自动锁断连保持应锁状态、不谎报，重连 seed 重新下发 lock(false)', () => {
    const h = new Hunt({ useLock: true });
    h.start();
    assert.equal(h.snap().locked, true);
    const disc = h.step([{ type: 'device-event', role: 'restraint', deviceId: 'L1', name: 'disconnected' }]);
    assert.equal(disc.snapshot.ended, false);
    assert.equal(disc.snapshot.locked, true, '保持应锁状态');
    assert.equal(disc.snapshot.devices.restraint.online, false);
    assert.equal(disc.snapshot.anyDeviceOffline, true);
    assert.equal(disc.snapshot.lockUnconfirmed, false, '不因断连谎报开锁未确认');
    assert.ok(!disc.effects.some((e) => e.type === 'device.lock' && e.open === true));
    const rec = h.step([prop('restraint', 'battery', 80, { seed: true, deviceId: 'L1' })]);
    assert.equal(rec.snapshot.devices.restraint.online, true);
    assert.equal(rec.snapshot.locked, true);
    assert.ok(rec.effects.some((e) => e.type === 'device.lock' && e.open === false), '重连重发 lock(false)');
  });

  test('设备断连期间 M 手动停止仍全停开锁', () => {
    const h = new Hunt({ shockEnabled: true });
    h.toHunt(100);
    h.step([{ type: 'device-event', role: 'toy', deviceId: 'T1', name: 'disconnected' }]);
    h.step([{ type: 'device-event', role: 'shock', deviceId: 'S1', name: 'disconnected' }]);
    h.step([{ type: 'device-event', role: 'restraint', deviceId: 'L1', name: 'disconnected' }]);
    assert.equal(h.snap().anyDeviceOffline, true);
    const stop = h.action('stop', { who: 'm' });
    assert.equal(stop.ok, true);
    assert.equal(stop.snapshot.phase, 'gather');
    assert.equal(stop.snapshot.locked, false);
    assert.ok(stop.effects.some((e) => e.type === 'device.stop-strength'));
    assert.ok(stop.effects.some((e) => e.type === 'device.shock-stop'));
    assert.ok(stop.effects.some((e) => e.type === 'device.stop-all'));
    assert.ok(stop.effects.some((e) => e.type === 'device.lock' && e.open === true));
  });

  test('设备断连不影响 GPS 持续失效 3 分钟无胜负结束、stop-all 与开锁', () => {
    const h = new Hunt({ shockEnabled: true, gpsStaleSec: 5, useLock: true });
    h.toHunt(150);
    h.step([{ type: 'device-event', role: 'toy', deviceId: 'T1', name: 'disconnected' }]);
    assert.equal(h.snap().anyDeviceOffline, true);
    h.advance(5200, 100, null, { refresh: false });
    assert.equal(h.snap().gpsStale, true);
    const tStale = h.t;
    h.advance(179000, 100, null, { refresh: false });
    assert.equal(h.snap().ended, false, '未满 3 分钟不结束');
    assert.equal(h.snap().phase, 'hunt');
    assert.equal(h.snap().devices.toy.online, false, '设备仍离线');
    h.advance(1100, 100, null, { refresh: false });
    const snap = h.snap();
    assert.equal(snap.ended, true);
    assert.equal(snap.phase, 'ended');
    assert.equal(snap.endReason, 'gps-stale');
    assert.equal(snap.winner, null);
    assert.equal(snap.gpsStaleTimeout, true);
    assert.equal(snap.locked, false);
    assert.ok(h.effectsOf('device.lock', tStale + 179000, h.t).some((e) => e.open === true), '结束开锁');
    assert.ok(h.effectsOf('device.stop-all', tStale + 179000, h.t).length >= 1, '结束 stop-all');
  });
});

// ---- game.js 运行时（vm + 最小 DOM 替身） ----

function baseSnap(over = {}) {
  return {
    version: '1.0.0', gameId: 'radar-hunt', title: '雷达追猎',
    running: true, paused: false, ended: false, phase: 'hunt',
    endReason: '', winner: null, stopByM: false,
    startedAtMs: 0, elapsedMs: 1000,
    hideRemainingMs: null, huntRemainingMs: 600000, phaseRemainingMs: 600000,
    pauseCount: 0, pauseMaxCount: 2, pauseRemainingMs: null, pausedBy: '',
    zone: 'mid', gpsStale: false, gpsStaleWho: '',
    shockEnabled: false, shockVoltage: 15, vibeMaxPct: 100, runGuard: true,
    useLock: true, locked: true, lockWarning: null, lockBattery: 80,
    vibActive: true, vibStrength: 108, vibPct: 42, shockActive: false,
    fence: { status: 'inside', warn: false, outOfBounds: false, loseRemainingMs: null },
    scan: {
      used: 0, maxCount: 8, cooldownRemainingMs: 0, delaySec: 60, cooldownSec: 120,
      lastFive: false, last: null,
    },
    jamVibe: { active: false, remainingMs: 0, cooldownRemainingMs: 0 },
    jamShock: { active: false, remainingMs: 0, cooldownRemainingMs: 0, remainingShocks: 0 },
    caught: { armed: false, pendingConfirm: false, pendingRemainingMs: 0, cooldownRemainingMs: 0, near: false, bluetooth: false },
    punish: { remainingMs: 0, count: 0, maxShocks: 10, cooldownRemainingMs: 0 },
    lockNeedsRelock: false, lockUnconfirmed: false, locks: [],
    gpsStaleTimeout: false, gpsStaleRemainingMs: 0, hasMPos: false,
    devices: { toy: { online: true, offlineSec: 0 }, shock: { online: true, offlineSec: 0 }, restraint: { online: true, offlineSec: 0 } },
    anyDeviceOffline: false, deviceReconnectHint: false,
    gather: { remainingMs: null, sharing: false },
    distM: null, mPos: null, sPos: null, live: null,
    scanPing: null, fencePing: null, lastError: null,
    stats: { shocks: 0, scans: 0, jamVibe: 0, jamShock: 0, pauses: 0 },
    logs: [],
    ...over,
  };
}

function mountGame(mode) {
  const gameJs = fs.readFileSync(path.resolve(__dirname, '..', 'games', 'radar-hunt', 'game.js'), 'utf8');
  const els = new Map();
  function makeEl(sel) {
    if (els.has(sel)) return els.get(sel);
    const listeners = {};
    const classes = new Set();
    const el = {
      tagName: 'DIV', disabled: false, textContent: '', innerHTML: '', className: '',
      style: {}, checked: false, value: '',
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
      setAttribute: (k, v) => { el[k] = v; },
      getAttribute: (k) => (el[k] === undefined ? null : el[k]),
      removeAttribute: (k) => { delete el[k]; },
      trigger: (ev, payload = {}) => (listeners[ev] || []).forEach((fn) => fn({ preventDefault: () => {}, ...payload })),
    };
    els.set(sel, el);
    return el;
  }
  const sent = [];
  let snapshotCb = null;
  const bridge = {
    mode,
    onSnapshot: (cb) => { snapshotCb = cb; },
    sendAction: (action, payload) => { sent.push({ action, payload }); return Promise.resolve(); },
    start: () => {},
  };
  const ctx = {
    GameRuntimeBridge: bridge,
    location: { search: '' },
    URLSearchParams,
    navigator: {},
    document: {
      readyState: 'complete',
      documentElement: { lang: '' },
      querySelector: (sel) => makeEl(sel),
      querySelectorAll: () => [],
    },
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
    GameI18n: {
      t: (zh, vars) => {
        if (!vars) return zh;
        return zh.replace(/\{(\w+)\}/g, (m, k) => (vars[k] == null ? m : String(vars[k])));
      },
      apply: () => {},
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(gameJs, ctx, { filename: 'game.js' });
  return {
    ctx,
    sent,
    el: (sel) => makeEl(sel),
    push: (snap, status) => snapshotCb(status || { authorized: true }, snap),
  };
}

const lastSent = (g) => JSON.parse(JSON.stringify(g.sent.at(-1)));

describe('game.js 运行时（M/S 视图）', () => {
  test('S 视图：雷达刻度、扫描持续保留、干扰、抓到、集合与 reportPosition', () => {
    const g = mountGame('remote');
    assert.equal(g.ctx.window.RadarHunt.role, 's');
    g.push(baseSnap({ zone: 'mid' }));
    assert.equal(g.el('#viewS').classList.contains('hidden'), false);
    assert.equal(g.el('#viewM').classList.contains('hidden'), true);
    assert.equal(g.el('#rScale1').textContent, '50m');
    assert.equal(g.el('#rScale2').textContent, '100m');
    assert.equal(g.el('#rScale3').textContent, '150m');
    assert.ok(!g.el('#scanInfo').textContent.includes('尚无扫描结果'));
    assert.equal(g.el('#scanInfo').classList.contains('hidden'), true);
    // 无蓝牙时抓到按钮说明不提 2 米
    assert.equal(g.el('#caughtBtnSub').textContent, '点按后等 M 确认');
    assert.ok(g.el('#caughtHint').textContent.includes('M 手机确认'));
    assert.ok(!g.el('#caughtHint').textContent.includes('2 米'));

    // reportPosition → action pos who=s
    assert.equal(g.ctx.window.reportPosition(12.3, 45.6, 7), true);
    assert.deepEqual(lastSent(g), { action: 'pos', payload: { lat: 12.3, lon: 45.6, acc: 7, who: 's' } });

    // reportHeading → 旋转中心朝向箭头
    assert.equal(g.el('#radarHeading').classList.contains('hidden'), true);
    assert.equal(g.ctx.window.reportHeading(35), true);
    assert.equal(g.el('#radarHeading').classList.contains('hidden'), false);
    assert.equal(g.el('#radarHeading').getAttribute('transform'), 'rotate(35.0 120 120)');

    // 扫描按钮
    g.el('#scanBtn').trigger('click');
    assert.deepEqual(lastSent(g), { action: 'scan', payload: { who: 's' } });

    // 扫描结果渲染（含刻度与上次扫描时间）
    g.push(baseSnap({
      zone: 'mid',
      scan: {
        used: 1, maxCount: 8, cooldownRemainingMs: 119000, delaySec: 60, cooldownSec: 120, lastFive: false,
        last: { seq: 1, live: false, atMs: 1000, scannedAgoMs: 42000, sampleTs: 0, ageMs: 60000, delaySec: 60, distM: 88, bearingDeg: 45, accuracyM: 10 },
      },
      scanPing: { seq: 1, atMs: 1000 },
    }));
    assert.ok(g.el('#scanInfo').innerHTML.includes('88'));
    assert.ok(g.el('#scanInfo').innerHTML.includes('东北'));
    assert.ok(g.el('#scanInfo').innerHTML.includes('上次扫描'));
    assert.equal(g.el('#scanBtn').disabled, true, '冷却中禁用');

    // 后续快照不含 scan.last 时仍保留上次扫描结果，不退回“尚无扫描结果”
    g.push(baseSnap({
      zone: 'mid',
      scan: { used: 1, maxCount: 8, cooldownRemainingMs: 100000, delaySec: 60, cooldownSec: 120, lastFive: false, last: null },
    }));
    assert.ok(g.el('#scanInfo').innerHTML.includes('88'));
    assert.ok(!g.el('#scanInfo').textContent.includes('尚无扫描结果'));

    // 干扰与抓到
    g.el('#jamShockBtn').disabled = false;
    g.el('#jamVibeBtn').trigger('click');
    assert.deepEqual(lastSent(g), { action: 'jam-vibe', payload: { who: 's' } });
    g.el('#caughtBtn').trigger('click');
    assert.deepEqual(lastSent(g), { action: 'caught', payload: { who: 's' } });

    // 无蓝牙待 M 确认：禁用抓到并显示等待文案
    g.push(baseSnap({
      caught: { armed: false, pendingConfirm: true, pendingRemainingMs: 24000, cooldownRemainingMs: 0, near: false, bluetooth: false },
    }));
    assert.equal(g.el('#caughtBtn').disabled, true);
    assert.equal(g.el('#caughtBtnSub').textContent, '等待 M 确认');
    assert.ok(g.el('#caughtHint').textContent.includes('等待 M 确认'));
    assert.ok(g.el('#caughtHint').textContent.includes('24'));

    // 有蓝牙时保留原 2 米文案
    g.push(baseSnap({
      caught: { armed: false, pendingConfirm: false, pendingRemainingMs: 0, cooldownRemainingMs: 0, near: false, bluetooth: true },
    }));
    assert.equal(g.el('#caughtBtnSub').textContent, '需 2 米内');
    assert.ok(g.el('#caughtHint').textContent.includes('2 米'));

    // 电击干扰在 M 未开电击时禁用
    g.push(baseSnap({ shockEnabled: false }));
    assert.equal(g.el('#jamShockBtn').disabled, true);

    // 暂停中横幅与隐藏
    g.push(baseSnap({ paused: true, pauseRemainingMs: 60000, zone: null }));
    assert.ok(g.el('#banner').textContent.includes('M 暂停中'));
    assert.equal(g.el('#scanBtnSub').textContent, '暂停中');
    assert.equal(g.el('#scanInfo').classList.contains('hidden'), true);

    // 集合
    g.push(baseSnap({ phase: 'gather', zone: null, distM: 12.4, hasMPos: true, mPos: { lat: 1, lon: 2, acc: 5 }, sPos: { lat: 3, lon: 4, acc: 5 }, gather: { remainingMs: 60000, sharing: true } }));
    assert.equal(g.el('#sGatherPanel').classList.contains('hidden'), false);
    assert.equal(g.el('#scanBtn').disabled, false);
    g.el('#sGatheredBtn').trigger('click');
    assert.deepEqual(lastSent(g), { action: 'gathered', payload: { who: 's' } });
  });

  test('M 视图：刺激状态、电击开关/强度、震动上限、暂停、停止与集合', () => {
    const g = mountGame('host');
    assert.equal(g.ctx.window.RadarHunt.role, 'm');
    assert.equal(g.el('#viewM').classList.contains('hidden'), false);
    assert.equal(g.el('#viewS').classList.contains('hidden'), true);
    g.push(baseSnap({ zone: 'far', shockEnabled: false, vibPct: 30, shockVoltage: 15, vibeMaxPct: 100 }));
    assert.equal(g.el('#mStateLabel').textContent, '远处');
    assert.equal(g.el('#mVibeText').textContent, '30%');
    assert.equal(g.el('#mShockText').textContent, '关');

    // reportPosition on host sends who=m
    g.ctx.window.reportPosition(1, 2, 3);
    assert.deepEqual(lastSent(g), { action: 'pos', payload: { lat: 1, lon: 2, acc: 3, who: 'm' } });

    // 电击开关与强度滑条
    g.el('#shockEnabledToggle').checked = true;
    g.el('#shockEnabledToggle').trigger('change');
    assert.deepEqual(lastSent(g), { action: 'set-shock-enabled', payload: { enabled: true, who: 'm' } });
    g.el('#shockLevelSlider').value = '36';
    g.el('#shockLevelSlider').trigger('input');
    assert.deepEqual(lastSent(g), { action: 'set-shock-level', payload: { value: 36, who: 'm' } });
    g.el('#vibeMaxSlider').value = '50';
    g.el('#vibeMaxSlider').trigger('input');
    assert.deepEqual(lastSent(g), { action: 'set-vibe-max', payload: { value: 50, who: 'm' } });
    g.el('#runGuardToggle').checked = false;
    g.el('#runGuardToggle').trigger('change');
    assert.deepEqual(lastSent(g), { action: 'set-run-guard', payload: { enabled: false, who: 'm' } });

    // 暂停 / 继续
    g.el('#pauseBtn').trigger('click');
    assert.deepEqual(lastSent(g), { action: 'request-pause', payload: { who: 'm' } });
    g.push(baseSnap({ paused: true, pauseRemainingMs: 170000 }));
    assert.equal(g.el('#pauseBtn').textContent, '继续');
    g.el('#pauseBtn').trigger('click');
    assert.deepEqual(lastSent(g), { action: 'request-resume', payload: { who: 'm' } });

    // 停止
    g.el('#stopBtn').trigger('click');
    assert.deepEqual(lastSent(g), { action: 'stop', payload: { who: 'm' } });

    // 待确认抓到卡片：显示倒计时，两个按钮发送 confirm-caught
    assert.equal(g.el('#mConfirmCard').classList.contains('hidden'), true);
    g.push(baseSnap({
      caught: { armed: false, pendingConfirm: true, pendingRemainingMs: 24000, cooldownRemainingMs: 0, near: false, bluetooth: false },
    }));
    assert.equal(g.el('#mConfirmCard').classList.contains('hidden'), false);
    assert.ok(g.el('#mConfirmSub').textContent.includes('24'));
    g.el('#confirmCaughtBtn').trigger('click');
    assert.deepEqual(lastSent(g), { action: 'confirm-caught', payload: { accept: true, who: 'm' } });
    g.el('#denyCaughtBtn').trigger('click');
    assert.deepEqual(lastSent(g), { action: 'confirm-caught', payload: { accept: false, who: 'm' } });
    g.push(baseSnap({}));
    assert.equal(g.el('#mConfirmCard').classList.contains('hidden'), true);

    // GPS 失效 / 围栏 / 锁定状态展示
    g.push(baseSnap({ gpsStale: true, gpsStaleWho: 's', zone: 'stale', fence: { status: 'out', warn: false, outOfBounds: true, loseRemainingMs: 90000 }, lockWarning: 'low-battery', locked: false }));
    assert.ok(g.el('#mGpsText').textContent.includes('S 定位'));
    assert.ok(g.el('#mFenceText').textContent.includes('已出界'));
    assert.ok(g.el('#mLockText').textContent.includes('电量低未锁'));
    assert.equal(g.el('#mStateLabel').textContent, 'GPS 失效');

    // 集合
    g.push(baseSnap({ phase: 'gather', zone: null, distM: 8, mPos: { lat: 1, lon: 2, acc: 5 }, sPos: { lat: 3, lon: 4, acc: 5 }, gather: { remainingMs: null, sharing: true } }));
    assert.equal(g.el('#mGatherWrap').classList.contains('hidden'), false);
    g.el('#mGatheredBtn').trigger('click');
    assert.deepEqual(lastSent(g), { action: 'gathered', payload: { who: 'm' } });

    // 错误提示
    g.push(baseSnap({ lastError: { seq: 1, action: 'scan', code: 'INVALID_WHO', message: '该操作仅 S 可执行', atMs: 1000 } }));
    assert.ok(g.el('#lastErrorText').textContent.includes('该操作仅 S 可执行'));
  });

  test('安全 UI：GPS 失效横幅、3 分钟结束文案、手动上锁按钮与 S 集合扫描 hasMPos', () => {
    const g = mountGame('host');
    g.push(baseSnap({ gpsStale: true, gpsStaleWho: 'both', gpsStaleRemainingMs: 120000, zone: 'stale', locked: false, lockWarning: 'manual-relock', lockNeedsRelock: true }));
    assert.ok(g.el('#banner').textContent.includes('GPS 失效'));
    assert.ok(g.el('#banner').textContent.includes('02:00'));
    assert.equal(g.el('#lockBtn').classList.contains('hidden'), false);
    assert.ok(g.el('#mLockHint').textContent.includes('重新上锁'));
    assert.ok(g.el('#mLockText').textContent.includes('待重新上锁'));
    g.el('#lockBtn').trigger('click');
    assert.deepEqual(lastSent(g), { action: 'lock', payload: { who: 'm' } });
    g.push(baseSnap({ ended: true, running: false, phase: 'ended', endReason: 'gps-stale', winner: null, gpsStale: true, gpsStaleTimeout: true }));
    assert.ok(g.el('#banner').textContent.includes('无胜负'));
    assert.ok(g.el('#mStateSub').textContent.includes('无胜负'));

    const gs = mountGame('remote');
    gs.push(baseSnap({ gpsStale: true, gpsStaleWho: 's', gpsStaleRemainingMs: 60000, zone: 'stale', hasMPos: true }));
    assert.ok(gs.el('#banner').textContent.includes('GPS 失效'));
    gs.push(baseSnap({ ended: true, running: false, phase: 'ended', endReason: 'gps-stale', winner: null, gpsStaleTimeout: true }));
    assert.ok(gs.el('#banner').textContent.includes('无胜负'));
    const gs2 = mountGame('remote');
    gs2.push(baseSnap({ phase: 'gather', zone: null, hasMPos: true, mPos: null, sPos: null, distM: 10, gather: { remainingMs: null, sharing: true } }));
    assert.equal(gs2.el('#scanBtn').disabled, false, 'S 集合扫描用 hasMPos 判断');
  });
});

describe('game.js 设备重连提示 UI', () => {
  test('M 显示设备重连中与离线设备/提示阈值；S 显示 M 设备重连中', () => {
    const g = mountGame('host');
    g.push(baseSnap({
      devices: {
        toy: { online: false, offlineSec: 12 },
        shock: { online: true, offlineSec: 0 },
        restraint: { online: false, offlineSec: 12 },
      },
      anyDeviceOffline: true,
      deviceReconnectHint: true,
    }));
    assert.ok(g.el('#banner').textContent.includes('设备重连中'));
    assert.ok(g.el('#banner').textContent.includes('跳蛋'));
    assert.ok(g.el('#banner').textContent.includes('自动锁'));
    assert.ok(g.el('#mDevicesText').textContent.includes('重连中'));
    assert.ok(g.el('#mDevicesText').textContent.includes('跳蛋'));
    assert.ok(g.el('#mDevicesText').textContent.includes('已断开较久'));

    g.push(baseSnap());
    assert.equal(g.el('#mDevicesText').textContent, '全部在线');
    assert.equal(g.el('#banner').classList.contains('hidden'), true);

    const gs = mountGame('remote');
    gs.push(baseSnap({
      devices: {
        toy: { online: false, offlineSec: 3 },
        shock: { online: true, offlineSec: 0 },
        restraint: { online: true, offlineSec: 0 },
      },
      anyDeviceOffline: true,
      deviceReconnectHint: false,
    }));
    assert.ok(gs.el('#banner').textContent.includes('M 设备重连中'));
  });
});
