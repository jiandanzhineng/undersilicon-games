const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const gameDir = id => path.resolve(process.env.TEST_GAME_DIR || path.join(__dirname, '../games'), id);
const gameFile = (id, name) => path.join(gameDir(id), name);
const load = id => Object.values(require(gameFile(id, 'game-core.js')))
  .find(value => typeof value === 'function' && value.prototype?.step);
const unsafe = effects => effects.some(e => e.type === 'device.shock' ||
  (e.type === 'device.set-strength' && e.value > 0) || (e.type === 'device.lock' && !e.open));

for (const id of ['pressure-edging-v2', 'maid-punishment', 'rc-car']) {
  test(`${id}: loss of a device stops the session`, () => {
    const Core = load(id);
    const core = new Core({params:{}, random:()=>0.5});
    core.start(100);
    const pause = core.pause(150);
    assert.equal(unsafe(pause.effects), false);
    assert.equal(pause.snapshot.paused, true);
    core.resume(200);
    const result = core.step({nowMs:250, events:[
      {type:'device-event', role:'sensor', name:'disconnected'},
    ]});
    assert.equal(result.snapshot.ended, true);
    assert.equal(unsafe(result.effects), false);
    assert.ok(result.effects.some(e => ['device.stop-all','device.shock-stop'].includes(e.type)));
    assert.equal(unsafe(core.step({nowMs:3500, events:[]}).effects), false);
  });
}

test('host pressure: no positive output before readings or after timeout', () => {
  const Core = load('pressure-edging-v2');
  for (const events of [[], [{type:'sensor', name:'sphincterPressure', value:1}]]) {
    const core = new Core();
    core.start(100);
    const first = core.step({nowMs:200, events});
    if (!events.length) assert.equal(unsafe(first.effects), false);
    const result = core.step({nowMs:3300, events:[]});
    assert.equal(result.snapshot.ended, true);
    assert.equal(unsafe(result.effects), false);
  }
});

test('host pressure: unmarked legacy replay alone cannot activate output', () => {
  const Core = load('pressure-edging-v2');
  const core = new Core();
  core.start(100);
  const cached = {type:'sensor', name:'sphincterPressure', value:core.cfg.criticalPressure};
  for (const nowMs of [101,181,1200,3200]) {
    const result = core.step({nowMs,events:nowMs===101?[cached]:[]});
    assert.equal(unsafe(result.effects),false);
  }
  assert.equal(core.rt.ended,true);
});

test('rc-car: live IMU cannot refresh a cached or expired pressure sample', () => {
  const Core = load('rc-car');
  for (const seed of [true,false]) {
    const core = new Core({params:{addonMode:1}});
    core.start(1000);
    for (let i=0; i<90; i++) {
      const events = [{type:'device-property',role:'imu',name:'accel',value:[0,0,9.8+i%2*0.001]}];
      if (!i) events.push({type:'device-property',role:'sensor',name:'pressure',value:1,seed});
      assert.equal(unsafe(core.step({nowMs:1000+i*100,events}).effects),false);
    }
    assert.equal(core.rt.sensorOnline,true);
    assert.equal(core.rt.hasPressure,false);
  }
});

test('maid: a single pressure sample cannot be reused on a later tick', () => {
  const Core = load('maid-punishment');
  const core = new Core();
  core.start(1000);
  core.step({nowMs:1100,events:[{type:'device-property',role:'tiptoeSensor',name:'tiptoePressure',value:1}]});
  core.step({nowMs:2900,events:[{type:'device-property',role:'qtz',name:'button0',value:0}]});
  assert.equal(core.step({nowMs:4100,events:[]}).snapshot.ended,true);
  const result = core.step({nowMs:12500,events:[]});
  assert.equal(unsafe(result.effects),false);
  assert.equal(result.snapshot.ended,true);
});

