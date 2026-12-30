# radar-hunt 测试文档

- 游戏 ID：radar-hunt
- 游戏版本：1.0.0
- 所需设备：跳蛋（`strength`，必需）；电击设备（`shock`，可选）；自动锁（`lock`，可选）
- 平台能力（预留，未接入时用 `game.action pos` 与虚拟事件代替）：本机定位（`selfM` / `selfS` 的 latitude / longitude / accuracy）、本机接近（`near`，平台暂未实现，未收到非 seed 的 `near` 事件时抓到走「待 M 确认」流程）、跑动（`running`，平台暂未提供，跑动保护为实验项、本版不生效）、本机触觉（被扫描/围栏提示）
- 测试方式：`node --test tests/radarHuntCore.test.js`（纯逻辑单测）、虚拟设备 / 双机联调
- 时间允许误差：±300ms（核心按 80ms tick、强度渐变 200ms、距离窗口 5 个采样）
- 运行说明：M = 执行端（Host，跑 `game-core.js` 并连设备），S = 控制端（Remote，只看快照、发 `game.action`）。核心状态全在宿主后端，不在 WebView 里。

## 整体玩法原则

- P1：**距离分档**：两人距离 > 静默距离（默认 200m）完全不震；200～120m 为间隔震动（每下 0.6 秒、强度固定 `baseVibePct`，间隔随距离从 `intervalMaxSec` 连续缩到 `intervalMinSec`）；< 120m 为持续震动，强度从 `baseVibePct` 随距离连续升到 `maxVibeDistM`（默认 5m）处 100%（`strengthCurve` 可选线性 / 越近越快）。所有百分比相对 M 的震动上限 `vibeMaxPct`。
- P2：**平滑**：距离取最近 5 次采样滑动平均；持续震动强度每 200ms 向目标渐变（不跳变）；间隔段进入持续段时从 `baseVibePct` 衔接。
- P3：**电击默认关闭**：`shockEnabled=false` 时任何来源都不发电击（含进入提醒、距离定时、出界、干扰、惩罚）。电击电压取 M 设定 `shockVoltage`，硬上限 36V（参数与 action 都钳制）；所有 `device.shock` 都带 `durationMs`，到期由核心显式发 `device.shock-stop`。
- P4：**进入提醒**：首次进入持续震动起点（默认 120m）电一次 `entryReminderMs`（默认 1s）；默认每局一次，`entryReminderRepeat=true` 时回到 120+30=150m 外重新武装。
- P5：**定时电击**：持续震动起点～近段距离（默认 120～60m）每 `farShockIntervalSec`（10s）电一次；近段距离以内（< 60m）每 `nearShockIntervalSec`（5s）电一次，单次 `shockDurationMs`（0.5s）。跑动保护为**实验项**：依赖 `running` 信号，平台暂未提供，本版不生效；核心仍保留逻辑（收到 `running=true` 时跳过定时电击），参数 `runGuard` 保留但默认不作为安全依据。**安全说明：任何时刻 M 点【停止】即全停（不依赖语音/安全词）。**
- P6：**扫描**：S 扫描返回 M `scanDelaySec`（60s）前的位置，相对 S 的方位角与距离、误差圈；冷却 `scanCooldownSec`（120s）、每局 `scanMaxCount`（8 次）。最后 5 分钟（剩余狩猎时间 ≤ 5 分钟）延迟与冷却减半。扫描后快照产生 `scanPing`（M 手机震动提示用）。
- P7：**干扰**：震动干扰在 `jamVibeSec`（15s）内每 400ms 在 30%～100% 之间随机跳变，冷却 45s；电击干扰在 `jamShockWindowSec`（10s）内随机电 `jamShockCount`（3）次、每次 `shockDurationMs`，冷却 90s，M 未开电击时拒绝。两种冷却独立、同一时间只能生效一种；电击干扰期间暂停距离定时电击，结束后恢复计时。干扰在任何距离都可用。
- P8：**围栏**：以 M 首次位置为圆心、`fenceRadiusM`（250m）为半径。距边界 `fenceWarnDistM`（30m）内产生 `fencePing(warn)`。连续在界外 `outOfBoundsGraceSec`（15s）才确认出界（定位误差 > `gpsAccuracyLimitM` 40m 时冻结判定）；出界后跳蛋 100% 持续震动、每 `outOfBoundsShockIntervalSec`（5s）电击、S 可见 M 实时位置；回到界内立即停；确认出界持续 `outOfBoundsLoseSec`（120s）判 S 胜进入惩罚。
- P9：**暂停**：M 每局 `pauseMaxCount`（2）次，每次最长 `pauseMaxSec`（180s，到点自动恢复）。暂停期间所有输出立即停止、双方冻结、计时顺延、快照隐藏距离档/扫描结果/位置；S 的操作被拒绝。恢复时不顺延最后定位时间戳（位置新鲜度按真实时间算，暂停超过 `gpsStaleSec` 恢复即判 GPS 失效，不复活旧定位、不基于旧距离发电击/震动）。`unlockOnPause=true` 时暂停开锁；M 手动恢复会重新上锁，**暂停超时自动恢复不自动重新上锁**，保持开锁并置 `lockNeedsRelock=true`、`lockWarning=manual-relock`，需 M 发 `lock`（仅 host 来源）重新上锁。
- P10：**自动锁**：开局电量未知时不立即上锁，等待电量上报再决定（`lockWarning=battery-unknown`）；拿到电量后全部 ≥50 才发 `device.lock{open:false}`，任一 <50 不上锁并标 `lockWarning=low-battery`。多把锁按 `deviceId` 分别记录电量（快照 `locks[]`，`lockBattery` 为已知最低值），任一 <50 视为不满足；锁上后某把锁掉到 <50 立即开锁并提示。进入集合、M 停止、`stop()`、GPS 持续失效结束等最终结束一律发 `open:true` 并 `device.stop-all`（设备蓝牙断连不在此列，见 P22）；下发 `open:true` 后若已知锁未回报 `open=1`，保持 `lockUnconfirmed=true`、`lockWarning=unlock-unconfirmed`，运行中每 1 秒重试（结束后由宿主重连补偿），不谎报已开锁。M 可用 `lock` 手动上锁（低电量拒绝）。
- P11：**阶段**：`hiding`（躲藏，默认 3 分钟）→ `hunt`（狩猎，默认 30 分钟）→ 时间到 M 胜；抓到 / 出界判负 → S 胜进入 `punish`（默认 60s，S 手动电击，每次 1s、间隔 ≥3s、最多 10 次）→ `gather`；M 按停止直接进 `gather`（不惩罚）。`gather` 阶段所有输出停、锁开、位置双向共享、扫描无冷却无延迟实时返回 M 位置；任一方 `gathered`、接近（预留 `near` 持续 3 秒）或超 `gatherMaxMin`（10 分钟，0 不限时）→ `ended` 并清空位置记录。
- P12：**安全兜底**：`stop(nowMs, reason)`、M 手动停止、正常结束（抓到/出界判负/集合完成/超时）与 GPS 持续失效结束必发 `device.stop-strength`、`device.shock-stop`、`device.lock{open:true}`、`device.stop-all`，并清空位置历史；设备蓝牙 `device-event disconnected` **不再调用 `stop()`**（见 P22）。
- P13：**GPS 失效**：M 或 S 位置超过 `gpsStaleSec`（默认 10s）未更新视为 GPS 失效（与设备蓝牙断连独立）：全局停止一切震动与电击（距离/出界/进入提醒/震动干扰/电击干扰/惩罚电击），立即显式 `stop-strength`/`shock-stop`，快照 `gpsStale=true`、`gpsStaleWho` 标出；失效期间冻结比赛倒计时（躲藏/狩猎/惩罚/集合）与出界判定计时，S 的 `scan`/`jam-*`/`caught`/`punish-shock` 返回 `GPS_STALE`；任一方持续失效超 3 分钟 → 无胜负结束（`endReason=gps-stale`、`winner=null`、`gpsStaleTimeout=true`），发 `stop-all` 并开锁；位置恢复后重置电击计划并强制最小断电间隔，不基于旧距离立即电击。
- P14：**来源授权**：一律看宿主注入的 `payload._origin`（`host`=执行端本机 M，`remote`=控制端 S；读不到 `_origin` 按最严格的 `remote` 处理），`payload.who` 仅用于显示/定位来源，不参与授权。S 专属（仅 remote）：`scan`、`jam-vibe`、`jam-shock`、`caught`、`punish-shock`；M 专属（仅 host）：`set-shock-enabled`、`set-shock-level`、`set-vibe-max`、`set-run-guard`、`request-pause`、`request-resume`、`confirm-caught`、`lock`、`stop`；双方可用：`pos`、`gathered`（`pos` 的 `who` 必须与来源一致，S 不能伪造 M 位置）。`setParams(params, origin)`：远程（`_origin !== host`）不能修改 M 随时四项（`shockEnabled`/`shockVoltage`/`vibeMaxPct`/`runGuard`），只允许未运行时改开局级参数，运行中远程一律拒绝；宿主需显式传 `host`/`remote` 或注入 `params._origin`。非法来源/组合返回 `INVALID_ORIGIN` 并写入快照 `lastError`。
- P15：**seed 基线**：开局 `seed:true` 的 device-property 事件只建立基线（锁电量、初始位置、接近、跑动），不触发任何电击、震动或抓到判定；设备曾被标记 offline 后，重连时到达的首个 `seed:true` 属性会标记在线并触发一次输出重同步（见 P22）。
- P16：**无蓝牙抓到确认**：核心记录 `proximitySeen`（本局收到过任何非 seed 的 `near` 事件即为 `true`，快照 `caught.bluetooth`）。
  - `proximitySeen=true`：保持原蓝牙逻辑——S 点 `caught` 需 `near=true` 才开始判定，持续 `caughtNearSec`（3s）后 S 胜；不在附近返回 `NOT_NEAR` 并进入冷却。
  - `proximitySeen=false`：S 点 `caught` 不再要求 `near`，直接进入「待 M 确认」：快照 `caught.pendingConfirm=true`、`caught.pendingRemainingMs` 从 30000 递减；期间再点 `caught` 返回 `CAUGHT_PENDING`。
  - M 用 `confirm-caught {who:'m', accept:true|false}` 确认（仅 `who='m'` 允许，暂停中返回 `PAUSED`，无待确认返回 `NO_CAUGHT_PENDING`，`accept` 非布尔返回 `INVALID_VALUE`）：`accept=true` → 抓到，S 胜进入惩罚/集合；`accept=false` → 取消并进入 `caughtCooldownSec`（10s）冷却。
  - 30 秒未确认自动取消并进入冷却（日志 `caught-cancel reason=timeout`）；待确认期间若 GPS 测得距离 > 30 米且两端位置都新鲜（未 `gpsStale`），自动拒绝并进入冷却（日志 `caught-cancel reason=too-far`，`level=warn`）；GPS 失效时不按距离自动拒绝。
  - S 视图待确认时显示「等待 M 确认」并禁用抓到按钮；无蓝牙时抓到按钮说明为「点按后等 M 确认」（不提 2 米）。M 视图待确认时顶部显示醒目确认卡片「S 说抓到你了」+「确认被抓」「没抓到」两个按钮与剩余秒数。
