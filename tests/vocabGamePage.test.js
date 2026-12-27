/**
 * 背单词游戏页面编排的过期结果测试：语音结果和 0.6 秒自动跳题都带题目序号，
 * 旧题目的回调必须丢弃（docs/plans/vocab-game.md 任务要求）。
 */
const assert = require('assert')
const { VocabGame } = require('../games/vocab-game/game.js')
const voice = require('../games/vocab-game/voice.js')
const test = (name, fn) => globalThis.test(name, fn)

function makeGame() {
  const game = new VocabGame({
    window: null,
    document: null,
    deviceApi: null,
    cloud: null,
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    now: () => 1000
  })
  game.voiceOk = true
  game.state.view = 'playing'
  game.state.questionSeq = 2
  game.state.answered = false
  game.state.question = {
    id: 'apple',
    word: 'apple',
    phonetic: 'ˈæpl',
    short: 'n. 苹果',
    full: 'n. 苹果；苹果树',
    choices: [{ id: 'apple', text: 'n. 苹果', correct: true }]
  }
  game.plan = { bank: 'cet4', ids: ['apple'], done: [], extra: 0, newIds: ['apple'], u: 1 }
  return game
}

test('旧题目的语音结果丢弃，不会误答当前题', () => {
  const game = makeGame()
  game._onVoiceResult({ text: '第一个', seq: 1 })
  assert.strictEqual(game.state.answered, false)
  assert.strictEqual(game.session.answers, 0)
  assert.deepStrictEqual(game.plan.done, [])
})

test('手机 KWS 直接触发口令，不开网页麦克风、不调用转写，朗读及旧题结果丢弃', async () => {
  let callback
  let now = 1000
  const results = []
  const commands = { start: jest.fn(async (options, cb) => { callback = cb; return { ready: true } }), update: jest.fn(), stop: jest.fn(async () => {}) }
  const transcribe = jest.fn()
  const getUserMedia = jest.fn()
  const listener = new voice.VoiceCommandListener({ window: { navigator: { mediaDevices: { getUserMedia } } }, speech: { commands, transcribe }, now: () => now, onResult: r => results.push(r) })
  listener.prime()
  await listener.primeMic()
  listener.setSeq(7)
  await listener.start()
  const generation = commands.start.mock.calls[0][0].generation
  callback({ generation, seq: 7, text: '第一个' })
  assert.strictEqual(results.length, 1)
  listener.ignoreUntil(2000)
  callback({ generation, seq: 7, text: '第二个' })
  now = 2100
  listener.setSeq(8)
  callback({ generation, seq: 7, text: '第二个' })
  callback({ generation, seq: 8, text: '第三个' })
  assert.strictEqual(results.length, 2)
  assert.strictEqual(results[1].mode, 'kws')
  assert.strictEqual(getUserMedia.mock.calls.length, 0)
  assert.strictEqual(transcribe.mock.calls.length, 0)
  await listener.stop()
  callback({ generation, seq: 8, text: '第四个' })
  assert.strictEqual(results.length, 2)
})

test('中英 KWS 结果按口令编号执行四选一、继续与不认识', () => {
  const game = makeGame()
  game.state.question.choices = Array(4).fill({})
  game.answer = jest.fn()
  game.markUnknown = jest.fn()
  game.continueQuestion = jest.fn()
  for (let i = 1; i <= 4; i++) {
    game._onVoiceResult({ seq: 2, text: ['first', 'second', 'third', 'fourth'][i - 1], command: 'choice_' + i, mode: 'kws' })
    assert.strictEqual(game.answer.mock.calls[i - 1][0], i)
  }
  game._onVoiceResult({ seq: 2, text: "don't know", command: 'unknown', mode: 'kws' })
  assert.strictEqual(game.markUnknown.mock.calls.length, 1)
  game.state.view = 'answer'
  game._onVoiceResult({ seq: 2, text: 'continue', command: 'continue', mode: 'kws' })
  assert.strictEqual(game.continueQuestion.mock.calls.length, 1)
  game._onVoiceResult({ seq: 1, text: 'continue', command: 'continue', mode: 'kws' })
  assert.strictEqual(game.continueQuestion.mock.calls.length, 1)
})

test('旧题目的自动跳题定时器触发时丢弃', () => {
  const game = makeGame()
  game.state.answered = true
  game._afterCorrect(1)
  assert.strictEqual(game.state.view, 'playing')
  assert.strictEqual(game.state.answered, true)
})

