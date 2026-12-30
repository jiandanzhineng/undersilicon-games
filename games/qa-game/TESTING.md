# qa-game 测试文档

- 游戏 ID：qa-game
- 游戏版本：1.0.0
- 运行模式：page（DeviceAPI 页面自驱动，无 `runtime: "host"`）
- 所需设备：电击设备（`shock`，必需）；自动锁（`lock`，可选）；跳蛋（`strength`，可选）
- 平台权限：`microphone`、`speech-commands`（PC 与手机双端离线 Zipformer 固定口令 KWS，不可用时自动降级 VAD + `DeviceAPI.speech.transcribe` 或点选）
- 存储方式：本机 `localStorage`（不调用 `DeviceAPI.cloud`，不做云同步）
- 测试方式：`npm test`（含 `tests/qaGameCore.test.js`、`tests/qaGamePage.test.js`、`tests/manifestTestFields.test.js` 与 `node --test tools/safety.test.cjs`）、静态合约审计 `lint_game.mjs --strict`、打包校验 `python -B tools/pack.py qa-game`、双端画面与交互冒烟。
- 时间允许误差：±250ms（答题计时器 100ms tick，电击定时停止与跳蛋连对奖励定时停止均使用独立定时器）。

## 整体玩法原则

- P1：**队列闯关与错题重做**：每轮答题按顺序或乱序依次出题；答对记录完成并推进下一题；选错、单题超时或点击「不会 / 跳过」时，展示正确答案与解析，并在进入下一题时把该题移至队列末尾重做，直到全部题目至少答对一次才算通关。
- P2：**电击惩罚与 30V 安全护栏**：选错或单题超时触发一次电击（`shockVoltage`、`shockDuration`）；点击「不会 / 跳过」默认电击，可在游戏内设置关闭「不会 / 跳过也电击」。高强度许可 `allowUnsafeIntensity` 仅由当前运行宿主显式传入 `true` 授予，不从本机存档继承；缺失或为 `false` 时，实际下发给设备的电压一律钳制在 `10..30V`。
- P3：**连对跳蛋奖励**：接入可选跳蛋后，连续答对达到 `vibeStreak`（默认 3）触发震动；之后每多连对 1 题，强度按 `vibeStrengthStep` 递增（上限 `vibeMaxStrength`），时长按 `vibeDurationStep` 递增（上限 `vibeMaxDuration`）并重新计时；任意答错、超时或跳过立即清零连对并发送 `strength.stop({})`；页面隐藏暂停、急停或结束时立即停震（暂停仅停止输出，保留当前连对计数以便恢复续答）。
- P4：**自动锁与手动开启**：未启用 `manualStart` 时，点击开始答题立即请求 `lock.setOpen({ open: false })` 上锁；启用 `manualStart` 后进入等待页并先保持解锁，仅在前台可见且未暂停/未停机状态下收到自动锁按键消息（`method: 'action', action: 'key_clicked'`）或点击页面「立即开始」才上锁并进入第一题。通关、总时限到期、紧急停止、未捕获异常或页面退出时一律发 `lock.setOpen({ open: true })` 解锁。
- P5：**双端语音与防串题**：开启语音时优先接入 `DeviceAPI.speech.commands`（KWS），兼容回退 VAD + `DeviceAPI.speech.transcribe`；支持口令「第一个」~「第四个」、「继续」、「不认识」。题目序号 `seq` 跨局单调递增，所有语音结果和自动切题定时器均绑定 `seq`，旧题与跨局回调严格丢弃；页面隐藏时停止语音监听、回到前台按需恢复；且游戏绝不调用 `speechSynthesis` 或 `DeviceAPI.speech.speak` 自动朗读题目。
- P6：**多端交互与手机端适配**：PC 支持鼠标点选与键盘快捷键（`1`~`4` 选择、`Enter`/`Space` 下一题、`Esc` 急停）；手机竖屏采用单列全宽自适应折行选项卡片（最小高度 54px、清晰 1~4 序号徽章），遵循 `viewport-fit=cover` 与 `env(safe-area-inset-bottom)`。
- P7：**自定义题库导入与本地持久化**：内置女仆行为规范考核题库（10 题）与通用示例题库（3 题），支持通过本地 JSON 文件或粘贴 JSON 文本导入自定义题库（校验 2~4 个非空选项与合法 `correct` 索引，支持对象及纯题目数组两种格式），所有题库、进度和设置保存在本机 `localStorage`，读取异常时自动降级内存存储。
- P8：**绝对安全停机**：页面隐藏（`visibilitychange`）时暂停计时、阻断等待页后台锁键、停止语音监听并立即停电、停跳蛋；点击紧急停止、按 `Esc`、`pagehide`、`beforeunload` 或未捕获错误时，立即作废当前局并清空题目状态、停止电击与跳蛋、停止语音监听并请求自动锁解锁，停机后所有作答与输出入口全部拦截。

