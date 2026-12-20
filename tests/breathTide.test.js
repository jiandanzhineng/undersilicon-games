const TideSession = require('../games/breath-tide/session');

function start(options) {
  const game = new TideSession(options);
  game.sample(1, 0);
  game.start(0);
  return game;
}

function free(game) {
  for (let t = 200; t < 12000; t += 200) game.sample(2, t);
  game.tick(12000);
  expect(game.phase).toBe('hold');
}

test.each([1, 2, '1', '2'])('one cue on breath %s, immediate recovery', value => {
  const game = start();
  free(game);
  expect(game.sample(value, 12010)).toBe(true);
  expect(game.phase).toBe('recover');
  expect(game.sample(value, 12020)).toBeFalsy();
  expect(game.cues).toBe(1);
});

test('stale gap ends the session even when a sample arrives before the tick', () => {
  const game = start();
  free(game);
  game.sample(1, 13800);
  expect(game.phase).toBe('lost');
  expect(game.cues).toBe(0);
  game.start(13900);
  expect(game.phase).toBe('free');
  expect(game.round).toBe(1);
});

test('invalid values or silence cannot arm the session', () => {
  const game = new TideSession();
  for (const value of [0, null, '', undefined, true, 3, -1]) game.sample(value, 100);
  game.start(100);
  expect(game.phase).toBe('idle');
});

test('a configured total duration with quiet pauses ends without a cue at the exact boundary', () => {
  const game = start({ totalSeconds: 51 });
  for (let t = 200; t <= 51000; t += 200) {
    const offset = t % 17000;
    game.sample(offset >= 12000 && offset < 14000 ? 0 : 1, t);
  }
  expect(game).toMatchObject({ phase: 'done', round: 3, cues: 0 });
});

test('fallback session honors custom breath, pause and total durations', () => {
  const game = start({ breathSeconds: 5, pauseSeconds: 3, totalSeconds: 12 });
  for (let t = 200; t <= 4800; t += 200) game.sample(1, t);
  game.tick(5000);
  expect(game.phase).toBe('hold');
  expect(game.until).toBe(8000);
  for (let t = 5200; t <= 7800; t += 200) game.sample(0, t);
  expect(game.phase).toBe('hold');
  game.sample(0, 8000);
  expect(game.phase).toBe('rest');
  for (let t = 8200; t <= 10800; t += 200) game.sample(0, t);
  game.sample(0, 11000);
  expect(game).toMatchObject({ phase: 'free', round: 2, duration: 5000 });
  for (let t = 11200; t <= 11800; t += 200) game.sample(0, t);
  game.sample(0, 12000);
  expect(game).toMatchObject({ phase: 'done', round: 2 });
});

test('skipping, stopping and reconnecting never auto-start the next pause', () => {
  const game = start();
  free(game);
  game.skip(12010);
  game.sample(1, 12100);
  expect(game).toMatchObject({ phase: 'rest', cues: 0 });
  game.stop();
  game.sample(2, 18000);
  expect(game.phase).toBe('stopped');
});

test('zero-only stream after start never authorizes a pause', () => {
  const game = start();
  for (let t = 200; t <= 12000; t += 200) game.sample(0, t);
  expect(game.phase).toBe('rest');
});

test('early skip preserves all twelve seconds of free breathing', () => {
  const game = start();
  game.skip(100);
  for (let t = 200; t < 12000; t += 200) game.sample(1, t);
  expect(game.phase).toBe('free');
  game.sample(1, 12000);
  expect(game.phase).toBe('rest');
});

test('an active sample arriving at the free boundary counts exactly once', () => {
  const game = start();
  for (let t = 200; t < 12000; t += 200) game.sample(0, t);
  expect(game.sample(1, 12000)).toBe(true);
  expect(game.cues).toBe(1);
});

test('manifest runs in host with one breath sensor and an optional shock role', () => {
  const html = require('fs').readFileSync(require.resolve('../games/breath-tide/index.html'), 'utf8');
  const manifest = JSON.parse(html.match(/id="game-manifest">([\s\S]+?)<\/script>/)[1]);
  expect(manifest).toMatchObject({ id: 'breath-tide', version: '1.2.1', runtime: 'host', core: 'game-core.js', events: 'v2' });
  expect(manifest.devices).toEqual([
    expect.objectContaining({ id: 'sensor', capabilities: ['breath'], maxDevices: 1, required: true }),
    expect.objectContaining({ id: 'shock', capabilities: ['shock'], maxDevices: 1, required: false }),
  ]);
  expect(manifest.params).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: 'breathSeconds', default: 12, min: 3, max: 120, step: 1 }),
    expect.objectContaining({ key: 'pauseSeconds', default: 2, min: 1, max: 60, step: 1 }),
    expect.objectContaining({ key: 'totalSeconds', default: 60, min: 10, max: 3600, step: 1 }),
    expect.objectContaining({ key: 'shockEnabled', type: 'boolean', default: false }),
    expect.objectContaining({ key: 'shockVoltage', default: 12, min: 1, max: 85 }),
    expect.objectContaining({ key: 'shockDurationMs', default: 800, min: 100, max: 2000 }),
  ]));
});