- P17：**电击最小断电间隔**：`shockMinGapMs` 默认 800ms（下限 500ms，参数越界被钳制），任何两次电击之间（距离/出界/进入提醒/干扰/惩罚）强制断电不小于该间隔；同一 tick 不得 stop 后立刻再 shock，每次电击后至少有一个 tick `shockActive=false`。
- P18：**震动上限立即钳制**：`set-vibe-max` 或 host `setParams` 调低 `vibeMaxPct` 时立即把当前输出钳到新上限并下发 `set-strength`；通过 `setParams` 关闭 `shockEnabled` 复用关闭 action 逻辑，立即 `shock-stop` 并取消电击干扰。
- P19：**围栏抗漂移**：GPS 失效或精度不足（`acc > gpsAccuracyLimitM`）时冻结 `outSinceMs`/`outLoseAtMs`（不推进）、停止出界电击；只有连续新鲜且够精度的界外定位才累计出界。
- P20：**快照脱敏与扫描**：`snapshot('remote')`（S 视图）不含 `shockVoltage`、`vibeMaxPct`、`runGuard`、`vibStrength`/`vibPct`、`lockBattery`/`locks`、坐标（`mPos`/`sPos` 为 null，仅 `hasMPos`）、精确距离（`distM`/`live.distM`/`scan.last.distM` 近似到 10 米）、敏感日志明细（电压/坐标/距离/参数变更）；M 视图（默认 `snapshot()` 或 `snapshot('host')`）保留完整细节。扫描时若位置历史最早一条仍晚于 `now - delay`，拒绝 `NO_EARLIER_POSITION`（提示“暂无更早位置”），不消耗次数、不进冷却、不返回过新位置。
- P21：**间隔转持续强制下发**：从间隔震动段切到持续震动段时强制发一次起始强度（`baseVibePct` 对应值），不因去重跳过，确保设备真收到 `set-strength`。
- P22：**设备蓝牙断连与重连**：收到 `device-event {role, deviceId, name:'disconnected'|'disconnect'|'offline'}` 时仅把对应设备槽（`toy`/`shock`/`restraint`）标记 `online=false`，**不结束游戏、不改变 phase、不暂停/顺延任何计时、不主动下发 stop/stop-all/开锁**；比赛/惩罚/集合计时照常推进，逻辑输出意图（`vibStrength`/`shockActive`/`locked`）保持不变，只是物理上暂时发不出去。重连时宿主会为该设备补发 `seed:true` 属性事件：核心把该槽标记 `online=true` 并强制重新同步一次当前应有状态——`toy` 下发当前强度 `device.set-strength`（应为 0 或 GPS 失效时下发 `stop-strength`）、`shock` 若逻辑电击仍有效则按剩余时长重发 `device.shock`，否则下发 `shock-stop`、`restraint` 若仍处于应锁（`locked=true`）则重发 `device.lock{open:false}`，否则重发 `open:true`。自动锁断连期间保持 `locked` 应锁状态不变，不把断连当成已开锁、不谎报 `lockUnconfirmed`；最终结束/手动停止仍照常全停开锁。快照增加 `devices.{toy,shock,restraint}.online`、`devices.*.offlineSec`、`anyDeviceOffline`、`deviceReconnectHint`（断连超过 `deviceReconnectHintSec` 默认 10s 仅加强提示，**绝不因断连时长自动结束**）。M 视图显示「设备重连中…（离线设备名）」与状态行，S 视图提示「M 设备重连中…」，均不影响玩法。GPS 持续失效 3 分钟结束逻辑与设备断连独立，断连期间仍照常触发；断连期间 M 点【停止】仍立即全停、开锁、`stop-all`。

