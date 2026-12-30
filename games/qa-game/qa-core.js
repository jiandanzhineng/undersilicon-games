/**
 * 问答游戏纯逻辑核心（QA Game core）
 * 设置与安全上限、连对跳蛋奖励、题库导入校验、本机存档归一化、答题队列、语音口令解析。
 * 不碰 DOM 和网络；浏览器挂 window.QACore，Node 可直接 require。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.QACore = factory()
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict'

  const SAFE_SHOCK_MAX = 30
  const MIN_OPTIONS = 2
  const MAX_OPTIONS = 4

  const DEFAULT_SETTINGS = {
    bankId: 'maid-rules',
    questionTime: 30,
    inputMode: 'voice',
    punishUnknown: true,
    shuffleQuestions: false,
    shockVoltage: 15,
    shockDuration: 2,
    allowUnsafeIntensity: false,
    totalTime: 0
  }

  const RANGES = {
    questionTime: [0, 300],
    shockVoltage: [10, 100],
    safeShockVoltage: [10, SAFE_SHOCK_MAX],
    shockDuration: [1, 10],
    totalTime: [0, 600]
  }

  // 连对奖励（跳蛋）的默认值和范围，与 vocab-game 保持一致。
  const STREAK_VIBE_DEFAULTS = {
    vibeStreak: 3,
    vibeStrength: 80,
    vibeStrengthStep: 20,
    vibeMaxStrength: 255,
    vibeDuration: 5,
    vibeDurationStep: 1,
    vibeMaxDuration: 20
  }

  const STREAK_VIBE_RANGES = {
    vibeStreak: [1, 50],
    vibeStrength: [0, 255],
    vibeStrengthStep: [0, 255],
    vibeMaxStrength: [0, 255],
    vibeDuration: [1, 60],
    vibeDurationStep: [0, 30],
    vibeMaxDuration: [1, 120]
  }

  function toNumber(value, fallback) {
    if (value === '' || value === null || typeof value === 'boolean') return fallback
    const n = Number(value)
    return isFinite(n) ? n : fallback
  }

  function clampInt(value, fallback, min, max) {
    const n = Math.floor(toNumber(value, fallback))
    return Math.max(min, Math.min(max, n))
  }

  function shuffle(list, random) {
    const arr = Array.isArray(list) ? list.slice() : []
    const rnd = typeof random === 'function' ? random : Math.random
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1))
      const tmp = arr[i]
      arr[i] = arr[j]
      arr[j] = tmp
    }
    return arr
  }

  function uniqueStrings(list) {
    const out = []
    const seen = new Set()
    ;(Array.isArray(list) ? list : []).forEach(item => {
      const id = String(item == null ? '' : item).trim()
      if (!id || seen.has(id)) return
      seen.add(id)
      out.push(id)
    })
    return out
  }

  function hashText(text) {
    let h = 2166136261
    const s = String(text == null ? '' : text)
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 16777619)
    }
    return (h >>> 0).toString(36)
  }

  // 电击电压安全解析：默认未开启高强度时钳制到 10..30V，开启后 10..100V。
  function resolveShockVoltage(voltage, allowUnsafe) {
    const max = allowUnsafe ? RANGES.shockVoltage[1] : SAFE_SHOCK_MAX
    return clampInt(voltage, DEFAULT_SETTINGS.shockVoltage, RANGES.shockVoltage[0], max)
  }

  function normalizeStreakVibe(params) {
    const src = params && typeof params === 'object' ? params : {}
    const out = {}
    Object.keys(STREAK_VIBE_DEFAULTS).forEach(key => {
      const range = STREAK_VIBE_RANGES[key]
      out[key] = clampInt(src[key], STREAK_VIBE_DEFAULTS[key], range[0], range[1])
    })
    return out
  }

  // 连对 streak 题时的跳蛋奖励：未达门槛返回 null；达到门槛按起始值，
  // 之后每多连对一题强度、时长各加一档并分别封顶；上限低于起始值时以上限为准。
  function streakReward(params, streak) {
    const cfg = normalizeStreakVibe(params)
    const n = Math.floor(Number(streak))
    if (!isFinite(n) || n < cfg.vibeStreak) return null
    const extra = n - cfg.vibeStreak
    const strength = Math.min(cfg.vibeMaxStrength, cfg.vibeStrength + extra * cfg.vibeStrengthStep)
    const seconds = Math.min(cfg.vibeMaxDuration, cfg.vibeDuration + extra * cfg.vibeDurationStep)
    return { streak: n, level: extra + 1, strength: strength, seconds: seconds }
  }

  function isValidCorrectIndex(value, optionCount) {
    if (typeof value === 'boolean' || value === null || value === undefined || value === '') return false
    const n = Number(value)
    return Number.isInteger(n) && n >= 0 && n < optionCount
  }

  function validateQuestion(raw, idx, idPrefix) {
    const index = Math.max(0, Math.floor(toNumber(idx, 0)))
    const label = '第 ' + (index + 1) + ' 题'
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: label + '格式无效，需为题目对象' }
    }
    const questionText = typeof raw.question === 'string' ? raw.question.trim() : ''
    if (!questionText) {
      return { ok: false, error: label + '缺少有效的题干（question）' }
    }
    if (!Array.isArray(raw.options)) {
      return { ok: false, error: label + '缺少选项数组（options）' }
    }
    if (raw.options.length < MIN_OPTIONS) {
      return { ok: false, error: label + '选项数量不足，语音与选项需提供 2~4 项' }
    }
    if (raw.options.length > MAX_OPTIONS) {
      return {
        ok: false,
        error: label + '有 ' + raw.options.length + ' 个选项，语音与选项仅支持 2~4 项'
      }
    }
    const options = []
    for (let i = 0; i < raw.options.length; i++) {
      const opt = typeof raw.options[i] === 'string' ? raw.options[i].trim() : ''
      if (!opt) {
        return { ok: false, error: label + '的第 ' + (i + 1) + ' 个选项为空' }
      }
      options.push(opt)
    }
    if (!isValidCorrectIndex(raw.correct, options.length)) {
      return {
        ok: false,
        error: label + '的正确答案索引（correct）无效，应为 0~' + (options.length - 1) + ' 的整数'
      }
    }
    const prefix = String(idPrefix || 'q').trim() || 'q'
    const rawId = typeof raw.id === 'string' ? raw.id.trim() : ''
    const id = rawId || (prefix + '-' + (index + 1))
    let explanation = ''
    if (raw.explanation !== null && raw.explanation !== undefined) {
      const expType = typeof raw.explanation
      if (expType !== 'string' && expType !== 'number' && expType !== 'boolean') {
        return { ok: false, error: label + '的解析（explanation）需为文本' }
      }
      explanation = String(raw.explanation).trim()
    }
    return {
      ok: true,
      question: {
        id: id,
        question: questionText,
        options: options,
        correct: Number(raw.correct),
        explanation: explanation
      }
    }
  }

  // 规范化单道题目；无效返回 null。
  function normalizeQuestion(raw, idx, idPrefix) {
    const res = validateQuestion(raw, idx, idPrefix)
    return res.ok ? res.question : null
  }

  function stripJsonExt(name) {
    const s = String(name == null ? '' : name).trim()
    if (!s) return ''
    const base = s.replace(/^.*[\\/]/, '')
    return base.replace(/\.json$/i, '').trim()
  }

  function makeUniqueId(preferred, existingSet, fallbackSeed) {
    const taken = existingSet || new Set()
    const clean = String(preferred == null ? '' : preferred)
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    let base = clean || ('custom-' + hashText(fallbackSeed))
    if (!taken.has(base)) return base
    let suffix = 2
    while (taken.has(base + '-' + suffix)) suffix += 1
    return base + '-' + suffix
  }

  // 解析并校验导入题库：支持 { title, description, version, questions: [...] } 以及纯题目数组 [...] 。
  // 返回 { ok: true, bank } 或 { ok: false, error }。
  function parseImportedBank(rawTextOrObj, opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    let parsed = rawTextOrObj
    if (typeof rawTextOrObj === 'string') {
      const cleaned = rawTextOrObj.replace(/^\uFEFF/, '').trim()
      if (!cleaned) return { ok: false, error: '导入内容为空' }
      try {
        parsed = JSON.parse(cleaned)
      } catch (err) {
        return { ok: false, error: 'JSON 解析失败：' + (err && err.message ? err.message : '格式错误') }
      }
    }
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, error: '题库格式无效，需为题目数组或包含 questions 数组的对象' }
    }

    let rawQuestions = null
    let meta = {}
    if (Array.isArray(parsed)) {
      rawQuestions = parsed
    } else if (Array.isArray(parsed.questions)) {
      rawQuestions = parsed.questions
      meta = parsed
    } else {
      return { ok: false, error: '题库格式错误，需包含 questions 数组或直接为题目数组' }
    }

    if (!rawQuestions.length) {
      return { ok: false, error: '题库至少需要包含 1 道题目' }
    }

    const title = (typeof meta.title === 'string' && meta.title.trim())
      || (typeof o.title === 'string' && o.title.trim())
      || stripJsonExt(o.fileName)
      || '自定义题库'
    const description = typeof meta.description === 'string' ? meta.description.trim() : ''
    const version = (typeof meta.version === 'string' && meta.version.trim()) || '1.0.0'

    const existingSet = new Set(Array.isArray(o.existingIds) ? o.existingIds.map(String) : [])
    const preferredId = (typeof o.id === 'string' && o.id.trim())
      || (typeof meta.id === 'string' && meta.id.trim())
      || ''
    const seed = title + '|' + rawQuestions.length + '|' + (o.now != null ? o.now : Date.now())
    const bankId = makeUniqueId(preferredId, existingSet, seed)

    const questions = []
    const usedQIds = new Set()
    for (let i = 0; i < rawQuestions.length; i++) {
      const res = validateQuestion(rawQuestions[i], i, bankId)
      if (!res.ok) return { ok: false, error: res.error }
      const q = res.question
      if (usedQIds.has(q.id)) {
        let n = 2
        while (usedQIds.has(q.id + '-' + n)) n += 1
        q.id = q.id + '-' + n
      }
      usedQIds.add(q.id)
      questions.push(q)
    }

    return {
      ok: true,
      bank: {
        id: bankId,
        title: title,
        description: description,
        version: version,
        builtin: false,
        questions: questions
      }
    }
  }

  function normalizeBankRecord(raw, isBuiltin, usedIds) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const rawId = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!rawId || (usedIds && usedIds.has(rawId))) return null
    const res = parseImportedBank(raw, { id: rawId, existingIds: usedIds ? Array.from(usedIds) : [] })
    if (!res.ok) return null
    const bank = res.bank
    bank.id = rawId
    bank.builtin = !!isBuiltin
    return bank
  }

  // 存档设置归一化：不从持久化存档继承 allowUnsafeIntensity，默认强制 false 并钳制电压 ≤30V。
  // 高强度许可仅由运行时宿主参数显式授予。
  function normalizeSettings(raw, validBankIds) {
    const src = raw && typeof raw === 'object' ? raw : {}
    const allowUnsafe = false
    const list = Array.isArray(validBankIds) ? validBankIds.map(String).filter(Boolean) : []
    let bankId = typeof src.bankId === 'string' ? src.bankId.trim() : ''
    if (list.length) {
      if (!bankId || list.indexOf(bankId) < 0) {
        bankId = list.indexOf(DEFAULT_SETTINGS.bankId) >= 0 ? DEFAULT_SETTINGS.bankId : list[0]
      }
    } else if (!bankId) {
      bankId = DEFAULT_SETTINGS.bankId
    }
    return {
      bankId: bankId,
      questionTime: clampInt(src.questionTime, DEFAULT_SETTINGS.questionTime, RANGES.questionTime[0], RANGES.questionTime[1]),
      inputMode: src.inputMode === 'touch' ? 'touch' : DEFAULT_SETTINGS.inputMode,
      punishUnknown: src.punishUnknown !== false,
      shuffleQuestions: src.shuffleQuestions === true,
      shockVoltage: resolveShockVoltage(src.shockVoltage, allowUnsafe),
      shockDuration: clampInt(src.shockDuration, DEFAULT_SETTINGS.shockDuration, RANGES.shockDuration[0], RANGES.shockDuration[1]),
      allowUnsafeIntensity: allowUnsafe,
      totalTime: clampInt(src.totalTime, DEFAULT_SETTINGS.totalTime, RANGES.totalTime[0], RANGES.totalTime[1])
    }
  }

  function normalizeProgressEntry(raw, validQuestionIds) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const validSet = validQuestionIds ? new Set(validQuestionIds) : null
    let doneIds = uniqueStrings(raw.doneIds)
    let queue = uniqueStrings(raw.queue)
    if (validSet) {
      doneIds = doneIds.filter(id => validSet.has(id))
      queue = queue.filter(id => validSet.has(id))
    }
    const doneSet = new Set(doneIds)
    queue = queue.filter(id => !doneSet.has(id))
    const correctCount = Math.max(0, clampInt(raw.correctCount, 0, 0, 1000000))
    const wrongCount = Math.max(0, clampInt(raw.wrongCount, 0, 0, 1000000))
    const streak = Math.max(0, clampInt(raw.streak, 0, 0, 1000000))
    const maxStreak = Math.max(streak, clampInt(raw.maxStreak, 0, 0, 1000000))
    const updatedAt = Math.max(0, toNumber(raw.updatedAt, 0))
    return {
      queue: queue,
      doneIds: doneIds,
      correctCount: correctCount,
      wrongCount: wrongCount,
      streak: streak,
      maxStreak: maxStreak,
      updatedAt: updatedAt
    }
  }

  // 规范化本机 localStorage 存档：
  // { v: 1, settings, customBanks: [], progress: { [bankId]: { queue, doneIds, correctCount, wrongCount, streak, maxStreak, updatedAt } } }
  function normalizeStorage(raw, builtinBanks) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const usedIds = new Set()
    const bankQuestionIds = new Map()
    const allBankIds = []

    ;(Array.isArray(builtinBanks) ? builtinBanks : []).forEach(b => {
      try {
        const bank = normalizeBankRecord(b, true, usedIds)
        if (!bank) return
        usedIds.add(bank.id)
        allBankIds.push(bank.id)
        bankQuestionIds.set(bank.id, bank.questions.map(q => q.id))
      } catch (_) {}
    })

    const customBanks = []
    let rawCustomBanks = []
    try {
      if (Array.isArray(src.customBanks)) rawCustomBanks = src.customBanks
    } catch (_) {
      rawCustomBanks = []
    }
    rawCustomBanks.forEach(b => {
      try {
        const bank = normalizeBankRecord(b, false, usedIds)
        if (!bank) return
        usedIds.add(bank.id)
        allBankIds.push(bank.id)
        bankQuestionIds.set(bank.id, bank.questions.map(q => q.id))
        customBanks.push(bank)
      } catch (_) {}
    })

    let rawSettings = null
    try {
      rawSettings = src.settings
    } catch (_) {
      rawSettings = null
    }
    const settings = normalizeSettings(rawSettings, allBankIds)
    const progress = {}
    let rawProgress = null
    try {
      rawProgress = src.progress
    } catch (_) {
      rawProgress = null
    }
    if (rawProgress && typeof rawProgress === 'object' && !Array.isArray(rawProgress)) {
      Object.keys(rawProgress).forEach(bankId => {
        try {
          if (allBankIds.length && !bankQuestionIds.has(bankId)) return
          const validIds = bankQuestionIds.has(bankId) ? bankQuestionIds.get(bankId) : null
          const entry = normalizeProgressEntry(rawProgress[bankId], validIds)
          if (entry) progress[bankId] = entry
        } catch (_) {}
      })
    }

    return {
      v: 1,
      settings: settings,
      customBanks: customBanks,
      progress: progress
    }
  }

  // 答题队列：答对进下一题并记录 done；答错/超时/不会将当前题移至队尾重做、streak 清零。
  class QAQueue {
    constructor(questions, options) {
      const opts = options && typeof options === 'object' ? options : {}
      this.punishUnknown = opts.punishUnknown !== false
      this.questionMap = new Map()
      this.allIds = []

      ;(Array.isArray(questions) ? questions : []).forEach((item, idx) => {
        const q = normalizeQuestion(item, idx, 'q')
        if (!q) return
        let id = q.id
        if (this.questionMap.has(id)) {
          let n = 2
          while (this.questionMap.has(id + '-' + n)) n += 1
          id = id + '-' + n
          q.id = id
        }
        this.questionMap.set(id, q)
        this.allIds.push(id)
      })

      this.queue = []
      this.doneIds = []
      this.doneSet = new Set()
      this.correctCount = 0
      this.wrongCount = 0
      this.streak = 0
      this.maxStreak = 0

      const saved = opts.progress && typeof opts.progress === 'object' ? opts.progress : null
      const hasSaved = saved && (Array.isArray(saved.queue) || Array.isArray(saved.doneIds))
      if (hasSaved) {
        const norm = normalizeProgressEntry(saved, this.allIds)
        if (norm && (norm.queue.length > 0 || norm.doneIds.length > 0)) {
          this.doneIds = norm.doneIds.slice()
          this.doneSet = new Set(this.doneIds)
          const inQueue = new Set(norm.queue)
          const missing = this.allIds.filter(id => !this.doneSet.has(id) && !inQueue.has(id))
          this.queue = norm.queue.concat(opts.shuffle ? shuffle(missing, opts.random) : missing)
          this.correctCount = norm.correctCount
          this.wrongCount = norm.wrongCount
          this.streak = norm.streak
          this.maxStreak = norm.maxStreak
          return
        }
      }
      this.queue = opts.shuffle ? shuffle(this.allIds, opts.random) : this.allIds.slice()
    }

    current() {
      if (!this.queue.length) return null
      return this.questionMap.get(this.queue[0]) || null
    }

    remaining() {
      return this.queue.length
    }

    total() {
      return this.allIds.length
    }

    doneCount() {
      return this.doneIds.length
    }

    isFinished() {
      return this.queue.length === 0
    }

    _requeueCurrent(shouldShock) {
      const q = this.current()
      if (!q) {
        return {
          correct: false,
          expectedIndex: -1,
          explanation: '',
          finished: true,
          streak: this.streak,
          maxStreak: this.maxStreak,
          shouldShock: false,
          question: null
        }
      }
      this.queue.push(this.queue.shift())
      this.wrongCount += 1
      this.streak = 0
      return {
        correct: false,
        expectedIndex: q.correct,
        explanation: q.explanation || '',
        finished: false,
        streak: 0,
        maxStreak: this.maxStreak,
        shouldShock: !!shouldShock,
        question: q
      }
    }

    submit(optionIndex) {
      const q = this.current()
      if (!q) {
        return {
          correct: false,
          expectedIndex: -1,
          explanation: '',
          finished: true,
          streak: this.streak,
          maxStreak: this.maxStreak,
          shouldShock: false,
          question: null
        }
      }
      const valid = optionIndex !== null && optionIndex !== undefined && optionIndex !== '' && typeof optionIndex !== 'boolean'
      const idx = valid ? Number(optionIndex) : -1
      if (Number.isInteger(idx) && idx === q.correct) {
        this.queue.shift()
        if (!this.doneSet.has(q.id)) {
          this.doneSet.add(q.id)
          this.doneIds.push(q.id)
        }
        this.correctCount += 1
        this.streak += 1
        if (this.streak > this.maxStreak) this.maxStreak = this.streak
        return {
          correct: true,
          expectedIndex: q.correct,
          explanation: q.explanation || '',
          finished: this.queue.length === 0,
          streak: this.streak,
          maxStreak: this.maxStreak,
          shouldShock: false,
          question: q
        }
      }
      return this._requeueCurrent(true)
    }

    markUnknown(punishOverride) {
      const shouldShock = punishOverride !== undefined ? !!punishOverride : !!this.punishUnknown
      return this._requeueCurrent(shouldShock)
    }

    timeout() {
      return this._requeueCurrent(true)
    }

    snapshot(now) {
      return {
        queue: this.queue.slice(),
        doneIds: this.doneIds.slice(),
        correctCount: this.correctCount,
        wrongCount: this.wrongCount,
        streak: this.streak,
        maxStreak: this.maxStreak,
        updatedAt: Math.max(0, toNumber(now, Date.now()))
      }
    }

    stats() {
      return {
        total: this.total(),
        done: this.doneCount(),
        remaining: this.remaining(),
        correctCount: this.correctCount,
        wrongCount: this.wrongCount,
        streak: this.streak,
        maxStreak: this.maxStreak
      }
    }
  }

  // 语音口令解析：多字明确口令做子串匹配，单字/同音词仅做整句精确匹配（防日常语句误触发）。
  const VOICE_CONTINUE = /(继续|下一个|下一题|下一)/
  const VOICE_UNKNOWN = /(不认识|不会|不知道|不记得|忘了|跳过)/
  const VOICE_CHOICE_PATTERNS = [
    { index: 1, patterns: ['第一个', '第一', '一个', '一号', '选一', '一是'] },
    { index: 2, patterns: ['第二个', '第二', '二个', '两个', '二号', '选二'] },
    { index: 3, patterns: ['第三个', '第三', '三个', '三号', '选三'] },
    { index: 4, patterns: ['第四个', '第四', '四个', '四号', '选四'] }
  ]
  // 单独说的数字/字母/同音字；「是」不算四。
  const VOICE_EXACT = {
    '一': 1, '衣': 1, '医': 1,
    '二': 2, '两': 2, '儿': 2, '而': 2,
    '三': 3, '山': 3, '伞': 3,
    '四': 4, '寺': 4, '似': 4,
    '1': 1, '2': 2, '3': 3, '4': 4,
    'a': 1, 'b': 2, 'c': 3, 'd': 4
  }

  function normalizeVoiceText(text) {
    return String(text == null ? '' : text)
      .toLowerCase()
      .replace(/[\s，。！？、,.!?;；:："'“”‘’（）()【】[\]…—_-]/g, '')
  }

  // 语音识别文本 → 指令。返回 { action: 'choice', index }（1-based）/ 'unknown' / 'continue' / 'ignore'。
  function parseVoiceCommand(text) {
    const raw = normalizeVoiceText(text)
    if (!raw) return { action: 'ignore', reason: 'empty' }
    const wantsContinue = VOICE_CONTINUE.test(raw)
    const wantsUnknown = VOICE_UNKNOWN.test(raw)
    const choiceText = raw
      .replace(/(继续吧?|下一个|下一题|下一)/g, '')
      .replace(/(不认识|不会|不知道|不记得|忘了|跳过)/g, '')
    const hits = new Set()
    VOICE_CHOICE_PATTERNS.forEach(item => {
      item.patterns.forEach(pattern => {
        if (choiceText.indexOf(pattern) >= 0) hits.add(item.index)
      })
    })
    const digit = choiceText.match(/第([1-4])个?/) || choiceText.match(/([1-4])个/) || choiceText.match(/选([1-4])/)
    if (digit) hits.add(Number(digit[1]))
    const latin = choiceText.match(/选([abcd])/)
    if (latin) hits.add(VOICE_EXACT[latin[1]])
    if (VOICE_EXACT[choiceText] != null) hits.add(VOICE_EXACT[choiceText])
    if (hits.size > 1) return { action: 'ignore', reason: 'multiple-choices' }
    if (hits.size === 1) {
      const index = Array.from(hits)[0]
      if (wantsContinue || wantsUnknown) return { action: 'ignore', reason: 'mixed-intent' }
      return { action: 'choice', index: index }
    }
    if (wantsContinue && wantsUnknown) return { action: 'ignore', reason: 'mixed-intent' }
    if (wantsContinue) return { action: 'continue' }
    if (wantsUnknown) return { action: 'unknown' }
    return { action: 'ignore', reason: 'not-recognized' }
  }

  return {
    SAFE_SHOCK_MAX: SAFE_SHOCK_MAX,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    RANGES: RANGES,
    STREAK_VIBE_DEFAULTS: STREAK_VIBE_DEFAULTS,
    STREAK_VIBE_RANGES: STREAK_VIBE_RANGES,
    normalizeStreakVibe: normalizeStreakVibe,
    streakReward: streakReward,
    resolveShockVoltage: resolveShockVoltage,
    normalizeSettings: normalizeSettings,
    normalizeQuestion: normalizeQuestion,
    parseImportedBank: parseImportedBank,
    normalizeStorage: normalizeStorage,
    QAQueue: QAQueue,
    shuffle: shuffle,
    normalizeVoiceText: normalizeVoiceText,
    parseVoiceCommand: parseVoiceCommand
  }
})
