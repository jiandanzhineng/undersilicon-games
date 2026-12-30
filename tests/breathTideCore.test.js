const { BreathTideCore, PARAMS, VERSION } = require('../games/breath-tide/game-core');

function raw(value, key = 'breath_state') {
  return {
    type: 'device-event', role: 'sensor', deviceId: 'hx-1', name: 'update',
    payload: { method: 'update', key, value },
  };
}

function prop(value, name = 'breath_state', extra = {}) {
  return { type: 'device-property', role: 'sensor', deviceId: 'hx-1', name, value, ...extra };
}

function step(core, nowMs, events = []) {
  return core.step({ nowMs, events });
}

function armedCore(params) {
  const core = new BreathTideCore({ params: { shockEnabled: true, ...(params || {}) } });
  expect(core.start(0).ok).toBe(true);
  step(core, 0, [raw(1)]);
  expect(core.action('start', {}, 0).ok).toBe(true);
  return core;
}

function reachShock(params) {
  const core = armedCore(params);
  for (let t = 200; t <= 7200; t += 200) step(core, t, [raw(1)]);
  for (let t = 7400; t <= 12000; t += 200) step(core, t, [raw(0)]);
  expect(core.snapshot()).toMatchObject({ phase: 'hold', ready: true });
  const result = step(core, 12080, [raw(1)]);
  return { core, result, at: 12080 };
}

test('shock is off by default; enabled default is 12V/800ms and one new breath during hold emits once', () => {
  expect(VERSION).toBe('1.2.4');
  expect(PARAMS).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: 'breathSeconds', default: 12, min: 3, max: 120 }),
    expect.objectContaining({ key: 'pauseSeconds', default: 2, min: 1, max: 60 }),
    expect.objectContaining({ key: 'totalSeconds', default: 60, min: 10, max: 3600 }),
    expect.objectContaining({ key: 'shockEnabled', type: 'boolean', default: false }),
    expect.objectContaining({ key: 'shockVoltage', default: 12, max: 85 }),
    expect.objectContaining({ key: 'shockDurationMs', default: 800, max: 2000 }),
  ]));
  const off = new BreathTideCore();
  const started = off.start(0);
  expect(started.ok).toBe(true);
  expect(started.effects).toEqual([{ type: 'device.set-report-delay', role: 'sensor', ms: 200 }]);
  step(off, 0, [raw(1)]);
  expect(off.action('start', {}, 0).ok).toBe(true);
  for (let t = 200; t <= 7200; t += 200) step(off, t, [raw(1)]);
  for (let t = 7400; t <= 12000; t += 200) step(off, t, [raw(0)]);
  const quietOutput = step(off, 12080, [raw(1)]);
  expect(quietOutput.effects.filter(e => e.type.startsWith('device.shock'))).toEqual([]);
  expect(quietOutput.snapshot).toMatchObject({ phase: 'recover', cues: 1, shockCount: 0, isShocking: false });
  const { core, result, at } = reachShock();
  expect(result.effects).toEqual([{ type: 'device.shock', role: 'shock', voltage: 12, durationMs: 800 }]);
  expect(result.snapshot).toMatchObject({ phase: 'recover', cues: 1, shockCount: 1, isShocking: true, shockRemainingMs: 800 });
  const duplicate = step(core, at + 20, [raw(2), prop(2)]);
  expect(duplicate.effects).toEqual([]);
  expect(duplicate.snapshot).toMatchObject({ cues: 1, shockCount: 1 });
  const stopped = step(core, at + 800);
  expect(stopped.effects).toEqual([{ type: 'device.shock-stop', role: 'shock' }]);
  expect(stopped.snapshot).toMatchObject({ isShocking: false, shockRemainingMs: 0 });
});

test('raw updates keep the same state alive; full update payloads and property events also work', () => {
  const core = armedCore();
  for (let t = 200; t <= 12000; t += 200) {
    const value = t <= 7200 ? 1 : 0;
    const result = step(core, t, [{
      type: 'device-event', role: 'sensor', deviceId: 'hx-1', name: 'update',
      payload: { method: 'update', breath_state: value },
    }]);
    expect(result.snapshot.ended).toBe(false);
  }
  expect(core.snapshot()).toMatchObject({ phase: 'hold', ready: true });
  const cue = step(core, 12080, [prop(2), raw(2)]);
  expect(cue.effects.filter(e => e.type === 'device.shock')).toHaveLength(1);
  expect(cue.snapshot.cues).toBe(1);
});

