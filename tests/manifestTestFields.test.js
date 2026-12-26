// manifest 参数 `test` 字段（配置页「试一下」/实时读数）契约校验。
const fs = require('fs');
const path = require('path');
const { GAMES_DIR, gameDir, manifestOf } = require('./helpers/games');

const LIVE_CAPABILITY = {
  sphincterPressure: 'sphincterPressure',
  tiptoePressure: 'tiptoePressure',
  heartRate: 'heartRate',
  weight: 'weight',
  distance: 'distance',
};
const DURATION_UNIT = { '秒': 's', '毫秒': 'ms' };

function validateTest(gameId, param, paramsByKey, devicesById) {
  const test = param.test;
  expect(typeof test).toBe('object');
  expect(param.type).toBe('number');
  expect(devicesById.has(test.device)).toBe(true);
  const device = devicesById.get(test.device);
  if (test.kind === 'hold') {
    expect(device.capabilities).toContain('strength');
    expect(Object.keys(test).sort()).toEqual(['device', 'kind']);
  } else if (test.kind === 'pulse') {
    expect(device.capabilities).toContain('shock');
    const duration = paramsByKey.get(test.durationKey);
    expect(duration).toBeTruthy();
    expect(duration.type).toBe('number');
    expect(['s', 'ms']).toContain(test.durationUnit);
    if (duration.unit && DURATION_UNIT[duration.unit]) {
      expect(test.durationUnit).toBe(DURATION_UNIT[duration.unit]);
    }
    if (test.unsafeKey !== undefined) {
      const unsafe = paramsByKey.get(test.unsafeKey);
      expect(unsafe).toBeTruthy();
      expect(unsafe.type).toBe('boolean');
    }
    const allowed = ['kind', 'device', 'durationKey', 'durationUnit', 'unsafeKey'];
    expect(Object.keys(test).every((key) => allowed.includes(key))).toBe(true);
  } else if (test.kind === 'live') {
    expect(LIVE_CAPABILITY[test.value]).toBe(test.value);
    expect(device.capabilities).toContain(LIVE_CAPABILITY[test.value]);
    expect(typeof test.unit).toBe('string');
    expect(test.unit.length).toBeGreaterThan(0);
    expect(typeof test.fill).toBe('boolean');
    expect(typeof test.compare).toBe('boolean');
    if ('scale' in test) expect(test.scale).toBeGreaterThan(0);
    const liveKeys = ['compare', 'device', 'fill', 'kind', 'scale', 'unit', 'value'];
    expect(Object.keys(test).every((key) => liveKeys.includes(key))).toBe(true);
  } else {
    throw new Error(`${gameId}.${param.key}: unknown test kind ${test.kind}`);
  }
}

const games = fs.readdirSync(GAMES_DIR).filter((id) => fs.existsSync(path.join(gameDir(id), 'index.html')));

test('manifest test fields reference existing devices and params', () => {
  let checked = 0;
  for (const id of games) {
    const manifest = manifestOf(id);
    const devicesById = new Map(manifest.devices.map((device) => [device.id, device]));
    const paramsByKey = new Map(manifest.params.map((param) => [param.key, param]));
    for (const param of manifest.params) {
      if (param.test === undefined) continue;
      validateTest(id, param, paramsByKey, devicesById);
      checked += 1;
    }
  }
  expect(checked).toBeGreaterThan(0);
});

for (const id of ['pressure-edging-v2', 'surge-edging']) {
  test(`${id} manifest module matches inline manifest`, () => {
    const manifest = manifestOf(id);
    const mod = require(path.join(gameDir(id), `${id}-manifest.js`));
    expect(mod.VERSION).toBe(manifest.version);
    expect(mod.GAME_ID).toBe(id);
    expect(mod.PARAMS.map((row) => row.key)).toEqual(manifest.params.map((param) => param.key));
    for (const param of manifest.params) {
      const row = mod.PARAMS.find((item) => item.key === param.key);
      expect(row.test).toEqual(param.test);
      expect(row.device).toBe(param.device);
    }
  });
}