## 观察项

- 快照字段（M 视图）：`phase`、`paused`、`zone`（hunt 期：`silent` / `far` / `mid` / `near` / `veryNear` / `out` / `stale`）、`gpsStale` / `gpsStaleWho` / `gpsStaleTimeout` / `gpsStaleRemainingMs`、`devices`（`toy`/`shock`/`restraint` 各自 `{online, offlineSec}`）/ `anyDeviceOffline` / `deviceReconnectHint`、`locked` / `lockWarning` / `lockNeedsRelock` / `lockUnconfirmed` / `lockBattery` / `locks[]`、`vibStrength`（0..255）、`vibPct`、`shockActive`、`shockVoltage`、`scan.*`、`jamVibe.*`、`jamShock.*`、`fence.*`、`caught.*`（`armed`、`pendingConfirm`、`pendingRemainingMs`、`cooldownRemainingMs`、`near`、`bluetooth`）、`punish.*`、`gather.*`、`distM`（仅集合阶段）、`hasMPos`、`mPos` / `sPos`（集合阶段；出界时只给 `mPos`）、`scanPing`、`fencePing`、`lastError`、`logs`。S 视图（`snapshot('remote')` / remote action 结果）按 P20 脱敏。
- 设备下行：`device.set-strength{role:'toy',value}`、`device.stop-strength{role:'toy'}`、`device.shock{role:'shock',voltage,durationMs}`、`device.shock-stop{role:'shock'}`、`device.lock{role:'restraint',open}`、`device.stop-all`。
- 页面：M 视图（待确认抓到卡片「S 说抓到你了」+「确认被抓」/「没抓到」、当前刺激状态、电击开关与 0-36 滑条、震动上限、跑动保护（实验，本版不生效）、暂停、停止、阶段倒计时、设备连接状态行（全部在线 / 重连中：设备名，超过 `deviceReconnectHintSec` 追加「已断开较久，请检查蓝牙」）、设备重连中横幅、GPS/围栏/锁状态与手动【上锁】按钮、GPS 失效倒计时/无胜负横幅）；S 视图（大号距离档、扫描按钮与雷达结果、两种干扰带冷却、抓到（无蓝牙显示「点按后等 M 确认」/待确认显示「等待 M 确认」）、惩罚电击、集合；设备断连时横幅提示「M 设备重连中…」，玩法不受影响）。安全说明：随时点【停止】全停。
- 定位入口：页面暴露 `window.reportPosition(lat, lon, acc)`（S 端发 `who:'s'`，M 端发 `who:'m'`），以及 `window.RadarHunt.getSnapshot()`；页面不调用 `navigator.geolocation`。

