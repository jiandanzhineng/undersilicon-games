const vm = require('node:vm');
const fs = require('node:fs');
const TideSession = require('../games/breath-tide/session');
const script = fs.readFileSync(require.resolve('../games/breath-tide/game.js'), 'utf8');

const interpolate = (text, vars) => (vars && typeof vars === 'object'
  ? String(text).replace(/\{(\w+)\}/g, (match, key) => vars[key] ?? match)
  : text);

async function page(sound = true, params = null, autoStart = true) {
  const els = {}, hooks = {}, tone = jest.fn();
  const sensor = {
    isMapped: () => true,
    onValue: (_, cb) => { hooks.value = cb; },
    onMessage: cb => { hooks.message = cb; },
  };
  const document = {
    body: { dataset: {} },
    getElementById: id => els[id] ??= { style: { setProperty() {} }, checked: sound },
    addEventListener: (key, cb) => { hooks[key] = cb; }
  };
  class AudioContext {
    state = 'running';
    resume() { return Promise.resolve(); }
    createOscillator() {
      return { frequency: {}, connect: node => node, start: tone, stop() {} };
    }
    createGain() {
      return { connect() {}, gain: {
        setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}
      } };
    }
  }
  let now = 0;
  vm.runInNewContext(script, {
    TideSession, document, AudioContext, window: { addEventListener() {} },
    GameI18n: { t: interpolate, apply() {}, register() {} },
    DeviceAPI: { ready: Promise.resolve(), deviceMap: { sensor: ['fake'] }, device: () => sensor, params: params || undefined },
    performance: { now: () => now }, setInterval: fn => { hooks.tick = fn; }
  });
  await Promise.resolve();
  if (autoStart) {
    hooks.value(1);
    els.start.onclick();
  }
  return { els, hooks, document, tone, at: ms => { now = ms; } };
}

test.each([true, false])('duplicate bridge samples: visual cue once, sound=%s', async sound => {
  const { els, hooks, tone, at } = await page(sound);
  for (let ms = 200; ms <= 12000; ms += 200) {
    at(ms);
    hooks.message({ method: 'update', breath_state: 1 });
  }
  hooks.value(1);
  hooks.tick();
  expect(els.phase.textContent).toBe('检测到呼吸');
  expect(tone).toHaveBeenCalledTimes(sound ? 1 : 0);
});

test('missing reports stop the UI at 1500ms', async () => {
  const { els, hooks, at } = await page();
  at(1499);
  hooks.tick();
  expect(els.phase.textContent).toBe('自然呼吸');
  at(1500);
  hooks.tick();
  expect(els.phase.textContent).toContain('信号中断');
});

test('backgrounding stops the session and requires explicit restart', async () => {
  const { els, hooks, document } = await page();
  document.hidden = true;
  hooks.visibilitychange();
  hooks.value(1);
  document.hidden = false;
  hooks.visibilitychange();
  expect(els.start.disabled).toBe(true);
  hooks.value(2);
  hooks.tick();
  expect(els.phase.textContent).toBe('练习已停止');
  expect(els.start.disabled).toBe(false);
});

test('fallback reads timing params from DeviceAPI and clamps the countdown to total deadline', async () => {
  const { els, hooks, at } = await page(true, { breathSeconds: 12, pauseSeconds: 4, totalSeconds: 10 }, false);
  expect(els.round.textContent).toBe('按总时长循环');
  expect(els.detail.textContent).toBe('自然呼吸 12 秒 · 停顿 4 秒 · 总时长 10 秒');
  hooks.value(1);
  els.start.onclick();
  expect(els.clock.textContent).toBe('10');
  for (const t of [1000, 2000, 3000]) {
    at(t);
    hooks.value(1);
  }
  at(4000);
  hooks.tick();
  expect(els.clock.textContent).toBe('6');
  at(10000);
  hooks.tick();
  expect(els.phase.textContent).toBe('练习结束');
});

test('fallback UI renders binary quiet/breathing signal chip for 0, 1 and 2', async () => {
  const { els, hooks, document, at } = await page(true, null, false);
  expect(els.signal.textContent).toBe('HX01 · 等待信号');
  expect(els.signal.dataset.state).toBe('waiting');

  at(100);
  hooks.value(0);
  hooks.tick();
  expect(els.signal.textContent).toBe('HX01 · 静默');
  expect(els.signal.dataset.state).toBe('quiet');
  expect(document.body.dataset.breath).toBe('quiet');

  for (const [ms, state] of [[200, 1], [300, 2]]) {
    at(ms);
    hooks.value(state);
    hooks.tick();
    expect(els.signal.textContent).toBe('HX01 · 呼吸中');
    expect(els.signal.textContent).not.toMatch(/呼气|吸气/);
    expect(els.signal.dataset.state).toBe('breathing');
    expect(document.body.dataset.breath).toBe('breathing');
  }

  at(2000);
  hooks.tick();
  expect(els.signal.textContent).toBe('HX01 · 等待信号');
  expect(els.signal.dataset.state).toBe('waiting');
});