test('答案面板等待期间点选项不再作答', () => {
  const game = makeGame()
  game.state.view = 'answer'
  game.answer(1)
  assert.strictEqual(game.session.answers, 0)
})

test('开始页按急停不会进入已结束', () => {
  const game = makeGame()
  game.state.view = 'home'
  game.emergencyStop()
  assert.strictEqual(game.state.view, 'home')
})

function makeListener() {
  const listener = new voice.VoiceCommandListener({
    window: null,
    speech: { transcribe: async () => ({ text: '' }) },
    now: () => 1000
  })
  listener.running = true
  listener.audioContext = { sampleRate: 16000 }
  listener.audioStartTime = 0
  listener.ringBuffer = new voice.PcmRingBuffer(2, 16000)
  listener.ringBuffer.push(new Float32Array(20000))
  listener.freqData = new Uint8Array(512)
  listener.timeData = new Float32Array(1024)
  listener.analyser = {
    fftSize: 1024,
    frequencyBinCount: 512,
    getByteFrequencyData: () => {},
    getFloatTimeDomainData: () => {}
  }
  listener.detector = { process: () => ({ voiced: true, calibrating: false, micAbnormal: false }) }
  const captured = []
  listener._transcribe = segment => captured.push(segment)
  return { listener, captured }
}

test('用户手势预申请的麦克风被 start 复用，停止后释放并允许重新开启', async () => {
  const track = { stop: jest.fn() }
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] }
  const getUserMedia = jest.fn(async () => stream)
  const listener = new voice.VoiceCommandListener({ window: { navigator: { mediaDevices: { getUserMedia } } } })
  const context = { state: 'running', createMediaStreamSource: () => ({ connect() {}, disconnect() {} }), close: async () => {} }
  listener.audioContext = context
  listener._connectRecorder = async () => {}
  await listener.primeMic()
  await listener._startMic()
  assert.strictEqual(getUserMedia.mock.calls.length, 1)
  await listener.stop()
  assert.strictEqual(track.stop.mock.calls.length, 1)
  listener.audioContext = context
  await listener.primeMic()
  await listener._startMic()
  assert.strictEqual(getUserMedia.mock.calls.length, 2)
  await listener.stop()
})

test('停止后才获得授权的麦克风流立即释放，不留下后台录音', async () => {
  let grant
  const track = { stop: jest.fn() }
  const listener = new voice.VoiceCommandListener({ window: { navigator: { mediaDevices: { getUserMedia: () => new Promise(resolve => { grant = resolve }) } } } })
  const pending = listener.primeMic()
  await listener.stop()
  grant({ getTracks: () => [track] })
  assert.strictEqual(await pending, null)
  assert.strictEqual(track.stop.mock.calls.length, 1)
  assert.strictEqual(listener.stream, null)
})

test('语音切片按开始采集时的题号归属，不按切片时的题号', () => {
  const { listener, captured } = makeListener()
  listener.seq = 1
  listener._tick() // 开始采集，记下 seq=1
  listener.seq = 2 // 换题（防御性：即使没走 setSeq 也不能串题）
  listener._flush(1150)
  assert.strictEqual(captured.length, 1)
  assert.strictEqual(captured[0].seq, 1)
})

test('语音切片前置留白足够 Zipformer 识别短口令首字', () => {
  const { listener, captured } = makeListener()
  listener.seq = 1
  listener._tick() // segStartedAt = now - 100
  listener._flush(1150)
  assert.strictEqual(captured.length, 1)
  const wav = Buffer.from(captured[0].audio, 'base64')
  // 16k / 单声道 / 16bit，去掉 44 字节 WAV 头
  const seconds = (wav.length - 44) / 2 / 16000
  // 起点最多往前 800ms，终点 1150ms → 至少 1.0s；400ms 时只有 0.65s
  assert.ok(seconds >= 1.0, `segment ${seconds.toFixed(2)}s too short`)
})

test('换题时丢弃正在采集的语音', () => {
  const { listener, captured } = makeListener()
  listener.seq = 1
  listener._tick()
  assert.ok(listener.segStartedAt > 0)
  listener.setSeq(2)
  assert.strictEqual(listener.segStartedAt, 0)
  assert.strictEqual(listener.segSeq, 0)
  listener._flush(1150)
  assert.strictEqual(captured.length, 0)
})