## 公共准备

- 单测：`node --test tests/smHuntCore.test.js` 或 `npm test`（Jest + node --test）。
- 虚拟设备：映射 `toy`（任意 `strength` 设备）、`shock`（`shock`）、`restraint`（`ZIDONGSUO`，开局上报 `battery` 属性，如 80 / 30）。
- 位置注入：`game.action {type:'pos', who:'m'|'s', lat, lon, acc}`，或 device-property `role:'selfM'/'selfS'` 的 `latitude` / `longitude` / `accuracy`；建议每 2 秒一次。
- 缩短周期的测试参数示例：

  ```
  hideMin=1, huntMin=10, shockEnabled=true, shockVoltage=15, vibeMaxPct=100,
  fenceRadiusM=250, silentDistM=200, continuousStartM=120, nearDistM=60, maxVibeDistM=5,
  outOfBoundsGraceSec=15, outOfBoundsLoseSec=120, gpsStaleSec=10, deviceReconnectHintSec=10, shockMinGapMs=800, punishSec=10,
  scanDelaySec=60, scanCooldownSec=120, scanMaxCount=8
  ```

- 距离换算：纬度 1° ≈ 111194.9 米（`M_PER_DEG = 6371000 * π / 180`），测试可用同经度不同纬度表示距离。

## 测试场景

### T01：距离档与震动