## 观察项

- 首页（`#qa-home`）：当前题库标题、简介、进度条、「开始答题 / 继续答题」「重新开始」「切换题库」、本机统计（已答对 / 错题次数 / 最高连对 / 输入方式）、语音回退提示、自动锁提示。
- 题库管理（`#qa-banks`）：内置题库与自定义题库列表、当前标记、题数与完成进度、删除自定义题库、本地 JSON 文件选择、JSON 文本粘贴导入与格式错误提示。
- 设置页（`#qa-settings`）：每题限时、输入方式（点选/语音）、乱序出题、「不会/跳过」也电击、电击强度与时长、30V 钳制提示。
- 等待页（`#qa-wait`）：`manualStart=true` 时显示等待自动锁按键或点击「立即开始」。
- 答题页（`#qa-play`）：顶部返回/题库名/语音开关/急停按钮、状态芯片（进度、连对、剩余总时间）、单题倒计时进度条、题目卡片与电击闪电状态徽标（`#qa-shock`）、单列 1~4 选项卡片（正确绿、错选红+抖动）、解析反馈区（`#qa-answer`：结果标签、正确答案、`explanation`、自动下一题倒计时、「继续」按钮）、「不会 / 跳过」按钮与语音状态胶囊。
- 结算页（`#qa-done`）：总题数、答对、答错、正确率、用时、最高连对、「再来一轮」「返回首页」。
- 设备下行指令：`shock.start({ voltage })`、`shock.stop({})`、`strength.set({ value })`、`strength.stop({})`、`lock.setOpen({ open })`。

## 公共准备

- 单测：`npm test`（含 `tests/qaGameCore.test.js`、`tests/qaGamePage.test.js`、`tests/manifestTestFields.test.js`）。
- 静态审计：`node scripts/lint_game.mjs games/qa-game --strict`（要求 0 error 0 warning）。
- 虚拟设备（页面调试/冒烟）：映射 `shock`（`shock` 能力），按需映射 `lock`（`lock` 能力）与 `vibrator`（`strength` 能力）。

## 测试场景

### T01：内置题库加载与完整答对通关

- 验证原则：P1、P4、P7
- 当前状态：首次打开游戏，默认选中 `maid-rules`（10 题），`manualStart=false`，映射 `shock` 与 `lock`。
- 输入变化：首页点击「开始答题」，依次选对全部 10 题。
- 预期结果：开局立即调用 `lock.setOpen({ open: false })`；每题答对标绿并展示解析/短暂停顿后自动推进，不触发电击；全部答对后进入 `#qa-done` 结算页，展示正确率与统计，自动停止输出并调用 `lock.setOpen({ open: true })`。
- 违规条件：开局未上锁；答对误触发电击；通关未解锁或进度未保存。

### T02：答错、单题超时与跳过电击及 30V 安全钳制

