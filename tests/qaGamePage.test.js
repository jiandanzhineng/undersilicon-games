/**
 * 问答游戏页面编排单元测试（QA Game Page）
 * 覆盖：manifest/脚本约束、无自动朗读/无云同步、答题与通关解锁、30V 护栏、
 * 连对跳蛋奖励、手动开启、语音防串题与降级、键盘快捷键、自定义题库导入、安全停机。
 */
const fs = require('fs')
const path = require('path')
const assert = require('assert')
const { QAGame, STORAGE_KEY } = require('../games/qa-game/game.js')
const builtinBanks = require('../games/qa-game/banks.js')
const test = (name, fn) => globalThis.test(name, fn)

function memoryStorage() {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) }
  }
}

function fakeElement(initial) {
  const attrs = Object.assign({}, initial && initial.attrs)
  const classes = new Set()
  return {
    hidden: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    className: '',
    value: '',
    style: {},
    handlers: {},
    classList: {
      add: c => classes.add(c),
      remove: c => classes.delete(c),
      contains: c => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c)
          else classes.add(c)
        } else if (force) {
          classes.add(c)
        } else {
          classes.delete(c)
        }
      }
    },
    setAttribute(k, v) { attrs[k] = String(v) },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null },
    addEventListener(type, fn) { this.handlers[type] = fn },
    querySelectorAll() { return [] },
    querySelector() { return null },
    closest() { return null }
  }
}

function fakeDoc() {
  const els = new Map()
  const listeners = {}
  const bodyClasses = new Set()
  return {
    hidden: false,
    listeners,
    body: {
      classList: {
        add: c => bodyClasses.add(c),
        remove: c => bodyClasses.delete(c),
        contains: c => bodyClasses.has(c)
      }
    },
    addEventListener(type, fn) { listeners[type] = fn },
    querySelectorAll() { return [] },
    getElementById(id) {
      if (!els.has(id)) els.set(id, fakeElement())
      return els.get(id)
    }
  }
}

function makeDeviceHarness(options) {
  const opts = options || {}
  const calls = []
  const lockListeners = []
  const mapped = Object.assign({ shock: true, lock: true, vibrator: true }, opts.mapped)
  const deviceApi = {
    speech: opts.speech,
    cloud: opts.cloud,
    noteGameTick: jest.fn(),
    log: jest.fn(),
    device(id) {
      return {
        isMapped: () => !!mapped[id],
        onMessage: fn => { if (id === 'lock') lockListeners.push(fn) },
        invoke: (cap, action, params) => {
          calls.push({ id, cap, action, params })
          if (typeof opts.onInvoke === 'function') return opts.onInvoke(id, cap, action, params)
          return Promise.resolve({ ok: true })
        }
      }
    }
  }
  return { deviceApi, calls, lockListeners }
}

function makeGame(options) {
  const opts = options || {}
  const listeners = {}
  const doc = opts.document || fakeDoc()
  const env = opts.window || {
    addEventListener(type, fn) { listeners[type] = fn },
    scrollTo() {}
  }
  const harness = opts.harness || makeDeviceHarness(opts.deviceOpts)
  const storage = opts.storage || memoryStorage()
  let nowVal = opts.nowVal != null ? opts.nowVal : 1000
  const game = new QAGame({
    window: env,
    document: doc,
    deviceApi: opts.deviceApi !== undefined ? opts.deviceApi : harness.deviceApi,
    storage,
    builtinBanks: opts.builtinBanks || builtinBanks,
    now: opts.now || (() => nowVal),
    random: opts.random || (() => 0.5),
    voice: opts.voice,
    timers: opts.timers
  })
  const cleanup = () => {
    game._stopAllActive('test-cleanup', false)
    if (game.toastTimer) {
      game.timers.clearTimeout(game.toastTimer)
      game.toastTimer = null
    }
  }
  game._bindUI()
  game._bindLockMessage()
  return {
    game,
    doc,
    env,
    listeners,
    storage,
    calls: harness.calls,
    lockListeners: harness.lockListeners,
    advanceNow: ms => { nowVal += ms },
    cleanup
  }
}

