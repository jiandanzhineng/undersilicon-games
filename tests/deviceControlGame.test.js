const fs = require('fs');
const vm = require('vm');
const { GAME_I18N, gameFile, manifestOf } = require('./helpers/games');
// 设备类型元数据按 PC devices/registry 导出的快照，只保留页面用到的 monitorData/operations。
const deviceTypes = require('./fixtures/device-types.json');

test('device control manifest and page use DeviceAPI', () => {
  expect(manifestOf('device-control')).toMatchObject({ id: 'device-control', version: '1.0.6', devices: [] });
  const source = fs.readFileSync(gameFile('device-control', 'game.js'), 'utf8');
  expect(source).toContain('DeviceAPI.getDevices()');
  expect(source).toContain("connectionType(device) === 'remote'");
  expect(source).toContain("invoke(id, 'distance', 'configure'");
});

test.each([
  ['zh', ['压力 · kPa', '脚踏1 · 状态', '板载按键 · 状态', '电量 · %', '温度 · ℃', '上报间隔 · ms', '远阈值 · mm']],
  ['en', ['Pressure · kPa', 'Pedal 1 · Status', 'Onboard button · Status', 'Battery · %', 'Temperature · ℃', 'Report interval · ms', 'Far threshold · mm']],
])('device control renders localized telemetry (%s)', async (locale, labels) => {
  const devices = [
    { id: 'CUNZHI01', data: { pressure: 0, battery: 60, unknown: '<value>' }, monitorSpec: [deviceTypes.vendorBattery] },
    { id: 'QTZ', data: { button0: 1, report_delay_ms: 500, high_band: 80 } },
    { id: 'DAN01', data: { button0: 0, temperature: 24 }, monitorSpec: [{ key: 'button0', name: '脚踏1', unit: '状态' }] },
  ].map((device) => ({ ...device, type: device.id, connected: true, typeConfig: deviceTypes[device.id] }));
  const nodes = new Map();
  const context = vm.createContext({
    DeviceAPI: { locale, getDevices: async () => devices },
    document: {
      getElementById(id) { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    },
    addEventListener() {},
    setInterval() {},
  });
  context.window = context;
  for (const file of [GAME_I18N, gameFile('device-control', 'i18n.js'), gameFile('device-control', 'game.js')]) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  }
  await new Promise(setImmediate);
  const html = nodes.get('devices').innerHTML;
  labels.forEach((label) => expect(html).toContain(`>${label}</div>`));
  expect(html).toContain('data-key="pressure">0</div>');
  expect(html).toContain('data-key="unknown">&lt;value&gt;</div>');
});

// 只验证页面渲染：设备项缺 controlConnection/connectionType/monitorSpec 时回退到 typeConfig。
// 手机 master 的游戏页 getDevices 只列 deviceMap 里的设备，本游戏 devices 为空，宿主须补全量枚举才能用（见 README）。
test('device control renders the mobile device list shape', async () => {
  const devices = [{ id: 'qtz-1', type: 'QTZ', connected: true, data: { button0: 1 },
    capabilities: ['buttonInput', 'reporting'], typeConfig: deviceTypes.QTZ }];
  const nodes = new Map();
  const context = vm.createContext({
    DeviceAPI: { locale: 'zh', getDevices: async () => devices },
    document: {
      getElementById(id) { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    },
    addEventListener() {},
    setInterval() {},
  });
  context.window = context;
  for (const file of [GAME_I18N, gameFile('device-control', 'i18n.js'), gameFile('device-control', 'game.js')]) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  }
  await new Promise(setImmediate);
  expect(nodes.get('devices').innerHTML).toContain('>脚踏1 · 状态</div>');
  expect(nodes.get('devices').innerHTML).toContain('data-report="qtz-1"');
  expect(nodes.get('status').textContent).toBe('1 台在线 · 0 台远程');
});