test('maid: unchanged buttons do not expire the session or prove pressure freshness', () => {
  const Core = load('maid-punishment');
  const core = new Core();
  core.start(1000);
  core.step({nowMs:1100,events:[{type:'device-property',role:'qtz',name:'button0',value:0}]});
  const result = core.step({nowMs:12000,events:[]});
  assert.equal(unsafe(result.effects),false);
  assert.equal(result.snapshot.running,true);
});

test('rc-car: gaps and pauses cannot rearm a pressure alert', () => {
  const Core = load('rc-car');
  const core = new Core({params:{addonMode:2}});
  core.start(1000);
  const high = {type:'device-property',role:'sensor',name:'pressure',value:core.cfg.edgingCritical+1};
  core.step({nowMs:1100,events:[high]});
  core.step({nowMs:2200,events:[]});
  assert.equal(core.rt.edgingLatched,true);
  core.step({nowMs:2300,events:[high]});
  core.pause(2400);
  core.resume(2700);
  assert.equal(core.rt.edgingLatched,true);
});

test('rc-car: paused manual command cannot produce output', () => {
  const Core = load('rc-car');
  const core = new Core();
  core.start(100);
  core.pause(150);
  const result = core.action('shock', {}, 200);
  assert.equal(unsafe(result.effects), false);
  assert.equal(result.ok, false);
});

test('maid: no activation from missing or cached readings on start and resume', () => {
  const Core = load('maid-punishment');
  const core = new Core({params:{manualStart:false}});
  assert.equal(unsafe(core.start(100).effects), false);
  const seed = {type:'sensor', name:'tiptoePressure', value:1000, seed:true};
  assert.equal(unsafe(core.step({nowMs:6500, events:[seed]}).effects), false);
  core.pause(6600);
  core.step({nowMs:6700, events:[{...seed, seed:false}]});
  core.resume(6800);
  assert.equal(unsafe(core.step({nowMs:13500, events:[]}).effects), false);
});

async function page(id, exitEarly = false) {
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
      params:{enableVoice:false,voiceEnabled:false}, ready:Promise.resolve(), log(){}, deviceMap:{},
      device(){return {
        isMapped:()=>true, readValue:async()=>[], onMessage(){}, onProperty(){},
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
  return {game, actions, handlers, calls, advance(ms){clock+=ms;}, tick(ms){clock+=ms; game.loop();}};
}

const active = c => c.cap==='shock' && c.cmd!=='stop' || c.cap==='strength' && c.value>0 ||
  c.cap==='lock' && c.open === false;
test('maid: exiting before device ready cancels startup', async () => {
  const {game, calls} = await page('maid-punishment', true);
  assert.equal(game.rt.isActive, false);
  assert.equal(calls.length, 0);
});

for (const id of ['pelvic-training','pressure-edging','pressure-edging-v2','pushup-detection']) {
  test(`${id}: invalid or delayed first reading cannot revive game`, async () => {
    for (const [elapsed, value] of [[100,true], [3000,1]]) {
      const {game, calls, handlers, advance} = await page(id);
      advance(elapsed);
      handlers.sample(value);
      assert.equal(game.rt.running,false);
      assert.ok(!calls.some(active));
    }
  });
  test(`${id}: empty input ends session without activation`, async () => {
    const {game, calls, tick} = await page(id);
    for (let i=0; i<120; ++i) tick(500);
    assert.equal(game.rt.running,false);
    assert.ok(!calls.some(active));
  });
  test(`${id}: pause, stale sample, late callback`, async () => {
    const {game, calls, tick, actions, handlers} = await page(id);
    handlers.sample(1);
    actions.pause();
    assert.ok(game.rt.paused);
    calls.length=0;
    handlers.sample(1);
    tick(3100);
    assert.equal(game.rt.running,true);
    assert.equal(game.rt.paused,true);
    actions.pause();
    assert.equal(game.rt.paused,false);
    tick(3100);
    assert.equal(game.rt.running,false);
    handlers.sample(1);
    tick(100);
    assert.ok(!calls.some(active));
  });
  test(`${id}: page exit stops game`, async () => {
    const {game,handlers} = await page(id);
    handlers.pagehide();
    assert.equal(game.rt.running,false);
  });
}