test('a configured total duration ends the session after three full cycles', () => {
  const core = armedCore({ totalSeconds: 45 });
  const effects = [];
  for (let t = 100; t <= 45000 && !core.snapshot().ended; t += 100) {
    const snap = core.snapshot();
    const value = snap.phase === 'free' && snap.remainingMs <= 800 ? 0 : 1;
    effects.push(...step(core, t, [raw(value)]).effects);
  }
  const starts = effects.filter(e => e.type === 'device.shock');
  const stops = effects.filter(e => e.type === 'device.shock-stop');
  expect(starts).toHaveLength(3);
  expect(starts.every(e => e.role === 'shock' && e.voltage === 12 && e.durationMs === 800)).toBe(true);
  expect(stops.length).toBeGreaterThanOrEqual(3);
  expect(core.snapshot()).toMatchObject({ phase: 'done', ended: true, endReason: 'done', round: 3, cues: 3, shockCount: 3, isShocking: false });
  expect(core.snapshot().logs[0].message).toBe('练习完成');
});

test('a single session emits at most three shocks while later cues continue as sound and visual', () => {
  const core = armedCore({ totalSeconds: 70 });
  const effects = [];
  for (let t = 100; t <= 70000 && !core.snapshot().ended; t += 100) {
    const snap = core.snapshot();
    const value = snap.phase === 'free' && snap.remainingMs <= 800 ? 0 : 1;
    effects.push(...step(core, t, [raw(value)]).effects);
  }
  expect(effects.filter(e => e.type === 'device.shock')).toHaveLength(3);
  expect(core.snapshot()).toMatchObject({
    phase: 'done', ended: true, round: 5, cues: 4, shockCount: 3, maxShockCount: 3,
    shockLimitReached: true, isShocking: false,
  });
});

test('quiet pauses, invalid readings, and time outside hold never trigger a reminder', () => {
  const core = armedCore();
  for (const bad of [null, '', undefined, true, false, 3, -1, 'x']) step(core, 200, [raw(bad)]);
  for (let t = 400; t <= 11800; t += 200) step(core, t, [raw(1)]);
  step(core, 12000);
  const effects = [];
  for (let t = 12200; t <= 17000; t += 200) effects.push(...step(core, t, [raw(0)]).effects);
  expect(effects.filter(e => e.type === 'device.shock')).toEqual([]);
  expect(core.snapshot()).toMatchObject({ phase: 'free', round: 2, cues: 0, shockCount: 0 });
});

test('breath duration, pause duration and total duration are configurable', () => {
  const core = armedCore({ breathSeconds: 5, pauseSeconds: 3, totalSeconds: 12 });
  expect(core.snapshot()).toMatchObject({
    phase: 'free', durationMs: 5000, remainingMs: 5000, totalRemainingMs: 12000,
    params: { breathSeconds: 5, pauseSeconds: 3, totalSeconds: 12 },
  });
  for (let t = 200; t <= 4800; t += 200) step(core, t, [raw(1)]);
  expect(step(core, 5000).snapshot).toMatchObject({ phase: 'hold', durationMs: 3000, remainingMs: 3000 });
  for (let t = 5200; t <= 7800; t += 200) step(core, t, [raw(0)]);
  expect(core.snapshot()).toMatchObject({ phase: 'hold', round: 1, cues: 0 });
  expect(step(core, 8000, [raw(0)]).snapshot).toMatchObject({ phase: 'rest', round: 1, cues: 0 });
  for (let t = 8200; t <= 10800; t += 200) step(core, t, [raw(0)]);
  expect(step(core, 11000, [raw(0)]).snapshot).toMatchObject({ phase: 'free', round: 2, durationMs: 5000 });
  for (let t = 11200; t <= 11800; t += 200) step(core, t, [raw(0)]);
  const done = step(core, 12000, [raw(0)]);
  expect(done.snapshot).toMatchObject({ phase: 'done', ended: true, endReason: 'done', round: 2 });
  expect(done.effects).toEqual([{ type: 'device.shock-stop', role: 'shock' }]);
});