function makeGameWithDevices() {
  const calls = []
  const deviceApi = {
    device(id) {
      return {
        isMapped: () => true,
        invoke: (cap, action, params) => {
          calls.push({ id, cap, action, params })
          return Promise.resolve({ ok: true })
        }
      }
    }
  }
  const listeners = {}
  const env = { addEventListener: (type, fn) => { listeners[type] = fn } }
  const doc = { getElementById: () => null, addEventListener: () => {}, hidden: false }
  const game = new VocabGame({
    window: env,
    document: doc,
    deviceApi,
    cloud: null,
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    now: () => 1000
  })
  game._bindUI()
  return { game, calls, listeners }
}
const hasLockOpen = calls => calls.some(c => c.id === 'lock' && c.action === 'setOpen' && c.params.open === true)
const hasShockStop = calls => calls.some(c => c.id === 'shock' && c.action === 'stop')

test('手机原生朗读结束后才释放语音屏蔽，旧朗读完成不影响重播', async () => {
  jest.useFakeTimers()
  const game = makeGame()
  const endings = []
  let now = 1000
  game.now = () => now
  game.deviceApi = { speech: { speak: jest.fn(() => new Promise(resolve => endings.push(resolve))), stop: async () => {} } }
  game.voice.ignoreUntil = jest.fn()
  const button = { classList: { toggle: jest.fn() }, setAttribute: jest.fn() }
  game.doc = { getElementById: id => id === 'vg-speak' ? button : null }
  try {
    assert.strictEqual(game.speakWord('apple', true), true)
    assert.deepStrictEqual(game.deviceApi.speech.speak.mock.calls[0][0], { text: 'apple', lang: 'en-US' })
    now = 4000
    jest.advanceTimersByTime(3000)
    assert.strictEqual(game.voice.ignoreUntil.mock.calls.at(-1)[0], 4500)
    game.speakWord('banana', true)
    const timer = game.speechTimer
    endings[0]({ completed: false })
    await Promise.resolve()
    assert.strictEqual(game.speechTimer, timer)
    endings[1]({ completed: true })
    await Promise.resolve()
    assert.strictEqual(game.speechTimer, null)
    assert.strictEqual(game.voice.ignoreUntil.mock.calls.at(-1)[0], 4500)
    expect(button.setAttribute.mock.calls.filter(c => c[0] === 'aria-pressed').at(-1)).toEqual(['aria-pressed', 'false'])
  } finally {
    game.stopSpeaking()
    jest.useRealTimers()
  }
})

test('原生朗读失败给出反馈，退出页面停止朗读', async () => {
  const game = makeGame()
  const stop = jest.fn(async () => {})
  game.deviceApi = { speech: { speak: async () => { throw Error('no English voice') }, stop } }
  game._toast = jest.fn()
  game.speakWord('apple', true)
  await Promise.resolve()
  await Promise.resolve()
  assert.strictEqual(game.speechTimer, null)
  assert.ok(game._toast.mock.calls[0][0].includes('朗读不可用'))
  game._onPageHide()
  assert.ok(stop.mock.calls.length >= 2)
})

test('电击提示只在指令成功后显示，停止后消失，过期回执不能重新点亮', async () => {
  jest.useFakeTimers()
  const { game } = makeGameWithDevices()
  const indicator = { hidden: true }
  game.doc = { getElementById: id => id === 'vg-shock' ? indicator : null }
  try {
    game.doShock('wrong')
    assert.strictEqual(indicator.hidden, true)
    await Promise.resolve()
    assert.strictEqual(indicator.hidden, false)
    game.stopShock()
    assert.strictEqual(indicator.hidden, true)
    let finish
    game._shockDevice = () => ({ invoke: () => new Promise(resolve => { finish = resolve }) })
    game.doShock('timeout')
    const startDone = finish
    game.stopShock()
    startDone({ ok: true })
    await Promise.resolve()
    assert.strictEqual(indicator.hidden, true)
  } finally {
    jest.useRealTimers()
  }
})

test('电击启动拒绝或未映射时不显示提示', async () => {
  jest.useFakeTimers()
  const game = makeGame()
  const indicator = { hidden: true }
  game.doc = { getElementById: id => id === 'vg-shock' ? indicator : null }
  try {
    assert.strictEqual(game.doShock('wrong'), false)
    game._shockDevice = () => ({ invoke: async () => ({ success: false }) })
    game.doShock('wrong')
    await Promise.resolve()
    assert.strictEqual(indicator.hidden, true)
    game._shockDevice = () => ({ invoke: async () => { throw Error('offline') } })
    game.doShock('wrong')
    await Promise.resolve()
    await Promise.resolve()
    assert.strictEqual(indicator.hidden, true)
    game.stopShock()
  } finally {
    jest.useRealTimers()
  }
})