- 验证原则：P1、P2
- 当前状态：答题页，设置 `shockVoltage=60`、`shockDuration=2`、`allowUnsafeIntensity=false`、`questionTime=10`、`punishUnknown=true`。
- 输入变化：第 1 题选错；等待解析倒计时或点「继续」；第 2 题等待 10 秒超时；第 3 题点「不会 / 跳过」；再关闭 `punishUnknown` 后点一次跳过。
- 预期结果：前三次均触发 `shock.start({ voltage: 30 })`（被钳制在 30V），2 秒后自动 `shock.stop({})`，且错题排回队尾；打开解析面板展示正确答案与 `explanation`；关闭 `punishUnknown` 后跳过不电击。将 `allowUnsafeIntensity=true` 后再选错才允许下发 `60V`。
- 违规条件：`allowUnsafeIntensity=false` 时下发超过 30V；电击到期未 `shock.stop`；错题被直接算作已完成。

### T03：连对跳蛋奖励递增与断连即停

- 验证原则：P3
- 当前状态：映射 `vibrator`，参数 `vibeStreak=3`、`vibeStrength=80`、`vibeStrengthStep=20`、`vibeMaxStrength=255`、`vibeDuration=5`、`vibeDurationStep=1`、`vibeMaxDuration=20`。
- 输入变化：连续答对 2 题 → 第 3 题答对 → 4 秒后第 4 题答对 → 第 5 题答错。
- 预期结果：前 2 题不发跳蛋指令；第 3 题发 `strength.set({ value: 80 })` 并计时 5 秒；第 4 题发 `strength.set({ value: 100 })` 并重置计时为 6 秒；第 5 题答错立即清零连对并停跳蛋（`value: 0` / `strength.stop`），同时照常执行电击。
- 违规条件：未达连对门槛提前震动；答错后未立即停震；未映射跳蛋时报错。

### T04：语音口令（KWS / 兼容 STT）与过期回调丢弃

- 验证原则：P5
- 当前状态：开启语音模式，当前为第 2 题（`questionSeq=2`）。
- 输入变化：注入旧题回调 `{ seq: 1, command: 'choice_1', mode: 'kws' }` → 注入当前题 `{ seq: 2, command: 'choice_2', mode: 'kws' }` → 解析页注入 `{ seq: 2, command: 'continue', mode: 'kws' }`。
- 预期结果：`seq=1` 回调被静默丢弃；`seq=2` 准确提交第 2 项；解析页说「继续」推进下一题；全程无任何 `speechSynthesis` 或 `DeviceAPI.speech.speak` 调用；无语音 API 时自动提示并降级点选模式。
- 违规条件：旧题回调误答当前题；自动朗读题目；语音不可用时卡死界面。

### T05：自定义 JSON 题库导入与异常处理

- 验证原则：P7
- 当前状态：进入 `#qa-banks` 题库管理页。
- 输入变化：1) 粘贴合法标准对象 JSON 并点击「导入并切换」；2) 粘贴合法纯题目数组 JSON；3) 粘贴含 5 个选项或非法 JSON 的内容；4) 删除自定义题库。
- 预期结果：1、2 均成功导入、持久化到 `localStorage` 并可开始答题；3 给出明确中文错误提示且不破坏现有题库；4 删除自定义题库后自动回退到内置题库。
- 违规条件：非法 JSON 导致白屏或覆盖已有存档；5 选项未提示拦截；导入内容未做 HTML 转义导致 XSS。

### T06：手动开启（manualStart）与安全停机（暂停/急停/退出）

- 验证原则：P4、P6、P8
- 当前状态：开启 `manualStart=true`，映射 `shock`、`vibrator`、`lock`。
- 输入变化：点击「开始答题」进入 `#qa-wait` → 触发自动锁 `key_clicked` 消息（或点击「立即开始」）→ 答题中切换页面隐藏（`visibilitychange`）→ 恢复后触发电击并按 `Esc` / 点「紧急停止」→ 再次开局后触发 `pagehide`。
- 预期结果：等待页保持解锁；确认后才上锁并进入第 1 题；隐藏页面时暂停倒计时并立即停电、停跳蛋；急停和 `pagehide` 均立即停电、停跳蛋、停语音并请求解锁。
- 违规条件：等待页提前上锁；后台隐藏时继续倒计时触发误电；急停或页面退出后未停输出或未解锁。