test('a new breath during a custom-length pause triggers a reminder before that pause ends', () => {
  const core = armedCore({ breathSeconds: 5, pauseSeconds: 3, totalSeconds: 30 });
  for (let t = 200; t <= 4800; t += 200) step(core, t, [raw(1)]);
  expect(step(core, 5000).snapshot).toMatchObject({ phase: 'hold', durationMs: 3000 });
  for (let t = 5200; t <= 7400; t += 200) step(core, t, [raw(0)]);
  const cue = step(core, 7500, [raw(1)]);
  expect(cue.effects.filter(e => e.type === 'device.shock')).toEqual([
    { type: 'device.shock', role: 'shock', voltage: 12, durationMs: 800 },
  ]);
  expect(cue.snapshot).toMatchObject({ phase: 'recover', round: 1, cues: 1, shockCount: 1 });
});

test('changing total duration while running reschedules the end; paused time is excluded', () => {
  const core = armedCore({ breathSeconds: 5, pauseSeconds: 2, totalSeconds: 20 });
  step(core, 1000, [raw(1)]);
  expect(core.setParams({ totalSeconds: 10 }).snapshot).toMatchObject({ ended: false, totalRemainingMs: 9000 });
  for (let t = 2000; t <= 9000; t += 1000) step(core, t, [raw(1)]);
  expect(core.snapshot().ended).toBe(false);
  expect(step(core, 10000, [raw(1)]).snapshot).toMatchObject({ phase: 'done', ended: true, endReason: 'done' });

  const paused = armedCore({ totalSeconds: 12 });
  step(paused, 1000, [raw(1)]);
  step(paused, 2000, [raw(1)]);
  expect(paused.pause(2000).snapshot.totalRemainingMs).toBe(10000);
  expect(paused.resume(7000).snapshot.totalRemainingMs).toBe(10000);
  for (let t = 7200; t <= 16800; t += 200) step(paused, t, [raw(1)]);
  expect(paused.snapshot()).toMatchObject({ ended: false, phase: 'free' });
  expect(step(paused, 17000, [raw(1)]).snapshot).toMatchObject({ phase: 'done', ended: true });
});

test('pausing at time zero preserves the full total duration', () => {
  const core = armedCore({ totalSeconds: 10 });
  expect(core.pause(0).snapshot.totalRemainingMs).toBe(10000);
  expect(core.resume(7000).snapshot.totalRemainingMs).toBe(10000);
  for (let t = 7200; t <= 16800; t += 200) step(core, t, [raw(1)]);
  expect(core.snapshot().ended).toBe(false);
  expect(step(core, 17000, [raw(1)]).snapshot).toMatchObject({ phase: 'done', ended: true, endReason: 'done' });
});

test('an active value carried into hold or repeated keepalive does not trigger; quiet then a new breath does', () => {
  const core = armedCore();
  for (let t = 200; t <= 12000; t += 200) step(core, t, [raw(1)]);
  expect(core.snapshot()).toMatchObject({ phase: 'hold', cues: 0, shockCount: 0, isShocking: false });
  for (const t of [12100, 12200]) {
    const repeated = step(core, t, [raw(t === 12100 ? 1 : 2)]);
    expect(repeated.effects.filter(e => e.type === 'device.shock')).toEqual([]);
    expect(repeated.snapshot.cues).toBe(0);
  }
  expect(step(core, 12300, [raw(0)]).snapshot.cues).toBe(0);
  const fresh = step(core, 12400, [raw(1)]);
  expect(fresh.effects.filter(e => e.type === 'device.shock')).toHaveLength(1);
  expect(fresh.snapshot.cues).toBe(1);
});

test('sensor disconnect ends immediately and stops any active reminder; silence or long breath stays alive', () => {
  const longQuiet = armedCore({ breathSeconds: 8, pauseSeconds: 2, totalSeconds: 30 });
  step(longQuiet, 200, [prop(0)]);
  const quietAt7s = step(longQuiet, 7000);
  expect(quietAt7s.snapshot).toMatchObject({
    phase: 'free', ended: false, hasSignal: true, fresh: true, state: 0, breathing: false,
  });
  expect(quietAt7s.effects).toEqual([]);

  const longBreath = armedCore({ breathSeconds: 8, pauseSeconds: 2, totalSeconds: 30 });
  step(longBreath, 200, [prop(1)]);
  const breathAt7s = step(longBreath, 7000);
  expect(breathAt7s.snapshot).toMatchObject({
    phase: 'free', ended: false, hasSignal: true, fresh: true, ready: true, state: 1, breathing: true,
  });
  expect(step(longBreath, 7200, [prop(2)]).snapshot).toMatchObject({
    hasSignal: true, fresh: true, ready: true, state: 2, breathing: true,
  });
  expect(step(longBreath, 8000).snapshot).toMatchObject({ phase: 'hold', ended: false, state: 2, breathing: true });

  const { core, at } = reachShock();
  const disconnected = step(core, at + 100, [
    { type: 'device-event', role: 'sensor', deviceId: 'hx-1', name: 'disconnected', payload: {} },
  ]);
  expect(disconnected.snapshot).toMatchObject({
    phase: 'lost', ended: true, endReason: 'lost', isShocking: false,
    hasSignal: false, fresh: false, ready: false, state: null, breathing: false,
  });
  expect(disconnected.effects).toEqual([{ type: 'device.shock-stop', role: 'shock' }]);
});

