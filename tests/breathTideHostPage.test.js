const vm = require('node:vm');
const fs = require('node:fs');
const TideSession = require('../games/breath-tide/session');
const script = fs.readFileSync(require.resolve('../games/breath-tide/game.js'), 'utf8');
const interpolate = (text, vars) => (vars && typeof vars === 'object'
  ? String(text).replace(/\{(\w+)\}/g, (match, key) => vars[key] ?? match)
  : text);

function hostPage(sound = true) {
  const els = {}, listeners = {}, windowListeners = {}, snapshots = [], actions = [], tone = jest.fn();
  const bridge = {
    mode: 'host',
    sendAction: (name, payload) => { actions.push({ name, payload }); return Promise.resolve(); },
    onSnapshot: cb => { snapshots.push(cb); },
    start: jest.fn(),
  };
  class AudioContext {
    state = 'running';
    currentTime = 0;
    resume() { return Promise.resolve(); }
    createOscillator() { return { frequency: {}, connect: node => node, start: tone, stop() {} }; }
    createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
  }
  const document = {
    hidden: false,
    body: { dataset: {} },
    getElementById: id => els[id] ??= { style: { setProperty() {} }, checked: sound, dataset: {} },
    addEventListener: (key, cb) => { listeners[key] = cb; },
  };
  const window = { GameRuntimeBridge: bridge, addEventListener: (key, cb) => { windowListeners[key] = cb; } };
  vm.runInNewContext(script, {
    TideSession, document, window, AudioContext,
    GameI18n: { t: interpolate, apply() {}, register() {} },
    DeviceAPI: { ready: Promise.resolve(), deviceMap: {}, device: () => ({ isMapped: () => false }) },
    performance: { now: () => 0 }, setInterval: () => 1,
  });
  return {
    els, document, actions, tone, bridge, windowListeners, listeners,
    push: (snapshot, deviceMap = { sensor: ['hx'], shock: ['sh'] }) => snapshots.forEach(cb => cb(
      deviceMap === null ? { active: false, ended: true } : { deviceMap }, snapshot,
    )),
  };
}

const base = {
  phase: 'idle', running: false, ended: false, ready: true, hasSignal: true, fresh: true, state: 1,
  round: 0, cues: 0, skipped: false, remainingMs: 0, durationMs: 0, isShocking: false, shockCount: 0,
  params: { breathSeconds: 12, pauseSeconds: 2, totalSeconds: 60, shockEnabled: true, shockVoltage: 12, shockDurationMs: 800 },
};

test('host mode renders ready state, sends start, and reports mapped shock device', () => {
  const page = hostPage();
  expect(page.bridge.start).toHaveBeenCalledTimes(1);
  page.push({ ...base });
  expect(page.els.phase.textContent).toBe('准备就绪');
  expect(page.els.start.hidden).toBe(false);
  expect(page.els.start.disabled).toBe(false);
  expect(page.els['shock-status']).toMatchObject({ textContent: '电刺激提醒已就绪' });
  expect(page.els['shock-status'].dataset.state).toBe('ready');
  page.els.start.onclick();
  expect(page.actions).toContainEqual({ name: 'start', payload: {} });
});

test('shock cue updates UI and plays sound once; skip and stop send host actions', () => {
  const page = hostPage();
  page.els.sound.onchange();
  page.push({ ...base, phase: 'free', running: true, round: 1, remainingMs: 10000, durationMs: 12000 });
  expect(page.els.stop.hidden).toBe(false);
  page.els.skip.onclick();
  page.els.stop.onclick();
  expect(page.actions).toEqual([{ name: 'skip', payload: {} }, { name: 'stop', payload: { reason: 'user_stop' } }]);
  page.push({
    ...base, phase: 'recover', running: true, round: 1, cues: 1, remainingMs: 3000, durationMs: 3000,
    isShocking: true, shockCount: 1, lastShockVoltage: 12, lastShockDurationMs: 800,
  });
  expect(page.els.phase.textContent).toBe('检测到呼吸');
  expect(page.els.detail.textContent).toContain('微电流提醒中 · 12V / 800ms');
  expect(page.els['shock-status'].dataset.state).toBe('active');
  expect(page.tone).toHaveBeenCalledTimes(1);
  page.push({ ...base, phase: 'recover', running: true, round: 1, cues: 1, remainingMs: 2200, durationMs: 3000, shockCount: 1 });
  expect(page.tone).toHaveBeenCalledTimes(1);
  expect(page.els['shock-status'].dataset.state).toBe('ready');
});

test('unmapped shock is shown as sound/visual only; backgrounding stops a running host session', () => {
  const page = hostPage();
  page.push({ ...base }, { sensor: ['hx'] });
  expect(page.els['shock-status'].dataset.state).toBe('off');
  expect(page.els['shock-status'].textContent).toContain('仅声画');
  page.push({ ...base, phase: 'free', running: true, round: 1, remainingMs: 9000, durationMs: 12000 }, { sensor: ['hx'] });
  page.document.hidden = true;
  page.listeners.visibilitychange();
  expect(page.actions).toContainEqual({ name: 'stop', payload: { reason: 'hidden' } });
});