test('未捕获错误也会停电击并解锁', () => {
  const { calls, listeners } = makeGameWithDevices()
  listeners.unhandledrejection({ reason: new Error('boom') })
  assert.ok(hasShockStop(calls))
  assert.ok(hasLockOpen(calls))
})

test('资源加载错误不误触发解锁', () => {
  const { calls, listeners } = makeGameWithDevices()
  listeners.error({ type: 'error' })
  assert.strictEqual(calls.length, 0)
})

test('启动失败和 pagehide 都停电击并解锁', () => {
  const first = makeGameWithDevices()
  first.game._startFailed(new Error('start failed'))
  assert.ok(hasShockStop(first.calls))
  assert.ok(hasLockOpen(first.calls))

  const second = makeGameWithDevices()
  second.game._onPageHide()
  assert.ok(hasShockStop(second.calls))
  assert.ok(hasLockOpen(second.calls))
  const count = second.calls.length
  second.game._onPageHide()
  assert.strictEqual(second.calls.length, count)
})

test('日语词书朗读传 ja-JP，假名读音不加斜杠，同形词优先当前词书', async () => {
  const { formatPhonetic } = require('../games/vocab-game/game.js')
  assert.strictEqual(formatPhonetic('ˈæpl', 'en-US'), '/ˈæpl/')
  assert.strictEqual(formatPhonetic('たべる', 'ja-JP'), 'たべる')
  assert.strictEqual(formatPhonetic('', 'ja-JP'), '')

  const spoken = []
  const env = {
    VG_BANKS: {
      jlpt_n5: {
        name: '日语 N5', nameEn: 'JLPT N5', lang: 'ja-JP',
        words: [
          ['開く', 'あく', 'v. 开；打开', 'v. 开；打开'],
          ['青', 'あお', 'n. 蓝色', 'n. 蓝色'],
          ['赤', 'あか', 'n. 红色', 'n. 红色'],
          ['秋', 'あき', 'n. 秋季', 'n. 秋季']
        ]
      },
      jlpt_n4: {
        name: '日语 N4', nameEn: 'JLPT N4', lang: 'ja-JP',
        words: [
          ['開く', 'ひらく', 'v. 打开；举行', 'v. 打开；举行'],
          ['痩せる', 'やせる', 'v. 瘦', 'v. 瘦'],
          ['空港', 'くうこう', 'n. 机场', 'n. 机场'],
          ['美術館', 'びじゅつかん', 'n. 美术馆', 'n. 美术馆']
        ]
      }
    },
    speechSynthesis: { cancel() {}, speak(u) { spoken.push({ text: u.text, lang: u.lang }) } },
    SpeechSynthesisUtterance: function (text) { this.text = text; this.lang = '' }
  }
  const game = new VocabGame({
    window: env,
    document: null,
    deviceApi: null,
    cloud: null,
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    now: () => 1000
  })
  game.config.bank = 'jlpt_n4'
  game._loadBank()
  assert.strictEqual(game.wordMap.get('開く').phonetic, 'ひらく')
  assert.strictEqual(game.speakWord('開く', true), true)
  assert.deepStrictEqual(spoken[0], { text: '開く', lang: 'ja-JP' })

  const nativeCalls = []
  game.deviceApi = { speech: { speak: async opts => { nativeCalls.push(opts); return { completed: true } }, stop: async () => {} } }
  assert.strictEqual(game.speakWord('食べる', true, 'ja-JP'), true)
  assert.deepStrictEqual(nativeCalls[0], { text: '食べる', lang: 'ja-JP' })
  game.stopSpeaking()
})

test('日语原生朗读失败时提示检查系统日文语音', async () => {
  const game = makeGame()
  game.state.question = { id: '食べる', word: '食べる', phonetic: 'たべる', lang: 'ja-JP', choices: [] }
  game.deviceApi = { speech: { speak: async () => { throw Error('NO_TTS') }, stop: async () => {} } }
  game._toast = jest.fn()
  game.speakWord('食べる', true, 'ja-JP')
  await Promise.resolve()
  await Promise.resolve()
  assert.ok(game._toast.mock.calls[0][0].includes('日文语音'))
})



