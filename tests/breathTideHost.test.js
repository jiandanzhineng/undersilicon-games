// PC 宿主集成测试：需 PC_BACKEND_DIR，否则整文件跳过。
const { pcRequire, testHost } = require('./helpers/pcHost');
const GameHostService = function (options) { return new (pcRequire('game-runtime/gameHostService').GameHostService)(options); };
const coreResolver = { clearCache: () => pcRequire('game-runtime/gameCoreResolver').clearCache(),
  listHostGames: () => pcRequire('game-runtime/gameCoreResolver').listHostGames() };

const CAPS = { HX01: ['breath', 'reporting', 'buttonInput'], DIANJI: ['shock'] };

function harness() {
  const rows = [
    { id: 'hx-1', type: 'HX01', connected: true, data: { breath_state: 1 } },
    { id: 'shock-1', type: 'DIANJI', connected: true, data: { safe: 1, shock: 0, voltage: 0 } },
  ];
  const calls = [], dataHandlers = [], rawHandlers = [], intervals = [], timers = [];
  let now = 0;
  const devices = {
    getDeviceById: id => rows.find(row => row.id === id) || null,
    onDeviceDataChange(handler) { dataHandlers.push(handler); },
    onDeviceRawMessage(handler) { rawHandlers.push(handler); },
    invokeDeviceCapability(id, capability, action, input) { calls.push({ id, capability, action, input }); },
    stopExecutionDeviceAndWait() { return Promise.resolve(); },
    emitData(deviceId, changes) {
      const row = rows.find(item => item.id === deviceId);
      if (row) {
        row.data = { ...(row.data || {}) };
        for (const [key, change] of Object.entries(changes || {})) {
          row.data[key] = change?.new;
        }
      }
      for (const handler of dataHandlers) handler({ deviceId, changes, nextData: row?.data });
    },
    emitRaw(deviceId, payload) { for (const handler of rawHandlers) handler({ deviceId, payload }); },
    setConnected(deviceId, connected) {
      const row = rows.find(item => item.id === deviceId);
      if (row) row.connected = connected;
    },
  };
  const host = new GameHostService({
    devices,
    registry: { hasCapability: (type, capability) => (CAPS[type] || []).includes(capability) },
    virtualDevices: { isVirtualDevice: () => false, interceptCommand() {} },
    now: () => now,
    setTimer: (fn, delay) => { const item = { fn, delay, cleared: false }; timers.push(item); return item; },
    clearTimer: item => { if (item) item.cleared = true; },
    setRepeating: (fn, delay) => { const item = { fn, delay, cleared: false }; intervals.push(item); return item; },
    clearRepeating: item => { if (item) item.cleared = true; },
  });
  return { host, devices, calls, timers, intervals, setNow: value => { now = value; } };
}

function breath(result, value, key = 'breath_state') {
  return { method: 'update', key, value, ...(result || {}) };
}

function driveToBreathInHold(devices, setNow) {
  for (let t = 200; t <= 7200; t += 200) {
    setNow(t);
    devices.emitRaw('hx-1', breath({}, 1));
  }
  for (let t = 7400; t <= 12000; t += 200) {
    setNow(t);
    devices.emitRaw('hx-1', breath({}, 0));
  }
  setNow(12080);
  devices.emitRaw('hx-1', breath({}, 1));
}

function armHost(host, devices) {
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'idle', hasSignal: true, fresh: true, ready: false });
  devices.emitRaw('hx-1', breath({}, 1));
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'idle', ready: true });
  return host.action('start', {});
}

testHost('resolver recognizes breath-tide as a host game with the shock role', () => {
  coreResolver.clearCache();
  const row = coreResolver.listHostGames().find(game => game.id === 'breath-tide');
  expect(row).toMatchObject({ id: 'breath-tide', version: '1.2.4', runtimeMode: 'host' });
  expect(row.devices).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'shock', capabilities: ['shock'] })]));
});

testHost('host raw HX01 updates trigger one bounded shock and stop it after 800ms', () => {
  const { host, devices, calls, setNow, timers } = harness();
  host.start({ gameId: 'breath-tide', deviceMap: { sensor: ['hx-1'], shock: ['shock-1'] }, params: { shockEnabled: true } });
  expect(calls).toContainEqual({ id: 'hx-1', capability: 'reporting', action: 'setReportDelay', input: { ms: 200 } });
  expect(armHost(host, devices).snapshot).toMatchObject({ phase: 'free' });
  driveToBreathInHold(devices, setNow);
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'recover', cues: 1, shockCount: 1, isShocking: true });
  expect(calls.filter(c => c.capability === 'shock' && c.action === 'start')).toEqual([
    { id: 'shock-1', capability: 'shock', action: 'start', input: { voltage: 12 } },
  ]);
  expect(timers.some(timer => timer.delay === 800 && !timer.cleared)).toBe(true);
  setNow(12880);
  devices.emitRaw('hx-1', breath({}, 2));
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'recover', isShocking: false, shockCount: 1 });
  expect(calls.filter(c => c.capability === 'shock' && c.action === 'stop')).toHaveLength(1);
  expect(calls.filter(c => c.capability === 'shock' && c.action === 'start')).toHaveLength(1);
});

testHost('the host stop timer fires independently of new sensor events', () => {
  const { host, devices, calls, setNow, timers } = harness();
  host.start({ gameId: 'breath-tide', deviceMap: { sensor: ['hx-1'], shock: ['shock-1'] }, params: { shockEnabled: true } });
  armHost(host, devices);
  driveToBreathInHold(devices, setNow);
  const timer = timers.find(item => item.delay === 800 && !item.cleared);
  expect(timer).toBeTruthy();
  setNow(12880);
  timer.fn();
  expect(calls.filter(c => c.capability === 'shock' && c.action === 'stop')).toHaveLength(1);
  host.tick(12880);
  expect(host.getStatus().snapshot).toMatchObject({ isShocking: false, shockCount: 1 });
});