test('an ended host snapshot without deviceMap keeps the last mapped shock status', () => {
  const page = hostPage();
  page.push({ ...base });
  expect(page.els['shock-status'].dataset.state).toBe('ready');
  page.push({ ...base, phase: 'done', ended: true, round: 3, cues: 1, ready: true }, null);
  expect(page.els.phase.textContent).toBe('练习结束');
  expect(page.els['shock-status'].dataset.state).toBe('ready');
  expect(page.els['shock-status'].textContent).toBe('电刺激提醒已就绪');
});

test('a mapped but disabled shock role is never shown as active', () => {
  const page = hostPage();
  const disabled = { ...base, params: { ...base.params, shockEnabled: false } };
  page.push(disabled);
  expect(page.els['shock-status'].dataset.state).toBe('off');
  expect(page.els['shock-status'].textContent).toContain('未启用');
  page.push({ ...disabled, phase: 'recover', running: true, round: 1, cues: 1, isShocking: true, shockCount: 1, lastShockVoltage: 12, lastShockDurationMs: 800 });
  expect(page.els['shock-status'].dataset.state).toBe('off');
  expect(page.els.detail.textContent).not.toContain('微电流提醒中');
  expect(page.document.body.dataset.shocking).toBe('false');
});

test('UI reflects configured timing values, total duration and current round', () => {
  const page = hostPage();
  const params = { breathSeconds: 5, pauseSeconds: 3, totalSeconds: 30, shockEnabled: true, shockVoltage: 85, shockDurationMs: 800 };
  page.push({ ...base, params });
  expect(page.els.round.textContent).toBe('按总时长循环');
  expect(page.els.detail.textContent).toBe('自然呼吸 5 秒 · 停顿 3 秒 · 总时长 30 秒');
  page.push({ ...base, params, phase: 'free', running: true, round: 2, remainingMs: 4000, durationMs: 5000 });
  expect(page.els.round.textContent).toBe('第 2 轮');
  expect(page.els.detail.textContent).toBe('接下来可停顿 3 秒');
  page.push({
    ...base, params, phase: 'recover', running: true, round: 2, cues: 1, isShocking: true,
    shockCount: 1, lastShockVoltage: 85, lastShockDurationMs: 800, remainingMs: 2500, durationMs: 3000,
  });
  expect(page.els.detail.textContent).toContain('85V / 800ms');
});

test('phase countdown never exceeds the remaining total session time', () => {
  const page = hostPage();
  const params = { ...base.params, breathSeconds: 12, totalSeconds: 10 };
  page.push({ ...base, params, phase: 'free', running: true, round: 1, remainingMs: 12000, durationMs: 12000, totalRemainingMs: 10000 });
  expect(page.els.clock.textContent).toBe('10');
  page.push({ ...base, params, phase: 'free', running: true, round: 1, remainingMs: 5000, durationMs: 12000, totalRemainingMs: 1000 });
  expect(page.els.clock.textContent).toBe('1');
});

test('shows sound-and-visual-only status after the per-session shock limit is reached', () => {
  const page = hostPage();
  page.push({ ...base, shockCount: 3, maxShockCount: 3, shockLimitReached: true });
  expect(page.els['shock-status'].dataset.state).toBe('off');
  expect(page.els['shock-status'].textContent).toContain('已达上限');
});

test('backgrounding or leaving before the first running snapshot still requests stop', () => {
  const hidden = hostPage();
  hidden.document.hidden = true;
  hidden.listeners.visibilitychange();
  expect(hidden.actions).toContainEqual({ name: 'stop', payload: { reason: 'hidden' } });
  const leaving = hostPage();
  leaving.push(null);
  leaving.windowListeners.pagehide();
  expect(leaving.actions).toContainEqual({ name: 'stop', payload: { reason: 'pagehide' } });
});

test('a lost host snapshot shows reconnect and disables starting until state returns', () => {
  const page = hostPage();
  page.push(null);
  expect(page.els.phase.textContent).toContain('连接中断');
  expect(page.els.start.disabled).toBe(true);
  expect(page.els.skip.hidden).toBe(true);
  expect(page.els.stop.hidden).toBe(true);
  page.push({ ...base, ready: false, hasSignal: false, fresh: false, state: null });
  expect(page.els.phase.textContent).toBe('保持自然呼吸');
  expect(page.els.start.disabled).toBe(true);
  expect(page.els.detail.textContent).toContain('请连接一台 HX01');
});

test('backgrounding or leaving after session ended does not send duplicate stop', () => {
  const page = hostPage();
  page.push({ ...base, phase: 'done', ended: true, running: false, round: 2, cues: 1 }, null);
  page.document.hidden = true;
  page.listeners.visibilitychange();
  page.windowListeners.pagehide();
  expect(page.actions).toEqual([]);

  const statusEnded = hostPage();
  statusEnded.push(null, null);
  statusEnded.document.hidden = true;
  statusEnded.listeners.visibilitychange();
  statusEnded.windowListeners.pagehide();
  expect(statusEnded.actions).toEqual([]);
});