- 验证原则：P1、P2
- 当前状态：狩猎期，电击关。
- 输入变化：M 固定在 (0,0)，S 依次置于 220m、160m、100m、50m、10m、3m，每次位置注入 5 次让滑动平均稳定，并每 2 秒刷新位置。
- 预期状态：`zone` 依次 `silent`、`far`、`mid`、`near`、`veryNear`、`veryNear`。
- 预期输出：220m 无 `set-strength`/`stop-strength` 震动输出；160m 间隔脉冲：每下 `set-strength{value:77}`（30%×255）持续 600ms 后回 0，间隔按距离连续（160m≈5.75s，200m=10s，120m=1.5s）；100m 持续震动目标 ≈108（42.2%），200ms 渐变不跳变；50m ≈179（70.4%）；3m =255；强度随距离减小单调升高。
- 违规条件：>200m 有震动；间隔不随距离变化；持续段强度跳变或超过 `vibeMaxPct` 上限。

### T02：进入 120 米提醒与定时电击

- 验证原则：P3、P4、P5
- 当前状态：狩猎期，`shockEnabled=true`，`shockVoltage=15`。
- 输入变化：S 从 150m 进入 100m（保持）；随后进入 50m（保持）；再回到 150m 外再进入（`entryReminderRepeat=false`）。
- 预期输出：首次进入 120m 内发一次 `device.shock{voltage:15,durationMs:1000}`；100m 期间每 10 秒一次 `{voltage:15,durationMs:500}`；50m 期间每 5 秒一次 `{voltage:15,durationMs:500}`；到期都有 `shock-stop`；第二次进入不再提醒。
- 违规条件：重复进入提醒（未开 repeat）；间隔不符；缺 `durationMs`；shock 后无 stop。

### T03：电击开关与电压上限

- 验证原则：P3、P14
- 当前状态：狩猎期，默认 `shockEnabled=false`。
- 输入变化：距离 50m 持续 30 秒；S 发 `jam-shock`；M 发 `set-shock-enabled{enabled:true}`、`set-shock-level{value:50}`；M 发 `set-shock-level{value:-5}`。
- 预期输出：关闭时无任何 `device.shock`，`jam-shock` 返回 `SHOCK_DISABLED` 并写入 `lastError`；开启后电压被钳到 36（快照 `shockVoltage=36`，下一次电击 `voltage:36`）；-5 钳到 0。
- 违规条件：关闭时出电击；电压超过 36。

### T04：扫描延迟、冷却与次数

- 验证原则：P6
- 当前状态：狩猎期已过 60 秒，M 沿纬度向北移动，每 2 秒一个位置。
- 输入变化：S 在 t 发 `scan`；立刻再发 `scan`；等冷却后再扫至 8 次；进入最后 5 分钟后扫描。
- 预期输出：第一次成功返回 60 秒前的 M 位置（`scan.last.delaySec=60`、`ageMs≈60000`、相对 S 的 `bearingDeg`/`distM`、`accuracyM`），`scanPing.seq` 递增；冷却内返回 `SCAN_COOLDOWN`（冷却 120s）；8 次后返回 `SCAN_EXHAUSTED`；最后 5 分钟 `delaySec=30`、`cooldownSec=60`。
- 违规条件：冷却内可扫；次数超限；最后 5 分钟未减半；返回实时位置（非集合阶段）。

### T05：两种干扰

- 验证原则：P7
- 当前状态：狩猎期，`shockEnabled=true`，距离 150m（静止）。
- 输入变化：S 发 `jam-vibe`；期间再发 `jam-shock`；15 秒后 45 秒冷却内再发 `jam-vibe`；冷却后发 `jam-shock`。
- 预期输出：`jam-vibe` 生效 15 秒，期间每 400ms 一条 `set-strength`，值在 30%～100%×`vibeMaxPct` 间（`random=0.5` 时为 65%→166）；生效中发 `jam-shock` 返回 `JAM_ACTIVE`；冷却内 `JAM_VIBE_COOLDOWN`；`jam-shock` 在 10 秒窗口内电 3 次（`random=0.5` 约 1.42s / 4.75s / 8.08s），每次 0.5s，冷却 90s，期间距离定时电击暂停，结束顺延。
- 违规条件：两种同时生效；冷却独立被合并；电击干扰在关闭电击时可用；干扰与距离电击叠加。

### T06：围栏与出界

- 验证原则：P8
- 当前状态：狩猎期，M 开局在 (0,0)，`fenceRadiusM=250`，`shockEnabled=true`，`outOfBoundsGraceSec=15`，`outOfBoundsLoseSec=120`。
- 输入变化：M 移到 270m 外（距边界 20m 内）→ 300m 外保持 → 回到 100m；另一轮出界保持超过 15+120 秒。
- 预期输出：270m 时 `fence.warn=true`、`fencePing(kind=warn)`；300m 前 15 秒 `outOfBounds=false`（`pending`），满 15 秒确认出界：`zone='out'`、跳蛋 100% 持续、每 5 秒 `device.shock{voltage:15,durationMs:500}`、快照带 `mPos` 与 `live`、`fencePing(kind=out)`；回界内立即 `outOfBounds=false`、停出界电击；确认出界满 120 秒进入 `punish`（S 胜）。定位误差 `acc>40` 时 `fence.status='lowAccuracy'` 不判。
- 违规条件：15 秒内误判出界；出界未 100% 震动或未电击；回界内仍电击。