test('index.html 合约：脚本顺序、权限、设备列表符合要求且不含自动朗读/云同步', () => {
  const dir = path.join(__dirname, '..', 'games', 'qa-game')
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8')
  const gameJs = fs.readFileSync(path.join(dir, 'game.js'), 'utf8')
  const m = html.match(/<script[^>]*id="game-manifest"[^>]*>([\s\S]*?)<\/script>/i)
  assert.ok(m)
  const manifest = JSON.parse(m[1])
  assert.strictEqual(manifest.id, 'qa-game')
  assert.strictEqual(manifest.title, '问答游戏')
  assert.strictEqual(manifest.version, '1.0.0')
  assert.strictEqual(manifest.runtime, undefined)
  assert.deepStrictEqual(manifest.permissions, ['microphone', 'speech-commands'])
  assert.deepStrictEqual(manifest.devices.map(d => d.id), ['shock', 'lock', 'vibrator'])
  assert.ok(manifest.params.every(p => p.hidden !== true))

  const srcs = Array.from(html.matchAll(/<script[^>]+src="([^"]+)"/gi)).map(x => x[1])
  assert.deepStrictEqual(srcs, [
    '/bridge-api/device-api-bridge.js',
    '/bridge-api/game-i18n.js',
    'banks.js',
    'qa-core.js',
    'voice.js',
    'i18n.js',
    'game.js'
  ])
  assert.strictEqual(/speechSynthesis|speech\.speak/.test(gameJs), false)
  assert.strictEqual(/\.cloud\b/.test(gameJs), false)
})

test('完整答题流程：开局上锁、答错排回队尾并电击、全部答对通关解锁', async () => {
  jest.useFakeTimers()
  try {
    const { game, calls } = makeGame()
    game.updateParameters({ shockVoltage: 20, shockDuration: 2, questionTime: 30 })
    game.config.bankId = 'tech-demo'
    game.config.inputMode = 'touch'
    game.voiceMode = false

    await game.startGame(true)
    assert.strictEqual(game.state.view, 'playing')
    assert.ok(calls.some(c => c.id === 'lock' && c.action === 'setOpen' && c.params.open === false))

    // 第 1 题选错（正确答案是 0 -> 1-based 为 1）
    const firstId = game.state.question.id
    game.answer(2)
    assert.strictEqual(game.state.view, 'answer')
    assert.ok(calls.some(c => c.id === 'shock' && c.action === 'start' && c.params.voltage === 20))
    jest.advanceTimersByTime(2000)
    assert.ok(calls.some(c => c.id === 'shock' && c.action === 'stop'))

    // 点继续进入第 2 题，错题已排回队尾
    game.continueQuestion()
    assert.strictEqual(game.state.view, 'playing')
    assert.notStrictEqual(game.state.question.id, firstId)

    // 依次答对剩余 3 题（含重做的第 1 题）
    for (let i = 0; i < 3; i++) {
      const expected = game.state.question.correct + 1
      game.answer(expected)
      if (game.state.view === 'answer') game.continueQuestion()
      else jest.advanceTimersByTime(900)
    }
    assert.strictEqual(game.state.view, 'done')
    assert.strictEqual(game.lastResult, 'complete')
    assert.strictEqual(calls.filter(c => c.id === 'lock').at(-1).params.open, true)
  } finally {
    jest.useRealTimers()
  }
})

test('电击 30V 安全护栏：未开启 allowUnsafeIntensity 时钳制在 30V，开启后放行', async () => {
  jest.useFakeTimers()
  try {
    const { game, calls } = makeGame()
    game.config.inputMode = 'touch'
    game.voiceMode = false
    game.updateParameters({ shockVoltage: 65, shockDuration: 2, allowUnsafeIntensity: false })
    assert.strictEqual(game.shock.voltage, 30)
    game._applySettingChange({ shockVoltage: 80 })
    assert.strictEqual(game.shock.voltage, 30)
    game.doShock('wrong')
    assert.strictEqual(calls.find(c => c.id === 'shock' && c.action === 'start').params.voltage, 30)
    game.stopShock()

    game.updateParameters({ shockVoltage: 65, shockDuration: 2, allowUnsafeIntensity: true })
    assert.strictEqual(game.shock.voltage, 65)
    game.doShock('wrong')
    assert.strictEqual(calls.filter(c => c.id === 'shock' && c.action === 'start').at(-1).params.voltage, 65)
    game.stopShock()
  } finally {
    jest.useRealTimers()
  }
})

