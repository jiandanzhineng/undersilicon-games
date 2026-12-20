// 游戏逻辑测试共用的路径和最小宿主替身，不依赖 PC 或手机仓库。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const GAMES_DIR = path.join(ROOT, 'games');
// 宿主注入的 /bridge-api/game-i18n.js 副本（PC public/ 与手机 assets/games/_shared/ 同一份）。
const GAME_I18N = path.join(__dirname, '..', 'host', 'game-i18n.js');

const gameDir = (id) => path.join(GAMES_DIR, id);
const gameFile = (id, ...parts) => path.join(GAMES_DIR, id, ...parts);

function manifestOf(id) {
  const html = fs.readFileSync(gameFile(id, 'index.html'), 'utf8');
  const match = html.match(/<script[^>]*id\s*=\s*["']game-manifest["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) throw new Error(`${id}: manifest missing`);
  return JSON.parse(match[1]);
}

// 与 PC gameCoreResolver、手机 game_core_engine.dart 相同的构造函数识别规则。
function pickCtor(exports) {
  if (typeof exports === 'function') return exports;
  if (!exports || typeof exports !== 'object') return null;
  for (const key of ['createCore', 'default', 'Core', 'GameCore']) {
    if (typeof exports[key] === 'function') return exports[key];
  }
  const named = Object.keys(exports).filter((key) => /Core$/.test(key) && typeof exports[key] === 'function');
  return named.length === 1 ? exports[named[0]] : null;
}

// 按清单读取包内托管核心并实例化（替代客户端 GameCoreResolver.createCore）。
function createCore(id, options = {}) {
  const manifest = manifestOf(id);
  if (manifest.runtime !== 'host') throw new Error(`${id}: not a host game`);
  const Ctor = pickCtor(require(gameFile(id, manifest.core || 'game-core.js')));
  if (!Ctor) throw new Error(`${id}: core constructor not found`);
  return new Ctor(options);
}

// 在 vm 上下文里依次执行宿主 i18n 和页面脚本。
function runScripts(context, files) {
  for (const file of files) vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  return context;
}

module.exports = { ROOT, GAMES_DIR, GAME_I18N, gameDir, gameFile, manifestOf, pickCtor, createCore, runScripts };