test('a shock device disconnect during output ends the session and keeps an unconfirmed-stop flag', () => {
  const { core, at } = reachShock();
  const lost = step(core, at + 100, [
    { type: 'device-event', role: 'shock', deviceId: 'sh-1', name: 'disconnected', payload: {} },
  ]);
  expect(lost.snapshot).toMatchObject({
    phase: 'shock_lost', ended: true, endReason: 'shock_lost', isShocking: false,
    outputUnconfirmed: true, shockUnavailable: true,
  });
  expect(lost.effects).toEqual([{ type: 'device.shock-stop', role: 'shock' }]);
  expect(core.action('start', {}, at + 200)).toMatchObject({ ok: false, code: 'SESSION_ENDED' });
});

test('a shock disconnect reported at the total deadline keeps the unconfirmed-stop warning', () => {
  const { core, at } = reachShock({ shockDurationMs: 2000, totalSeconds: 13 });
  const result = step(core, 13000, [
    { type: 'device-event', role: 'shock', deviceId: 'sh-1', name: 'disconnected', payload: {} },
  ]);
  expect(result.snapshot).toMatchObject({
    ended: true, phase: 'shock_lost', endReason: 'shock_lost', outputUnconfirmed: true, isShocking: false,
  });
  expect(result.effects).toEqual([{ type: 'device.shock-stop', role: 'shock' }]);
});

test('stop, pause and parameter changes immediately emit a shock-stop while active', () => {
  for (const change of ['stop', 'pause', 'params']) {
    const { core, at } = reachShock();
    const result = change === 'stop' ? core.action('stop', {}, at + 100)
      : change === 'pause' ? core.pause(at + 100) : core.setParams({ shockVoltage: 8 });
    expect(result.effects).toEqual([{ type: 'device.shock-stop', role: 'shock' }]);
    expect(result.snapshot.isShocking).toBe(false);
    if (change === 'pause') {
      expect(result.snapshot).toMatchObject({ paused: true, phase: 'recover', cues: 1 });
      const resumed = core.resume(at + 500);
      expect(resumed.ok).toBe(true);
      expect(resumed.effects).toEqual([]);
      expect(resumed.snapshot.ready).toBe(false);
      expect(step(core, at + 600).snapshot).toMatchObject({ ended: false, phase: 'recover' });
    }
  }
});

test('voltage and duration are clamped to the configured caps', () => {
  const { result, core } = reachShock({ shockVoltage: 99, shockDurationMs: 9999 });
  expect(result.effects).toEqual([{ type: 'device.shock', role: 'shock', voltage: 85, durationMs: 2000 }]);
  expect(core.snapshot().params).toEqual({
    breathSeconds: 12, pauseSeconds: 2, totalSeconds: 60,
    shockEnabled: true, shockVoltage: 85, shockDurationMs: 2000,
  });
  const max = reachShock({ shockVoltage: 85 });
  expect(max.result.effects).toEqual([{ type: 'device.shock', role: 'shock', voltage: 85, durationMs: 800 }]);
  const low = new BreathTideCore({ params: { shockVoltage: 0, shockDurationMs: 1 } });
  expect(low.snapshot().params).toEqual({
    breathSeconds: 12, pauseSeconds: 2, totalSeconds: 60,
    shockEnabled: false, shockVoltage: 1, shockDurationMs: 100,
  });
});

function reachQuietHold(params) {
  const core = armedCore({ shockEnabled: true, ...params });
  for (let t = 200; t <= 7200; t += 200) step(core, t, [raw(1)]);
  for (let t = 7400; t <= 12000; t += 200) step(core, t, [raw(0)]);
  expect(core.snapshot()).toMatchObject({ phase: 'hold', ready: true });
  return core;
}