test('电击提示仅在回执成功后显示，过期回执不重新点亮', async () => {
  jest.useFakeTimers()
  try {
    let finish
    const harness = makeDeviceHarness({
      onInvoke: (id, cap, action) => {
        if (id === 'shock' && action === 'start') return new Promise(resolve => { finish = resolve })
        return Promise.resolve({ ok: true })
      }
    })
    const { game, doc } = makeGame({ harness })
    const indicator = doc.getElementById('qa-shock')
    indicator.hidden = true

    game.doShock('wrong')
    assert.strictEqual(indicator.hidden, true)
    const pending = finish
    game.stopShock()
    pending({ ok: true })
    await Promise.resolve()
    assert.strictEqual(indicator.hidden, true)
  } finally {
    jest.useRealTimers()
  }
})

test('连对跳蛋奖励递增，答错/跳过/暂停/隐藏立即停震', async () => {
  jest.useFakeTimers()
  try {
    const { game, calls } = makeGame()
    game.config.bankId = 'maid-rules'
    game.config.inputMode = 'touch'
    game.voiceMode = false
    game.updateParameters({
      vibeStreak: 2,
      vibeStrength: 80,
      vibeStrengthStep: 20,
      vibeMaxStrength: 255,
      vibeDuration: 5,
      vibeDurationStep: 1,
      vibeMaxDuration: 20
    })
    await game.startGame(true)
    const vibes = () => calls.filter(c => c.id === 'vibrator')

    // 第 1 题答对：未达门槛
    game.answer(game.state.question.correct + 1)
    assert.strictEqual(vibes().length, 0)
    if (game.state.view === 'answer') game.continueQuestion()

    // 第 2 题答对：达到 2 连对 -> 强度 80
    game.answer(game.state.question.correct + 1)
    assert.strictEqual(vibes().at(-1).action, 'set')
    assert.strictEqual(vibes().at(-1).params.value, 80)
    if (game.state.view === 'answer') game.continueQuestion()

    // 第 3 题答对：3 连对 -> 强度 100
    game.answer(game.state.question.correct + 1)
    assert.strictEqual(vibes().at(-1).params.value, 100)
    if (game.state.view === 'answer') game.continueQuestion()

    // 第 4 题跳过：清零并停震
    game.markUnknown()
    assert.strictEqual(vibes().at(-1).action, 'stop')
    game.stopShock()
  } finally {
    jest.useRealTimers()
  }
})

test('manualStart 开启时先等待保持解锁，按锁键后才上锁并出题', async () => {
  const { game, calls, lockListeners } = makeGame()
  game.config.inputMode = 'touch'
  game.voiceMode = false
  game.updateParameters({ manualStart: true })

  await game._handleStart(false)
  assert.strictEqual(game.state.view, 'wait')
  assert.strictEqual(calls.filter(c => c.id === 'lock').at(-1).params.open, true)
  assert.strictEqual(game.state.question, null)

  // 触发自动锁物理按键消息
  assert.strictEqual(lockListeners.length, 1)
  lockListeners[0]({ method: 'action', action: 'key_clicked' })
  await Promise.resolve()
  await Promise.resolve()
  assert.strictEqual(game.state.view, 'playing')
  assert.ok(game.state.question)
  assert.strictEqual(calls.filter(c => c.id === 'lock').at(-1).params.open, false)
  game._stopAllActive('cleanup', true)
})

test('语音口令防串题：旧题 seq 回调丢弃，当前题 KWS 选择/跳过/继续正常触发', async () => {
  const { game } = makeGame()
  game.config.bankId = 'tech-demo'
  game.config.inputMode = 'touch'
  game.voiceMode = false
  await game.startGame(true)
  game.voiceOk = true

  const seq = game.state.questionSeq
  game.answer = jest.fn()
  game.markUnknown = jest.fn()
  game.continueQuestion = jest.fn()

  // 旧题号丢弃
  game._onVoiceResult({ seq: seq - 1, command: 'choice_1', mode: 'kws' })
  assert.strictEqual(game.answer.mock.calls.length, 0)

  // 当前题号正常触发 1~4 与 unknown
  game._onVoiceResult({ seq, command: 'choice_3', mode: 'kws' })
  assert.strictEqual(game.answer.mock.calls[0][0], 3)
  game._onVoiceResult({ seq, command: 'unknown', mode: 'kws' })
  assert.strictEqual(game.markUnknown.mock.calls.length, 1)

  // 解析页触发 continue
  game.state.view = 'answer'
  game._onVoiceResult({ seq, command: 'continue', mode: 'kws' })
  assert.strictEqual(game.continueQuestion.mock.calls.length, 1)
  game._stopAllActive('cleanup', true)
})

