// 可选的 PC 宿主集成测试：设置 PC_BACKEND_DIR 指向 control-panel/backend 才运行，否则跳过。
// 宿主契约由客户端仓库自己的测试负责；这里只在本地联调时用真实宿主跑一遍本仓游戏。
//   PC_BACKEND_DIR=../control-panel/backend npx jest
const path = require('path');
const { GAMES_DIR } = require('./games');

const dir = process.env.PC_BACKEND_DIR ? path.resolve(process.env.PC_BACKEND_DIR) : null;
// PC 的 gameService/gameCoreResolver 从 BACKEND_GAMES_DIR 扫游戏，指到本仓 games/。
if (dir && !process.env.BACKEND_GAMES_DIR) process.env.BACKEND_GAMES_DIR = GAMES_DIR;

const available = Boolean(dir);
const pcRequire = (relative) => {
  if (!dir) throw new Error('PC_BACKEND_DIR is not set');
  return require(path.join(dir, relative));
};

module.exports = {
  available,
  pcRequire,
  describeHost: available ? describe : describe.skip,
  testHost: available ? test : test.skip,
};