test('resume clears the quiet baseline: first breath after resume does not shock', () => {
  const core = reachQuietHold({ pauseSeconds: 10 });
  core.pause(12050);
  core.resume(14000);
  const first = step(core, 14050, [raw(1)]);
  expect(first.effects.filter((e) => e.type === 'device.shock')).toEqual([]);
  step(core, 14250, [raw(0)]);
  const again = step(core, 14450, [raw(1)]);
  expect(again.effects).toContainEqual(expect.objectContaining({ type: 'device.shock', role: 'shock' }));
});

test('shock disconnect in the same batch is handled before breath, in either order', () => {
  const lost = { type: 'device-event', role: 'shock', name: 'disconnected' };
  for (const events of [[raw(1), lost], [lost, raw(1)]]) {
    const core = reachQuietHold();
    const result = step(core, 12080, events);
    expect(result.effects.filter((e) => e.type === 'device.shock')).toEqual([]);
    expect(core.snapshot()).toMatchObject({ shockUnavailable: true, shockCount: 0 });
  }
});

test('seed property readings show online status but never arm ready until a live breath arrives', () => {
  for (const seeded of [0, 1]) {
    const core = new BreathTideCore();
    expect(core.start(0).ok).toBe(true);
    step(core, 100, [prop(seeded, 'breath_state', { seed: true })]);
    expect(core.snapshot()).toMatchObject({
      phase: 'idle', hasSignal: true, fresh: true, ready: false, state: seeded,
    });
    expect(core.action('start', {}, 200)).toMatchObject({ ok: false, code: 'SIGNAL_NOT_READY' });
  }

  // 兼容旧宿主：不带 seed 字段的 device-property 呼吸值可直接就绪
  const legacy = new BreathTideCore();
  expect(legacy.start(0).ok).toBe(true);
  step(legacy, 100, [prop(1)]);
  expect(legacy.snapshot()).toMatchObject({ hasSignal: true, fresh: true, ready: true, state: 1 });
  expect(legacy.action('start', {}, 6500).ok).toBe(true);
  expect(legacy.snapshot()).toMatchObject({ phase: 'free', round: 1 });
});

test('a free round without any new valid breath skips hold into rest without shocking', () => {
  const core = armedCore({ breathSeconds: 5, pauseSeconds: 2, totalSeconds: 30 });
  // 开局后仅收到静息或 seed:true，无非 seed 有效呼吸
  step(core, 500, [prop(0)]);
  step(core, 2000, [prop(1, 'breath_state', { seed: true })]);
  const atBoundary = step(core, 5000);
  expect(atBoundary.snapshot).toMatchObject({ phase: 'rest', ended: false, cues: 0, shockCount: 0 });
  expect(atBoundary.effects).toEqual([]);
  expect(atBoundary.logs.some((entry) => entry.message.includes('本轮未检测到有效呼吸'))).toBe(true);

  // 下一轮出现真实呼吸后，可正常进入 hold 并按停顿规则工作
  step(core, 8000);
  expect(core.snapshot()).toMatchObject({ phase: 'free', round: 2 });
  step(core, 9000, [prop(2)]);
  step(core, 12000, [prop(0)]);
  expect(step(core, 13000).snapshot).toMatchObject({ phase: 'hold', round: 2, ended: false });
  const cue = step(core, 13500, [prop(1)]);
  expect(cue.effects).toEqual([{ type: 'device.shock', role: 'shock', voltage: 12, durationMs: 800 }]);
});

test('pause and resume keep sensor online while resetting ready and round breath state', () => {
  const core = armedCore({ breathSeconds: 6, pauseSeconds: 2, totalSeconds: 30 });
  step(core, 1000, [prop(1)]);
  expect(core.pause(2000).ok).toBe(true);
  const resumed = core.resume(4000);
  expect(resumed.ok).toBe(true);
  expect(resumed.snapshot).toMatchObject({ paused: false, ready: false, hasSignal: false, fresh: false });
  // 恢复后无新呼吸读数直到本轮结束：不会误报断连，但因本轮无恢复后有效呼吸跳过 hold
  const atFreeEnd = step(core, 8000);
  expect(atFreeEnd.snapshot).toMatchObject({ phase: 'rest', ended: false, shockCount: 0 });
  // 恢复后若先收到静息，立即恢复顶部在线显示但仍不 ready
  const core2 = armedCore({ breathSeconds: 6, pauseSeconds: 2, totalSeconds: 30 });
  core2.pause(1000);
  core2.resume(3000);
  expect(step(core2, 3500, [prop(0)]).snapshot).toMatchObject({ hasSignal: true, fresh: true, ready: false, state: 0 });
});