test('无语音 API 时自动降级点选并给出提示', async () => {
  const { game, doc } = makeGame({ deviceOpts: { speech: null } })
  game.config.bankId = 'tech-demo'
  game.config.inputMode = 'voice'
  game.voiceMode = true
  await game.startGame(true)
  assert.strictEqual(game.voiceOk, false)
  assert.strictEqual(game.voiceFallback, true)
  assert.strictEqual(game.config.inputMode, 'touch')
  assert.strictEqual(doc.getElementById('qa-voice-note').hidden, false)
  game._onPageHide()
})

test('键盘快捷键支持 1~4 作答、Enter/Space 下一题、Esc 急停，输入框内不误触发', async () => {
  const { game, listeners } = makeGame()
  game.config.bankId = 'tech-demo'
  game.config.inputMode = 'touch'
  game.voiceMode = false
  await game.startGame(true)

  // 输入框内按 1 不作答
  listeners.keydown({ key: '1', target: { tagName: 'TEXTAREA' } })
  assert.strictEqual(game.state.answered, false)

  // 正常按正确项
  const expected = String(game.state.question.correct + 1)
  listeners.keydown({ key: expected, target: { tagName: 'BODY' }, preventDefault() {} })
  assert.strictEqual(game.state.view, 'answer')

  // 按 Enter 下一题
  listeners.keydown({ key: 'Enter', target: { tagName: 'BODY' }, preventDefault() {} })
  assert.strictEqual(game.state.view, 'playing')

  // 按 Esc 急停
  listeners.keydown({ key: 'Escape', target: { tagName: 'BODY' } })
  assert.strictEqual(game.state.view, 'done')
  assert.strictEqual(game.lastResult, 'ended')
  game._onPageHide()
})

test('自定义 JSON 题库导入（对象/纯数组/非法校验/XSS 转义）与删除回退', () => {
  const { game, doc, storage } = makeGame()
  // 合法导入（含潜在 XSS 字符）
  const okRes = game.importBankJson(JSON.stringify({
    title: '<img src=x onerror=alert(1)>自定义测试',
    description: '<b>描述</b>',
    questions: [
      { question: '1+1=?', options: ['1', '2'], correct: 1, explanation: '等于 2' }
    ]
  }))
  assert.strictEqual(okRes.ok, true)
  assert.strictEqual(game.config.bankId, okRes.bank.id)
  assert.ok(storage.getItem(STORAGE_KEY))

  game._renderBanks()
  const html = doc.getElementById('qa-custom-list').innerHTML
  assert.strictEqual(html.includes('<img'), false)
  assert.ok(html.includes('&lt;img'))

  // 超过 4 选项拒绝
  const badRes = game.importBankJson(JSON.stringify([
    { question: '超项题', options: ['1', '2', '3', '4', '5'], correct: 0 }
  ]))
  assert.strictEqual(badRes.ok, false)
  assert.strictEqual(doc.getElementById('qa-import-error').hidden, false)

  // 删除自定义题库回退内置题库
  assert.strictEqual(game.deleteCustomBank(okRes.bank.id), true)
  assert.strictEqual(game.config.bankId, 'maid-rules')
  game._onPageHide()
})

