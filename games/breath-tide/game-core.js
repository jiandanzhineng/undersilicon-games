// 潮汐呼吸 — 后台托管核心（纯逻辑）
// 契约：docs/architecture/split-game-contract.md
// 不碰 DOM / 定时器 / 网络 / 文件；时间只来自 nowMs。

'use strict';

const GAME_ID = 'breath-tide';
const VERSION = '1.2.4';
const TITLE = '潮汐呼吸';
const RECOVER_MS = 3000;
const REST_MS = 3000;
const ACTIVE_WINDOW_MS = 5000;
const DEFAULT_BREATH_SECONDS = 12;
const DEFAULT_PAUSE_SECONDS = 2;
const DEFAULT_TOTAL_SECONDS = 60;
const MAX_VOLTAGE = 85;
const MAX_SHOCKS_PER_SESSION = 3;
const MIN_DURATION_MS = 100;
const MAX_DURATION_MS = 2000;
const LOG_LIMIT = 15;
const REPORT_DELAY_MS = 200;

// 与 index.html 内联 manifest.params 保持一致；呼吸/停顿/总时长可调，电压硬上限 85V，单次提醒最长 2 秒。
const PARAMS = [
  { key: 'breathSeconds', type: 'number', default: DEFAULT_BREATH_SECONDS, min: 3, max: 120 },
  { key: 'pauseSeconds', type: 'number', default: DEFAULT_PAUSE_SECONDS, min: 1, max: 60 },
  { key: 'totalSeconds', type: 'number', default: DEFAULT_TOTAL_SECONDS, min: 10, max: 3600 },
  { key: 'shockEnabled', type: 'boolean', default: false },
  { key: 'shockVoltage', type: 'number', default: 12, min: 1, max: MAX_VOLTAGE },
  { key: 'shockDurationMs', type: 'number', default: 800, min: MIN_DURATION_MS, max: MAX_DURATION_MS },
];

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function toFinite(value) {
  if (typeof value === 'boolean' || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function defaultParams() {
  const out = {};
  for (const spec of PARAMS) out[spec.key] = spec.default;
  return out;
}

function mergeParams(current, input) {
  const next = { ...current };
  if (!isPlainObject(input)) return next;
  for (const spec of PARAMS) {
    if (!Object.prototype.hasOwnProperty.call(input, spec.key)) continue;
    if (spec.type === 'boolean') {
      const raw = input[spec.key];
      if (typeof raw === 'boolean') next[spec.key] = raw;
      else if (raw === 'true' || raw === 1 || raw === '1') next[spec.key] = true;
      else if (raw === 'false' || raw === 0 || raw === '0') next[spec.key] = false;
      continue;
    }
    const n = toFinite(input[spec.key]);
    if (n !== null) next[spec.key] = clamp(n, spec.min, spec.max);
  }
  return next;
}

function normalizeBreath(value) {
  if (value === 0 || value === '0') return 0;
  if (value === 1 || value === '1') return 1;
  if (value === 2 || value === '2') return 2;
  return null;
}

class BreathTideCore {
  constructor({ params } = {}) {
    this.cfg = mergeParams(defaultParams(), params);
    this._effects = [];
    this._turnLogs = [];
    this._resetRuntime(0);
  }

  get running() {
    return ['free', 'hold', 'recover', 'rest'].includes(this.phase);
  }

  ready(nowMs) {
    if (!this.sensorConnected || !this.sawLiveBreath) return false;
    return (this.state !== null && this.state > 0) || (nowMs - this.active < ACTIVE_WINDOW_MS);
  }

  _breathMs() {
    return Math.round(this.cfg.breathSeconds * 1000);
  }

  _pauseMs() {
    return Math.round(this.cfg.pauseSeconds * 1000);
  }

  _totalMs() {
    return Math.round(this.cfg.totalSeconds * 1000);
  }

  _resetRuntime(nowMs) {
    this.phase = 'idle';
    this.round = this.cues = 0;
    this.skipped = false;
    this.duration = 0;
    this.until = 0;
    this.active = -Infinity;
    this.sensorConnected = false;
    this.sawLiveBreath = false;
    this.roundSawValidBreath = false;
    this.state = null;
    this.initialized = false;
    this.ended = false;
    this.paused = false;
    this.pausedAtMs = 0;
    this.pausedRemainingMs = 0;
    this.totalPausedMs = 0;
    this.totalEndMs = 0;
    this.startedAtMs = 0;
    this.endedAtMs = 0;
    this.endReason = '';
    this.lastUpdateMs = nowMs;
    this.isShocking = false;
    this.shockUntilMs = 0;
    this.shockCount = 0;
    this.maxShockCount = MAX_SHOCKS_PER_SESSION;
    this.shockLimitReached = false;
    this.lastShockVoltage = 0;
    this.lastShockDurationMs = 0;
    this.outputUnconfirmed = false;
    this.shockUnavailable = false;
    this.holdQuietSeen = false;
    this.sensorDeviceId = null;
    this.logs = [];
  }

  start(nowMs) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (this.running) return this._fail('ALREADY_RUNNING', '练习已在运行中');
    this._resetRuntime(nowMs);
    this.initialized = true;
    this._effects.push({ type: 'device.set-report-delay', role: 'sensor', ms: REPORT_DELAY_MS });
    this._log('info', '等待呼吸信号，准备就绪', nowMs);
    return this._ok(nowMs);
  }

  pause(nowMs) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (!this.running) return this._fail('NOT_RUNNING', '练习未运行');
    if (this.paused) return this._ok(nowMs);
    this._stopShock(nowMs);
    this.paused = true;
    this.pausedAtMs = nowMs;
    this.pausedRemainingMs = Math.max(0, this.until - nowMs);
    this.lastUpdateMs = nowMs;
    this._log('info', '练习已暂停，微电流提醒已停止', nowMs);
    return this._ok(nowMs);
  }

  resume(nowMs) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (!this.running || !this.paused) return this._fail('NOT_PAUSED', '练习未暂停');
    const pausedDelta = Math.max(0, nowMs - (this.pausedAtMs ?? nowMs));
    this.totalPausedMs += pausedDelta;
    this.until = nowMs + this.pausedRemainingMs;
    this.totalEndMs += pausedDelta;
    this.paused = false;
    this.pausedAtMs = 0;
    this.pausedRemainingMs = 0;
    this.active = -Infinity;
    this.state = null;
    this.sawLiveBreath = false;
    this.roundSawValidBreath = false;
    // 暂停前看到的停顿不再算数：恢复后须重新出现停顿读数才可能提醒
    this.holdQuietSeen = false;
    this.lastUpdateMs = nowMs;
    this._log('info', '练习已继续，等待新的呼吸信号', nowMs);
    return this._ok(nowMs);
  }

  stop(nowMs, reason = 'stop') {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (!this.ended) this._finish(nowMs, reason || 'stop');
    return this._ok(nowMs);
  }

  setParams(params) {
    this._beginTurn();
    if (!isPlainObject(params)) return this._fail('INVALID_PARAMS', '参数必须是对象');
    const prevTotal = this.cfg.totalSeconds;
    this.cfg = mergeParams(this.cfg, params);
    if (this.isShocking) {
      const anchor = this.paused ? (this.pausedAtMs ?? this.lastUpdateMs) : this.lastUpdateMs;
      this._stopShock(anchor);
      this._log('info', '提醒参数已更新，当前微电流输出已停止', anchor);
    }
    if (this.running && this.cfg.totalSeconds !== prevTotal) {
      const anchor = this.paused ? (this.pausedAtMs ?? this.lastUpdateMs) : this.lastUpdateMs;
      const elapsedActive = Math.max(0, anchor - this.startedAtMs - this.totalPausedMs);
      this.totalEndMs = this.startedAtMs + this.totalPausedMs + this._totalMs();
      if (elapsedActive >= this._totalMs()) this._finish(anchor, 'done');
    }
    this._log('info', `参数已更新：${this.cfg.shockEnabled ? '提醒开启' : '仅声画'}，${Math.round(this.cfg.shockVoltage)}V / ${Math.round(this.cfg.shockDurationMs)}ms`, this.lastUpdateMs);
    return this._ok(this.lastUpdateMs);
  }

  action(name, payload, nowMs) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    const data = isPlainObject(payload) ? payload : {};
    if (name === 'start') {
      if (!this.initialized) {
        this._resetRuntime(nowMs);
        this.initialized = true;
      }
      if (this.running) return this._fail('ALREADY_RUNNING', '练习已在运行中');
      if (this.ended) return this._fail('SESSION_ENDED', '本局已结束');
      if (!this.ready(nowMs)) return this._fail('SIGNAL_NOT_READY', '等待新鲜且有效的呼吸信号');
      this.round = 1;
      this.cues = 0;
      this.paused = false;
      this._enter('free', nowMs, this._breathMs());
      this.startedAtMs = nowMs;
      this.totalEndMs = nowMs + this._totalMs();
      this.totalPausedMs = 0;
      this.lastUpdateMs = nowMs;
      this._log('info', `练习开始：自然呼吸 ${Math.round(this.cfg.breathSeconds)} 秒，总时长 ${Math.round(this.cfg.totalSeconds)} 秒`, nowMs);
      return this._ok(nowMs);
    }
    if (name === 'skip') {
      if (!this.running) return this._fail('NOT_RUNNING', '练习未运行');
      if (this.paused) return this._fail('PAUSED', '练习已暂停');
      this.lastUpdateMs = nowMs;
      this._advance(nowMs);
      if (this.phase === 'free') this.skipped = true;
      else if (this.phase === 'hold') this._enter('rest', nowMs, REST_MS);
      return this._ok(nowMs);
    }
    if (name === 'stop') return this.stop(nowMs, data.reason || 'user_stop');
    return this._fail('UNKNOWN_ACTION', `未知操作: ${String(name)}`);
  }

  step({ nowMs, events } = {}) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    this.lastUpdateMs = nowMs;
    if (!this.initialized || this.ended) return this._ok(nowMs);
    const rows = Array.isArray(events) ? events : [];
    if (this.running && !this.paused && nowMs >= this.totalEndMs) {
      // 到时后不再接收新的呼吸提醒，但同一批里的电刺激断线仍须计入停止未确认。
      for (const ev of rows) {
        if (ev && typeof ev === 'object' && ev.role === 'shock') this._handleEvent(ev, nowMs);
      }
      if (!this.ended) this._finish(nowMs, 'done');
      return this._ok(nowMs);
    }
    // 同一批里先处理电刺激设备事件（如断线），再处理呼吸读数，避免先发出提醒再停机
    const ordered = rows.filter((ev) => ev && typeof ev === 'object' && ev.role === 'shock')
      .concat(rows.filter((ev) => !(ev && typeof ev === 'object' && ev.role === 'shock')));
    for (const ev of ordered) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.type === 'device-property' || ev.type === 'device-event') this._handleEvent(ev, nowMs);
      if (this.ended) break;
    }
    if (this.running && !this.paused) {
      this._advance(nowMs);
      if (this.running && this.isShocking && nowMs >= this.shockUntilMs) this._stopShock(nowMs);
    }
    return this._ok(nowMs);
  }

  snapshot() {
    const now = this.paused ? (this.pausedAtMs ?? this.lastUpdateMs) : this.lastUpdateMs;
    const running = this.running;
    const remainingMs = running
      ? (this.paused ? this.pausedRemainingMs : Math.max(0, this.until - now))
      : 0;
    return {
      version: VERSION,
      gameId: GAME_ID,
      title: TITLE,
      initialized: !!this.initialized,
      running,
      paused: !!this.paused,
      ended: !!this.ended,
      phase: this.phase,
      round: this.round,
      cues: this.cues,
      skipped: !!this.skipped,
      state: this.state,
      breathing: this.sensorConnected && this.state !== null && this.state > 0,
      hasSignal: this.sensorConnected && this.state !== null,
      fresh: this.sensorConnected && this.state !== null,
      ready: this.ready(now),
      remainingMs: Math.round(remainingMs),
      totalRemainingMs: running && !this.paused ? Math.max(0, Math.round(this.totalEndMs - now)) : (running ? Math.max(0, Math.round(this.totalEndMs - this.pausedAtMs)) : 0),
      durationMs: this.duration,
      isShocking: !!this.isShocking,
      shockRemainingMs: running && this.isShocking ? Math.max(0, this.shockUntilMs - now) : 0,
      shockCount: this.shockCount,
      maxShockCount: this.maxShockCount,
      shockLimitReached: !!this.shockLimitReached,
      lastShockVoltage: this.lastShockVoltage,
      lastShockDurationMs: this.lastShockDurationMs,
      outputUnconfirmed: !!this.outputUnconfirmed,
      shockUnavailable: !!this.shockUnavailable,
      startedAtMs: this.startedAtMs || 0,
      endedAtMs: this.endedAtMs || 0,
      endReason: this.endReason || '',
      params: { ...this.cfg },
      logs: this.logs.map((entry) => ({ ...entry })),
    };
  }

  _handleEvent(ev, nowMs) {
    if (ev.role === 'shock') {
      if (ev.type === 'device-property') this.shockUnavailable = false;
      if (ev.type === 'device-event' && ev.name === 'disconnected') {
        this.shockUnavailable = true;
        if (this.isShocking) {
          this.outputUnconfirmed = true;
          this._finish(nowMs, 'shock_lost');
        }
      }
      return;
    }
    if (ev.role !== 'sensor') return;
    if (ev.type === 'device-event' && ev.name === 'disconnected') {
      if (!this._ownsSensor(ev)) return;
      this.sensorConnected = false;
      this.active = -Infinity;
      this.state = null;
      this.sawLiveBreath = false;
      this.roundSawValidBreath = false;
      if (this.running) this._finish(nowMs, 'lost');
      return;
    }
    if (ev.type === 'device-property') {
      if (ev.name !== 'breath_state' && ev.name !== 'breath') return;
      this._ingestSensor(ev, ev.value, nowMs);
      return;
    }
    if (ev.type !== 'device-event' || ev.name !== 'update') return;
    const payload = ev.payload;
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.key === 'string') {
      if (payload.key === 'breath_state') this._ingestSensor(ev, payload.value, nowMs);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'breath_state')) {
      this._ingestSensor(ev, payload.breath_state, nowMs);
    }
  }

  _ownsSensor(ev) {
    const id = ev.deviceId != null ? String(ev.deviceId) : '';
    if (!id) return true;
    if (this.sensorDeviceId === null) {
      this.sensorDeviceId = id;
      return true;
    }
    return this.sensorDeviceId === id;
  }

  _ingestSensor(ev, rawValue, nowMs) {
    const value = normalizeBreath(rawValue);
    if (value === null || !this._ownsSensor(ev)) return false;
    if (this.paused) return false;
    if (this.running && nowMs >= this.totalEndMs) {
      this._finish(nowMs, 'done');
      return false;
    }
    const isSeed = ev.seed === true;
    this.sensorConnected = true;
    this.state = value;
    if (!isSeed && value > 0) {
      this.sawLiveBreath = true;
      this.active = nowMs;
      if (this.phase === 'free') this.roundSawValidBreath = true;
    }
    if (this.phase === 'hold' && value === 0) this.holdQuietSeen = true;
    if (!this.running) return false;
    this._advance(nowMs);
    if (!isSeed && value > 0 && this.phase === 'free') this.roundSawValidBreath = true;
    if (this.running && !isSeed && value > 0 && this.phase === 'hold' && this.holdQuietSeen) {
      this.cues += 1;
      this._enter('recover', nowMs, RECOVER_MS);
      this._triggerShock(nowMs);
      return true;
    }
    return false;
  }

  _advance(nowMs) {
    if (!this.running || this.paused) return;
    if (nowMs >= this.totalEndMs) return this._finish(nowMs, 'done');
    if (nowMs < this.until) return;
    if (this.phase === 'free') {
      if (this.skipped || !this.roundSawValidBreath) {
        if (!this.skipped) {
          this._log('info', '本轮未检测到有效呼吸，已跳过停顿，请检查佩戴或设备', nowMs);
        }
        this._enter('rest', nowMs, REST_MS);
      } else {
        this._enter('hold', nowMs, this._pauseMs());
        this.holdQuietSeen = this.state === 0;
      }
    } else if (this.phase === 'hold') {
      this._enter('rest', nowMs, REST_MS);
    } else {
      this.round += 1;
      this._enter('free', nowMs, this._breathMs());
    }
  }

  _enter(phase, nowMs, durationMs) {
    this.phase = phase;
    this.skipped = false;
    if (phase === 'free') this.roundSawValidBreath = false;
    if (phase !== 'hold') this.holdQuietSeen = false;
    this.duration = durationMs;
    this.until = nowMs + durationMs;
  }

  _triggerShock(nowMs) {
    if (!this.cfg.shockEnabled || this.shockUnavailable) return;
    if (this.shockCount >= MAX_SHOCKS_PER_SESSION) {
      this.shockLimitReached = true;
      return;
    }
    const voltage = Math.round(clamp(this.cfg.shockVoltage, 1, MAX_VOLTAGE));
    const durationMs = Math.round(clamp(this.cfg.shockDurationMs, MIN_DURATION_MS, MAX_DURATION_MS));
    this.isShocking = true;
    this.shockUntilMs = nowMs + durationMs;
    this.shockCount += 1;
    if (this.shockCount >= MAX_SHOCKS_PER_SESSION) this.shockLimitReached = true;
    this.lastShockVoltage = voltage;
    this.lastShockDurationMs = durationMs;
    this._effects.push({ type: 'device.shock', role: 'shock', voltage, durationMs });
    this._log('warn', `检测到呼吸 → 微电流提醒 ${voltage}V × ${durationMs}ms（第 ${this.shockCount} 次）`, nowMs);
    if (this.shockCount >= MAX_SHOCKS_PER_SESSION) {
      this._log('info', `单局微电流提醒已达 ${MAX_SHOCKS_PER_SESSION} 次上限，后续仅声画提醒`, nowMs);
    }
  }

  _stopShock(nowMs) {
    if (!this.isShocking) return;
    this.isShocking = false;
    this.shockUntilMs = 0;
    this._effects.push({ type: 'device.shock-stop', role: 'shock' });
    this._log('info', '微电流提醒已停止', nowMs);
  }

  _finish(nowMs, reason) {
    if (this.ended) return;
    this.isShocking = false;
    this.shockUntilMs = 0;
    this.ended = true;
    this.endedAtMs = nowMs;
    this.endReason = reason;
    this.phase = ['done', 'lost', 'shock_lost'].includes(reason) ? reason : 'stopped';
    this.until = 0;
    this.skipped = false;
    this.paused = false;
    this._effects.push({ type: 'device.shock-stop', role: 'shock' });
    const text = reason === 'done' ? '练习完成'
      : reason === 'lost' ? '信号中断，练习结束'
        : reason === 'shock_lost' ? '电刺激设备中断，练习已结束' : '练习已停止';
    this._log('info', text, nowMs);
  }

  _nextWakeAtMs(nowMs) {
    if (!this.initialized || this.ended || this.paused) return null;
    const candidates = [];
    if (this.running) {
      candidates.push(this.until);
      candidates.push(this.totalEndMs);
      if (this.isShocking) candidates.push(this.shockUntilMs);
    }
    const future = candidates.filter((value) => Number.isFinite(value) && value >= nowMs);
    return future.length ? Math.min(...future) : null;
  }

  _beginTurn() {
    this._effects = [];
    this._turnLogs = [];
  }

  _ok(nowMs) {
    const effects = this._effects.slice();
    const logs = this._turnLogs.slice();
    this._effects = [];
    this._turnLogs = [];
    return { ok: true, snapshot: this.snapshot(), effects, logs, nextWakeAtMs: this._nextWakeAtMs(nowMs) };
  }

  _fail(code, message) {
    return { ok: false, code, message, snapshot: this.snapshot(), effects: [], logs: [], nextWakeAtMs: null };
  }

  _log(level, message, atMs) {
    const entry = { level, message: String(message), atMs: Number.isFinite(atMs) ? atMs : this.lastUpdateMs };
    this._turnLogs.push(entry);
    this.logs.unshift(entry);
    if (this.logs.length > LOG_LIMIT) this.logs.length = LOG_LIMIT;
  }
}

if (typeof globalThis !== 'undefined') globalThis.BreathTideCore = BreathTideCore;
if (typeof module === 'object' && module.exports) {
  module.exports = { BreathTideCore, PARAMS, VERSION, GAME_ID };
}
