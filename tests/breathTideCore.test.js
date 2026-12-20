const { BreathTideCore, PARAMS, VERSION } = require('../games/breath-tide/game-core');

function raw(value, key = 'breath_state') {
  return {
    type: 'device-event', role: 'sensor', deviceId: 'hx-1', name: 'update',
    payload: { method: 'update', key, value },
  };
}

function prop(value, name = 'breath_state') {
  return { type: 'device-property', role: 'sensor', deviceId: 'hx-1', name, value };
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
  expect(VERSION).toBe('1.2.1');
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

test('a stale stream or a sensor disconnect ends immediately and stops any active reminder', () => {
  const stale = armedCore();
  const lost = step(stale, 1500);
  expect(lost.snapshot).toMatchObject({ phase: 'lost', ended: true, endReason: 'lost', isShocking: false });
  expect(lost.effects).toEqual([{ type: 'device.shock-stop', role: 'shock' }]);

  const { core, at } = reachShock();
  const disconnected = step(core, at + 100, [
    { type: 'device-event', role: 'sensor', deviceId: 'hx-1', name: 'disconnected', payload: {} },
  ]);
  expect(disconnected.snapshot).toMatchObject({ phase: 'lost', ended: true, isShocking: false });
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