### T07：暂停

- 验证原则：P9
- 当前状态：狩猎期，震动中，距离 100m。
- 输入变化：M 发 `request-pause`（`who:'m'`），等待 10 秒后 `request-resume`；重复至 2 次后再发；S 暂停中发 `scan`。
- 预期输出：暂停立即发 `stop-strength` + `shock-stop`，快照 `paused=true`、`zone=null`、`scan.last=null`；S 操作返回 `PAUSED`；恢复后躲藏/狩猎倒计时、冷却、脉冲/电击计时顺延暂停时长；第 3 次 `PAUSE_LIMIT`；暂停超过 `pauseMaxSec` 自动恢复；`unlockOnPause=true` 时暂停发 `lock{open:true}`、恢复发 `lock{open:false}`。
- 违规条件：暂停期间仍出输出；计时未顺延；暂停次数超限。

### T08：GPS 失效停电

- 验证原则：P13
- 当前状态：狩猎期，距离 100m，正在持续震动并已触发进入提醒。
- 输入变化：停止更新 M 或 S 位置超过 `gpsStaleSec`（默认 10s）。
- 预期输出：到阈值立即 `stop-strength`，若正在电击则 `shock-stop`；震动干扰/电击干扰被取消；惩罚电击被停且 `punish-shock` 返回 `GPS_STALE`；快照 `gpsStale=true`、`gpsStaleWho` 标明；`zone='stale'`；倒计时与出界计时冻结；失效期间不再发电击/震动；位置重新上报后恢复距离反馈且不基于旧距离立即电击。
- 违规条件：失效后仍有震动或电击；快照未标出；倒计时未冻结。

### T09：自动锁

- 验证原则：P10、P15
- 当前状态：开局。
- 输入变化：A）第一步带 seed `battery=80`；B）第一步带 seed `battery=30`；C）不带 battery；D）结束后 `stop()` 或进入集合；E）`device-event disconnected`（role=restraint）。
- 预期输出：A/C 第一步发 `device.lock{role:'restraint',open:false}`、`locked=true`；B 不上锁、`lockWarning='low-battery'`；无电量事件时等待电量再决定（`lockWarning=battery-unknown`）；进入集合/`stop()` 发 `lock{open:true}`，集合与 `stop()` 发 `device.stop-all`；未收到 `open=1` 回报时 `lockUnconfirmed=true`、`lockWarning=unlock-unconfirmed` 并每秒重试；E 断连时**不开锁、不结束**，`locked` 保持 `true`，`devices.restraint.online=false`，重连 seed 后重发 `device.lock{open:false}`；`useLock=false` 不开锁。
- 违规条件：低电量仍上锁；电量未知立即上锁；结束/停止未开锁或未发 `stop-all`；未确认却显示已开锁；断连被当成已开锁或结束本局。

### T10：集合与结束

- 验证原则：P11、P12
- 当前状态：S 胜进入惩罚并结束，或 M 发 `stop`。
- 输入变化：在 `gather` 中 S 多次发 `scan`；M 或 S 发 `gathered`；另一轮等待 `gatherMaxMin` 超时。
- 预期输出：进入 `gather` 时输出停、锁开、`stop-all`，快照含 `mPos`/`sPos`/`distM`；`scan` 无冷却无延迟返回实时位置（`live=true`、`delaySec=0`）且不消耗次数；`gathered` 或超时后 `phase='ended'`、`ended=true`、位置与历史清空。惩罚阶段 S `punish-shock` 每次 1s、间隔 ≥3s、最多 `punishMaxShocks` 次。
- 违规条件：集合中扫描仍受冷却限制；结束仍共享位置或未清空历史。

### T11：seed 事件不误判

- 验证原则：P15
- 当前状态：开局第一步收到 `seed:true` 的 `battery`、`selfM`/`selfS` 位置、`near=true`、`running=true`。
- 预期输出：只建立基线，不发电击/震动、不立即抓到、不立即出界；锁按电量决定（有电量且 ≥50 才上锁）；位置成为围栏圆心与距离基线；`caught.bluetooth=false`（seed 的 `near` 不算收到过 `near`）。
- 违规条件：seed 事件触发任何输出或判负；seed 的 `near=true` 让 `proximitySeen` 变 `true`。

### T12：无蓝牙抓到确认