function playStreakGame(params) {
  const ctx = makeGameWithDevices()
  const { game } = ctx
  game.updateParameters(Object.assign({ vibeStreak: 3, vibeStrength: 80, vibeStrengthStep: 20, vibeMaxStrength: 255, vibeDuration: 5, vibeDurationStep: 1, vibeMaxDuration: 20 }, params || {}))
  game.plan = { bank: 'cet4', ids: ['apple'], done: [], extra: 0, newIds: ['apple'], u: 1 }
  game._markDirtyAnswered = () => {}
  game._renderAnswer = () => {}
  game.doShock = jest.fn()
  game._afterCorrect = () => {}
  const ask = () => {
    game.state.view = 'playing'
    game.state.answered = false
    game.state.questionSeq += 1
    game.state.correctIndex = 1
    game.state.question = { id: 'apple', word: 'apple', choices: [{ id: 'apple', text: 'n. 苹果', correct: true }, { id: 'pear', text: 'n. 梨', correct: false }] }
  }
  const vibes = () => ctx.calls.filter(c => c.id === 'vibrator').map(c => c.params.value)
  return Object.assign(ctx, { ask, vibes })
}

test('连对 3 个开始震，之后每多一个强度和时长都加一档，到时自动停', () => {
  jest.useFakeTimers()
  const { game, ask, vibes } = playStreakGame()
  try {
    for (let i = 0; i < 2; i++) { ask(); game.answer(1) }
    assert.deepStrictEqual(vibes(), [])
    ask(); game.answer(1)
    assert.deepStrictEqual(vibes(), [80])
    jest.advanceTimersByTime(4900)
    ask(); game.answer(1)
    assert.deepStrictEqual(vibes(), [80, 100])
    // 第 4 个的时长是 6 秒，重新计时：5.9 秒时还在震，6 秒停
    jest.advanceTimersByTime(5900)
    assert.deepStrictEqual(vibes(), [80, 100])
    jest.advanceTimersByTime(100)
    assert.deepStrictEqual(vibes(), [80, 100, 0])
    assert.strictEqual(game.streak, 4)
  } finally {
    game.stopVibe()
    jest.useRealTimers()
  }
})

test('答错、超时或不认识清零连对并立即停震，照常电击', () => {
  jest.useFakeTimers()
  const { game, ask, vibes } = playStreakGame({ vibeStreak: 1 })
  try {
    ask(); game.answer(1)
    assert.deepStrictEqual(vibes(), [80])
    ask(); game.answer(2)
    assert.strictEqual(game.streak, 0)
    assert.deepStrictEqual(vibes(), [80, 0])
    assert.strictEqual(game.doShock.mock.calls.length, 1)
    ask(); game.answer(1)
    assert.deepStrictEqual(vibes().at(-1), 80)
    ask(); game.markUnknown()
    assert.strictEqual(game.streak, 0)
    assert.strictEqual(vibes().at(-1), 0)
    // 停之后旧定时器不会再动作
    const count = vibes().length
    jest.advanceTimersByTime(60000)
    assert.strictEqual(vibes().length, count)
  } finally {
    jest.useRealTimers()
  }
})

test('暂停、结束和页面隐藏都会停跳蛋', () => {
  jest.useFakeTimers()
  const { game, ask, vibes } = playStreakGame({ vibeStreak: 1 })
  try {
    ask(); game.answer(1)
    game.pause()
    assert.strictEqual(vibes().at(-1), 0)
    game.state.paused = false
    ask(); game.answer(1)
    assert.strictEqual(vibes().at(-1), 100)
    game._onPageHide()
    assert.strictEqual(vibes().at(-1), 0)
  } finally {
    jest.useRealTimers()
  }
})

test('没接跳蛋时连对照常计数，不发任何跳蛋指令', () => {
  jest.useFakeTimers()
  const { game, ask, calls } = playStreakGame({ vibeStreak: 1 })
  const orig = game.deviceApi.device
  game.deviceApi.device = id => id === 'vibrator' ? { isMapped: () => false, invoke: jest.fn() } : orig(id)
  ask(); game.answer(1)
  ask(); game.answer(1)
  assert.strictEqual(game.streak, 2)
  assert.strictEqual(calls.filter(c => c.id === 'vibrator').length, 0)
  jest.clearAllTimers()
  jest.useRealTimers()
})