testHost('host passes custom breath, pause and total durations plus 85V to the runtime', () => {
  const { host, devices, calls, setNow } = harness();
  host.start({
    gameId: 'breath-tide', deviceMap: { sensor: ['hx-1'], shock: ['shock-1'] },
    params: { shockEnabled: true, shockVoltage: 85, shockDurationMs: 800, breathSeconds: 4, pauseSeconds: 2, totalSeconds: 10 },
  });
  expect(armHost(host, devices).snapshot).toMatchObject({ phase: 'free', durationMs: 4000, totalRemainingMs: 10000 });
  for (let t = 200; t <= 3800; t += 200) {
    setNow(t);
    devices.emitRaw('hx-1', breath({}, 1));
  }
  setNow(4000);
  devices.emitRaw('hx-1', breath({}, 1));
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'hold', durationMs: 2000, cues: 0 });
  setNow(4200);
  devices.emitRaw('hx-1', breath({}, 0));
  setNow(4500);
  devices.emitRaw('hx-1', breath({}, 1));
  expect(calls.filter(c => c.capability === 'shock' && c.action === 'start')).toEqual([
    { id: 'shock-1', capability: 'shock', action: 'start', input: { voltage: 85 } },
  ]);
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'recover', shockCount: 1, lastShockVoltage: 85 });
  setNow(10000);
  host.tick(10000);
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'done', ended: true, endReason: 'done' });
});

testHost('shock reminders stay off unless explicitly enabled, even when a shock device is mapped', () => {
  const { host, devices, calls, setNow } = harness();
  host.start({ gameId: 'breath-tide', deviceMap: { sensor: ['hx-1'], shock: ['shock-1'] }, params: {} });
  armHost(host, devices);
  driveToBreathInHold(devices, setNow);
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'recover', cues: 1, shockCount: 0, isShocking: false });
  expect(calls.filter(c => c.capability === 'shock')).toEqual([]);
  host.action('stop', {});
});

testHost('stopping, sensor disconnect, or changing params stops active shock output', () => {
  for (const change of ['stop', 'disconnected', 'params']) {
    const { host, devices, calls, setNow } = harness();
    host.start({ gameId: 'breath-tide', deviceMap: { sensor: ['hx-1'], shock: ['shock-1'] }, params: { shockEnabled: true } });
    armHost(host, devices);
    driveToBreathInHold(devices, setNow);
    expect(calls.filter(c => c.capability === 'shock' && c.action === 'start')).toHaveLength(1);
    setNow(12100);
    if (change === 'stop') host.action('stop', {});
    else if (change === 'params') host.setParams({ shockVoltage: 8 });
    else {
      devices.setConnected('hx-1', false);
      host.tick(12100);
    }
    expect(calls.filter(c => c.capability === 'shock' && c.action === 'stop').length).toBeGreaterThanOrEqual(1);
    expect(host.getStatus().snapshot.isShocking).toBe(false);
    expect(host.getStatus().snapshot.shockCount).toBe(1);
    if (change === 'disconnected') {
      expect(host.getStatus().snapshot).toMatchObject({ phase: 'lost', ended: true, endReason: 'lost' });
    }
  }
});

testHost('BLE property-only changes without raw updates survive long silence and complete normally', () => {
  const { host, devices, calls, setNow } = harness();
  host.start({
    gameId: 'breath-tide', deviceMap: { sensor: ['hx-1'], shock: ['shock-1'] },
    params: { shockEnabled: true, breathSeconds: 12, pauseSeconds: 2, totalSeconds: 20 },
  });
  // 开局 seed:true 不直接 ready
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'idle', hasSignal: true, fresh: true, ready: false });
  setNow(100);
  devices.emitData('hx-1', { breath_state: { old: 1, new: 0 } });
  expect(host.getStatus().snapshot.ready).toBe(false);
  setNow(200);
  devices.emitData('hx-1', { breath_state: { old: 0, new: 1 } });
  expect(host.getStatus().snapshot.ready).toBe(true);
  expect(host.action('start', {}).snapshot).toMatchObject({ phase: 'free', round: 1 });

  // 仅靠属性变化：先呼吸中 2（兼容老固件），超过 5s 无新帧不断连，再转静默 0 超过 5s 也不断连
  setNow(500);
  devices.emitData('hx-1', { breath_state: { old: 1, new: 2 } });
  setNow(6200);
  host.tick(6200);
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'free', ended: false, fresh: true, state: 2 });
  setNow(6300);
  devices.emitData('hx-1', { breath_state: { old: 2, new: 0 } });
  setNow(12200);
  host.tick(12200);
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'hold', ended: false, fresh: true, state: 0 });
  setNow(12600);
  devices.emitData('hx-1', { breath_state: { old: 0, new: 1 } });
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'recover', cues: 1, shockCount: 1, isShocking: true });
  expect(calls.filter(c => c.capability === 'shock' && c.action === 'start')).toHaveLength(1);
  setNow(20200);
  host.tick(20200);
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'done', ended: true, endReason: 'done', isShocking: false });
});

testHost('without a mapped shock role the game still runs as sound and visual only', () => {
  const { host, devices, calls, setNow } = harness();
  host.start({ gameId: 'breath-tide', deviceMap: { sensor: ['hx-1'] }, params: { shockEnabled: true } });
  armHost(host, devices);
  driveToBreathInHold(devices, setNow);
  expect(host.getStatus().snapshot).toMatchObject({ phase: 'recover', cues: 1 });
  expect(calls.filter(c => c.capability === 'shock')).toEqual([]);
  host.action('stop', {});
});