- 验证原则：P16、P14
- 当前状态：狩猎期，全程不发送非 seed 的 `near` 事件（`caught.bluetooth=false`），S 与 M 距离 ≤30m（如 10m），位置每 2 秒刷新。
- 输入变化与预期输出：
  1. S 发 `caught`：返回成功，快照 `caught.pendingConfirm=true`、`pendingRemainingMs≈30000`、`caught.armed=false`，阶段仍 `hunt`；S 页面抓到按钮禁用并显示「等待 M 确认」，M 页面顶部出现确认卡片「S 说抓到你了」与剩余秒数；期间再发 `caught` 返回 `CAUGHT_PENDING`。
  2. M 发 `confirm-caught {accept:true}`：立即抓到，`phase='punish'`（或配置无惩罚时 `gather`）、`winner='s'`，日志 `caught-confirm`；M 页面卡片消失。
  3. 另起一局，S 点 `caught` 后 M 发 `confirm-caught {accept:false}`：取消并进入冷却（`caught.cooldownRemainingMs>0`，日志 `caught-deny`），冷却内 S 再点返回 `CAUGHT_COOLDOWN`，冷却后可再点。
  4. 另起一局，S 点 `caught` 后不确认：满 30 秒自动取消并进入冷却，日志 `caught-cancel reason=timeout`。
  5. 另起一局，S 点 `caught`（10m）后把 S 移到 50m 并刷新位置：下一个 tick 自动拒绝并进入冷却，日志 `caught-cancel reason=too-far`（`level=warn`、`distM>30`）；若此时 GPS 已失效（超过 `gpsStaleSec` 未更新）则不按距离自动拒绝。
  6. 权限：`who='s'` 或缺 `who` 发 `confirm-caught` 返回 `INVALID_WHO`；无待确认时 M 发返回 `NO_CAUGHT_PENDING`；`accept` 非布尔返回 `INVALID_VALUE`；暂停中发返回 `PAUSED`；被拒后待确认状态保留。
  7. 有蓝牙回归：发送非 seed 的 `near=false` 后 `caught.bluetooth=true`，S 在远处点 `caught` 返回 `NOT_NEAR` 并冷却（不进入待确认）；`near=true` 时点 `caught` 开始 3 秒判定，保持 3 秒后 S 胜。
- 违规条件：无蓝牙时点抓到返回 `NOT_NEAR` 或无法被抓到；待确认期间重复确认/非 M 确认生效；超时或距离 >30m 未取消；GPS 失效时误按距离拒绝。

### T13：来源授权与 setParams

- 验证原则：P14
- 当前状态：未开始与运行中分别测试。
- 输入变化与预期输出：
  1. 远程（`_origin=remote` 或缺 `_origin`）调用 `setParams({shockEnabled:true, shockVoltage:36, vibeMaxPct:10, runGuard:false})`：拒绝 `INVALID_PARAMS`，配置不变；即使 payload 伪造 `_origin:'host'` 而宿主显式传 `remote` 也拒绝。
  2. 未运行时远程 `setParams({hideMin:2, fenceRadiusM:300})`：允许；运行中远程改任何参数：拒绝。
  3. 远程用 `who:'m'` 伪造调用 `set-shock-enabled`/`set-shock-level`/`set-vibe-max`/`set-run-guard`/`request-pause`/`confirm-caught`/`lock`/`stop`：一律 `INVALID_ORIGIN`；缺 `_origin` 的 M 专属 action 同样拒绝；host 来源调用 S 专属 action 也 `INVALID_ORIGIN`。
  4. 远程 `pos` 伪造 `who:'m'`：`INVALID_WHO`（S 不能伪造 M 位置）。
- 违规条件：远程能开电击/改电压/改震动上限/改跑动保护/暂停/停止/确认抓到/上锁。

### T14：GPS 失效全局停机与 3 分钟结束

- 验证原则：P13、P9
- 当前状态：狩猎期（电击/干扰/惩罚各测一轮），锁已上锁。
- 输入变化与预期输出：
  1. 默认阈值 10s：停止位置更新，9.9s 仍正常，超过 10s 即 `gpsStale=true`，`stop-strength`/`shock-stop` 显式下发，震动干扰/电击干扰取消，惩罚电击被打断；S 操作返回 `GPS_STALE`；期间无任何 `set-strength`/`shock`。
  2. 失效期间狩猎/躲藏/惩罚倒计时与出界 `loseRemainingMs` 冻结，`gpsStaleRemainingMs` 递减。
  3. 持续失效满 3 分钟：`phase=ended`、`endReason=gps-stale`、`winner=null`、`gpsStaleTimeout=true`，发 `device.stop-all` 与 `device.lock{open:true}`，快照 `locked=false`、位置清空。
  4. 恢复位置：`gpsStale=false`，重置电击计划并强制最小断电间隔，不基于旧距离立即电击。
- 违规条件：失效期间仍有输出；计时未冻结；3 分钟未结束/未开锁/未 stop-all。

### T15：暂停恢复、自动锁确认与电击间隔

