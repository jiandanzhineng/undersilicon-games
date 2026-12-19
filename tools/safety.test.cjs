const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

// 安全回归：暂停和退出停输出、设备断开结束本局、开局上锁结束解锁、读数不变不误判。
// 宿主只在读数变化时转发，所以「长时间没有新读数」是正常状态，不能当作失联。
const gameDir = id => path.resolve(process.env.TEST_GAME_DIR || path.join(__dirname, '../games'), id);
const gameFile = (id, name) => path.join(gameDir(id), name);
const load = id => Object.values(require(gameFile(id, 'game-core.js')))
  .find(value => typeof value === 'function' && value.prototype?.step);
const shocking = effects => effects.some(e => e.type === 'device.shock' ||
  (e.type === 'device.set-strength' && e.value > 0));
const lockEffects = effects => effects.filter(e => e.type === 'device.lock');

for (const id of ['pressure-edging-v2', 'maid-punishment', 'rc-car']) {
  test(`${id}: loss of a device stops the session`, () => {
    const Core = load(id);
    const core = new Core({params:{}, random:()=>0.5});
    core.start(100);
    const pause = core.pause(150);
    assert.equal(shocking(pause.effects), false);
    assert.equal(pause.snapshot.paused, true);
    core.resume(200);
    const result = core.step({nowMs:250, events:[
      {type:'device-event', role:'sensor', name:'disconnected'},
    ]});
    assert.equal(result.snapshot.ended, true);
    assert.equal(shocking(result.effects), false);
    // 没有 stop-all 时宿主会复位全部映射设备
    assert.ok(result.effects.some(e => ['device.stop-all', 'device.shock-stop'].includes(e.type)));
    assert.equal(shocking(core.step({nowMs:3500, events:[]}).effects), false);
  });
}

test('pressure-edging-v2 host: start locks, stop releases every device', () => {
  const Core = load('pressure-edging-v2');
  const core = new Core({random:()=>0.5});
  assert.deepEqual(lockEffects(core.start(100).effects).map(e => e.open), [false]);
  const stopped = core.stop(200, 'action');
  assert.ok(stopped.effects.some(e => e.type === 'device.stop-all'));
});

test('pressure-edging-v2 host: an unchanged reading keeps the session running', () => {
  const Core = load('pressure-edging-v2');
  const core = new Core({random:()=>0.5});
  core.start(100);
  core.step({nowMs:200, events:[{type:'sensor', name:'sphincterPressure', value:0, seed:true}]});
  for (let nowMs = 300; nowMs <= 30000; nowMs += 100) core.step({nowMs, events:[]});
  assert.equal(core.rt.running, true);
  assert.equal(core.rt.currentPressure, 0);
});

test('pressure-edging-v2 host: pause stops output and blocks output actions', () => {
  const Core = load('pressure-edging-v2');
  const core = new Core({random:()=>0.5});
  core.start(100);
  core.step({nowMs:200, events:[{type:'sensor', name:'sphincterPressure', value:10}]});
  const pause = core.pause(300);
  assert.ok(pause.effects.some(e => e.type === 'device.stop-strength'));
  assert.ok(pause.effects.some(e => e.type === 'device.shock-stop'));
  for (const name of ['shockOnce', 'addIntensity', 'forceEdge']) {
    assert.equal(shocking(core.action(name, {}, 400).effects), false);
  }
  assert.equal(shocking(core.step({nowMs:5000, events:[]}).effects), false);
});

test('maid host: auto start locks, manual start locks only when the timer opens', () => {
  const Core = load('maid-punishment');
  const auto = new Core({params:{manualStart:false}});
  assert.deepEqual(lockEffects(auto.start(100).effects).map(e => e.open), [false]);
  assert.ok(auto.stop(200).effects.some(e => e.type === 'device.stop-all'));
  const manual = new Core({params:{manualStart:true}});
  assert.deepEqual(lockEffects(manual.start(100).effects).map(e => e.open), [true]);
  assert.deepEqual(lockEffects(manual.action('forceStart', {}, 200).effects).map(e => e.open), [false]);
});

test('maid host: steady tiptoe and button readings keep the session running', () => {
  const Core = load('maid-punishment');
  const core = new Core({params:{manualStart:false, duration:10}});
  core.start(1000);
  core.step({nowMs:1100, events:[
    {type:'device-property', role:'tiptoeSensor', name:'tiptoePressure', value:0, seed:true},
    {type:'device-property', role:'qtz', name:'button0', value:0, seed:true},
  ]});
  let shocked = false;
  for (let nowMs = 1200; nowMs <= 60000; nowMs += 100) {
    shocked = shocking(core.step({nowMs, events:[]}).effects.filter(e => e.role === 'shock')) || shocked;
  }
  assert.equal(core.rt.running, true);
  assert.equal(shocked, false);
});

test('maid host: pause stops output and refuses manual shock', () => {
  const Core = load('maid-punishment');
  const core = new Core({params:{manualStart:false}});
  core.start(1000);
  core.step({nowMs:1100, events:[{type:'device-property', role:'qtz', name:'button0', value:1}]});
  assert.equal(core.rt.isShocking, true);
  const pause = core.pause(1200);
  assert.ok(pause.effects.some(e => e.type === 'device.shock-stop' || e.type === 'device.stop-shock'));
  assert.equal(shocking(core.action('shockOnce', {}, 1300).effects), false);
  assert.equal(shocking(core.step({nowMs:1400, events:[
    {type:'device-property', role:'qtz', name:'button1', value:1},
  ]}).effects), false);
});

