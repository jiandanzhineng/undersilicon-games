# 硅基之下 · 游戏发行

一款游戏一个目录。这里维护源码，游戏站负责审核和分发，客户端提供设备、语音、存档、房间及运行环境。构建不需要 PC 或手机仓库，也不需要生产凭据。

## 更新一款游戏

1. 修改 `games/<id>/`，保留原 ID，升级 `index.html` 的 `game-manifest.version`，填写更新说明 `releaseNotes`。有最低版本要求时按下文「最低客户端版本」填写。不要自行标记官方身份。游戏不分平台，每款都要在 PC 和手机上可玩。
2. 托管游戏同步修改核心的 `VERSION`（有独立 manifest 模块的改该模块）。`game-core.js` 只放核心源码。打包时 `tools/compile.cjs` 生成纯 CommonJS 单文件：没有依赖时原样输出，有 `./<id>-manifest` 依赖时内联进来；PC（`Module._compile`）和手机（`game_core_engine.dart` 的 CommonJS 外壳）按同一方式加载，不再生成 `globalThis.GameCore` 包壳。不要把产物覆盖回源码。
3. 改完先跑测试（见「测试」），再打包。Python 3.10+、Node.js 22，仓库根目录执行：

```sh
python -B tools/pack.py vocab-game
```

省略 ID 打包全部。输出为 `dist/<id>-<version>.zip` 及其 `.sha256`。提交至 main 或手动运行 Game packages 可从 Actions 下载本次产物，**解开外层 artifact 后取单个游戏 ZIP 投稿**。只校验来源可信的自有源码，构建会在本地运行托管核心测试。

4. 在隔离环境使用模拟设备验证该 ZIP 的启动、配置、存档、暂停、结束及断连行为，核对权限和版本。ZIP 必须以 `index.html` 为根，资源使用包内相对路径。`/bridge-api/` 由宿主注入。
5. 按下表选投稿路径。上传、审核、发布是三个不同动作，生产操作需逐款逐版本授权。仓库推送不会自动上架，不会发布客户端。

| 情况 | 操作 |
| --- | --- |
| 已有官方保留 ID、未指定社区作者 | 按 PC 仓 `docs/guides/GAME_REVIEW.md` 使用 `review.py stage`，指定 ZIP、ID、版本、源包摘要。重新 inspect、核对修订和包内容后再单独批准。 |
| 新 ID | 在游戏站用官方首发账号提交单个 ZIP，确认服务端配置允许该管理员账号发布官方游戏。不能用 stage 创建新 ID。 |
| 有作者的 ID | 由原作者或有权限的管理员按站点规则更新；不得更换作者或默认升级为官方。 |

审核后检查公开目录中 `official`、`test`、版本、兼容性和**正式包**摘要。平台重打包后，正式摘要与源 ZIP 摘要可能不同。验证 PC 和手机从站点安装、离线复开及回退。需要联网的玩法仍需网络。

## 最低客户端版本

| 字段 | 谁读 | 说明 |
| --- | --- | --- |
| `minClientVersion` | 旧客户端 | 单一版本号，PC 和手机都按它判断。需要拦住旧客户端时，填两端里较严的那个。 |
| `minClientVersions` | 新客户端 | `{"desktop": "x", "mobile": "y"}`，按本端的键判断，缺键视为不限。新客户端看到这个对象就忽略 `minClientVersion`。 |

版本号形如 `1.0.68` 或 `1.0.45-beta.3`，`pack.py` 会校验格式和键名。只改这些字段也要升游戏版本号。例：斗地主 1.1.1 填 `"minClientVersion": "1.0.68"` 和 `"minClientVersions": {"desktop": "1.0.45-beta.3", "mobile": "1.0.68"}`。

## 测试

```sh
npm ci
npm test          # jest（tests/）+ node --test tools/safety.test.cjs
```

