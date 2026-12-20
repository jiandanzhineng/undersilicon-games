// 生成包内 game-core.js：纯 CommonJS，双端按同一方式加载。
// - PC gameCoreResolver：Node Module._compile，取 module.exports。
// - 手机 game_core_engine.dart：new Function('module','exports','require', src)，require 只命中白名单，
//   包内核心只登记这一个模块，所以 ./<id>-manifest 依赖要内联进来。
// 没有依赖时原样输出源码；构造函数识别规则（pickCtor）与两端一致。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const [dir, version] = process.argv.slice(2);
const id = path.basename(dir);
const read = name => fs.readFileSync(path.join(dir, name), 'utf8');
const dependency = `./${id}-manifest`;
const source = read('game-core.js');
const data = fs.existsSync(path.join(dir, `${dependency}.js`)) ? read(`${dependency}.js`) : null;
const output = data === null ? source : `(function (outer) {
  function require(name) {
    if (name !== ${JSON.stringify(dependency)} && name !== ${JSON.stringify(`${dependency}.js`)}) {
      throw new Error('Unknown dependency: ' + name);
    }
    if (!cache) {
      cache = { exports: {} };
      (function (module, exports) {
${data}
      })(cache, cache.exports);
    }
    return cache.exports;
  }
  var cache = null;
  var core = { exports: {} };
  var compiled = (function (module, exports) {
${source}
    return module.exports;
  })(core, core.exports);
  if (outer && typeof outer === 'object') outer.exports = compiled;
})(typeof module === 'object' && module ? module : null);
`;

function pickCtor(exports) {
  if (typeof exports === 'function') return exports;
  if (!exports || typeof exports !== 'object') return null;
  for (const key of ['createCore', 'default', 'Core', 'GameCore']) {
    if (typeof exports[key] === 'function') return exports[key];
  }
  const named = Object.keys(exports).filter(k => /Core$/.test(k) && typeof exports[k] === 'function');
  return named.length === 1 ? exports[named[0]] : null;
}

// 手机方式：无 console/定时器，require 不放行任何模块。
function loadMobile() {
  const ctx = vm.createContext({});
  const factory = vm.runInContext(`(function (module, exports, require) {\n${output}\n})`, ctx, {timeout: 3000});
  const module = {exports: {}};
  factory(module, module.exports, name => { throw new Error(`模块不在白名单内: ${name}`); });
  return {exports: module.exports, ctx};
}

// PC 方式：带 module 的 CommonJS（不提供本仓之外的依赖）。
function loadDesktop() {
  const module = {exports: {}};
  const ctx = vm.createContext({module, exports: module.exports, require: name => {
    throw new Error(`Unexpected require: ${name}`);
  }});
  vm.runInContext(output, ctx, {timeout: 3000});
  return module.exports;
}

function exercise(exports, label) {
  if (exports.VERSION !== undefined) assert.equal(exports.VERSION, version, `${label}: VERSION`);
  if (exports.GAME_ID) assert.equal(exports.GAME_ID, id, `${label}: GAME_ID`);
  const Ctor = pickCtor(exports);
  assert.equal(typeof Ctor, 'function', `${label}: core constructor`);
  const core = new Ctor({params: {}, random: () => 0.5});
  for (const method of ['start', 'step', 'snapshot', 'pause', 'resume', 'stop', 'setParams', 'action']) {
    assert.equal(typeof core[method], 'function', `${label}: missing ${method}`);
  }
  // 有的游戏开局后要玩家再点开始才进入运行态，暂停/继续允许返回状态错误，但不能抛异常。
  const calls = [['start', () => core.start(0), true], ['step', () => core.step({nowMs: 100, events: []}), true],
    ['pause', () => core.pause(200), false], ['resume', () => core.resume(300), false],
    ['stop', () => core.stop(1000, 'stop'), true]];
  for (const [name, call, mustSucceed] of calls) {
    const result = call();
    if (mustSucceed) assert.notEqual(result.ok, false, `${label} ${name}: ${result.code || ''} ${result.message || ''}`);
    assert.ok(Array.isArray(result.effects), `${label} ${name}: effects`);
  }
  JSON.stringify(core.snapshot());
}

exercise(loadDesktop(), `${id} desktop`);
const mobile = loadMobile();
exercise(mobile.exports, `${id} mobile`);
assert.equal(mobile.ctx.GameCore, undefined, `${id}: no generated GameCore wrapper`);
process.stdout.write(output);