- 验证原则：P9、P10、P17、P18
- 输入变化与预期输出：
  1. 暂停 8s（> `gpsStaleSec=5`）期间位置时间戳不变；恢复后不刷新位置即 `gpsStale=true`，无旧距离电击/震动；重新上报位置后恢复。
  2. `unlockOnPause=true` 暂停超时自动恢复：保持开锁、`lockNeedsRelock=true`、`lockWarning=manual-relock`，不自动 `lock{open:false}`；M 发 `lock` 后 `locked=true`、`lockNeedsRelock=false`。手动 `request-resume` 仍重新上锁。
  3. 电击干扰 + 距离/出界电击连续触发：任意两次 `device.shock` 之间至少一次 `shock-stop` 且间隔 ≥ `shockMinGapMs`（默认 800ms，参数下限 500ms）；每次电击后至少一个 tick `shockActive=false`。
  4. `set-vibe-max` 调低上限或 host `setParams({vibeMaxPct})`：当前 `vibStrength` 立即 ≤ 新上限并下发 `set-strength`；host `setParams({shockEnabled:false})` 立即 `shock-stop`。
- 违规条件：恢复复活旧定位/旧距离电击；超时自动重新上锁；同 tick 停后立刻再电；上限调低后仍超限输出。

### T16：快照脱敏、扫描历史与围栏抗漂移

- 验证原则：P19、P20、P21
- 输入变化与预期输出：
  1. 集合阶段同时取 `snapshot()`（M）与 `snapshot('remote')`（S）：S 快照无 `shockVoltage`/`vibeMaxPct`/`runGuard`/`vibStrength`/`vibPct`/`lockBattery`/`locks`，`mPos`/`sPos` 为 null（`hasMPos=true`），`distM`/`live.distM`/`scan.last.distM` 近似到 10 米，日志无 `voltage`/`distM`/`lat`/`lon`/`changes` 且消息不含电压；S 来源 action 结果同样脱敏；M 快照保留完整细节。
  2. 狩猎期位置历史最早一条晚于 `now - scanDelaySec`：`scan` 返回 `NO_EARLIER_POSITION`（“暂无更早位置”），`scansUsed` 与冷却不变、`scan.last=null`。
  3. 界外宽限/判负期间精度不足（`acc>40`）：`fence.status=lowAccuracy`，`outSinceMs`/`outLoseAtMs` 冻结、不发出界电击并停止进行中的出界电击；恢复精度后继续累计；只有连续新鲜且够精度才确认出界。
  4. 间隔震动段切到持续段：切换 tick 必须出现 `device.set-strength` 起始强度（`baseVibePct`），即使前一 tick 强度为 0 也不被去重跳过。
- 违规条件：S 快照泄露电压/精确距离/坐标/日志明细；扫描返回过新位置并扣次数；漂移/低精度累计出界；切换持续段未下发指令。

### T17：设备蓝牙断连与重连

- 验证原则：P12、P22
- 当前状态：狩猎期，跳蛋持续震动中、电击设备开启、自动锁已上锁；位置持续刷新。
- 输入变化与预期输出：
  1. 分别发送 `device-event {role:'toy', deviceId, name:'disconnected'}`、`{role:'shock', ...}`、`{role:'restraint', ...}`：本局不结束、`phase` 不变、倒计时继续推进；不产生 `stop-all`/`open:true`；快照 `devices.<slot>.online=false`、`anyDeviceOffline=true`；逻辑 `vibStrength`/`shockActive`/`locked` 保持原值，`lockUnconfirmed=false`。
  2. 断连期间推进超过 `deviceReconnectHintSec`（默认 10s）：`deviceReconnectHint=true`，M 视图横幅「设备重连中…（跳蛋 / 自动锁）」且状态行「重连中：… · 已断开较久，请检查蓝牙」，S 视图横幅「M 设备重连中…」；无论断连多久都不自动结束。
  3. 跳蛋重连（宿主补发 `seed:true` 属性，带该 `deviceId`）：`devices.toy.online=true`、`anyDeviceOffline=false`，本 tick 强制下发当前强度 `device.set-strength{value:当前 vibStrength}`（即使与断连前相同也不被去重）；若当前应为 0 或 GPS 失效则下发 `stop-strength`。
  4. 电击设备重连：若逻辑电击仍有效（`shockActive=true` 且未到期），按剩余时长重发 `device.shock{voltage,durationMs}`；若电击已结束则下发 `device.shock-stop`。
  5. 自动锁重连：若仍处应锁阶段（`locked=true`）重发 `device.lock{role:'restraint',open:false}`；若已开锁则重发 `open:true`。锁断连期间 `locked` 不变成 `false`。
  6. 断连期间 M 点【停止】：立即 `stop-strength`、`shock-stop`、`stop-all`、`lock{open:true}`，进入集合/结束。
  7. 断连期间停止刷新位置超过 `gpsStaleSec` 并持续 3 分钟：仍按 GPS 规则无胜负结束（`endReason='gps-stale'`）、`stop-all` 并开锁，与设备离线互不影响。
- 违规条件：断连结束本局/停计时/主动 stop/开锁；锁断连被当成已开锁；重连后未重新同步当前强度/电击/锁；断连时长触发自动结束。
