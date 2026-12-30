/**
 * 问答游戏核心逻辑、内置题库与语音输入单元测试。
 */
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const banks = require('../games/qa-game/banks.js')
const core = require('../games/qa-game/qa-core.js')
const voice = require('../games/qa-game/voice.js')

function seeded(seed) {
  let state = seed >>> 0
  return function () {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function loadInBrowser(relPath) {
  const abs = path.join(__dirname, '..', relPath)
  const ctx = { window: {} }
  ctx.globalThis = ctx
  vm.runInNewContext(fs.readFileSync(abs, 'utf8'), ctx, { filename: abs })
  return ctx
}

describe('内置题库 banks.js', () => {
  test('包含 maid-rules（完整 10 题）与 tech-demo（3 题），字段齐全合法', () => {
    expect(Array.isArray(banks)).toBe(true)
    const maid = banks.find(b => b.id === 'maid-rules')
    const tech = banks.find(b => b.id === 'tech-demo')
    expect(maid).toBeTruthy()
    expect(tech).toBeTruthy()

    expect(maid.builtin).toBe(true)
    expect(maid.title).toBe('女仆行为规范考核题库')
    expect(maid.questions).toHaveLength(10)
    expect(maid.questions[0].question).toBe('主人想喝茶时，你正确的做法是？')
    expect(maid.questions[0].correct).toBe(2)
    expect(maid.questions[0].explanation).toContain('跪姿')
    expect(maid.questions[9].question).toContain('女仆装')
    expect(maid.questions[9].correct).toBe(2)

    expect(tech.builtin).toBe(true)
    expect(tech.questions).toHaveLength(3)
    expect(tech.questions.map(q => q.correct)).toEqual([0, 1, 2])

    banks.forEach(bank => {
      expect(typeof bank.id).toBe('string')
      expect(typeof bank.title).toBe('string')
      expect(typeof bank.version).toBe('string')
      expect(bank.builtin).toBe(true)
      bank.questions.forEach((q, idx) => {
        const norm = core.normalizeQuestion(q, idx, bank.id)
        expect(norm).not.toBeNull()
        expect(norm.id).toBe(q.id)
        expect(norm.options.length).toBeGreaterThanOrEqual(2)
        expect(norm.options.length).toBeLessThanOrEqual(4)
        expect(norm.correct).toBeGreaterThanOrEqual(0)
        expect(norm.correct).toBeLessThan(norm.options.length)
      })
    })
  })

  test('浏览器环境下挂到 window.QA_BANKS / window.QACore / window.QAVoice', () => {
    const bCtx = loadInBrowser('games/qa-game/banks.js')
    const cCtx = loadInBrowser('games/qa-game/qa-core.js')
    const vCtx = loadInBrowser('games/qa-game/voice.js')
    expect(Array.isArray(bCtx.QA_BANKS)).toBe(true)
    expect(bCtx.QA_BANKS.length).toBeGreaterThanOrEqual(2)
    expect(typeof cCtx.QACore.QAQueue).toBe('function')
    expect(typeof vCtx.QAVoice.VoiceCommandListener).toBe('function')
  })
})

describe('电击安全上限与连对跳蛋奖励', () => {
  test('resolveShockVoltage：未开启高强度时钳制到 10~30V，开启后允许到 100V', () => {
    expect(core.resolveShockVoltage(15, false)).toBe(15)
    expect(core.resolveShockVoltage(50, false)).toBe(30)
    expect(core.resolveShockVoltage(100, false)).toBe(30)
    expect(core.resolveShockVoltage(5, false)).toBe(10)
    expect(core.resolveShockVoltage('bad', false)).toBe(15)
    expect(core.resolveShockVoltage(null, false)).toBe(15)

    expect(core.resolveShockVoltage(50, true)).toBe(50)
    expect(core.resolveShockVoltage(100, true)).toBe(100)
    expect(core.resolveShockVoltage(180, true)).toBe(100)
    expect(core.resolveShockVoltage(0, true)).toBe(10)
  })

  test('streakReward：未达门槛不震，达门槛起始值，逐级递增并封顶', () => {
    const params = {
      vibeStreak: 3,
      vibeStrength: 80,
      vibeStrengthStep: 20,
      vibeMaxStrength: 150,
      vibeDuration: 5,
      vibeDurationStep: 2,
      vibeMaxDuration: 10
    }
    expect(core.streakReward(params, 0)).toBeNull()
    expect(core.streakReward(params, 2)).toBeNull()
    expect(core.streakReward(params, 3)).toEqual({ streak: 3, level: 1, strength: 80, seconds: 5 })
    expect(core.streakReward(params, 4)).toEqual({ streak: 4, level: 2, strength: 100, seconds: 7 })
    expect(core.streakReward(params, 6)).toEqual({ streak: 6, level: 4, strength: 140, seconds: 10 })
    expect(core.streakReward(params, 20)).toEqual({ streak: 20, level: 18, strength: 150, seconds: 10 })
  })

  test('normalizeStreakVibe：缺省/越界清洗，且上限低于起始值时以上限为准', () => {
    expect(core.normalizeStreakVibe(null)).toEqual(core.STREAK_VIBE_DEFAULTS)
    const cfg = core.normalizeStreakVibe({
      vibeStreak: 0,
      vibeStrength: 999,
      vibeDuration: 'oops',
      vibeMaxDuration: 500
    })
    expect(cfg.vibeStreak).toBe(1)
    expect(cfg.vibeStrength).toBe(255)
    expect(cfg.vibeDuration).toBe(5)
    expect(cfg.vibeMaxDuration).toBe(120)

    const capped = core.streakReward({ vibeStrength: 200, vibeMaxStrength: 100, vibeDuration: 30, vibeMaxDuration: 10 }, 3)
    expect(capped.strength).toBe(100)
    expect(capped.seconds).toBe(10)
  })
})

describe('JSON 导入与题目校验', () => {
  test('支持原版对象格式（含 UTF-8 BOM）与 2~4 个选项', () => {
    const json = '\uFEFF' + JSON.stringify({
      title: '测试题库',
      description: '用于验证导入',
      version: '2.0.0',
      questions: [
        { question: '是非题？', options: ['是', '否'], correct: 0, explanation: '两项合法' },
        { question: '三选题？', options: ['甲', '乙', '丙'], correct: 2 }
      ]
    })
    const res = core.parseImportedBank(json, { existingIds: ['maid-rules', 'tech-demo'], now: 12345 })
    expect(res.ok).toBe(true)
    expect(res.bank.builtin).toBe(false)
    expect(res.bank.title).toBe('测试题库')
    expect(res.bank.version).toBe('2.0.0')
    expect(res.bank.questions).toHaveLength(2)
    expect(res.bank.questions[0].options).toHaveLength(2)
    expect(res.bank.questions[1].explanation).toBe('')
  })

  test('支持纯题目数组格式并从文件名回退标题，重名 ID 自动去重', () => {
    const rawArr = [
      { id: 'dup', question: 'Q1', options: ['A', 'B'], correct: 0 },
      { id: 'dup', question: 'Q2', options: ['A', 'B', 'C', 'D'], correct: 3 }
    ]
    const res = core.parseImportedBank(rawArr, {
      fileName: 'my-quiz.json',
      id: 'maid-rules',
      existingIds: ['maid-rules']
    })
    expect(res.ok).toBe(true)
    expect(res.bank.title).toBe('my-quiz')
    expect(res.bank.id).toBe('maid-rules-2')
    expect(res.bank.questions[0].id).toBe('dup')
    expect(res.bank.questions[1].id).toBe('dup-2')
  })

  test('超过 4 个选项或少于 2 个选项返回明确错误提示', () => {
    const fiveOpts = core.parseImportedBank([
      { question: '太多选项', options: ['1', '2', '3', '4', '5'], correct: 0 }
    ])
    expect(fiveOpts.ok).toBe(false)
    expect(fiveOpts.error).toContain('2~4')
    expect(fiveOpts.error).toContain('语音')

    const oneOpt = core.parseImportedBank([
      { question: '太少选项', options: ['唯一'], correct: 0 }
    ])
    expect(oneOpt.ok).toBe(false)
    expect(oneOpt.error).toContain('2~4')
  })

  test('拒绝非法 JSON、空数组、空选项、越界或非整数 correct', () => {
    expect(core.parseImportedBank('').ok).toBe(false)
    expect(core.parseImportedBank('{broken').ok).toBe(false)
    expect(core.parseImportedBank({}).ok).toBe(false)
    expect(core.parseImportedBank({ questions: [] }).ok).toBe(false)
    expect(core.parseImportedBank([{ question: '  ', options: ['a', 'b'], correct: 0 }]).ok).toBe(false)
    expect(core.parseImportedBank([{ question: 'Q', options: ['a', '   '], correct: 0 }]).ok).toBe(false)
    expect(core.parseImportedBank([{ question: 'Q', options: ['a', 'b'], correct: 2 }]).ok).toBe(false)
    expect(core.parseImportedBank([{ question: 'Q', options: ['a', 'b'], correct: -1 }]).ok).toBe(false)
    expect(core.parseImportedBank([{ question: 'Q', options: ['a', 'b'], correct: 0.5 }]).ok).toBe(false)
    expect(core.parseImportedBank([{ question: 'Q', options: ['a', 'b'], correct: true }]).ok).toBe(false)
    expect(core.parseImportedBank([{ question: 'Q', options: ['a', 'b'], correct: 0, explanation: { nested: 1 } }]).ok).toBe(false)
    expect(core.parseImportedBank([{ question: 'Q', options: ['a', 'b'], correct: 0, explanation: ['arr'] }]).ok).toBe(false)
    expect(core.normalizeQuestion({ question: 'bad' }, 0)).toBeNull()
  })
})

describe('答题队列 QAQueue', () => {
  const sampleQuestions = [
    { id: 'q1', question: 'Q1', options: ['A1', 'B1'], correct: 0, explanation: 'E1' },
    { id: 'q2', question: 'Q2', options: ['A2', 'B2'], correct: 1, explanation: 'E2' },
    { id: 'q3', question: 'Q3', options: ['A3', 'B3', 'C3'], correct: 2, explanation: 'E3' }
  ]

  test('答错/超时/不会将当前题移至队尾并清零连对，答对推进直至通关', () => {
    const q = new core.QAQueue(sampleQuestions, { punishUnknown: true })
    expect(q.total()).toBe(3)
    expect(q.remaining()).toBe(3)
    expect(q.doneCount()).toBe(0)
    expect(q.current().id).toBe('q1')

    // 答对 q1
    const r1 = q.submit(0)
    expect(r1).toMatchObject({ correct: true, expectedIndex: 0, explanation: 'E1', finished: false, streak: 1, shouldShock: false })
    expect(q.doneCount()).toBe(1)
    expect(q.remaining()).toBe(2)
    expect(q.current().id).toBe('q2')

    // 答错 q2 -> 移至队尾，streak 清零，触发电击
    const r2 = q.submit(0)
    expect(r2).toMatchObject({ correct: false, expectedIndex: 1, explanation: 'E2', finished: false, streak: 0, shouldShock: true })
    expect(q.current().id).toBe('q3')
    expect(q.remaining()).toBe(2)

    // 超时 q3 -> 移至队尾，触发电击
    const r3 = q.timeout()
    expect(r3).toMatchObject({ correct: false, expectedIndex: 2, explanation: 'E3', finished: false, streak: 0, shouldShock: true })
    expect(q.current().id).toBe('q2')

    // 不会 q2（punishUnknown: true）-> 移至队尾且电击；覆盖 false 则不电击
    const r4 = q.markUnknown()
    expect(r4).toMatchObject({ correct: false, expectedIndex: 1, streak: 0, shouldShock: true })
    expect(q.current().id).toBe('q3')
    const r5 = q.markUnknown(false)
    expect(r5).toMatchObject({ correct: false, expectedIndex: 2, streak: 0, shouldShock: false })
    expect(q.current().id).toBe('q2')

    // 连续答对 q2 和 q3 -> 通关，且连对统计正确
    const r6 = q.submit(1)
    expect(r6).toMatchObject({ correct: true, finished: false, streak: 1, shouldShock: false })
    const r7 = q.submit(2)
    expect(r7).toMatchObject({ correct: true, finished: true, streak: 2, shouldShock: false })
    expect(q.current()).toBeNull()
    expect(q.doneCount()).toBe(3)
    expect(q.remaining()).toBe(0)
    expect(q.stats()).toEqual({
      total: 3,
      done: 3,
      remaining: 0,
      correctCount: 3,
      wrongCount: 4,
      streak: 2,
      maxStreak: 2
    })

    // 通关后再次调用不会抛错也不电击
    expect(q.submit(0)).toMatchObject({ correct: false, finished: true, shouldShock: false })
    expect(q.timeout()).toMatchObject({ correct: false, finished: true, shouldShock: false })
  })

  test('连对奖励随 QAQueue 连对递增并在答错后清零重新累计', () => {
    const qs = Array.from({ length: 6 }, (_, i) => ({
      id: 'k' + i, question: 'Q' + i, options: ['A', 'B'], correct: 0
    }))
    const q = new core.QAQueue(qs)
    const vibeParams = { vibeStreak: 2, vibeStrength: 80, vibeStrengthStep: 20, vibeMaxStrength: 200, vibeDuration: 5, vibeDurationStep: 1, vibeMaxDuration: 10 }
    expect(core.streakReward(vibeParams, q.submit(0).streak)).toBeNull()
    expect(core.streakReward(vibeParams, q.submit(0).streak)).toEqual({ streak: 2, level: 1, strength: 80, seconds: 5 })
    expect(core.streakReward(vibeParams, q.submit(0).streak)).toEqual({ streak: 3, level: 2, strength: 100, seconds: 6 })
    // 答错清零
    const wrong = q.submit(1)
    expect(wrong.streak).toBe(0)
    expect(core.streakReward(vibeParams, wrong.streak)).toBeNull()
    expect(core.streakReward(vibeParams, q.submit(0).streak)).toBeNull()
    expect(core.streakReward(vibeParams, q.submit(0).streak)).toEqual({ streak: 2, level: 1, strength: 80, seconds: 5 })
  })

  test('支持乱序出题与从本机进度快照恢复', () => {
    const shuffled = new core.QAQueue(banks[0].questions, { shuffle: true, random: seeded(42) })
    const origOrder = banks[0].questions.map(q => q.id)
    expect(shuffled.snapshot(100).queue).not.toEqual(origOrder)
    expect(shuffled.snapshot(100).queue.slice().sort()).toEqual(origOrder.slice().sort())

    // 恢复进度（同时补齐题库中新出现但未在快照里的题）
    const resumed = new core.QAQueue(sampleQuestions, {
      progress: {
        queue: ['q2'],
        doneIds: ['q1'],
        correctCount: 1,
        wrongCount: 2,
        streak: 1,
        updatedAt: 999
      }
    })
    expect(resumed.doneCount()).toBe(1)
    expect(resumed.remaining()).toBe(2)
    expect(resumed.current().id).toBe('q2')
    expect(resumed.snapshot(1000).queue).toEqual(['q2', 'q3'])
    expect(resumed.stats().wrongCount).toBe(2)
  })
})

describe('本地存档归一化 normalizeStorage', () => {
  test('空输入补全默认结构，坏数据不崩溃且自动钳制', () => {
    const empty = core.normalizeStorage(null, banks)
    expect(empty.v).toBe(1)
    expect(empty.settings).toEqual(core.DEFAULT_SETTINGS)
    expect(empty.customBanks).toEqual([])
    expect(empty.progress).toEqual({})

    const dirty = core.normalizeStorage({
      settings: {
        bankId: 'not-exist',
        questionTime: 999,
        inputMode: 'touch',
        punishUnknown: false,
        shuffleQuestions: true,
        shockVoltage: 80,
        shockDuration: 99,
        allowUnsafeIntensity: false,
        totalTime: -10
      },
      customBanks: [
        { id: 'maid-rules', title: '不能覆盖内置', questions: [{ question: 'Q', options: ['A', 'B'], correct: 0 }] },
        { id: 'bad-bank', questions: [] },
        { id: 'custom-1', title: '我的题库', questions: [{ id: 'c1', question: 'Q1', options: ['对', '错'], correct: 0 }] }
      ],
      progress: {
        'maid-rules': {
          queue: ['maid-rules-2', 'maid-rules-1', 'ghost-id', 'maid-rules-2'],
          doneIds: ['maid-rules-1', 'maid-rules-1', 'ghost-done'],
          correctCount: 5,
          wrongCount: -3,
          streak: 2,
          updatedAt: 123456
        },
        'unknown-bank': { queue: ['x'], doneIds: [] }
      }
    }, banks)

    expect(dirty.settings).toEqual({
      bankId: 'maid-rules',
      questionTime: 300,
      inputMode: 'touch',
      punishUnknown: false,
      shuffleQuestions: true,
      shockVoltage: 30,
      shockDuration: 10,
      allowUnsafeIntensity: false,
      totalTime: 0
    })
    expect(dirty.customBanks).toHaveLength(1)
    expect(dirty.customBanks[0].id).toBe('custom-1')
    expect(dirty.progress['unknown-bank']).toBeUndefined()
    expect(dirty.progress['maid-rules']).toEqual({
      queue: ['maid-rules-2'],
      doneIds: ['maid-rules-1'],
      correctCount: 5,
      wrongCount: 0,
      streak: 2,
      maxStreak: 2,
      updatedAt: 123456
    })
  })

  test('存档不继承 allowUnsafeIntensity，强制归 false 并钳制电压 ≤30V，保留合法自定义 bankId', () => {
    const save = core.normalizeStorage({
      settings: { bankId: 'my-set', shockVoltage: 75, allowUnsafeIntensity: true },
      customBanks: [{ id: 'my-set', title: '自定义', questions: [{ question: 'Q', options: ['A', 'B'], correct: 1 }] }]
    }, banks)
    expect(save.settings.bankId).toBe('my-set')
    expect(save.settings.allowUnsafeIntensity).toBe(false)
    expect(save.settings.shockVoltage).toBe(30)
    expect(core.normalizeSettings({ shockVoltage: 90, allowUnsafeIntensity: true })).toMatchObject({
      allowUnsafeIntensity: false,
      shockVoltage: 30
    })
  })

  test('单条损坏/抛错记录被容错隔离，不影响其他正常自定义题库与进度', () => {
    const poisonedBank = {}
    Object.defineProperty(poisonedBank, 'id', { get() { throw new Error('boom') } })
    const poisonedProgress = {}
    Object.defineProperty(poisonedProgress, 'maid-rules', { enumerable: true, get() { throw new Error('bad-progress') } })
    poisonedProgress['ok-bank'] = { queue: ['ok-1'], doneIds: [], correctCount: 1, wrongCount: 0, streak: 1, updatedAt: 10 }
    const save = core.normalizeStorage({
      customBanks: [
        poisonedBank,
        { id: 'ok-bank', title: '正常题库', questions: [{ id: 'ok-1', question: 'Q', options: ['A', 'B'], correct: 0 }] }
      ],
      progress: poisonedProgress
    }, banks)
    expect(save.customBanks.map(b => b.id)).toEqual(['ok-bank'])
    expect(save.progress['maid-rules']).toBeUndefined()
    expect(save.progress['ok-bank'].queue).toEqual(['ok-1'])
  })
})

describe('语音口令解析 parseVoiceCommand', () => {
  test('支持第一个~第四个、1~4、A~D 与常见同音字', () => {
    const cases = {
      '第一个': 1, '第一': 1, '一个': 1, '一号': 1, '1': 1, 'A': 1, 'a': 1, '衣': 1, '医': 1, '选1': 1,
      '第二个': 2, '第二': 2, '二号': 2, '2': 2, 'B': 2, '儿': 2, '而': 2, '2个': 2, '第2个': 2, '两个': 2, '两': 2, '选B': 2,
      '第三个': 3, '第三': 3, '三号': 3, '3': 3, 'C': 3, '山': 3, '伞': 3, '第3个': 3,
      '第四个': 4, '第四': 4, '四号': 4, '4': 4, 'D': 4, '寺': 4, '似': 4, '选D': 4
    }
    Object.keys(cases).forEach(text => {
      expect(core.parseVoiceCommand(text)).toEqual({ action: 'choice', index: cases[text] })
    })
  })

  test('支持继续/下一题、不认识/不会/跳过，并忽略冲突或无效语句', () => {
    ;['继续', '继续吧', '下一个', '下一题'].forEach(t => {
      expect(core.parseVoiceCommand(t)).toEqual({ action: 'continue' })
    })
    ;['不认识', '不会', '不知道', '不记得', '忘了', '跳过'].forEach(t => {
      expect(core.parseVoiceCommand(t)).toEqual({ action: 'unknown' })
    })
    expect(core.parseVoiceCommand(' 第 一 个。')).toEqual({ action: 'choice', index: 1 })
    expect(core.parseVoiceCommand('跳过！')).toEqual({ action: 'unknown' })
    expect(core.parseVoiceCommand('是').action).toBe('ignore')
    expect(core.parseVoiceCommand('第一个第二个').action).toBe('ignore')
    expect(core.parseVoiceCommand('第一个，继续').action).toBe('ignore')
    expect(core.parseVoiceCommand('跳过，继续').action).toBe('ignore')
    expect(core.parseVoiceCommand('').action).toBe('ignore')
    expect(core.parseVoiceCommand('今天天气不错').action).toBe('ignore')
    // 日常短语包含单字同音词时不误触发选项，单独说单字同音词仍精确匹配
    ;['然而', '山区', '医护人员', '寺庙很大', '两难选择', '儿童节', '相似之处', '大雨伞'].forEach(t => {
      expect(core.parseVoiceCommand(t).action).toBe('ignore')
    })
    expect(core.parseVoiceCommand('而')).toEqual({ action: 'choice', index: 2 })
    expect(core.parseVoiceCommand('山')).toEqual({ action: 'choice', index: 3 })
    expect(core.parseVoiceCommand('两')).toEqual({ action: 'choice', index: 2 })
  })
})

describe('语音模块 voice.js', () => {
  test('工具函数：parseTestAudio / PcmRingBuffer / rgResample / rgEncodeWav', () => {
    expect(voice.parseTestAudio('?qaTestAudio=cmd.wav')).toBe('cmd.wav')
    expect(voice.parseTestAudio('?vgTestAudio=a.wav')).toBe('a.wav')
    expect(voice.parseTestAudio('?qaTestAudio=javascript:alert(1)')).toBe('')

    const rb = new voice.PcmRingBuffer(1, 10)
    rb.push(new Float32Array([0.1, 0.2, 0.3, 0.4]))
    expect(Array.from(rb.getRange(1, 3)).map(v => Number(v.toFixed(1)))).toEqual([0.2, 0.3])

    const resampled = voice.rgResample(new Float32Array([0, 1]), 16000, 8000)
    expect(resampled.length).toBe(1)
    const wav = voice.rgEncodeWav(new Float32Array([0, 0.5, -0.5]), 16000)
    expect(wav.length).toBe(44 + 6)
    expect(voice.rgbBytesToBase64(wav).length).toBeGreaterThan(0)
  })

  test('VoiceCommandListener 优先 KWS commands，过滤过期 seq 与屏蔽窗口', async () => {
    let cb = null
    let nowMs = 1000
    const results = []
    const statuses = []
    const updates = []
    let stoppedGen = null
    const commands = {
      start: jest.fn(async (cfg, onEvent) => {
        cb = onEvent
        return { ready: true }
      }),
      update: jest.fn(cfg => updates.push(cfg)),
      stop: jest.fn(async gen => { stoppedGen = gen })
    }
    const listener = new voice.VoiceCommandListener({
      speech: { commands },
      now: () => nowMs,
      onResult: r => results.push(r),
      onStatus: s => statuses.push(s)
    })
    listener.setSeq(1)
    expect(listener.isRunning()).toBe(false)
    await expect(listener.start()).resolves.toBe(true)
    expect(listener.isRunning()).toBe(true)
    expect(statuses).toContain('listening')

    // 正常事件
    cb({ generation: 1, seq: 1, text: '第一个', command: 'choice_1' })
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ text: '第一个', seq: 1, mode: 'kws' })

    // 屏蔽窗口内丢弃
    listener.ignoreUntil(2000)
    cb({ generation: 1, seq: 1, text: '第二个' })
    expect(results).toHaveLength(1)

    // 换题后旧 seq 丢弃
    nowMs = 2500
    listener.setSeq(2)
    cb({ generation: 1, seq: 1, text: '第三个' })
    expect(results).toHaveLength(1)
    cb({ generation: 1, seq: 2, text: '第三个' })
    expect(results).toHaveLength(2)
    expect(updates.length).toBeGreaterThanOrEqual(2)

    await listener.stop()
    expect(listener.isRunning()).toBe(false)
    expect(stoppedGen).toBe(1)
    expect(statuses[statuses.length - 1]).toBe('off')
  })

  test('KWS commands 启动失败时自动回退到 VAD + transcribe', async () => {
    const statuses = []
    class FakeAudioContext {
      constructor() {
        this.sampleRate = 16000
        this.state = 'running'
        this.destination = {}
      }
      createAnalyser() {
        return {
          fftSize: 1024,
          frequencyBinCount: 512,
          smoothingTimeConstant: 0,
          getByteFrequencyData() {},
          getFloatTimeDomainData() {}
        }
      }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
      async close() { this.state = 'closed' }
    }
    const fakeStream = { getAudioTracks: () => [{}], getTracks: () => [{ stop() {} }] }
    const listener = new voice.VoiceCommandListener({
      window: {
        AudioContext: FakeAudioContext,
        navigator: { mediaDevices: { getUserMedia: async () => fakeStream } }
      },
      speech: {
        commands: {
          start: async () => ({ ready: false }),
          stop: async () => {}
        },
        transcribe: async () => ({ text: '第二个' })
      },
      timers: {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {}
      },
      onStatus: s => statuses.push(s)
    })
    await expect(listener.start()).resolves.toBe(true)
    expect(listener.isRunning()).toBe(true)
    expect(listener.usingCommands).toBe(false)
    expect(statuses).toContain('listening')
    await listener.stop()
    expect(listener.isRunning()).toBe(false)
  })

  test('STT 跨局 listenGen 拦截、blockedUntil 拦截、stop/start 并发安全及 setSeq 切题推进 minSample', async () => {
    let resolveClose1 = null
    let ctxCount = 0
    class DeferredAudioContext {
      constructor() {
        this.id = ++ctxCount
        this.sampleRate = 16000
        this.state = 'running'
        this.destination = {}
        this.closed = false
      }
      createAnalyser() {
        return {
          fftSize: 1024,
          frequencyBinCount: 512,
          smoothingTimeConstant: 0,
          getByteFrequencyData() {},
          getFloatTimeDomainData() {}
        }
      }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
      close() {
        this.state = 'closed'
        if (this.id === 1) {
          return new Promise(resolve => {
            resolveClose1 = () => { this.closed = true; resolve() }
          })
        }
        this.closed = true
        return Promise.resolve()
      }
    }

    let nowMs = 5000
    let resolveStt1 = null
    let sttCall = 0
    const results = []
    const fakeStream = { getAudioTracks: () => [{}], getTracks: () => [{ stop() {} }] }
    const listener = new voice.VoiceCommandListener({
      window: {
        AudioContext: DeferredAudioContext,
        navigator: { mediaDevices: { getUserMedia: async () => fakeStream } }
      },
      speech: {
        transcribe: () => {
          sttCall += 1
          if (sttCall === 1) return new Promise(resolve => { resolveStt1 = resolve })
          return Promise.resolve({ text: '第二个' })
        }
      },
      timers: {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {}
      },
      now: () => nowMs,
      onResult: r => results.push(r)
    })

    listener.setSeq(1)
    await listener.start()
    const gen1 = listener.listenGen

    // 模拟上题录音入缓冲后切题：minSample 必须推进，避免 800ms 前置留白带入旧题残音
    listener.ringBuffer.push(new Float32Array(16000))
    expect(listener.ringBuffer.total).toBe(16000)
    listener.setSeq(2)
    expect(listener.minSample).toBe(16000)

    // 发起一条处于 gen1 的在途 STT 请求
    listener._transcribe({ audio: 'AA==', format: 'wav', timeoutMs: 1000, seq: 2, gen: gen1 })
    expect(listener.inFlight).toBe(true)

    // 并发 stop()（其 audioContext.close 尚未完成）后立刻 start() 新会话
    const stopPromise = listener.stop()
    expect(listener.isRunning()).toBe(false)
    expect(listener.audioContext).toBeNull()

    listener.setSeq(2)
    await listener.start()
    expect(listener.isRunning()).toBe(true)
    const activeCtx = listener.audioContext
    expect(activeCtx && activeCtx.id).toBe(2)

    // 旧 stop 的 close() 落袋，不能清空新 start() 建立的资源
    resolveClose1()
    await stopPromise
    expect(listener.isRunning()).toBe(true)
    expect(listener.audioContext).toBe(activeCtx)

    // 旧会话 gen1 的迟到 STT 回包即使 seq 相同也必须被 listenGen 拦截
    resolveStt1({ text: '第一个' })
    await Promise.resolve()
    await Promise.resolve()
    expect(results).toHaveLength(0)

    // blockedUntil 期间的新会话回包也要被丢弃
    listener.ignoreUntil(nowMs + 2000)
    listener._transcribe({ audio: 'AA==', format: 'wav', timeoutMs: 1000, seq: 2, gen: listener.listenGen })
    await Promise.resolve()
    await Promise.resolve()
    expect(results).toHaveLength(0)

    // 离开屏蔽窗口后正常回调
    nowMs += 3000
    listener._transcribe({ audio: 'AA==', format: 'wav', timeoutMs: 1000, seq: 2, gen: listener.listenGen })
    await Promise.resolve()
    await Promise.resolve()
    expect(results).toEqual([{ text: '第二个', seq: 2, mode: 'stt' }])

    await listener.stop()
  })
})