test('安全停机：visibilitychange 隐藏暂停停输出，pagehide/未捕获异常停输出并解锁', async () => {
  let now = 1000
  const { game, doc, calls, listeners } = makeGame({ now: () => now })
  game.config.bankId = 'tech-demo'
  game.config.inputMode = 'touch'
  game.voiceMode = false
  game.updateParameters({ questionTime: 10, shockVoltage: 20, shockDuration: 2 })
  await game.startGame(true)

  // 隐藏页面暂停并停电停跳蛋
  doc.hidden = true
  doc.listeners.visibilitychange()
  assert.strictEqual(game.state.paused, true)
  assert.ok(calls.some(c => c.id === 'shock' && c.action === 'stop'))
  assert.ok(calls.some(c => c.id === 'vibrator' && c.action === 'stop'))

  // 隐藏 20 秒不超时，恢复后顺延
  now += 20000
  game._tick()
  assert.strictEqual(game.state.answered, false)
  doc.hidden = false
  doc.listeners.visibilitychange()
  assert.strictEqual(game.state.paused, false)

  // pagehide 停输出并解锁（且防重入）
  listeners.pagehide()
  assert.strictEqual(calls.filter(c => c.id === 'lock').at(-1).params.open, true)
  const countAfterHide = calls.length
  listeners.beforeunload()
  assert.strictEqual(calls.length, countAfterHide)

  // unhandledrejection 同样停电并解锁
  calls.length = 0
  listeners.unhandledrejection({ reason: new Error('boom') })
  assert.ok(calls.some(c => c.id === 'shock' && c.action === 'stop'))
  assert.ok(calls.some(c => c.id === 'vibrator' && c.action === 'stop'))
  assert.ok(calls.some(c => c.id === 'lock' && c.action === 'setOpen' && c.params.open === true))
})

test('停机封死：_safetyAbort 与 _onPageHide 后清空当前题并拦截后续作答与设备输出', async () => {
  const { game, calls } = makeGame()
  game.config.bankId = 'tech-demo'
  game.config.inputMode = 'touch'
  game.voiceMode = false
  await game.startGame(true)

  calls.length = 0
  game._safetyAbort('runtime-crash')
  assert.strictEqual(game.state.view, 'home')
  assert.strictEqual(game.state.question, null)
  assert.ok(calls.some(c => c.id === 'shock' && c.action === 'stop'))
  assert.ok(calls.some(c => c.id === 'lock' && c.action === 'setOpen' && c.params.open === true))

  calls.length = 0
  game.answer(2)
  game.markUnknown()
  game._handleTimeout()
  assert.strictEqual(game.doShock('wrong'), false)
  assert.strictEqual(game._rewardStreak(5), false)
  assert.strictEqual(calls.length, 0)

  // 重新开局后触发 _onPageHide 同样封死
  await game.startGame(true)
  calls.length = 0
  game._onPageHide()
  assert.strictEqual(game.state.view, 'home')
  assert.strictEqual(game.state.question, null)
  calls.length = 0
  assert.strictEqual(game.doShock('wrong'), false)
  assert.strictEqual(game._rewardStreak(5), false)
  assert.strictEqual(calls.length, 0)
})

test('等待页后台收到自动锁 key_clicked 被阻断，回到前台后才能启动', async () => {
  const { game, doc, calls, lockListeners } = makeGame()
  game.config.inputMode = 'touch'
  game.voiceMode = false
  game.updateParameters({ manualStart: true })

  await game._handleStart(false)
  assert.strictEqual(game.state.view, 'wait')
  calls.length = 0

  // 切到后台并收到锁按键消息：不得启动也不得上锁
  doc.hidden = true
  doc.listeners.visibilitychange()
  lockListeners[0]({ method: 'action', action: 'key_clicked' })
  await Promise.resolve()
  await Promise.resolve()
  assert.strictEqual(game.state.view, 'wait')
  assert.strictEqual(game.state.question, null)
  assert.strictEqual(calls.some(c => c.id === 'lock' && c.params.open === false), false)

  // 回到前台后再次按键可正常开局上锁
  doc.hidden = false
  doc.listeners.visibilitychange()
  lockListeners[0]({ method: 'action', action: 'key_clicked' })
  await Promise.resolve()
  await Promise.resolve()
  assert.strictEqual(game.state.view, 'playing')
  assert.ok(game.state.question)
  assert.strictEqual(calls.filter(c => c.id === 'lock').at(-1).params.open, false)
  game._onPageHide()
})

