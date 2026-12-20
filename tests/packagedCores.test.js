// 包内托管核心（tools/compile.cjs 产物）必须能按 PC 和手机两种方式加载，且与源码行为一致。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const { execFileSync } = require('child_process');
const { GAMES_DIR, ROOT, gameDir, manifestOf, pickCtor } = require('./helpers/games');

const hosted = fs.readdirSync(GAMES_DIR).filter((id) => {
  try { return manifestOf(id).runtime === 'host'; } catch (_) { return false; }
});

const compile = (id) => execFileSync('node', [path.join(ROOT, 'tools', 'compile.cjs'), gameDir(id), manifestOf(id).version],
  { encoding: 'utf8', timeout: 20000 });

// PC gameCoreResolver：Module._compile
function loadDesktop(id, code) {
  const file = path.join(gameDir(id), 'game-core.js');
  const mod = new Module(file, null);
  mod.filename = file;
  mod._compile(code, file);
  return mod.exports;
}

// 手机 game_core_engine.dart：独立上下文，无 console/定时器，require 只认白名单（包内只登记核心自身）
function loadMobile(code) {
  const ctx = vm.createContext({});
  const factory = vm.runInContext(`(function (module, exports, require) {\n${code}\n})`, ctx);
  const module = { exports: {} };
  factory(module, module.exports, (name) => { throw new Error(`模块不在白名单内: ${name}`); });
  return { exports: module.exports, ctx };
}

function script(Ctor) {
  const core = new Ctor({ params: {}, random: () => 0.25 });
  const rows = [core.start(1000), core.step({ nowMs: 1100, events: [] }), core.pause(1200),
    core.resume(1300), core.step({ nowMs: 1400, events: [] }), core.stop(2000, 'stop')];
  return JSON.stringify(rows.map(({ ok, code, effects }) => ({ ok, code, effects })).concat(core.snapshot()));
}

test('hosted games are discovered', () => {
  expect(hosted).toEqual(expect.arrayContaining(['breath-tide', 'heart-rate-trainer', 'maid-punishment',
    'pressure-edging-v2', 'rc-car', 'surge-edging']));
});

describe.each(hosted)('%s packaged core', (id) => {
  const code = compile(id);
  const source = require(path.join(gameDir(id), 'game-core.js'));

  test('loads on desktop and mobile without the GameCore wrapper and matches the source', () => {
    const desktop = loadDesktop(id, code);
    const mobile = loadMobile(code);
    expect(mobile.ctx.GameCore).toBeUndefined();
    expect(code).not.toContain('globalThis.GameCore');
    const expected = script(pickCtor(source));
    expect(script(pickCtor(desktop))).toBe(expected);
    expect(script(pickCtor(mobile.exports))).toBe(expected);
    if (source.VERSION) expect(mobile.exports.VERSION).toBe(manifestOf(id).version);
  });

  test('pages that include game-core.js by script tag still load it in the browser', () => {
    const html = fs.readFileSync(path.join(gameDir(id), 'index.html'), 'utf8');
    if (!/<script[^>]+src=["']game-core\.js["']/.test(html)) return;
    const ctx = vm.createContext({});
    ctx.window = ctx;
    vm.runInContext(code, ctx);
    expect(Object.keys(ctx).some((key) => /Core$/.test(key) && typeof ctx[key] === 'function')).toBe(true);
  });
});
