/**
 * 问答游戏页面编排（QA Game）
 * 首页 / 题库管理 / 设置 / 等待手动开启 / 答题 / 结算页。
 * 纯逻辑在 qa-core.js，内置题库在 banks.js，语音采集在 voice.js。
 * 本机 localStorage 持久化（不做云同步），无自动朗读，遵守 30V 安全护栏与全路径安全停机。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory({
      core: require('./qa-core.js'),
      banks: require('./banks.js'),
      voice: require('./voice.js')
    })
  } else {
    root.QAGameModule = factory({
      core: root.QACore,
      banks: root.QA_BANKS,
      voice: root.QAVoice
    })
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (mods) {
  'use strict'

  const QC = mods.core
  const QA_BANKS = Array.isArray(mods.banks) ? mods.banks : []
  const QV = mods.voice

  const STORAGE_KEY = 'qa-game:save:v1'
  const HOST_OVERRIDE_KEY = 'qa-game:host-override:v1'
  const WRONG_REVIEW_MS = 10000
  const CORRECT_EXP_REVIEW_MS = 3000
  const CORRECT_FAST_MS = 800
  const OPTION_LETTERS = ['A', 'B', 'C', 'D']
  const KWS_COMMAND_MAP = {
    choice_1: { action: 'choice', index: 1 },
    choice_2: { action: 'choice', index: 2 },
    choice_3: { action: 'choice', index: 3 },
    choice_4: { action: 'choice', index: 4 },
    continue: { action: 'continue' },
    unknown: { action: 'unknown' }
  }

  const t = (zh, vars) => {
    if (typeof GameI18n !== 'undefined' && GameI18n.t) return GameI18n.t(zh, vars)
    if (vars && typeof vars === 'object') {
      return String(zh).replace(/\{(\w+)\}/g, (m, k) => (vars[k] == null ? m : String(vars[k])))
    }
    return zh
  }

  function clamp(value, min, max) {
    const n = Number(value)
    if (!isFinite(n)) return min
    return Math.max(min, Math.min(max, n))
  }

  function clampInt(value, fallback, min, max) {
    const n = Math.floor(Number(value))
    if (!isFinite(n)) return fallback
    return Math.max(min, Math.min(max, n))
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.round(Number(ms) / 1000))
    const m = Math.floor(total / 60)
    const s = total % 60
    return m + ':' + (s < 10 ? '0' + s : String(s))
  }

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function memoryStorage() {
    const map = new Map()
    return {
      getItem: key => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => { map.set(key, String(value)) },
      removeItem: key => { map.delete(key) }
    }
  }

  function safeStorage(env) {
    try {
      const storage = env && env.localStorage
      if (!storage) return memoryStorage()
      storage.setItem('__qa_probe__', '1')
      storage.removeItem('__qa_probe__')
      return storage
    } catch (_) {
      return memoryStorage()
    }
  }

  function isEditableTarget(target) {
    if (!target) return false
    const tag = String(target.tagName || '').toUpperCase()
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
    if (target.isContentEditable) return true
    return false
  }

  class QAGame {
    constructor(options) {
      const opts = options || {}
      this.env = opts.window || (typeof window !== 'undefined' ? window : null)
      this.doc = opts.document || (typeof document !== 'undefined' ? document : null)
      this.deviceApi = opts.deviceApi || (this.env && this.env.DeviceAPI) || null
      this.timers = opts.timers || {
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: id => clearInterval(id),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: id => clearTimeout(id)
      }
      this.now = typeof opts.now === 'function' ? opts.now : () => Date.now()
      this.random = typeof opts.random === 'function' ? opts.random : Math.random
      this.storage = opts.storage || safeStorage(this.env)
      this.builtinBanks = Array.isArray(opts.builtinBanks)
        ? opts.builtinBanks
        : ((this.env && Array.isArray(this.env.QA_BANKS) && this.env.QA_BANKS.length) ? this.env.QA_BANKS : QA_BANKS)

      this.hostParams = {}
      this.manualStart = false
      this.vibeParams = QC.normalizeStreakVibe(null)
      this.store = this._loadStore()
      this.config = Object.assign({}, QC.DEFAULT_SETTINGS, this.store.settings, {
        allowUnsafeIntensity: false
      })
      this.config.shockVoltage = QC.resolveShockVoltage(this.config.shockVoltage, false)
      this.store.settings.allowUnsafeIntensity = false
      this.hostSnapshot = {
        questionTime: QC.DEFAULT_SETTINGS.questionTime,
        shockVoltage: QC.DEFAULT_SETTINGS.shockVoltage,
        shockDuration: QC.DEFAULT_SETTINGS.shockDuration,
        allowUnsafeIntensity: false
      }
      this.shock = {
        voltage: QC.resolveShockVoltage(this.config.shockVoltage, false),
        duration: this.config.shockDuration
      }
      this.voiceMode = String(this.config.inputMode) === 'voice'
      this.testAudioUrl = opts.testAudioUrl || (QV && QV.parseTestAudioFromLocation ? QV.parseTestAudioFromLocation(this.env && this.env.location) : '')
      this.voice = opts.voice || (QV && QV.VoiceCommandListener ? new QV.VoiceCommandListener({
        window: this.env,
        deviceApi: this.deviceApi,
        timers: this.timers,
        now: this.now,
        testAudioUrl: this.testAudioUrl,
        onResult: result => this._onVoiceResult(result),
        onStatus: (status, detail) => this._onVoiceStatus(status, detail),
        onError: error => this._log('语音识别失败: ' + ((error && error.message) || error), 'warning')
      }) : {
        prime() {},
        primeMic: async () => null,
        setSeq() {},
        ignoreUntil() {},
        start: async () => { throw new Error('NO_VOICE_MODULE') },
        stop: async () => {},
        isRunning: () => false
      })

      this.queue = null
      this.session = {
        startedAt: 0,
        endedAt: 0,
        total: 0,
        correctCount: 0,
        wrongCount: 0,
        maxStreak: 0,
        finished: false,
        reason: ''
      }
      this.state = {
        view: 'home',
        paused: false,
        pausedAt: 0,
        question: null,
        selected: 0,
        correctIndex: 0,
        questionSeq: 0,
        questionEndsAt: 0,
        answerEndsAt: 0,
        totalEndsAt: 0,
        answered: false,
        pendingFinished: false,
        pendingAdvance: false,
        pendingRestart: false,
        lastReason: '',
        lastExplanation: '',
        locked: null
      }

      this.tickTimer = null
      this.fastAdvanceTimer = null
      this.shockTimer = null
      this.shockGen = 0
      this.vibeTimer = null
      this.vibeGen = 0
      this.vibeActive = false
      this.toastTimer = null
      this.voiceMissTimer = null
      this.voiceOk = false
      this.voiceFallback = false
      this.voiceStarting = false
      this.voiceStartGen = 0
      this.voiceResumeNeeded = false
      this.starting = false
      this.lockMsgBound = false
      this.aborted = false
      this.pageExitHandled = false
      this.lastResult = ''

      this.visibilityHandler = null
      this.unloadHandler = null
      this.keyHandler = null
      this.errorHandler = null
    }

    _loadStore() {
      let parsed = null
      try {
        const raw = this.storage.getItem(STORAGE_KEY)
        if (raw) parsed = JSON.parse(raw)
      } catch (_) {
        parsed = null
      }
      try {
        const normalized = QC.normalizeStorage(parsed, this.builtinBanks)
        if (normalized && normalized.settings) {
          normalized.settings.allowUnsafeIntensity = false
          normalized.settings.shockVoltage = QC.resolveShockVoltage(normalized.settings.shockVoltage, false)
        }
        return normalized
      } catch (_) {
        return QC.normalizeStorage(null, this.builtinBanks)
      }
    }

    _saveStore() {
      try {
        const persisted = Object.assign({}, this.store, {
          settings: Object.assign({}, this.store.settings, {
            allowUnsafeIntensity: false
          })
        })
        this.storage.setItem(STORAGE_KEY, JSON.stringify(persisted))
        return true
      } catch (_) {
        return false
      }
    }

    _readHostOverride() {
      try {
        const raw = this.storage.getItem(HOST_OVERRIDE_KEY)
        return raw ? JSON.parse(raw) : null
      } catch (_) {
        return null
      }
    }

    _writeHostOverride(data) {
      try {
        this.storage.setItem(HOST_OVERRIDE_KEY, JSON.stringify(data))
      } catch (_) {}
    }

    _clearHostOverride() {
      try {
        this.storage.removeItem(HOST_OVERRIDE_KEY)
      } catch (_) {}
    }

    _getAllBanks() {
      const list = []
      const seen = new Set()
      const push = (raw, builtin) => {
        if (!raw || !raw.id || seen.has(raw.id)) return
        seen.add(raw.id)
        list.push(Object.assign({}, raw, { builtin: !!builtin }))
      }
      ;(this.builtinBanks || []).forEach(b => push(b, true))
      ;(this.store.customBanks || []).forEach(b => push(b, false))
      return list
    }

    _getBankById(id) {
      const all = this._getAllBanks()
      const found = all.find(b => b.id === id)
      return found || all[0] || null
    }

    _getCurrentBank() {
      const bank = this._getBankById(this.config.bankId)
      if (bank && bank.id !== this.config.bankId) {
        this.config.bankId = bank.id
        this.store.settings.bankId = bank.id
        this._saveStore()
      }
      return bank
    }

    _getEffectiveShockVoltage() {
      return QC.resolveShockVoltage(this.config.shockVoltage, this.config.allowUnsafeIntensity)
    }

    updateParameters(params) {
      const next = params && typeof params === 'object' ? params : {}
      this.hostParams = next
      this.vibeParams = QC.normalizeStreakVibe(next)
      if (Object.prototype.hasOwnProperty.call(next, 'manualStart')) {
        this.manualStart = next.manualStart === true
      }
      // 高强度许可仅由当前宿主参数显式传入 true 授予，缺失或非 true 一律强制 false。
      const allowUnsafe = next.allowUnsafeIntensity === true
      this.config.allowUnsafeIntensity = allowUnsafe
      this.store.settings.allowUnsafeIntensity = false
      if (Object.prototype.hasOwnProperty.call(next, 'totalTime')) {
        this.config.totalTime = clampInt(next.totalTime, QC.DEFAULT_SETTINGS.totalTime, QC.RANGES.totalTime[0], QC.RANGES.totalTime[1])
        this.store.settings.totalTime = this.config.totalTime
      }

      const hostQTime = Object.prototype.hasOwnProperty.call(next, 'questionTime')
        ? clampInt(next.questionTime, QC.DEFAULT_SETTINGS.questionTime, QC.RANGES.questionTime[0], QC.RANGES.questionTime[1])
        : this.hostSnapshot.questionTime
      const hostVoltage = Object.prototype.hasOwnProperty.call(next, 'shockVoltage')
        ? clampInt(next.shockVoltage, QC.DEFAULT_SETTINGS.shockVoltage, QC.RANGES.shockVoltage[0], QC.RANGES.shockVoltage[1])
        : this.hostSnapshot.shockVoltage
      const hostDuration = Object.prototype.hasOwnProperty.call(next, 'shockDuration')
        ? clampInt(next.shockDuration, QC.DEFAULT_SETTINGS.shockDuration, QC.RANGES.shockDuration[0], QC.RANGES.shockDuration[1])
        : this.hostSnapshot.shockDuration
      const hostAllowUnsafe = allowUnsafe
      this.hostSnapshot = {
        questionTime: hostQTime,
        shockVoltage: hostVoltage,
        shockDuration: hostDuration,
        allowUnsafeIntensity: hostAllowUnsafe
      }

      const ov = this._readHostOverride()
      const hasOv = ov && typeof ov === 'object'
      const sameHost = hasOv
        && Number(ov.hostQuestionTime) === hostQTime
        && Number(ov.hostShockVoltage) === hostVoltage
        && Number(ov.hostShockDuration) === hostDuration
        && Boolean(ov.hostAllowUnsafe) === Boolean(hostAllowUnsafe)

      if (sameHost) {
        if (ov.questionTime != null) {
          this.config.questionTime = clampInt(ov.questionTime, hostQTime, QC.RANGES.questionTime[0], QC.RANGES.questionTime[1])
        }
        if (ov.shockVoltage != null) {
          this.config.shockVoltage = clampInt(ov.shockVoltage, hostVoltage, QC.RANGES.shockVoltage[0], QC.RANGES.shockVoltage[1])
        }
        if (ov.shockDuration != null) {
          this.config.shockDuration = clampInt(ov.shockDuration, hostDuration, QC.RANGES.shockDuration[0], QC.RANGES.shockDuration[1])
        }
      } else {
        if (Object.prototype.hasOwnProperty.call(next, 'questionTime')) this.config.questionTime = hostQTime
        if (Object.prototype.hasOwnProperty.call(next, 'shockVoltage')) this.config.shockVoltage = hostVoltage
        if (Object.prototype.hasOwnProperty.call(next, 'shockDuration')) this.config.shockDuration = hostDuration
        if (hasOv) this._clearHostOverride()
      }

      this.config.shockVoltage = QC.resolveShockVoltage(this.config.shockVoltage, this.config.allowUnsafeIntensity)
      this.shock = {
        voltage: this._getEffectiveShockVoltage(),
        duration: clampInt(this.config.shockDuration, QC.DEFAULT_SETTINGS.shockDuration, QC.RANGES.shockDuration[0], QC.RANGES.shockDuration[1])
      }
      this.store.settings = Object.assign({}, this.store.settings, {
        questionTime: this.config.questionTime,
        shockVoltage: this.config.shockVoltage,
        shockDuration: this.config.shockDuration,
        allowUnsafeIntensity: false,
        totalTime: this.config.totalTime
      })
      this.voiceMode = String(this.config.inputMode) === 'voice'
      this._saveStore()
    }

    _byId(id) {
      return this.doc && typeof this.doc.getElementById === 'function' ? this.doc.getElementById(id) : null
    }

    _setText(id, text) {
      const el = this._byId(id)
      if (el) el.textContent = text == null ? '' : String(text)
    }

    _setHidden(id, hidden) {
      const el = this._byId(id)
      if (el) el.hidden = !!hidden
    }

    _log(message, level) {
      const lv = level || 'info'
      if (this.deviceApi && typeof this.deviceApi.log === 'function') {
        try { this.deviceApi.log(lv, message) } catch (_) {}
      }
      if (typeof console !== 'undefined' && console.log) console.log('[QA-' + lv.toUpperCase() + '] ' + message)
    }

    _withTimeout(promise, ms) {
      let timerId = null
      const timeout = new Promise(resolve => {
        timerId = this.timers.setTimeout(() => {
          timerId = null
          resolve(null)
        }, ms)
      })
      return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
        if (timerId != null) {
          this.timers.clearTimeout(timerId)
          timerId = null
        }
      })
    }

    init() {
      this._applyI18n()
      this._bindUI()
      this._bindLockMessage()
      this._switchView('home')
      this._renderHome()
      this._renderStatus()
    }

    _applyI18n() {
      if (typeof GameI18n !== 'undefined' && GameI18n.apply) GameI18n.apply()
      if (this.doc && this.doc.body && this.doc.body.classList) {
        if (this.voiceMode) this.doc.body.classList.add('voice-mode')
        else this.doc.body.classList.remove('voice-mode')
      }
    }

    _primeVoiceGesture() {
      if (this.voice && typeof this.voice.prime === 'function') this.voice.prime()
      if (!this.voiceMode) return
      try {
        if (this.voice && typeof this.voice.primeMic === 'function') {
          const p = this.voice.primeMic()
          if (p && typeof p.catch === 'function') p.catch(() => {})
        }
      } catch (_) {}
    }

    _bindUI() {
      if (!this.doc || typeof this.doc.getElementById !== 'function') return
      const on = (id, event, fn) => {
        const el = this._byId(id)
        if (el && typeof el.addEventListener === 'function') el.addEventListener(event, fn)
      }
      on('qa-start-btn', 'click', () => {
        this._primeVoiceGesture()
        this._handleStart(false).catch(err => this._startFailed(err))
      })
      on('qa-restart-btn', 'click', () => {
        this._primeVoiceGesture()
        this._handleStart(true).catch(err => this._startFailed(err))
      })
      on('qa-gate-btn', 'click', () => {
        this._setHidden('qa-gate', true)
        this._primeVoiceGesture()
        this._handleStart(this.state.pendingRestart).catch(err => this._startFailed(err))
      })
      on('qa-settings-btn', 'click', () => this.openSettings())
      on('qa-change-bank', 'click', () => this.openBanks())
      on('qa-banks-back', 'click', () => this.openHome())
      on('qa-settings-back', 'click', () => this.openHome())
      on('qa-wait-start', 'click', () => {
        this._primeVoiceGesture()
        this.confirmManualStart().catch(err => this._startFailed(err))
      })
      on('qa-wait-cancel', 'click', () => this.cancelManualStart())
      on('qa-home-btn', 'click', () => this.backToStart())
      on('qa-voice-toggle', 'click', () => this.toggleVoice())
      on('qa-unknown', 'click', () => this.markUnknown())
      on('qa-continue', 'click', () => this.continueQuestion())
      on('qa-stop-btn', 'click', () => this.emergencyStop())
      on('qa-play-again', 'click', () => {
        this._primeVoiceGesture()
        this._handleStart(true).catch(err => this._startFailed(err))
      })
      on('qa-done-home', 'click', () => this.openHome())
      on('qa-options', 'click', event => {
        const target = event && event.target
        const btn = target && typeof target.closest === 'function' ? target.closest('.qa-opt') : null
        if (!btn) return
        this.answer(Number(btn.getAttribute('data-index')))
      })

      const handleBankClick = event => {
        const target = event && event.target
        if (!target || typeof target.closest !== 'function') return
        const del = target.closest('.qa-del-btn')
        if (del) {
          this.deleteCustomBank(String(del.getAttribute('data-bank') || ''))
          return
        }
        const main = target.closest('.qa-bank-main')
        if (main) this.selectBank(String(main.getAttribute('data-bank') || ''))
      }
      on('qa-builtin-list', 'click', handleBankClick)
      on('qa-custom-list', 'click', handleBankClick)
      on('qa-import-btn', 'click', () => this.importFromTextarea())
      on('qa-import-file', 'change', event => this._onImportFileChange(event))

      const settings = this._byId('qa-settings')
      if (settings && typeof settings.addEventListener === 'function') {
        settings.addEventListener('click', event => this._onSettingsClick(event))
        settings.addEventListener('change', event => this._onSettingsChange(event))
      }

      if (this.doc && typeof this.doc.addEventListener === 'function' && !this.visibilityHandler) {
        this.visibilityHandler = () => {
          if (this.doc.hidden) this.pause()
          else this.resume()
        }
        this.doc.addEventListener('visibilitychange', this.visibilityHandler)
      }

      if (this.env && typeof this.env.addEventListener === 'function' && !this.unloadHandler) {
        this.unloadHandler = () => this._onPageHide()
        this.env.addEventListener('pagehide', this.unloadHandler)
        this.env.addEventListener('beforeunload', this.unloadHandler)
        this.keyHandler = event => this._onKeyDown(event)
        this.env.addEventListener('keydown', this.keyHandler)
        this.errorHandler = event => {
          if (event && event.type === 'error' && !event.message && !event.error) return
          const reason = (event && (event.message || (event.reason && event.reason.message))) || 'unknown'
          this._safetyAbort(reason)
        }
        this.env.addEventListener('error', this.errorHandler)
        this.env.addEventListener('unhandledrejection', this.errorHandler)
      }
    }

    _isHidden() {
      return !!(this.doc && this.doc.hidden)
    }

    _isBlockedForOutput() {
      return !!(this.aborted || this.pageExitHandled || this.state.paused || this._isHidden())
    }

    _bindLockMessage() {
      if (this.lockMsgBound) return
      const dev = this._lockDevice()
      if (!dev || typeof dev.onMessage !== 'function') return
      this.lockMsgBound = true
      try {
        dev.onMessage(payload => {
          if (this.state.view !== 'wait' || this._isBlockedForOutput()) return
          if (payload && payload.method === 'action' && payload.action === 'key_clicked') {
            this.confirmManualStart().catch(err => this._startFailed(err))
          }
        })
      } catch (_) {
        this.lockMsgBound = false
      }
    }

    _onKeyDown(event) {
      if (!event) return
      const key = String(event.key || '')
      if (key === 'Escape') {
        this.emergencyStop()
        return
      }
      if (isEditableTarget(event.target)) return
      if (this.state.view === 'playing' && !this.state.answered && !this.state.paused) {
        if (key === '1' || key === '2' || key === '3' || key === '4') {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          this.answer(Number(key))
        }
      } else if (this.state.view === 'answer' && !this.state.paused) {
        if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          this.continueQuestion()
        }
      }
    }

    _safetyAbort(reason) {
      this.aborted = true
      this.voiceResumeNeeded = false
      this._log('未捕获错误，正在停止所有输出并请求解锁: ' + reason, 'error')
      this._stopAllActive('abort', true)
      this.state.view = 'home'
      this._switchView('home')
      this._renderHome()
    }

    openHome() {
      if (this.state.view === 'playing' || this.state.view === 'answer') return
      this.state.view = 'home'
      this._switchView('home')
      this._renderHome()
    }

    openBanks() {
      if (this.state.view === 'playing' || this.state.view === 'answer') return
      this._setHidden('qa-import-error', true)
      this._setHidden('qa-import-ok', true)
      this._renderBanks()
      this.state.view = 'banks'
      this._switchView('banks')
    }

    openSettings() {
      if (this.state.view === 'playing' || this.state.view === 'answer') return
      this._renderSettings()
      this.state.view = 'settings'
      this._switchView('settings')
    }

    selectBank(bankId) {
      const bank = this._getAllBanks().find(b => b.id === bankId)
      if (!bank) return false
      this.config.bankId = bank.id
      this.store.settings.bankId = bank.id
      this._saveStore()
      this.state.view = 'home'
      this._switchView('home')
      this._renderHome()
      return true
    }

    deleteCustomBank(bankId) {
      const idx = (this.store.customBanks || []).findIndex(b => b.id === bankId)
      if (idx < 0) return false
      const removed = this.store.customBanks.splice(idx, 1)[0]
      if (this.store.progress && Object.prototype.hasOwnProperty.call(this.store.progress, bankId)) {
        delete this.store.progress[bankId]
      }
      if (this.config.bankId === bankId) {
        const fallback = this._getAllBanks()[0]
        this.config.bankId = fallback ? fallback.id : QC.DEFAULT_SETTINGS.bankId
        this.store.settings.bankId = this.config.bankId
      }
      this._saveStore()
      this._renderBanks()
      this._renderHome()
      this._toast(t('已删除自定义题库：{title}', { title: removed.title }), 2200)
      return true
    }

    importBankJson(rawTextOrObj, opts) {
      const existingIds = this._getAllBanks().map(b => b.id)
      const res = QC.parseImportedBank(rawTextOrObj, Object.assign({ existingIds: existingIds, now: this.now() }, opts || {}))
      if (!res.ok) {
        this._showImportFeedback(false, t('导入失败：{msg}', { msg: res.error }))
        return res
      }
      const prevBankId = this.config.bankId
      this.store.customBanks.push(res.bank)
      this.config.bankId = res.bank.id
      this.store.settings.bankId = res.bank.id
      if (!this._saveStore()) {
        this.store.customBanks.pop()
        this.config.bankId = prevBankId
        this.store.settings.bankId = prevBankId
        const fullMsg = t('本机存储空间不足，无法保存该题库，请删除旧自定义题库后重试')
        this._showImportFeedback(false, fullMsg)
        this._toast(fullMsg, 2800)
        return { ok: false, error: fullMsg }
      }
      this._renderBanks()
      this._renderHome()
      const okMsg = t('导入成功：{title}（{n} 题）', { title: res.bank.title, n: res.bank.questions.length })
      this._showImportFeedback(true, okMsg)
      this._toast(okMsg, 2400)
      return res
    }

    importFromTextarea() {
      const ta = this._byId('qa-import-text')
      const text = ta ? String(ta.value || '').trim() : ''
      if (!text) {
        this._showImportFeedback(false, t('请先粘贴 JSON 内容或选择本地文件'))
        return { ok: false, error: 'empty' }
      }
      const res = this.importBankJson(text)
      if (res.ok && ta) ta.value = ''
      return res
    }

    _onImportFileChange(event) {
      const input = event && event.target
      const file = input && input.files && input.files[0]
      if (!file) return
      const finish = text => {
        this.importBankJson(text, { fileName: file.name })
        try { input.value = '' } catch (_) {}
      }
      const fail = err => {
        this._showImportFeedback(false, t('读取文件失败：{msg}', { msg: (err && err.message) || String(err || '') }))
        try { input.value = '' } catch (_) {}
      }
      if (typeof file.text === 'function') {
        file.text().then(finish).catch(fail)
        return
      }
      const Reader = this.env && this.env.FileReader
      if (typeof Reader === 'function') {
        try {
          const reader = new Reader()
          reader.onload = () => finish(String(reader.result || ''))
          reader.onerror = () => fail(reader.error || new Error('read error'))
          reader.readAsText(file, 'utf-8')
        } catch (err) {
          fail(err)
        }
      } else {
        fail(new Error('FileReader unavailable'))
      }
    }

    _showImportFeedback(ok, message) {
      const errEl = this._byId('qa-import-error')
      const okEl = this._byId('qa-import-ok')
      if (errEl) {
        errEl.hidden = !!ok
        if (!ok) errEl.textContent = message
      }
      if (okEl) {
        okEl.hidden = !ok
        if (ok) okEl.textContent = message
      }
    }

    _onSettingsClick(event) {
      const target = event && event.target
      if (!target || typeof target.closest !== 'function') return
      const stepBtn = target.closest('.qa-stepper button')
      if (stepBtn) {
        const stepper = stepBtn.closest('.qa-stepper')
        if (!stepper) return
        const key = String(stepper.getAttribute('data-key') || '')
        const delta = Number(stepBtn.getAttribute('data-delta')) || 0
        const min = Number(stepper.getAttribute('data-min'))
        const max = Number(stepper.getAttribute('data-max'))
        const input = stepper.querySelector('input')
        const current = input ? Number(input.value) : this.config[key]
        const next = clampInt(current + delta, min, min, max)
        this._applySettingChange({ [key]: next })
        return
      }
      const segBtn = target.closest('.qa-seg button')
      if (segBtn) {
        const value = String(segBtn.getAttribute('data-value') || '')
        const seg = segBtn.closest('.qa-seg')
        const key = seg ? String(seg.id || '').replace(/^qa-set-/, '') : ''
        if (key) this._applySettingChange({ [key]: value })
        return
      }
      const sw = target.closest('.qa-switch')
      if (sw) {
        const key = String(sw.id || '').replace(/^qa-set-/, '')
        if (key) this._applySettingChange({ [key]: !sw.classList.contains('on') })
      }
    }

    _onSettingsChange(event) {
      const target = event && event.target
      if (!target || target.tagName !== 'INPUT') return
      const stepper = typeof target.closest === 'function' ? target.closest('.qa-stepper') : null
      if (!stepper) return
      const key = String(stepper.getAttribute('data-key') || '')
      if (!key) return
      const min = Number(stepper.getAttribute('data-min'))
      const max = Number(stepper.getAttribute('data-max'))
      const value = clampInt(target.value, this.config[key], min, max)
      this._applySettingChange({ [key]: value })
    }

    _applySettingChange(patch) {
      const src = patch && typeof patch === 'object' ? patch : {}
      let hostOverrideTouched = false
      if (Object.prototype.hasOwnProperty.call(src, 'questionTime')) {
        this.config.questionTime = clampInt(src.questionTime, QC.DEFAULT_SETTINGS.questionTime, QC.RANGES.questionTime[0], QC.RANGES.questionTime[1])
        hostOverrideTouched = true
      }
      if (Object.prototype.hasOwnProperty.call(src, 'inputMode')) {
        this.config.inputMode = src.inputMode === 'touch' ? 'touch' : 'voice'
        this.voiceMode = this.config.inputMode === 'voice'
      }
      if (Object.prototype.hasOwnProperty.call(src, 'shuffleQuestions')) {
        this.config.shuffleQuestions = src.shuffleQuestions === true
      }
      if (Object.prototype.hasOwnProperty.call(src, 'punishUnknown')) {
        this.config.punishUnknown = src.punishUnknown !== false
        if (this.queue) this.queue.punishUnknown = this.config.punishUnknown
      }
      if (Object.prototype.hasOwnProperty.call(src, 'shockVoltage')) {
        this.config.shockVoltage = QC.resolveShockVoltage(src.shockVoltage, this.config.allowUnsafeIntensity)
        this.shock.voltage = this.config.shockVoltage
        hostOverrideTouched = true
      }
      if (Object.prototype.hasOwnProperty.call(src, 'shockDuration')) {
        this.config.shockDuration = clampInt(src.shockDuration, QC.DEFAULT_SETTINGS.shockDuration, QC.RANGES.shockDuration[0], QC.RANGES.shockDuration[1])
        this.shock.duration = this.config.shockDuration
        hostOverrideTouched = true
      }
      this.store.settings = Object.assign({}, this.store.settings, {
        bankId: this.config.bankId,
        questionTime: this.config.questionTime,
        inputMode: this.config.inputMode,
        shuffleQuestions: this.config.shuffleQuestions,
        punishUnknown: this.config.punishUnknown,
        shockVoltage: this.config.shockVoltage,
        shockDuration: this.config.shockDuration,
        allowUnsafeIntensity: false,
        totalTime: this.config.totalTime
      })
      if (hostOverrideTouched) {
        this._writeHostOverride({
          hostQuestionTime: this.hostSnapshot.questionTime,
          hostShockVoltage: this.hostSnapshot.shockVoltage,
          hostShockDuration: this.hostSnapshot.shockDuration,
          hostAllowUnsafe: this.hostSnapshot.allowUnsafeIntensity,
          questionTime: this.config.questionTime,
          shockVoltage: this.config.shockVoltage,
          shockDuration: this.config.shockDuration
        })
      }
      this._saveStore()
      this._applyI18n()
      this._renderSettings()
      this._renderHome()
      this._renderStatus()
    }

    async _handleStart(restart) {
      if (this.starting) return false
      const bank = this._getCurrentBank()
      if (!bank || !Array.isArray(bank.questions) || !bank.questions.length) {
        this._toast(t('当前题库没有可用题目'), 2500)
        return false
      }
      this.starting = true
      this.state.pendingRestart = !!restart
      try {
        if (this.manualStart && this.state.view !== 'wait') {
          this._enterManualWait(restart)
          return true
        }
        return await this.startGame(restart)
      } catch (err) {
        this._startFailed(err)
        return false
      } finally {
        this.starting = false
      }
    }

    _enterManualWait(restart) {
      this.aborted = false
      this.pageExitHandled = false
      this.state.paused = false
      this.state.pausedAt = 0
      this.state.pendingRestart = !!restart
      this.state.view = 'wait'
      this._bindLockMessage()
      this.setLock(true)
      this._switchView('wait')
      this._log('进入等待手动开启状态，保持解锁', 'info')
    }

    async confirmManualStart() {
      if (this.state.view !== 'wait' || this._isBlockedForOutput()) return false
      return this.startGame(this.state.pendingRestart)
    }

    cancelManualStart() {
      if (this.state.view !== 'wait') return
      this.state.view = 'home'
      this._switchView('home')
      this._renderHome()
    }

    _startFailed(error) {
      this._log('启动失败: ' + ((error && error.message) || error), 'error')
      this._clearFastAdvance()
      this._stopTick()
      this.stopShock()
      this.stopVibe()
      this._stopVoice()
      this.setLock(true)
      this.state.view = 'home'
      this.state.paused = false
      this._switchView('home')
      this._renderHome()
      this._toast(t('启动失败：{msg}', { msg: (error && error.message) || error }), 3000)
    }

    async startGame(restart) {
      const bank = this._getCurrentBank()
      if (!bank || !Array.isArray(bank.questions) || !bank.questions.length) {
        this._toast(t('当前题库没有可用题目'), 2500)
        return false
      }
      const now = this.now()
      let savedProgress = null
      if (!restart && this.store.progress && this.store.progress[bank.id]) {
        const prev = this.store.progress[bank.id]
        if (Array.isArray(prev.queue) && prev.queue.length > 0) savedProgress = prev
      }
      if (restart && this.store.progress) {
        delete this.store.progress[bank.id]
        this._saveStore()
      }
      this.queue = new QC.QAQueue(bank.questions, {
        shuffle: !!this.config.shuffleQuestions,
        random: this.random,
        punishUnknown: this.config.punishUnknown !== false,
        progress: savedProgress
      })
      if (this.queue.isFinished()) {
        this.queue = new QC.QAQueue(bank.questions, {
          shuffle: !!this.config.shuffleQuestions,
          random: this.random,
          punishUnknown: this.config.punishUnknown !== false
        })
      }
      this.session = {
        startedAt: now,
        endedAt: 0,
        total: this.queue.total(),
        correctCount: this.queue.correctCount,
        wrongCount: this.queue.wrongCount,
        maxStreak: this.queue.maxStreak,
        finished: false,
        reason: ''
      }
      this.aborted = false
      this.voiceResumeNeeded = false
      this.state.view = 'playing'
      this.state.paused = false
      this.state.pausedAt = 0
      this.state.question = null
      this.state.selected = 0
      this.state.correctIndex = 0
      // questionSeq 跨局保持单调递增，防止上一局迟到的语音/定时回调串题。
      this.state.questionEndsAt = 0
      this.state.answerEndsAt = 0
      this.state.answered = false
      this.state.pendingFinished = false
      this.state.pendingAdvance = false
      this.state.lastReason = ''
      this.state.lastExplanation = ''
      this.pageExitHandled = false
      this.lastResult = ''
      const minutes = clamp(this.config.totalTime, 0, 600)
      this.state.totalEndsAt = minutes > 0 ? now + minutes * 60000 : 0
      this._saveProgress(now)
      this._switchView('playing')
      this._startTick()
      this.setLock(false)
      this._log('开始答题：' + bank.title + '，共 ' + this.queue.total() + ' 题，剩余 ' + this.queue.remaining() + ' 题', 'info')
      this.nextQuestion()
      if (this.voiceMode) await this._startVoice()
      this._renderStatus()
      return true
    }

    _saveProgress(now) {
      const bank = this._getCurrentBank()
      if (!bank || !this.queue) return
      if (!this.store.progress || typeof this.store.progress !== 'object') this.store.progress = {}
      this.store.progress[bank.id] = this.queue.snapshot(now != null ? now : this.now())
      this._saveStore()
    }

    _clearFastAdvance() {
      if (this.fastAdvanceTimer) {
        this.timers.clearTimeout(this.fastAdvanceTimer)
        this.fastAdvanceTimer = null
      }
    }

    _startTick() {
      this._stopTick()
      this.tickTimer = this.timers.setInterval(() => this._tick(), 100)
    }

    _stopTick() {
      if (this.tickTimer) {
        this.timers.clearInterval(this.tickTimer)
        this.tickTimer = null
      }
    }

    nextQuestion() {
      if (this.state.view !== 'playing' || this.state.answered) return
      this._clearFastAdvance()
      this.state.answerEndsAt = 0
      this.state.pendingAdvance = false
      this.state.pendingFinished = false
      if (!this.queue || this.queue.isFinished()) {
        this.completeSession()
        return
      }
      const q = this.queue.current()
      if (!q) {
        this.completeSession()
        return
      }
      const now = this.now()
      const seq = this.state.questionSeq + 1
      this.state.questionSeq = seq
      this.state.question = q
      this.state.correctIndex = q.correct + 1
      this.state.selected = 0
      this.state.answered = false
      this.state.view = 'playing'
      const seconds = clampInt(this.config.questionTime, QC.DEFAULT_SETTINGS.questionTime, QC.RANGES.questionTime[0], QC.RANGES.questionTime[1])
      this.state.questionEndsAt = seconds > 0 ? now + seconds * 1000 : 0
      if (this.voice && typeof this.voice.setSeq === 'function') this.voice.setSeq(seq)
      this._renderQuestion()
      this._renderStatus()
    }

    answer(index) {
      const q = this.state.question
      if (!q || !this.queue || this.state.view !== 'playing' || this.state.answered || this._isBlockedForOutput()) return
      const idx = Math.floor(Number(index))
      if (!isFinite(idx) || idx < 1 || idx > q.options.length) return
      const res = this.queue.submit(idx - 1)
      this._handleSubmitResult(res, res.correct ? 'correct' : 'wrong', idx)
    }

    markUnknown() {
      const q = this.state.question
      if (!q || !this.queue || this.state.view !== 'playing' || this.state.answered || this._isBlockedForOutput()) return
      const res = this.queue.markUnknown(this.config.punishUnknown !== false)
      this._handleSubmitResult(res, 'unknown', 0)
    }

    _handleTimeout() {
      const q = this.state.question
      if (!q || !this.queue || this.state.view !== 'playing' || this.state.answered || this._isBlockedForOutput()) return
      const res = this.queue.timeout()
      this._handleSubmitResult(res, 'timeout', 0)
    }

    _handleSubmitResult(res, reason, selectedIndex) {
      if (!res || !this.state.question) return
      const now = this.now()
      this.state.answered = true
      this.state.questionEndsAt = 0
      this.state.selected = selectedIndex || 0
      this.state.correctIndex = res.expectedIndex >= 0 ? res.expectedIndex + 1 : this.state.correctIndex
      this.state.pendingFinished = !!res.finished
      this.state.lastReason = reason
      this.state.lastExplanation = res.explanation || ''
      this.session.correctCount = this.queue.correctCount
      this.session.wrongCount = this.queue.wrongCount
      this.session.maxStreak = Math.max(this.session.maxStreak, this.queue.maxStreak)
      this._saveProgress(now)
      this._setOptionsDisabled(true)
      this._highlight(this.state.correctIndex, this.state.selected)

      if (res.correct) {
        this._rewardStreak(res.streak)
        this._renderStatus()
        if (res.explanation) {
          this.state.view = 'answer'
          this.state.answerEndsAt = now + CORRECT_EXP_REVIEW_MS
          this._renderAnswer(true, reason)
        } else {
          const seq = this.state.questionSeq
          this._clearFastAdvance()
          this.fastAdvanceTimer = this.timers.setTimeout(() => this._afterCorrect(seq), CORRECT_FAST_MS)
        }
        return
      }

      this.stopVibe()
      this.state.view = 'answer'
      this.state.answerEndsAt = now + WRONG_REVIEW_MS
      this._renderAnswer(false, reason)
      this._renderStatus()
      if (res.shouldShock) this.doShock(reason)
    }

    _afterCorrect(seq) {
      this.fastAdvanceTimer = null
      if (seq !== this.state.questionSeq || this.state.view !== 'playing') return
      if (this.state.paused) {
        this.state.pendingAdvance = true
        return
      }
      this.state.answered = false
      if (this.state.pendingFinished || !this.queue || this.queue.isFinished()) {
        this.completeSession()
      } else {
        this.nextQuestion()
      }
    }

    continueQuestion() {
      if (this.state.view !== 'answer' || this.state.paused) return
      this.state.answerEndsAt = 0
      this.state.answered = false
      this.state.selected = 0
      if (this.state.pendingFinished || !this.queue || this.queue.isFinished()) {
        this.completeSession()
        return
      }
      this.state.view = 'playing'
      this.nextQuestion()
    }

    completeSession() {
      if (this.state.view === 'done') return
      const now = this.now()
      this.session.endedAt = now
      this.session.finished = true
      this.session.reason = 'complete'
      this.lastResult = 'complete'
      this._saveProgress(now)
      this._stopAllActive('complete', true)
      this.state.view = 'done'
      this._switchView('done')
      this._renderDone(true)
      this._log('全部题目通关完成，已停止输出并解锁', 'info')
    }

    endGame(reason) {
      const v = this.state.view
      if (v !== 'playing' && v !== 'answer' && v !== 'wait') return
      const now = this.now()
      this.session.endedAt = now
      this.session.finished = false
      this.session.reason = reason || 'user'
      this.lastResult = 'ended'
      this._saveProgress(now)
      this._stopAllActive(reason || 'user', true)
      this.state.view = 'done'
      this._switchView('done')
      this._renderDone(false)
      if (reason === 'timeout') this._toast(t('已到达整体时间上限，自动结束并解锁'), 2600)
      else if (reason === 'emergency') this._toast(t('已触发紧急停止，所有设备已复位并解锁'), 2600)
      else this._toast(t('本次已结束，进度已保存'), 2400)
    }

    emergencyStop() {
      this._clearFastAdvance()
      this.stopShock()
      this.stopVibe()
      this._stopVoice()
      const v = this.state.view
      if (v === 'playing' || v === 'answer' || v === 'wait') {
        this.endGame('emergency')
        return
      }
      this.setLock(true)
    }

    backToStart() {
      const v = this.state.view
      if (v === 'home' || v === 'banks' || v === 'settings' || v === 'done') {
        this.state.view = 'home'
        this._switchView('home')
        this._renderHome()
        return
      }
      this._saveProgress(this.now())
      this._stopAllActive('home', v === 'wait')
      this.state.view = 'home'
      this._switchView('home')
      this._renderHome()
      this._renderStatus()
    }

    _stopAllActive(reason, unlock) {
      this._clearFastAdvance()
      this._stopTick()
      this.stopShock()
      this.stopVibe()
      this._stopVoice()
      if (unlock) this.setLock(true)
      this.state.question = null
      this.state.questionEndsAt = 0
      this.state.answerEndsAt = 0
      this.state.answered = false
      this.state.pendingAdvance = false
      this.state.pendingFinished = false
      this.state.paused = false
      this.state.pausedAt = 0
      this._log('停止当前局（' + (reason || 'stop') + '）', 'info')
    }

    pause() {
      const v = this.state.view
      if (v !== 'playing' && v !== 'answer' && v !== 'wait') return
      if (this.state.paused) return
      this.state.paused = true
      this.state.pausedAt = this.now()
      this.stopShock()
      this.stopVibe()
      if (v === 'playing' || v === 'answer') {
        this.voiceResumeNeeded = !!(this.voiceOk || this.voiceStarting)
        if (this.voiceResumeNeeded) this._stopVoice()
      }
      this._log('页面隐藏，已暂停计时并停止输出与语音监听', 'warning')
    }

    resume() {
      if (!this.state.paused) return
      if (this.aborted || this.pageExitHandled || this._isHidden()) return
      const now = this.now()
      const v = this.state.view
      if (v === 'wait') {
        this.state.paused = false
        this.state.pausedAt = 0
        this._log('页面恢复，退出等待页后台阻断', 'info')
        return
      }
      const delta = Math.max(0, now - (this.state.pausedAt || now))
      if (this.state.questionEndsAt) this.state.questionEndsAt += delta
      if (this.state.answerEndsAt) this.state.answerEndsAt += delta
      if (this.state.totalEndsAt) this.state.totalEndsAt += delta
      this.state.paused = false
      this.state.pausedAt = 0
      this._log('页面恢复，继续计时', 'info')
      this._renderStatus()
      const shouldResumeVoice = this.voiceResumeNeeded && this.voiceMode && (v === 'playing' || v === 'answer')
      this.voiceResumeNeeded = false
      if (this.state.pendingAdvance) {
        this.state.pendingAdvance = false
        this.state.answered = false
        if (this.state.pendingFinished || !this.queue || this.queue.isFinished()) {
          this.completeSession()
          return
        } else {
          this.nextQuestion()
        }
      }
      if (shouldResumeVoice) {
        this._startVoice().catch(() => {})
      }
    }

    _tick() {
      const now = this.now()
      if (this.state.paused) return
      if (this.state.view !== 'playing' && this.state.view !== 'answer') return
      if (this.state.totalEndsAt && now >= this.state.totalEndsAt) {
        this._log('到达整体时间上限，自动结束并解锁', 'warning')
        this.endGame('timeout')
        return
      }
      if (this.state.view === 'playing' && this.state.questionEndsAt && now >= this.state.questionEndsAt) {
        this._handleTimeout()
        return
      }
      if (this.state.view === 'answer' && this.state.answerEndsAt) {
        if (now >= this.state.answerEndsAt) {
          this.continueQuestion()
          return
        }
        this._renderAnswerCountdown(now)
      }
      this._renderQuestionBar(now)
      this._renderTimeLeft(now)
      if (this.deviceApi && typeof this.deviceApi.noteGameTick === 'function') {
        this.deviceApi.noteGameTick()
      }
    }

    _onPageHide() {
      if (this.pageExitHandled) return
      this.pageExitHandled = true
      this.voiceResumeNeeded = false
      if (this.toastTimer) {
        this.timers.clearTimeout(this.toastTimer)
        this.toastTimer = null
      }
      this._saveProgress(this.now())
      this._stopAllActive('pagehide', true)
      this.state.view = 'home'
      this._switchView('home')
      this._renderHome()
    }

    // -------------------------------------------------------------------------
    // 语音输入控制（无自动朗读）
    // -------------------------------------------------------------------------
    async _startVoice() {
      if (!this.voiceMode || this._isBlockedForOutput()) return false
      if (this.state.view !== 'playing' && this.state.view !== 'answer') return false
      const gen = ++this.voiceStartGen
      this.voiceStarting = true
      this._renderVoiceToggle()
      try {
        const speech = this.deviceApi && this.deviceApi.speech
        if (!speech || (!speech.commands && typeof speech.transcribe !== 'function')) {
          return this._voiceFallback('no-speech-api')
        }
        let status = null
        try {
          if (speech.commands && typeof speech.commands.status === 'function') {
            status = await this._withTimeout(Promise.resolve().then(() => speech.commands.status()), 1500)
          } else if (typeof speech.status === 'function') {
            status = await this._withTimeout(Promise.resolve().then(() => speech.status()), 1500)
          }
        } catch (_) {
          status = null
        }
        if (gen !== this.voiceStartGen || this._isBlockedForOutput()) return false
        if (status && status.ready === false && (!speech.commands || typeof speech.transcribe !== 'function')) {
          return this._voiceFallback(status.reason || 'not-ready')
        }
        try {
          await this.voice.start()
          if (gen !== this.voiceStartGen || this._isBlockedForOutput()) {
            // 仅当没有更新的语音启动在进行且当前不应保持监听时才收尾停止，避免误停新启动的监听。
            if (!this.voiceStarting && !this.voiceOk && this.voice && typeof this.voice.stop === 'function') {
              await this.voice.stop()
            }
            return false
          }
          this.voiceOk = true
          this.voiceFallback = false
          this._setVoiceCapsule('listening')
          if (this.state.view === 'answer') this._renderAnswerContinueButton()
          return true
        } catch (error) {
          if (gen !== this.voiceStartGen) return false
          return this._voiceFallback((error && error.code) || (error && error.message))
        }
      } finally {
        if (gen === this.voiceStartGen) this.voiceStarting = false
        this._renderVoiceToggle()
      }
    }

    async toggleVoice() {
      if (this.voiceStarting || this.state.paused) return false
      if (this.state.view !== 'playing' && this.state.view !== 'answer') return false
      const enabled = !this.voiceOk
      if (enabled) this._primeVoiceGesture()
      this._applySettingChange({ inputMode: enabled ? 'voice' : 'touch' })
      if (enabled) return this._startVoice()
      this._stopVoice()
      if (this.state.view === 'answer') this._renderAnswerContinueButton()
      return true
    }

    _voiceFallback(reason) {
      this.voiceOk = false
      this.voiceFallback = true
      this.voiceMode = false
      this.config.inputMode = 'touch'
      this.store.settings.inputMode = 'touch'
      this._saveStore()
      try {
        const stopping = this.voice && typeof this.voice.stop === 'function' ? this.voice.stop() : null
        if (stopping && typeof stopping.catch === 'function') stopping.catch(() => {})
      } catch (_) {}
      if (this.doc && this.doc.body && this.doc.body.classList) this.doc.body.classList.remove('voice-mode')
      this._setVoiceCapsule('off')
      this._renderVoiceToggle()
      this._renderHome()
      this._log('语音识别不可用，退回点选: ' + (reason || ''), 'warning')
      this._toast(t('语音识别不可用，已改用点选'), 2500)
      return false
    }

    _stopVoice() {
      this.voiceStartGen += 1
      this.voiceStarting = false
      this.voiceOk = false
      if (this.voiceMissTimer) {
        this.timers.clearTimeout(this.voiceMissTimer)
        this.voiceMissTimer = null
      }
      this._renderVoiceToggle()
      this._setVoiceCapsule('off')
      try {
        const stopping = this.voice && typeof this.voice.stop === 'function' ? this.voice.stop() : null
        if (stopping && typeof stopping.catch === 'function') stopping.catch(() => {})
      } catch (_) {}
    }

    _onVoiceResult(result) {
      if (!this.voiceOk || this.state.paused) return
      const seq = result && result.seq
      if (Number(seq) !== Number(this.state.questionSeq)) return
      const text = String((result && result.text) || '').trim()
      const isKws = result && result.mode === 'kws'
      if (!text && !(isKws && result.command)) {
        this._missed()
        return
      }
      const command = isKws
        ? (KWS_COMMAND_MAP[result.command] || QC.parseVoiceCommand(text))
        : QC.parseVoiceCommand(text)
      this._log((isKws ? '口令触发: ' : '语音识别: ') + (text || result.command) + ' → ' + JSON.stringify(command), 'info')
      if (this.state.view === 'answer') {
        if (command.action === 'continue') this.continueQuestion()
        else this._missed()
        return
      }
      if (this.state.view !== 'playing' || this.state.answered || !this.state.question) return
      if (command.action === 'choice') {
        if (command.index >= 1 && command.index <= this.state.question.options.length) {
          this.answer(command.index)
        } else {
          this._missed()
        }
      } else if (command.action === 'unknown') {
        this.markUnknown()
      } else {
        this._missed()
      }
    }

    _onVoiceStatus(status, detail) {
      if (!this.voiceOk) return
      if (status === 'command-error') {
        this._voiceFallback(detail || 'NO_KWS')
        return
      }
      if (status === 'recognizing') {
        this._setVoiceCapsule('recognizing')
      } else if (status === 'mic-error') {
        this._setVoiceCapsule('error')
        this._log('麦克风异常，语音选择可能不可用', 'warning')
      } else if (status === 'listening') {
        if (!this.voiceMissTimer) this._setVoiceCapsule('listening')
      }
    }

    _missed() {
      if (!this.voiceOk) return
      this._setVoiceCapsule('missed')
      if (this.voiceMissTimer) this.timers.clearTimeout(this.voiceMissTimer)
      this.voiceMissTimer = this.timers.setTimeout(() => {
        this.voiceMissTimer = null
        if (this.voiceOk && (this.state.view === 'playing' || this.state.view === 'answer')) {
          this._setVoiceCapsule('listening')
        }
      }, 1500)
    }

    _renderVoiceToggle() {
      const btn = this._byId('qa-voice-toggle')
      if (!btn) return
      btn.textContent = this.voiceStarting ? t('语音准备中…') : this.voiceOk ? t('语音已开启') : t('开启语音')
      btn.disabled = this.voiceStarting
      if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', String(this.voiceOk))
    }

    _setVoiceCapsule(status) {
      const el = this._byId('qa-voice')
      if (!el) return
      if (status === 'off' || !this.voiceOk || (this.state.view !== 'playing' && this.state.view !== 'answer')) {
        el.hidden = true
        return
      }
      el.hidden = false
      el.className = 'qa-voice' + (status === 'recognizing' ? ' recognizing' : status === 'missed' ? ' missed' : status === 'error' ? ' error' : '')
      const label = this._byId('qa-voice-text')
      if (label) {
        label.textContent = status === 'recognizing'
          ? t('识别中')
          : status === 'missed'
            ? t('没听清')
            : status === 'error'
              ? t('语音不可用')
              : t('监听中')
      }
    }

    // -------------------------------------------------------------------------
    // 硬件设备控制（电击 30V 护栏、连对跳蛋奖励、自动锁）
    // -------------------------------------------------------------------------
    _device(role) {
      if (!this.deviceApi || typeof this.deviceApi.device !== 'function') return null
      try {
        const dev = this.deviceApi.device(role)
        if (!dev) return null
        if (typeof dev.isMapped === 'function' && !dev.isMapped()) return null
        return dev
      } catch (_) {
        return null
      }
    }

    _shockDevice() {
      return this._device('shock')
    }

    _vibeDevice() {
      return this._device('vibrator')
    }

    _lockDevice() {
      return this._device('lock')
    }

    doShock(reason) {
      if (this._isBlockedForOutput()) return false
      const dev = this._shockDevice()
      if (!dev) {
        this._log('没有可用的电击设备，跳过电击', 'warning')
        return false
      }
      const voltage = QC.resolveShockVoltage(this.shock.voltage, this.config.allowUnsafeIntensity)
      const seconds = clampInt(this.shock.duration, QC.DEFAULT_SETTINGS.shockDuration, QC.RANGES.shockDuration[0], QC.RANGES.shockDuration[1])
      const gen = ++this.shockGen
      if (this.shockTimer) {
        this.timers.clearTimeout(this.shockTimer)
        this.shockTimer = null
      }
      this.shockTimer = this.timers.setTimeout(() => this.stopShock(gen), Math.round(seconds * 1000))
      this._log('电击（' + (reason || 'wrong') + '）：' + voltage + 'V / ' + seconds + '秒', 'warning')
      try {
        const result = dev.invoke('shock', 'start', { voltage: voltage })
        const started = value => {
          if (gen !== this.shockGen || value == null || value === false || value.success === false) return
          this._setShockActive(true)
        }
        const failed = error => {
          if (gen === this.shockGen) this._setShockActive(false)
          this._log('电击启动失败: ' + ((error && error.message) || error), 'warning')
        }
        if (result && typeof result.then === 'function') result.then(started).catch(failed)
        else started(result)
      } catch (error) {
        this._log('电击启动失败: ' + ((error && error.message) || error), 'warning')
      }
      return true
    }

    stopShock(gen) {
      if (gen != null && Number(gen) !== this.shockGen) return false
      this._setShockActive(false)
      if (this.shockTimer) {
        this.timers.clearTimeout(this.shockTimer)
        this.shockTimer = null
      }
      this.shockGen += 1
      const dev = this._shockDevice()
      if (!dev) return false
      try {
        const result = dev.invoke('shock', 'stop', {})
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch (_) {}
      return true
    }

    _setShockActive(active) {
      const el = this._byId('qa-shock')
      if (!el) return
      el.hidden = !active
      if (typeof el.setAttribute === 'function') el.setAttribute('aria-label', t('电击中'))
    }

    _setVibe(value) {
      const dev = this._vibeDevice()
      if (!dev) return false
      const v = clampInt(value, 0, 0, 255)
      try {
        const result = v > 0
          ? dev.invoke('strength', 'set', { value: v })
          : dev.invoke('strength', 'stop', {})
        if (result && typeof result.catch === 'function') {
          result.catch(err => this._log('跳蛋控制失败: ' + ((err && err.message) || err), 'warning'))
        }
      } catch (err) {
        this._log('跳蛋控制失败: ' + ((err && err.message) || err), 'warning')
        return false
      }
      return true
    }

    _rewardStreak(streak) {
      if (this._isBlockedForOutput()) return false
      const reward = QC.streakReward(this.vibeParams, streak)
      if (!reward || !this._vibeDevice()) return false
      const gen = ++this.vibeGen
      if (this.vibeTimer) this.timers.clearTimeout(this.vibeTimer)
      this.vibeTimer = this.timers.setTimeout(() => this.stopVibe(gen), Math.round(reward.seconds * 1000))
      this.vibeActive = true
      this._log('连对 ' + reward.streak + ' 题奖励：强度 ' + reward.strength + ' / ' + reward.seconds + '秒', 'info')
      this._setVibe(reward.strength)
      return reward
    }

    stopVibe(gen) {
      if (gen != null && Number(gen) !== this.vibeGen) return false
      if (this.vibeTimer) {
        this.timers.clearTimeout(this.vibeTimer)
        this.vibeTimer = null
      }
      this.vibeGen += 1
      this.vibeActive = false
      return this._setVibe(0)
    }

    async setLock(open) {
      const value = !!open
      this.state.locked = value
      const dev = this._lockDevice()
      if (!dev) return false
      try {
        if (!value && this.deviceApi && typeof this.deviceApi.noteGameTick === 'function') {
          this.deviceApi.noteGameTick()
        }
        const result = await dev.invoke('lock', 'setOpen', { open: value })
        if (result === false || (result && typeof result === 'object' && result.success === false)) {
          this._log('自动锁操作失败: ' + ((result && (result.error || result.message)) || 'rejected'), 'warning')
          return false
        }
        this._log(value ? '已请求解锁' : '已请求上锁', 'info')
        return true
      } catch (err) {
        this._log('自动锁操作失败: ' + ((err && err.message) || err), 'warning')
        return false
      }
    }

    // -------------------------------------------------------------------------
    // 视图切换与界面渲染
    // -------------------------------------------------------------------------
    _switchView(view) {
      const play = view === 'playing' || view === 'answer'
      this._setHidden('qa-home', view !== 'home')
      this._setHidden('qa-banks', view !== 'banks')
      this._setHidden('qa-settings', view !== 'settings')
      this._setHidden('qa-wait', view !== 'wait')
      this._setHidden('qa-play', !play)
      this._setHidden('qa-done', view !== 'done')
      if (!play) this._setVoiceCapsule('off')
    }

    _renderHome() {
      const bank = this._getCurrentBank()
      const progress = bank && this.store.progress ? this.store.progress[bank.id] : null
      const total = bank && Array.isArray(bank.questions) ? bank.questions.length : 0
      const done = progress && Array.isArray(progress.doneIds) ? Math.min(total, progress.doneIds.length) : 0
      const hasInProgress = !!(progress && Array.isArray(progress.queue) && progress.queue.length > 0 && done > 0 && done < total)
      const pct = total > 0 ? Math.round((done / total) * 100) : 0

      this._setText('qa-home-bank', bank ? bank.title : '—')
      this._setText('qa-home-desc', bank && bank.description ? bank.description : '')
      this._setHidden('qa-home-desc', !(bank && bank.description))
      this._setText('qa-home-progress-text', t('已完成 {done} / {total} 题', { done: done, total: total }))
      this._setText('qa-home-progress-pct', pct + '%')
      const bar = this._byId('qa-home-progress-bar')
      if (bar) bar.style.width = pct + '%'

      const startBtn = this._byId('qa-start-btn')
      if (startBtn) {
        startBtn.disabled = total === 0
        startBtn.textContent = hasInProgress ? t('继续答题') : t('开始答题')
      }
      const restartBtn = this._byId('qa-restart-btn')
      if (restartBtn) restartBtn.hidden = !hasInProgress
      const actions = this._byId('qa-hero-actions')
      if (actions && actions.classList) actions.classList.toggle('two', hasInProgress)

      const modeText = this.config.inputMode === 'voice' ? t('语音') : t('点选')
      this._setText('qa-home-mode-tag', modeText)
      this._setText('qa-stat-input', modeText)

      let totalCorrect = 0
      let totalWrong = 0
      let bestStreak = 0
      const progMap = this.store.progress || {}
      Object.keys(progMap).forEach(k => {
        const p = progMap[k]
        if (!p) return
        totalCorrect += Number(p.correctCount) || 0
        totalWrong += Number(p.wrongCount) || 0
        if ((Number(p.maxStreak) || 0) > bestStreak) bestStreak = Number(p.maxStreak) || 0
      })
      this._setText('qa-stat-correct', String(totalCorrect))
      this._setText('qa-stat-wrong', String(totalWrong))
      this._setText('qa-stat-streak', String(bestStreak))

      const hint = this._byId('qa-lock-hint')
      if (hint) {
        if (this.manualStart) {
          hint.hidden = false
          hint.textContent = t('开启了手动开启：开始后需按自动锁按键或点击页面确认')
        } else if (this._lockDevice()) {
          hint.hidden = false
          hint.textContent = t('开始后上锁，全部答对后自动解锁')
        } else {
          hint.hidden = true
          hint.textContent = ''
        }
      }
      this._setHidden('qa-voice-note', !this.voiceFallback)
    }

    _renderBanks() {
      const builtinEl = this._byId('qa-builtin-list')
      const customEl = this._byId('qa-custom-list')
      const all = this._getAllBanks()
      const renderCard = bank => {
        const isCurrent = bank.id === this.config.bankId
        const total = Array.isArray(bank.questions) ? bank.questions.length : 0
        const p = this.store.progress && this.store.progress[bank.id]
        const done = p && Array.isArray(p.doneIds) ? Math.min(total, p.doneIds.length) : 0
        const pct = total > 0 ? Math.round((done / total) * 100) : 0
        const cls = 'qa-bank-item' + (isCurrent ? ' active' : '') + (bank.builtin ? '' : ' custom')
        const safeId = escapeHtml(bank.id)
        return '<div class="' + cls + '">' +
          '<button class="qa-bank-main" type="button" data-bank="' + safeId + '">' +
          '<div class="qa-bank-item-head">' +
          '<span class="qa-bank-item-name">' + escapeHtml(bank.title) + '</span>' +
          (isCurrent ? '<span class="qa-pill current">' + escapeHtml(t('当前')) + '</span>' : '') +
          '<span class="qa-pill' + (bank.builtin ? '' : ' custom') + '">' + escapeHtml(bank.builtin ? t('内置') : t('自定义')) + '</span>' +
          '</div>' +
          (bank.description ? '<div class="qa-bank-item-desc">' + escapeHtml(bank.description) + '</div>' : '') +
          '<div class="qa-bank-item-meta">' + escapeHtml(t('{n} 题', { n: total })) + ' · ' + escapeHtml(t('已完成 {done} / {total} 题', { done: done, total: total })) + '</div>' +
          '<div class="qa-progress"><i style="width:' + pct + '%"></i></div>' +
          '</button>' +
          (bank.builtin ? '' : '<button class="qa-del-btn" type="button" data-bank="' + safeId + '">' + escapeHtml(t('删除')) + '</button>') +
          '</div>'
      }
      if (builtinEl) {
        builtinEl.innerHTML = all.filter(b => b.builtin).map(renderCard).join('')
      }
      if (customEl) {
        const customs = all.filter(b => !b.builtin)
        customEl.innerHTML = customs.length
          ? customs.map(renderCard).join('')
          : '<div class="qa-empty">' + escapeHtml(t('暂无自定义题库，可在下方导入 JSON 题库')) + '</div>'
      }
    }

    _renderSettings() {
      const steppers = this.doc && this.doc.querySelectorAll ? this.doc.querySelectorAll('.qa-stepper') : []
      Array.prototype.forEach.call(steppers, stepper => {
        const key = String(stepper.getAttribute('data-key') || '')
        const input = stepper.querySelector ? stepper.querySelector('input') : null
        if (key === 'shockVoltage') {
          const maxV = this.config.allowUnsafeIntensity ? QC.RANGES.shockVoltage[1] : QC.SAFE_SHOCK_MAX
          if (typeof stepper.setAttribute === 'function') stepper.setAttribute('data-max', String(maxV))
          if (input) input.value = String(this._getEffectiveShockVoltage())
        } else if (input && Object.prototype.hasOwnProperty.call(this.config, key)) {
          input.value = String(this.config[key])
        }
      })
      const seg = this._byId('qa-set-inputMode')
      if (seg) {
        const btns = seg.querySelectorAll ? seg.querySelectorAll('button') : []
        Array.prototype.forEach.call(btns, btn => {
          const on = String(btn.getAttribute('data-value')) === String(this.config.inputMode)
          if (btn.classList) btn.classList.toggle('on', on)
        })
      }
      const switches = [
        ['qa-set-shuffleQuestions', !!this.config.shuffleQuestions],
        ['qa-set-punishUnknown', this.config.punishUnknown !== false]
      ]
      switches.forEach(pair => {
        const el = this._byId(pair[0])
        if (el && el.classList) el.classList.toggle('on', pair[1])
        if (el && typeof el.setAttribute === 'function') el.setAttribute('aria-checked', String(!!pair[1]))
      })
      const guard = this._byId('qa-voltage-guard-note')
      if (guard) {
        guard.className = this.config.allowUnsafeIntensity ? 'qa-note bad' : 'qa-note'
        guard.textContent = this.config.allowUnsafeIntensity
          ? t('当前已启用「允许超过 30V」，请谨慎调节电压')
          : t('未开启「允许超过 30V」时，实际电击电压会自动钳制在 30V 以内')
      }
    }

    _renderStatus() {
      this._renderVoiceToggle()
      const bank = this._getCurrentBank()
      this._setText('qa-play-bank', bank ? bank.title : '—')
      const stats = this.queue ? this.queue.stats() : { done: 0, total: 0, remaining: 0, streak: 0 }
      this._setText('qa-progress', stats.done + '/' + stats.total)
      this._setText('qa-streak', String(stats.streak || 0))
      const streakChip = this._byId('qa-streak-chip')
      if (streakChip && streakChip.classList) {
        streakChip.classList.toggle('hot', !!QC.streakReward(this.vibeParams, stats.streak || 0))
      }
      this._renderTimeLeft(this.now())
    }

    _renderTimeLeft(now) {
      const el = this._byId('qa-total')
      if (!el) return
      if (this.state.totalEndsAt) {
        el.textContent = formatDuration(this.state.totalEndsAt - now)
      } else {
        const mins = Number(this.config.totalTime) || 0
        el.textContent = mins > 0 ? formatDuration(mins * 60000) : t('不限')
      }
    }

    _renderQuestion() {
      const q = this.state.question
      if (!q) return
      this._switchView('playing')
      const total = this.queue ? this.queue.total() : 1
      const done = this.queue ? this.queue.doneCount() : 0
      const remaining = this.queue ? this.queue.remaining() : 1
      this._setText('qa-q-index', t('第 {n} / {total} 题', { n: Math.min(total, done + 1), total: total }))
      this._setText('qa-q-left', t('剩余 {n} 题', { n: remaining }))
      this._setText('qa-question', q.question)

      const optionsWrap = this._byId('qa-options')
      const buttons = optionsWrap && optionsWrap.querySelectorAll ? optionsWrap.querySelectorAll('.qa-opt') : []
      Array.prototype.forEach.call(buttons, (btn, i) => {
        const optText = q.options[i]
        btn.hidden = optText === undefined
        btn.disabled = false
        btn.className = 'qa-opt'
        const label = btn.querySelector ? btn.querySelector('.qa-opt-text') : null
        if (label) label.textContent = optText != null ? optText : ''
      })

      const skipBtn = this._byId('qa-unknown')
      if (skipBtn) {
        skipBtn.disabled = false
        skipBtn.hidden = false
      }
      this._setHidden('qa-answer', true)
      if (this.env && typeof this.env.scrollTo === 'function') this.env.scrollTo(0, 0)
      this._renderQuestionBar(this.now())
      this._setVoiceCapsule(this.voiceOk ? 'listening' : 'off')
    }

    _renderQuestionBar(now) {
      const bar = this._byId('qa-qbar')
      if (!bar) return
      const totalMs = clampInt(this.config.questionTime, QC.DEFAULT_SETTINGS.questionTime, QC.RANGES.questionTime[0], QC.RANGES.questionTime[1]) * 1000
      if (this.state.view !== 'playing' || !this.state.questionEndsAt || totalMs <= 0) {
        bar.style.width = this.state.view === 'answer' ? '0%' : '100%'
        bar.className = ''
        return
      }
      const left = Math.max(0, this.state.questionEndsAt - now)
      const ratio = Math.max(0, Math.min(1, left / totalMs))
      bar.style.width = (ratio * 100).toFixed(1) + '%'
      bar.className = left <= 5000 ? 'urgent' : ''
    }

    _renderAnswer(isCorrect, reason) {
      const q = this.state.question
      if (!q) return
      this._setHidden('qa-unknown', true)
      const box = this._byId('qa-answer')
      if (box) box.className = 'qa-answer ' + (isCorrect ? 'ok' : 'bad')
      const statusText = isCorrect
        ? t('回答正确')
        : reason === 'timeout'
          ? t('答题超时')
          : reason === 'unknown'
            ? t('已跳过')
            : t('回答错误')
      this._setText('qa-answer-status', statusText)
      const idx = this.state.correctIndex - 1
      const letter = OPTION_LETTERS[idx] || String(this.state.correctIndex)
      const answerText = q.options[idx] != null ? (letter + '. ' + q.options[idx]) : ''
      this._setText('qa-answer-correct', t('正确答案：{answer}', { answer: answerText }))
      const expEl = this._byId('qa-answer-exp')
      if (expEl) {
        const exp = String(this.state.lastExplanation || '').trim()
        expEl.hidden = !exp
        expEl.textContent = exp ? (t('解析') + '：' + exp) : ''
      }
      this._renderAnswerCountdown(this.now())
      this._renderAnswerContinueButton()
      this._setHidden('qa-answer', false)
      this._renderQuestionBar(this.now())
      this._setVoiceCapsule(this.voiceOk ? 'listening' : 'off')
    }

    _renderAnswerContinueButton() {
      const btn = this._byId('qa-continue')
      if (btn) btn.textContent = this.voiceOk ? t('点击或说“继续”') : t('继续')
    }

    _renderAnswerCountdown(now) {
      const sec = Math.max(0, Math.ceil((this.state.answerEndsAt - now) / 1000))
      const el = this._byId('qa-answer-countdown')
      const text = t('{seconds} 秒后自动下一题', { seconds: sec })
      if (el && el.textContent !== text) el.textContent = text
    }

    _setOptionsDisabled(disabled) {
      const wrap = this._byId('qa-options')
      const buttons = wrap && wrap.querySelectorAll ? wrap.querySelectorAll('.qa-opt') : []
      Array.prototype.forEach.call(buttons, btn => { btn.disabled = !!disabled })
      const skip = this._byId('qa-unknown')
      if (skip) skip.disabled = !!disabled
    }

    _highlight(correctIndex, selectedIndex) {
      const wrap = this._byId('qa-options')
      const buttons = wrap && wrap.querySelectorAll ? wrap.querySelectorAll('.qa-opt') : []
      Array.prototype.forEach.call(buttons, (btn, i) => {
        const index = i + 1
        let cls = 'qa-opt'
        if (index === correctIndex) cls += ' correct'
        if (selectedIndex && index === selectedIndex && index !== correctIndex) cls += ' wrong'
        btn.className = cls
      })
    }

    _renderDone(completed) {
      const card = this._byId('qa-done-card')
      if (card && card.classList) card.classList.toggle('done', !!completed)
      this._setText('qa-done-title', completed ? t('通关完成！') : t('本次已结束'))
      this._setText('qa-done-sub', completed
        ? t('本次答完所有题目，已自动停止输出并解锁')
        : t('本次已结束，进度已保存'))
      const total = this.session.total || (this.queue ? this.queue.total() : 0)
      const correct = this.session.correctCount || 0
      const wrong = this.session.wrongCount || 0
      const attempts = correct + wrong
      const acc = attempts > 0 ? Math.round((correct / attempts) * 100) + '%' : '—'
      const elapsed = this.session.startedAt ? Math.max(0, (this.session.endedAt || this.now()) - this.session.startedAt) : 0
      this._setText('qa-done-total', String(total))
      this._setText('qa-done-correct', String(correct))
      this._setText('qa-done-wrong', String(wrong))
      this._setText('qa-done-acc', acc)
      this._setText('qa-done-time', formatDuration(elapsed))
      this._setText('qa-done-streak', String(this.session.maxStreak || 0))
    }

    _toast(message, ms) {
      const el = this._byId('qa-toast')
      if (!el) return
      el.textContent = String(message || '')
      el.hidden = false
      if (this.toastTimer) this.timers.clearTimeout(this.toastTimer)
      this.toastTimer = this.timers.setTimeout(() => {
        this.toastTimer = null
        el.hidden = true
      }, Math.max(600, ms || 1600))
    }
  }

  // ---------------------------------------------------------------------------
  // 浏览器启动
  // ---------------------------------------------------------------------------
  function bootstrap(win, doc) {
    if (typeof GameI18n !== 'undefined' && GameI18n.apply) GameI18n.apply()
    const deviceApi = win.DeviceAPI || null
    const ready = deviceApi && deviceApi.ready && typeof deviceApi.ready.then === 'function'
      ? deviceApi.ready.catch(() => {})
      : Promise.resolve()
    const timeout = new Promise(resolve => setTimeout(resolve, 1500))
    Promise.race([ready, timeout]).then(() => {
      const game = new QAGame({ window: win, document: doc, deviceApi: deviceApi })
      game.updateParameters(deviceApi && deviceApi.params ? deviceApi.params : {})
      win.__game = game
      win.__qaGame = game
      win.QAGame = QAGame
      game.init()
    })
  }

  if (typeof globalThis !== 'undefined' && globalThis.document) {
    const doc = globalThis.document
    if (doc.readyState === 'loading') {
      doc.addEventListener('DOMContentLoaded', () => bootstrap(globalThis, doc))
    } else {
      bootstrap(globalThis, doc)
    }
  }

  return {
    QAGame: QAGame,
    STORAGE_KEY: STORAGE_KEY,
    formatDuration: formatDuration,
    escapeHtml: escapeHtml
  }
})