- `tests/` 是从客户端仓库迁来的游戏逻辑测试，按 `games/<id>/` 引用源码，只依赖本仓。宿主注入的 `/bridge-api/game-i18n.js` 副本放在 `tests/host/`，设备类型元数据快照放在 `tests/fixtures/`。
- `tests/packagedCores.test.js` 对每款托管游戏跑一遍 `compile.cjs`，分别按 PC 和手机方式加载产物，并和源码对拍。
- 部分用例要用真实 PC 宿主（`GameHostService`、`gameCoreResolver`），默认跳过。本地联调时指向 PC 后端运行：`PC_BACKEND_DIR=../control-panel/backend npx jest`。宿主契约本身由客户端仓库的测试负责。
- 斗地主的可维护源码在 `sources/doudizhu-room/`（TypeScript + Bun，含玩法测试和三端联机测试）。`games/doudizhu-room/` 是它的构建产物，改玩法时改源码后重新构建并一起提交：

```sh
cd sources/doudizhu-room
bun install --frozen-lockfile
bun run typecheck && bun test
bun scripts/build.ts   # 输出到 games/doudizhu-room，CI 会检查产物与提交一致
```

- 词库和语音素材工具：`tools/vocab-bank/`（输出默认 `games/vocab-game/banks`）、`tools/indextts/`（输出到 `games/rc-car/voices`）。

## 迁移边界

- 所有游戏只在本仓维护，经游戏站发布。PC（control-panel）和手机（control_panel_mobile）仓库不再存放游戏源码和游戏逻辑测试，只在发版 CI 从站点拉官方包内置作离线基线，客户端只留宿主契约测试和最小假游戏包。
- 起点为 `control-panel@3ba172d` 的 10 款正式游戏及历史随附 `surge-edging`，另含 `control_panel_mobile@3647dc4b` 的斗地主和房间 SDK。保留词库许可证和第三方代码声明。
- 2026-12-20 补迁：`device-control` 1.0.6（`control-panel` develop，测试游戏，站点标记 `test`，不内置；`devices` 为空，靠宿主 `getDevices` 列出全部在线设备并允许按物理 ID 调用，手机端须补齐这两点才可用）；`breath-tide` 1.2.0（`control-panel` 分支 `feat/hx01-breath-game` 提交 `6190735`，新 ID，需 HX01 呼吸传感器）；对应游戏逻辑测试（含 `pressureEdgingV2Core`、`surgeEdgingCore`）与 `tools/vocab-bank`、`tools/indextts`；斗地主源码与测试从 `control_panel_mobile` 的 `packages/doudizhu-game` 迁到 `sources/doudizhu-room/`，构建产物与站点 1.1.0 的 `game.js` 逐字节相同。
- `pressure-edging-v2`、`surge-edging` 的核心及依赖已随游戏迁移。`surge-edging` 站点归属非官方（作者 DK），不能用本仓源码覆盖原作者；1.4.6 由管理员代发，作者不变，两端内置脚本对该 ID 加白名单。斗地主依赖 RoomAPI，先验证目标客户端支持再上架。目录中的源码不代表发布资格。
- `heart-rate-trainer` 的历史官方特例只覆盖原始 1.0.0 固定摘要，后续版本须先核实作者及官方发布资格，不得直接套用特例。源码 1.0.1 与站点 1.0.0 的差别只有 `index.html` 和 `game-core.js` 里的版本号，玩法相同，所以不发布 1.0.1：发了会失去 1.0.0 固定摘要带来的官方身份，换不来任何改动。以后真有逻辑修改时再一并处理发布资格。
- 遥控车以 PC 修复提交 `7bfc9ec` 和站点 1.0.3 为基线。首次独立发行候选为 1.0.4，禁止投稿早期迁移快照中的同号 1.0.3。
- 站点正式发布后，客户端可单独更新。下次客户端发版按目标版本取一次站点快照，自动内置兼容、可缓存的官方非测试稳定包。历史内置版只作离线基线，不再作为日常游戏开发入口。未经双端验收不要删除基线。