test('rc-car host: an unchanged pressure reading is not a disconnect', () => {
  const Core = load('rc-car');
  const core = new Core({params:{addonMode:1}});
  core.start(1000);
  for (let i = 0; i < 60; i++) {
    const events = [{type:'device-property', role:'imu', name:'accel', value:[0, 0, 9.8 + i % 2 * 0.001]}];
    if (!i) events.push({type:'device-property', role:'sensor', name:'pressure', value:5, seed:true});
    core.step({nowMs:1000 + i * 100, events});
  }
  assert.equal(core.rt.hasPressure, true);
  assert.equal(core.rt.pressureDisconnected, false);
});

test('rc-car host: pause stops shock and refuses manual commands', () => {
  const Core = load('rc-car');
  const core = new Core();
  core.start(100);
  const pause = core.pause(150);
  assert.ok(pause.effects.some(e => e.type === 'device.shock-stop'));
  const result = core.action('shock', {}, 200);
  assert.equal(shocking(result.effects), false);
  assert.equal(result.ok, false);
});

async function page(id, {exitEarly = false, current = []} = {}) {
  const calls = [], actions = {}, handlers = {};
  let clock = 1000;
  const element = name => ({
    style:{}, children:[], getAttribute:()=>name, addEventListener:(evt,fn)=>{actions[name]=fn;},
    classList:{toggle(){}, add(){}, remove(){}}, insertBefore(){}, removeChild(){}, appendChild(){},
  });
  const ctx = {
    Date: class extends Date { static now() {return clock;} },
    setTimeout(){return 1;}, setInterval(){return 2;}, clearTimeout(){}, clearInterval(){},
    addEventListener(evt,fn){handlers[evt]=fn;},
    document:{
      readyState:'complete', querySelectorAll:q=>q==='[data-action]'?[element('pause')]:[],
      createElement:()=>element(''), getElementById:key=>key==='logs'?element('logs'):null,
    },
    DeviceAPI:{
      params:{enableVoice:false,voiceEnabled:false,manualStart:false}, ready:Promise.resolve(), log(){}, deviceMap:{},
      device(){return {
        isMapped:()=>true, readValue:async()=>current, onMessage(){}, onProperty(){},
        onValue(key,fn){handlers.sample=fn;},
        invoke(cap,cmd,args){calls.push({cap,cmd,value:args?.value,open:args?.open});return Promise.resolve();},
      };},
    },
  };
  ctx.window=ctx;
  vm.runInNewContext(fs.readFileSync(gameFile(id,'game.js'),'utf8'), ctx, {timeout:1000});
  if (exitEarly) handlers.pagehide();
  await new Promise(resolve=>setImmediate(resolve));
  const game = ctx.__game || ctx.__pe;
  if (!exitEarly) assert.ok(game.rt.running || game.rt.isActive);
  return {game, actions, handlers, calls, tick(ms){clock+=ms; game.loop();}};
}

const output = c => c.cap==='shock' && c.cmd!=='stop' || c.cap==='strength' && c.value>0;
const locks = calls => calls.filter(c => c.cap==='lock').map(c => c.open);

test('maid page: exiting before device ready cancels startup', async () => {
  const {game, calls} = await page('maid-punishment', {exitEarly:true});
  assert.equal(game.rt.isActive, false);
  assert.equal(calls.length, 0);
});

test('maid page: start locks and page exit unlocks', async () => {
  const {calls, handlers} = await page('maid-punishment');
  assert.deepEqual(locks(calls), [false]);
  handlers.pagehide();
  assert.equal(locks(calls).at(-1), true);
});

for (const id of ['pelvic-training','pressure-edging','pressure-edging-v2','pushup-detection']) {
  test(`${id}: start locks and page exit stops and unlocks`, async () => {
    const {game, calls, handlers} = await page(id);
    assert.deepEqual(locks(calls), [false]);
    handlers.pagehide();
    assert.equal(game.rt.running, false);
    assert.equal(locks(calls).at(-1), true);
  });
  test(`${id}: an unchanged reading keeps the game running`, async () => {
    const {game, handlers, tick} = await page(id);
    handlers.sample(0);
    for (let i = 0; i < 60; ++i) tick(500);
    assert.equal(game.rt.running, true);
  });
  test(`${id}: current value is read at start`, async () => {
    const {game} = await page(id, {current:[7]});
    const value = game.rt.currentPressure ?? game.rt.currentDistance;
    assert.equal(Number(value) > 0, true);
  });
  test(`${id}: invalid readings are ignored`, async () => {
    const {game, handlers, tick} = await page(id);
    handlers.sample(NaN);
    tick(500);
    assert.equal(game.rt.running, true);
  });
  test(`${id}: pause stops output and keeps the lock`, async () => {
    const {game, calls, tick, actions, handlers} = await page(id);
    handlers.sample(1);
    actions.pause();
    assert.equal(game.rt.paused, true);
    assert.equal(locks(calls).includes(true), false);
    calls.length = 0;
    handlers.sample(1);
    for (let i = 0; i < 20; ++i) tick(500);
    assert.equal(game.rt.running, true);
    assert.ok(!calls.some(output));
  });
}

test('maid host: invalid tiptoe readings are ignored', () => {
  const Core = load('maid-punishment');
  const core = new Core({params:{manualStart:false}});
  core.start(1000);
  core.step({nowMs:1100, events:[{type:'device-property', role:'tiptoeSensor', name:'tiptoePressure', value:5}]});
  core.step({nowMs:1200, events:[{type:'device-property', role:'tiptoeSensor', name:'tiptoePressure', value:'bad'}]});
  assert.equal(core.rt.pressure1, 5);
  assert.equal(core.rt.running, true);
});