test('30V 缺省安全：不从 localStorage 继承 allowUnsafeIntensity，宿主缺失该字段强制钳制 30V', () => {
  const storage = memoryStorage()
  storage.setItem(STORAGE_KEY, JSON.stringify({
    v: 1,
    settings: { bankId: 'tech-demo', shockVoltage: 85, allowUnsafeIntensity: true },
    customBanks: [],
    progress: {}
  }))
  const { game } = makeGame({ storage })
  assert.strictEqual(game.config.allowUnsafeIntensity, false)
  assert.strictEqual(game.shock.voltage, 30)

  // 宿主显式开启 true 后允许 65V，但不持久化 true
  game.updateParameters({ shockVoltage: 65, shockDuration: 2, allowUnsafeIntensity: true })
  assert.strictEqual(game.shock.voltage, 65)
  const saved = JSON.parse(storage.getItem(STORAGE_KEY))
  assert.strictEqual(saved.settings.allowUnsafeIntensity, false)

  // 下次宿主参数缺失 allowUnsafeIntensity 时立即强制回退 30V
  game.updateParameters({ shockVoltage: 65, shockDuration: 2 })
  assert.strictEqual(game.config.allowUnsafeIntensity, false)
  assert.strictEqual(game.shock.voltage, 30)
})

test('跨局 questionSeq 单调递增；pause 真正停止语音，resume 按需恢复', async () => {
  const voiceCalls = []
  const voice = {
    prime: () => voiceCalls.push('prime'),
    primeMic: async () => voiceCalls.push('primeMic'),
    setSeq: seq => voiceCalls.push('seq:' + seq),
    ignoreUntil: () => {},
    start: async () => voiceCalls.push('start'),
    stop: async () => voiceCalls.push('stop'),
    isRunning: () => false
  }
  const { game, doc } = makeGame({
    voice,
    deviceOpts: {
      speech: { status: async () => ({ ready: true }), transcribe: async () => ({ text: '' }) }
    }
  })
  game.config.bankId = 'tech-demo'
  game.config.inputMode = 'voice'
  game.voiceMode = true

  await game.startGame(true)
  const seq1 = game.state.questionSeq
  assert.strictEqual(game.voiceOk, true)

  // 切后台暂停：停止语音
  doc.hidden = true
  doc.listeners.visibilitychange()
  assert.strictEqual(game.voiceOk, false)
  assert.ok(voiceCalls.includes('stop'))

  // 回前台恢复：重新启动语音
  const startsBefore = voiceCalls.filter(c => c === 'start').length
  doc.hidden = false
  doc.listeners.visibilitychange()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.strictEqual(voiceCalls.filter(c => c === 'start').length, startsBefore + 1)
  assert.strictEqual(game.voiceOk, true)

  // 新开一局时 questionSeq 单调递增，不归零
  await game.startGame(true)
  assert.ok(game.state.questionSeq > seq1)
  game._onPageHide()
})

test('存储写超限时导入题库回滚并提示错误，不假报持久化成功', () => {
  const failingStorage = {
    getItem: () => null,
    setItem: () => { throw new Error('QuotaExceededError') },
    removeItem: () => {}
  }
  const { game, doc } = makeGame({ storage: failingStorage })
  const res = game.importBankJson(JSON.stringify([
    { question: '测试题目', options: ['甲', '乙'], correct: 0 }
  ]))
  assert.strictEqual(res.ok, false)
  assert.strictEqual(game.store.customBanks.length, 0)
  assert.strictEqual(game.config.bankId, 'maid-rules')
  assert.strictEqual(doc.getElementById('qa-import-error').hidden, false)
  assert.strictEqual(doc.getElementById('qa-import-ok').hidden, true)
  game._onPageHide()
})

test('页面布局与无障碍修复：闪电徽标行内不遮挡、底部急停 sticky、Toast 穿透、开关同步 aria-checked', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'games', 'qa-game', 'index.html'), 'utf8')
  assert.ok(/qa-qmeta-right[\s\S]*?id="qa-shock"/.test(html))
  assert.ok(/\.qa-play-footer\s*\{[\s\S]*?position:\s*sticky/.test(html))
  assert.ok(/\.qa-toast\s*\{[\s\S]*?pointer-events:\s*none/.test(html))

  const { game, doc } = makeGame()
  game.config.shuffleQuestions = true
  game.config.punishUnknown = false
  game._renderSettings()
  assert.strictEqual(doc.getElementById('qa-set-shuffleQuestions').getAttribute('aria-checked'), 'true')
  assert.strictEqual(doc.getElementById('qa-set-punishUnknown').getAttribute('aria-checked'), 'false')
})
