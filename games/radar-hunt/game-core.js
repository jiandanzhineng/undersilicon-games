// 雷达追猎 — 分离式游戏核心（纯逻辑，宿主后端加载）
// 方案：control-panel/docs/plans/sm-hunt.md；契约：sm-hunt-impl.md。
// 本文件不碰 DOM / 计时器 / 网络 / 文件；时间只来自 nowMs，随机只用注入的 random()。
//
// 角色：M = 执行端 Host（跑本核心、连设备），S = 控制端 Remote（看快照、发 game.action）。
//
// 事件（宿主 → 核心，manifest 声明 "events":"v2"）：
//   { type:'device-property', role:'selfM'|'selfS', name:'latitude'|'longitude'|'accuracy', value, seed? }
//   { type:'device-property', role:'restraint', name:'battery', value, seed? }
//   { type:'device-property', role:'selfM', name:'running', value, seed? }   // 预留：加速度判跑动
//   { type:'device-property', role:'selfM'|'selfS'|'proximity', name:'near', value, seed? } // 预留：蓝牙接近
//   { type:'device-event', role, deviceId, name:'disconnected' }             // 仅标记 offline，游戏继续；seed 重连后重同步
// 位置输入双通道：action('pos', {who,lat,lon,acc}) 或 device-property(selfM/selfS)。
// 开局 seed:true 事件只建立基线（锁电量、初始位置、接近状态），不触发判定与输出。
//
// 授权只看宿主注入的 payload._origin：'host'=执行端本机（M），'remote'=控制端（S）；
// 读不到 _origin 一律按最严格的 remote 处理。payload.who 仅用于定位来源/展示，不用于授权。
// 非法来源/组合拒绝并记入快照 lastError。

const GAME_ID = 'radar-hunt';
const VERSION = '1.0.0';
const TITLE = '雷达追猎';

const MAX_VOLTAGE_HARD = 36;
const LOCK_MIN_BATTERY = 50;
const PULSE_MS = 600;                 // 间隔震动每下 0.6 秒
const SMOOTH_INTERVAL_MS = 200;       // 强度每 0.2 秒渐变
const SMOOTH_ALPHA = 0.25;            // 每次渐变比例
const DIST_SMOOTH_MAX = 5;            // 距离滑动平均窗口（约 10 秒）
const POS_HISTORY_MAX = 120;          // M 位置记录上限（约 4 分钟 @2s）
const ENDGAME_WINDOW_MS = 5 * 60 * 1000; // 最后 5 分钟扫描冷却减半、延迟减半
const JAM_VIBE_STEP_MS = 400;         // 震动干扰随机跳变间隔
const JAM_VIBE_MIN_PCT = 30;
const JAM_VIBE_MAX_PCT = 100;
const CAUGHT_HOLD_MS = 3000;          // 蓝牙 2 米内持续 3 秒抓到（参数 caughtNearSec 覆盖）
const GATHER_NEAR_HOLD_MS = 3000;     // 集合阶段接近持续 3 秒结束
const CONFIRM_CAUGHT_TIMEOUT_MS = 30000; // 无蓝牙时 S 点抓到后等 M 确认的时限
const CONFIRM_CAUGHT_MAX_DIST_M = 30;    // 待确认期间 GPS 距离超过它自动拒绝
const PUNISH_SHOCK_MS = 1000;         // 惩罚环节每次最长 1 秒
const PUNISH_MIN_INTERVAL_MS = 3000;  // 惩罚环节间隔至少 3 秒
const LOG_LIMIT = 20;
const ENTRY_REARM_EXTRA_M = 30;       // 重复提醒：回到 120+30 米外重新武装
const GPS_STALE_END_MS = 3 * 60 * 1000; // 任一方 GPS 持续失效超 3 分钟结束本局（无胜负）
const SHOCK_MIN_GAP_FLOOR_MS = 500;   // 电击最小断电间隔下限（参数可调但不低于它）
const LOCK_RETRY_MS = 1000;           // 锁命令未确认时重试间隔
const REMOTE_APPROX_DIST_STEP_M = 10; // 远程快照距离近似粒度（米）

const PHASE = {
  IDLE: 'idle',
  HIDING: 'hiding',
  HUNT: 'hunt',
  PUNISH: 'punish',
  GATHER: 'gather',
  ENDED: 'ended',
};

const DEVICE_SLOTS = [
  { id: 'toy', label: '跳蛋', capabilities: ['strength'], required: true },
  { id: 'shock', label: '电击设备', capabilities: ['shock'], required: false },
  { id: 'restraint', label: '自动锁', capabilities: ['lock'], required: false },
];

// 与 index.html 内联 manifest 的 params 完全一致（键 / 默认值 / 边界 / 类型）
const PARAMS = [
  // 常用（required: true，面板外露）
  { key: 'fenceRadiusM', type: 'number', default: 250, min: 100, max: 600, step: 10, label: '围栏半径', unit: '米', group: 'core', required: true },
  { key: 'hideMin', type: 'number', default: 3, min: 1, max: 10, step: 1, label: '躲藏期', unit: '分钟', group: 'core', required: true },
  { key: 'huntMin', type: 'number', default: 30, min: 10, max: 90, step: 1, label: '狩猎期', unit: '分钟', group: 'core', required: true },
  { key: 'shockEnabled', type: 'boolean', default: false, label: '开启电击', group: 'core', required: true },
  { key: 'shockVoltage', type: 'number', default: 15, min: 0, max: 36, step: 1, label: '电击强度', unit: 'V', group: 'core', required: true },
  { key: 'vibeMaxPct', type: 'number', default: 100, min: 10, max: 100, step: 5, label: '震动上限', unit: '%', group: 'core', required: true },
  { key: 'deviceReconnectHintSec', type: 'number', default: 10, min: 3, max: 120, step: 1, label: '设备断连提示阈值', unit: '秒', group: 'core', required: false },
  // 距离
  { key: 'silentDistM', type: 'number', default: 200, min: 80, max: 500, step: 10, label: '静默距离', unit: '米', group: 'distance', required: false },
  { key: 'continuousStartM', type: 'number', default: 120, min: 40, max: 500, step: 10, label: '持续震动起点', unit: '米', group: 'distance', required: false },
  { key: 'maxVibeDistM', type: 'number', default: 5, min: 0, max: 20, step: 1, label: '最强震动距离', unit: '米', group: 'distance', required: false },
  { key: 'veryNearDistM', type: 'number', default: 20, min: 5, max: 60, step: 5, label: '很近档距离', unit: '米', group: 'distance', required: false },
  { key: 'nearDistM', type: 'number', default: 60, min: 10, max: 120, step: 5, label: '近段距离', unit: '米', group: 'distance', required: false },
  // 震动
  { key: 'intervalMaxSec', type: 'number', default: 10, min: 2, max: 30, step: 0.5, label: '最长间隔', unit: '秒', group: 'vibe', required: false },
  { key: 'intervalMinSec', type: 'number', default: 1.5, min: 0.5, max: 5, step: 0.5, label: '最短间隔', unit: '秒', group: 'vibe', required: false },
  { key: 'baseVibePct', type: 'number', default: 30, min: 5, max: 80, step: 5, label: '间隔/起始强度', unit: '%', group: 'vibe', required: false },
  { key: 'strengthCurve', type: 'enum', default: 'linear', enum: ['linear', 'fast'], label: '强度曲线', group: 'vibe', required: false },
  // 电击
  { key: 'entryReminderEnabled', type: 'boolean', default: true, label: '进入提醒', group: 'shock', required: false },
  { key: 'entryReminderMs', type: 'number', default: 1000, min: 200, max: 2000, step: 100, label: '提醒时长', unit: 'ms', group: 'shock', required: false },
  { key: 'entryReminderRepeat', type: 'boolean', default: false, label: '重复提醒', group: 'shock', required: false },
  { key: 'farShockIntervalSec', type: 'number', default: 10, min: 3, max: 60, step: 1, label: '远段电击间隔', unit: '秒', group: 'shock', required: false },
  { key: 'nearShockIntervalSec', type: 'number', default: 5, min: 2, max: 30, step: 1, label: '近段电击间隔', unit: '秒', group: 'shock', required: false },
  { key: 'shockDurationMs', type: 'number', default: 500, min: 200, max: 2000, step: 100, label: '单次电击时长', unit: 'ms', group: 'shock', required: false },
  { key: 'shockMinGapMs', type: 'number', default: 800, min: 500, max: 3000, step: 100, label: '电击最小断电间隔', unit: 'ms', group: 'shock', required: false },
  { key: 'runGuard', type: 'boolean', default: true, label: '跑动保护（实验）', group: 'shock', required: false },
  // 扫描
  { key: 'scanDelaySec', type: 'number', default: 60, min: 15, max: 180, step: 5, label: '扫描延迟', unit: '秒', group: 'scan', required: false },
  { key: 'scanCooldownSec', type: 'number', default: 120, min: 30, max: 600, step: 10, label: '扫描冷却', unit: '秒', group: 'scan', required: false },
  { key: 'scanMaxCount', type: 'number', default: 8, min: 0, max: 30, step: 1, label: '扫描次数', unit: '次', group: 'scan', required: false },
  // 干扰
  { key: 'jamVibeSec', type: 'number', default: 15, min: 5, max: 60, step: 1, label: '震动干扰时长', unit: '秒', group: 'jam', required: false },
  { key: 'jamVibeCooldownSec', type: 'number', default: 45, min: 15, max: 300, step: 5, label: '震动干扰冷却', unit: '秒', group: 'jam', required: false },
  { key: 'jamShockCount', type: 'number', default: 3, min: 1, max: 10, step: 1, label: '电击干扰次数', unit: '次', group: 'jam', required: false },
  { key: 'jamShockWindowSec', type: 'number', default: 10, min: 5, max: 30, step: 1, label: '电击干扰窗口', unit: '秒', group: 'jam', required: false },
  { key: 'jamShockCooldownSec', type: 'number', default: 90, min: 30, max: 600, step: 10, label: '电击干扰冷却', unit: '秒', group: 'jam', required: false },
  // 围栏
  { key: 'fenceWarnDistM', type: 'number', default: 30, min: 0, max: 100, step: 5, label: '围栏预警距离', unit: '米', group: 'fence', required: false },
  { key: 'outOfBoundsGraceSec', type: 'number', default: 15, min: 0, max: 60, step: 1, label: '出界确认时长', unit: '秒', group: 'fence', required: false },
  { key: 'outOfBoundsLoseSec', type: 'number', default: 120, min: 30, max: 600, step: 10, label: '出界判负时长', unit: '秒', group: 'fence', required: false },
  { key: 'outOfBoundsShockIntervalSec', type: 'number', default: 5, min: 2, max: 30, step: 1, label: '出界电击间隔', unit: '秒', group: 'fence', required: false },
  { key: 'gpsAccuracyLimitM', type: 'number', default: 40, min: 10, max: 100, step: 5, label: '定位误差上限', unit: '米', group: 'fence', required: false },
  { key: 'gpsStaleSec', type: 'number', default: 10, min: 5, max: 60, step: 1, label: 'GPS 失效时长', unit: '秒', group: 'fence', required: false },
  // 暂停
  { key: 'pauseMaxCount', type: 'number', default: 2, min: 0, max: 5, step: 1, label: '暂停次数', unit: '次', group: 'pause', required: false },
  { key: 'pauseMaxSec', type: 'number', default: 180, min: 60, max: 600, step: 30, label: '每次暂停最长', unit: '秒', group: 'pause', required: false },
  // 惩罚
  { key: 'punishSec', type: 'number', default: 60, min: 0, max: 300, step: 10, label: '惩罚时长', unit: '秒', group: 'punish', required: false },
  { key: 'punishMaxShocks', type: 'number', default: 10, min: 0, max: 30, step: 1, label: '最多电击次数', unit: '次', group: 'punish', required: false },
  // 自动锁
  { key: 'useLock', type: 'boolean', default: true, label: '使用自动锁', group: 'lock', required: false },
  { key: 'unlockOnPause', type: 'boolean', default: false, label: '暂停时开锁', group: 'lock', required: false },
  // 集合
  { key: 'gatherMaxMin', type: 'number', default: 10, min: 0, max: 30, step: 1, label: '集合最长时长', unit: '分钟', group: 'gather', required: false },
  // 抓到
  { key: 'caughtNearSec', type: 'number', default: 3, min: 1, max: 10, step: 1, label: '抓到判定时长', unit: '秒', group: 'scan', required: false },
  { key: 'caughtCooldownSec', type: 'number', default: 10, min: 0, max: 60, step: 1, label: '抓到冷却', unit: '秒', group: 'scan', required: false },
];

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function toFinite(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function round1(value) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n * 10) / 10;
  return r === 0 ? 0 : r;
}

function round6(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n * 1e6) / 1e6;
  return r === 0 ? 0 : r;
}

// 两点球面距离（米）
function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = Math.PI / 180;
  const p1 = lat1 * toRad;
  const p2 = lat2 * toRad;
  const dp = (lat2 - lat1) * toRad;
  const dl = (lon2 - lon1) * toRad;
  const a = Math.sin(dp / 2) * Math.sin(dp / 2)
    + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

// 从点 1 指向点 2 的初始方位角（0=北，顺时针 0..360）
function bearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = Math.PI / 180;
  const p1 = lat1 * toRad;
  const p2 = lat2 * toRad;
  const dl = (lon2 - lon1) * toRad;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  const deg = (Math.atan2(y, x) * 180) / Math.PI;
  return (deg + 360) % 360;
}

function defaultParams() {
  const out = {};
  for (const spec of PARAMS) out[spec.key] = spec.default;
  return out;
}

function normalizeNumber(raw, spec) {
  const n = toFinite(raw);
  if (n == null) return null;
  // 只限制 min/max，不按步长取整
  return clamp(n, spec.min, spec.max);
}

const DEFAULT_PARAMS = defaultParams();

// 远程（S）快照用：距离近似到 10 米，避免泄露精确位置/距离。
function approxDistM(value) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.round(n / REMOTE_APPROX_DIST_STEP_M) * REMOTE_APPROX_DIST_STEP_M);
}

// 远程（S）日志：只保留安全字段，去掉坐标/距离/电压等明细。
function sanitizeRemoteLog(row) {
  if (!row || typeof row !== 'object') return null;
  const out = { level: row.level || 'info', atMs: row.atMs || 0 };
  const safeKeys = ['event', 'code', 'action', 'reason', 'phase', 'kind', 'by', 'winner', 'locked', 'who', 'seq', 'live'];
  for (const key of safeKeys) {
    if (row[key] !== undefined && row[key] !== null) out[key] = row[key];
  }
  let message = String(row.message || '');
  if (row.event === 'shock') message = '电击';
  else if (row.event === 'setting') message = '设置已更新';
  else if (row.event === 'params') message = '参数已更新';
  else if (row.event === 'lock') message = '自动锁状态更新';
  else if (row.event === 'caught-cancel' && row.reason === 'too-far') message = '距离过远，自动拒绝抓到';
  else message = message.replace(/\d+(?:\.\d+)?\s*V/g, '--V');
  out.message = message;
  return out;
}

class RadarHuntCore {
  constructor({ params, random } = {}) {
    this.random = typeof random === 'function' ? random : () => 0.5;
    this.cfg = defaultParams();
    // 开局参数不严格：单个非法值回落默认，越界钳制（契约：不崩）
    const initial = this._applyParams(params || {}, false);
    if (!initial.error) this.cfg = initial.values;
    this._effects = [];
    this._turnLogs = [];
    this._turnView = 'host';
    this._resetRuntime(0);
  }

  // ---- 生命周期 ----

  start(nowMs) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (this.rt.running) return this._fail('ALREADY_RUNNING', '游戏已在运行');
    this._resetRuntime(nowMs);
    const rt = this.rt;
    const cfg = this.cfg;
    rt.running = true;
    rt.paused = false;
    rt.ended = false;
    rt.startedAtMs = nowMs;
    rt.lastUpdateTs = nowMs;
    rt.phase = PHASE.HIDING;
    rt.hideEndsAtMs = nowMs + Math.max(1, cfg.hideMin) * 60000;
    rt.pendingLock = cfg.useLock !== false;
    rt.entryArmed = true;
    rt.lastSmoothAtMs = nowMs;
    // 开局安全基线：先把输出停住
    this._effects.push({ type: 'device.stop-strength', role: 'toy' });
    this._effects.push({ type: 'device.shock-stop', role: 'shock' });
    this._log('info', `雷达追猎启动（躲藏 ${cfg.hideMin} 分钟，狩猎 ${cfg.huntMin} 分钟，围栏 ${cfg.fenceRadiusM} 米）`, nowMs, {
      event: 'start',
      hideMin: cfg.hideMin,
      huntMin: cfg.huntMin,
      fenceRadiusM: cfg.fenceRadiusM,
      shockEnabled: !!cfg.shockEnabled,
      shockVoltage: clamp(cfg.shockVoltage, 0, MAX_VOLTAGE_HARD),
      vibeMaxPct: cfg.vibeMaxPct,
    });
    return this._ok(nowMs);
  }

  // 宿主级暂停（不计 M 的次数）
  pause(nowMs) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (!this.rt.running) return this._fail('NOT_RUNNING', '游戏未运行');
    if (this.rt.paused) return this._ok(nowMs);
    this._pauseInternal(nowMs, 'host');
    return this._ok(nowMs);
  }

  resume(nowMs) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (!this.rt.running) return this._fail('NOT_RUNNING', '游戏未运行');
    if (!this.rt.paused) return this._fail('NOT_PAUSED', '游戏未暂停');
    this._resumeInternal(nowMs, 'host');
    return this._ok(nowMs);
  }

  // 宿主级停止：立即结束本局、停所有输出、开锁、下发 stop-all
  stop(nowMs, reason = 'stop') {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    const rt = this.rt;
    this._effects.push({ type: 'device.stop-strength', role: 'toy' });
    this._effects.push({ type: 'device.shock-stop', role: 'shock' });
    this._sendLockCommand(true, nowMs, 'stop');
    this._effects.push({ type: 'device.stop-all' });
    rt.running = false;
    rt.paused = false;
    rt.pausedBy = '';
    rt.pausedUnlocked = false;
    rt.ended = true;
    rt.endedAtMs = nowMs;
    rt.endReason = reason || 'stop';
    rt.phase = PHASE.ENDED;
    rt.pendingLock = false;
    rt.locked = false;
    rt.lockNeedsRelock = false;
    rt.lockWarning = null;
    rt.vibActive = false;
    rt.vibStrength = 0;
    rt.vibStrengthFloat = 0;
    rt.vibPct = 0;
    rt.lastEmittedStrength = 0;
    rt.shockActive = false;
    rt.shockSource = '';
    rt.shockEndsAtMs = 0;
    rt.activeJam = '';
    rt.jamShockPending = [];
    rt.jamEndsAtMs = 0;
    rt.pulseActive = false;
    rt.pulseEndsAtMs = 0;
    rt.lastPulseStartMs = 0;
    rt.nextPulseAtMs = 0;
    rt.caughtArmedAtMs = 0;
    rt.caughtPendingAtMs = 0;
    rt.sharePositions = false;
    rt.gatherEndsAtMs = 0;
    rt.punishEndsAtMs = 0;
    rt.zone = null;
    // 隐私：结束清空位置记录
    rt.mPos = null;
    rt.sPos = null;
    rt.posBuf = { m: {}, s: {} };
    rt.posHistory = [];
    rt.distSamples = [];
    rt.smoothedDistM = null;
    rt.fenceCenter = null;
    rt.scanLast = null;
    rt.scanPing = null;
    rt.fencePing = null;
    rt.gpsStale = false;
    rt.gpsStaleWho = '';
    rt.gpsStaleSinceMs = 0;
    rt.gpsFreezeAtMs = 0;
    rt.gpsJustRecovered = false;
    rt.gpsStaleTimeout = false;
    this._log('info', `游戏结束（${rt.endReason}）`, nowMs, { event: 'stop', reason: rt.endReason });
    return this._ok(nowMs);
  }

  setParams(params, originArg) {
    this._beginTurn();
    const origin = this._resolveOriginArg(params, originArg);
    this._turnView = origin === 'remote' ? 'remote' : 'host';
    if (!isPlainObject(params)) return this._fail('INVALID_PARAMS', '参数必须是对象');
    const paramKeys = Object.keys(params).filter((key) => key !== '_origin' && key !== 'origin');
    if (origin !== 'host') {
      const anytime = paramKeys.filter((key) => ANYTIME_PARAMS.has(key));
      if (anytime.length > 0) {
        return this._fail('INVALID_PARAMS', `远程不能修改 M 随时可改的参数: ${anytime.join(', ')}`);
      }
    }
    if (this.rt.running) {
      // 游戏中只允许修改参数表标「M 随时」的四项
      const blocked = paramKeys.filter((key) => !ANYTIME_PARAMS.has(key));
      if (blocked.length > 0) {
        return this._fail('INVALID_PARAMS', `运行中只能修改 M 随时可改的参数，禁止修改: ${blocked.join(', ')}`);
      }
    }
    const clean = {};
    for (const key of paramKeys) clean[key] = params[key];
    const next = this._applyParams(clean, true);
    if (next.error) return this._fail('INVALID_PARAMS', next.error);
    const changes = {};
    for (const spec of PARAMS) {
      if (next.values[spec.key] !== this.cfg[spec.key]) {
        changes[spec.key] = { from: this.cfg[spec.key], to: next.values[spec.key] };
      }
    }
    Object.assign(this.cfg, next.values);
    const rt = this.rt;
    const atMs = rt.lastUpdateTs || 0;
    if (changes.vibeMaxPct) this._clampCurrentVibeToMax();
    if (changes.shockEnabled && this.cfg.shockEnabled === false) this._disableShockNow(atMs);
    if (changes.vibeMaxPct || changes.strengthCurve || changes.baseVibePct) rt.lastSmoothAtMs = 0;
    this._log('info', '参数已更新', atMs, { event: 'params', changes });
    return this._ok(atMs);
  }

  _resolveOriginArg(params, originArg) {
    let raw = null;
    if (typeof originArg === 'string') raw = originArg;
    else if (isPlainObject(originArg)) raw = originArg._origin != null ? originArg._origin : originArg.origin;
    if (raw == null && isPlainObject(params)) raw = params._origin;
    return raw === 'host' ? 'host' : 'remote';
  }

  // ---- 动作分发 ----

  action(name, payload, nowMs) {
    this._beginTurn();
    const data = isPlainObject(payload) ? payload : {};
    const origin = data._origin === 'host' ? 'host' : 'remote';
    this._turnView = origin === 'remote' ? 'remote' : 'host';
    if (!Number.isFinite(nowMs)) return this._reject('INVALID_TIME', 'nowMs 必须是有限数字', nowMs, name);
    if (!this.rt.running) return this._reject('NOT_RUNNING', '游戏未运行', nowMs, name);
    const who = typeof data.who === 'string' ? data.who.trim().toLowerCase() : '';
    if (name === 'pos') {
      if (who !== 'm' && who !== 's') return this._reject('INVALID_WHO', 'pos 需要 who=m 或 s', nowMs, name);
      if ((origin === 'host' && who !== 'm') || (origin === 'remote' && who !== 's')) {
        return this._reject('INVALID_WHO', 'pos 来源与 who 不一致', nowMs, name);
      }
      return this._handlePos(who, data, nowMs);
    }
    if (name === 'gathered') {
      if (who !== 'm' && who !== 's') return this._reject('INVALID_WHO', 'gathered 需要 who=m 或 s', nowMs, name);
      return this._handleGathered(nowMs);
    }
    if (S_ONLY_ACTIONS.has(name)) {
      if (origin !== 'remote') return this._reject('INVALID_ORIGIN', '该操作仅控制端可执行', nowMs, name);
      if (this.rt.paused) return this._reject('PAUSED', '游戏已暂停', nowMs, name);
      if (name === 'scan') return this._handleScan(nowMs);
      if (name === 'jam-vibe') return this._handleJamVibe(nowMs);
      if (name === 'jam-shock') return this._handleJamShock(nowMs);
      if (name === 'caught') return this._handleCaught(nowMs);
      if (name === 'punish-shock') return this._handlePunishShock(nowMs);
    }
    if (M_ONLY_ACTIONS.has(name)) {
      if (origin !== 'host') return this._reject('INVALID_ORIGIN', '该操作仅执行端可执行', nowMs, name);
      if (name === 'set-shock-enabled') return this._handleSetShockEnabled(data, nowMs);
      if (name === 'set-shock-level') return this._handleSetShockLevel(data, nowMs);
      if (name === 'set-vibe-max') return this._handleSetVibeMax(data, nowMs);
      if (name === 'set-run-guard') return this._handleSetRunGuard(data, nowMs);
      if (name === 'request-pause') return this._handleRequestPause(nowMs);
      if (name === 'request-resume') return this._handleRequestResume(nowMs);
      if (name === 'confirm-caught') return this._handleConfirmCaught(data, nowMs);
      if (name === 'lock') return this._handleLock(nowMs);
      if (name === 'stop') return this._handleMStop(nowMs);
    }
    return this._reject('UNKNOWN_ACTION', '未知操作', nowMs, name);
  }

  // 宿主每 80ms 调一次；设备事件到达时也会即时触发一次
  step({ nowMs, events } = {}) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    const rows = Array.isArray(events) ? events : [];
    const hasEvents = rows.some((event) => !!event && typeof event === 'object');
    if (!this.rt.running) {
      if (hasEvents) this._log('debug', '游戏未运行，忽略设备事件', nowMs);
      return this._ok(nowMs);
    }
    if (hasEvents) this._applyEvents(nowMs, rows);
    const rt = this.rt;
    rt.lastUpdateTs = nowMs;
    if (rt.phase === PHASE.ENDED) return this._ok(nowMs);
    if (rt.pendingLock && !rt.paused) this._doPendingLock(nowMs);
    if (!rt.paused) {
      this._advance(nowMs);
    } else if (rt.pauseStartedAtMs && nowMs - rt.pauseStartedAtMs >= Math.max(1, this.cfg.pauseMaxSec) * 1000) {
      // 每次暂停最长 pauseMaxSec，到点自动恢复
      this._resumeInternal(nowMs, 'pause-timeout');
    }
    if (rt.running) {
      this._resyncReconnectedDevices(nowMs);
      this._retryUnconfirmedLocks(nowMs);
    }
    return this._ok(nowMs);
  }

  // ---- 快照（按视图裁剪：默认 host=M 完整；'remote'/'s' 给 S 脱敏版） ----

  snapshot(role) {
    const full = this._buildHostSnapshot();
    if (role === 'remote' || role === 's' || role === 'viewer') return this._remoteSnapshot(full);
    return full;
  }

  remoteSnapshot() {
    return this.snapshot('remote');
  }

  _remoteSnapshot(full) {
    const scanLast = full.scan.last ? { ...full.scan.last, distM: approxDistM(full.scan.last.distM) } : null;
    const live = full.live ? {
      distM: approxDistM(full.live.distM),
      bearingDeg: full.live.bearingDeg,
      accuracyM: full.live.accuracyM,
    } : null;
    return {
      version: full.version,
      gameId: full.gameId,
      title: full.title,
      running: full.running,
      paused: full.paused,
      ended: full.ended,
      phase: full.phase,
      endReason: full.endReason,
      winner: full.winner,
      stopByM: full.stopByM,
      startedAtMs: full.startedAtMs,
      elapsedMs: full.elapsedMs,
      hideRemainingMs: full.hideRemainingMs,
      huntRemainingMs: full.huntRemainingMs,
      phaseRemainingMs: full.phaseRemainingMs,
      pauseCount: full.pauseCount,
      pauseMaxCount: full.pauseMaxCount,
      pauseRemainingMs: full.pauseRemainingMs,
      pausedBy: full.pausedBy,
      zone: full.zone,
      gpsStale: full.gpsStale,
      gpsStaleWho: full.gpsStaleWho,
      gpsStaleTimeout: full.gpsStaleTimeout,
      gpsStaleRemainingMs: full.gpsStaleRemainingMs,
      devices: full.devices ? Object.fromEntries(Object.entries(full.devices).map(([id, v]) => [id, { ...v }])) : {},
      anyDeviceOffline: !!full.anyDeviceOffline,
      deviceReconnectHint: !!full.deviceReconnectHint,
      shockEnabled: full.shockEnabled,
      useLock: full.useLock,
      locked: full.locked,
      lockWarning: full.lockWarning,
      lockNeedsRelock: full.lockNeedsRelock,
      lockUnconfirmed: full.lockUnconfirmed,
      shockActive: full.shockActive,
      fence: { ...full.fence },
      scan: { ...full.scan, last: scanLast },
      jamVibe: { ...full.jamVibe },
      jamShock: { ...full.jamShock },
      caught: { ...full.caught },
      punish: { ...full.punish },
      gather: { ...full.gather },
      distM: approxDistM(full.distM),
      hasMPos: !!full.hasMPos,
      mPos: null,
      sPos: null,
      live,
      lastError: full.lastError ? { ...full.lastError } : null,
      logs: (full.logs || []).map(sanitizeRemoteLog).filter(Boolean),
    };
  }

  _devicesSnapshot(nowMs) {
    const rt = this.rt;
    const out = {};
    let anyOffline = false;
    let hint = false;
    const hintMs = Math.max(1, Number(this.cfg.deviceReconnectHintSec) || 10) * 1000;
    for (const slot of DEVICE_SLOTS) {
      const id = slot.id;
      const online = rt.deviceOnline[id] !== false;
      const since = rt.deviceOfflineSinceMs[id] || 0;
      const offlineMs = online || !since ? 0 : Math.max(0, nowMs - since);
      out[id] = { online, offlineSec: Math.floor(offlineMs / 1000) };
      if (!online) {
        anyOffline = true;
        if (offlineMs >= hintMs) hint = true;
      }
    }
    return { devices: out, anyDeviceOffline: anyOffline, deviceReconnectHint: hint };
  }

  _buildHostSnapshot() {
    const rt = this.rt;
    const cfg = this.cfg;
    const nowMs = rt.lastUpdateTs || 0;
    const dev = this._devicesSnapshot(nowMs);
    const phase = rt.phase;
    const paused = !!rt.paused;
    const hunt = phase === PHASE.HUNT;
    const gather = phase === PHASE.GATHER;
    const sharePos = gather && !paused;
    const hideRemainingMs = phase === PHASE.HIDING && !paused ? Math.max(0, rt.hideEndsAtMs - nowMs) : null;
    const huntRemainingMs = hunt && !paused && rt.huntEndsAtMs > 0 ? Math.max(0, rt.huntEndsAtMs - nowMs) : null;
    let phaseRemainingMs = null;
    if (phase === PHASE.HIDING) phaseRemainingMs = hideRemainingMs;
    else if (hunt) phaseRemainingMs = huntRemainingMs;
    else if (phase === PHASE.PUNISH) phaseRemainingMs = Math.max(0, rt.punishEndsAtMs - nowMs);
    else if (gather) phaseRemainingMs = rt.gatherEndsAtMs > 0 ? Math.max(0, rt.gatherEndsAtMs - nowMs) : null;
    const lastFive = hunt && rt.huntEndsAtMs > 0 && (rt.huntEndsAtMs - nowMs) <= ENDGAME_WINDOW_MS;
    const effScanDelayMs = Math.round((lastFive ? cfg.scanDelaySec / 2 : cfg.scanDelaySec) * 1000);
    const effScanCooldownMs = Math.round((lastFive ? cfg.scanCooldownSec / 2 : cfg.scanCooldownSec) * 1000);
    const outOfBounds = hunt && !paused && !!rt.outOfBounds;
    const showMPos = sharePos || (outOfBounds && !!rt.mPos);
    let live = null;
    if (!paused && rt.mPos && rt.sPos && (gather || outOfBounds)) {
      live = {
        distM: round1(haversineMeters(rt.sPos.lat, rt.sPos.lon, rt.mPos.lat, rt.mPos.lon)),
        bearingDeg: Math.round(bearingDeg(rt.sPos.lat, rt.sPos.lon, rt.mPos.lat, rt.mPos.lon)),
        accuracyM: round1(rt.mPos.acc),
      };
    }
    const zone = hunt && !paused ? (rt.zone || null) : null;
    const scanLast = paused || !rt.scanLast ? null : {
      ...rt.scanLast,
      scannedAgoMs: Math.max(0, nowMs - (rt.scanLast.atMs || 0)),
    };
    return {
      version: VERSION,
      gameId: GAME_ID,
      title: TITLE,
      running: !!rt.running,
      paused,
      ended: !!rt.ended,
      phase,
      endReason: rt.endReason || '',
      winner: rt.winner || null,
      stopByM: !!rt.stopByM,
      startedAtMs: rt.startedAtMs || 0,
      elapsedMs: rt.running || rt.ended ? Math.max(0, nowMs - (rt.startedAtMs || 0)) : 0,
      hideRemainingMs,
      huntRemainingMs,
      phaseRemainingMs,
      pauseCount: rt.pauseCount,
      pauseMaxCount: cfg.pauseMaxCount,
      pauseRemainingMs: paused && rt.pauseStartedAtMs
        ? Math.max(0, Math.max(1, cfg.pauseMaxSec) * 1000 - (nowMs - rt.pauseStartedAtMs))
        : null,
      pausedBy: rt.pausedBy || '',
      zone,
      gpsStale: !!rt.gpsStale,
      gpsStaleWho: rt.gpsStaleWho || '',
      gpsStaleTimeout: !!rt.gpsStaleTimeout,
      gpsStaleRemainingMs: rt.running && rt.gpsStale && rt.gpsStaleSinceMs > 0
        ? Math.max(0, GPS_STALE_END_MS - (nowMs - rt.gpsStaleSinceMs))
        : 0,
      devices: dev.devices,
      anyDeviceOffline: dev.anyDeviceOffline,
      deviceReconnectHint: dev.deviceReconnectHint,
      shockEnabled: !!cfg.shockEnabled,
      shockVoltage: clamp(Math.round(Number(cfg.shockVoltage) || 0), 0, MAX_VOLTAGE_HARD),
      vibeMaxPct: cfg.vibeMaxPct,
      runGuard: !!cfg.runGuard,
      useLock: cfg.useLock !== false,
      locked: !!rt.locked,
      lockWarning: (() => { const info = this._lockUnconfirmedInfo(); return rt.lockWarning || info.warning || null; })(),
      lockNeedsRelock: !!rt.lockNeedsRelock,
      lockUnconfirmed: this._lockUnconfirmedInfo().unconfirmed,
      lockBattery: rt.lockBattery == null ? null : rt.lockBattery,
      locks: this._lockEntries().map((e) => ({
        id: e.id,
        battery: e.battery == null ? null : e.battery,
        reportedOpen: e.reportedOpen == null ? null : !!e.reportedOpen,
        desiredOpen: e.desiredOpen == null ? null : !!e.desiredOpen,
        unconfirmed: !!e.unconfirmed,
      })),
      vibActive: !!rt.vibActive,
      vibStrength: rt.vibStrength || 0,
      vibPct: Math.round(((rt.vibStrength || 0) / 255) * 100),
      shockActive: !!rt.shockActive,
      fence: {
        status: paused ? 'hidden' : (hunt ? rt.fenceStatus : 'unknown'),
        warn: hunt && !paused ? !!rt.fenceWarn : false,
        outOfBounds,
        loseRemainingMs: outOfBounds && rt.outLoseAtMs > 0 ? Math.max(0, rt.outLoseAtMs - nowMs) : null,
      },
      scan: {
        used: rt.scansUsed,
        maxCount: cfg.scanMaxCount,
        cooldownRemainingMs: Math.max(0, rt.scanCooldownUntilMs - nowMs),
        delaySec: Math.round(effScanDelayMs / 1000),
        cooldownSec: Math.round(effScanCooldownMs / 1000),
        lastFive: !!lastFive,
        last: scanLast,
      },
      jamVibe: {
        active: rt.activeJam === 'vibe',
        remainingMs: rt.activeJam === 'vibe' ? Math.max(0, rt.jamEndsAtMs - nowMs) : 0,
        cooldownRemainingMs: Math.max(0, rt.jamVibeCooldownUntilMs - nowMs),
      },
      jamShock: {
        active: rt.activeJam === 'shock',
        remainingMs: rt.activeJam === 'shock' ? Math.max(0, rt.jamEndsAtMs - nowMs) : 0,
        cooldownRemainingMs: Math.max(0, rt.jamShockCooldownUntilMs - nowMs),
        remainingShocks: rt.activeJam === 'shock' ? rt.jamShockPending.length : 0,
      },
      caught: {
        armed: !paused && rt.caughtArmedAtMs > 0,
        pendingConfirm: !paused && rt.caughtPendingAtMs > 0,
        pendingRemainingMs: !paused && rt.caughtPendingAtMs > 0
          ? Math.max(0, CONFIRM_CAUGHT_TIMEOUT_MS - (nowMs - rt.caughtPendingAtMs))
          : 0,
        cooldownRemainingMs: Math.max(0, rt.caughtCooldownUntilMs - nowMs),
        near: !!rt.nearActive,
        bluetooth: !!rt.proximitySeen,
      },
      punish: {
        remainingMs: phase === PHASE.PUNISH ? Math.max(0, rt.punishEndsAtMs - nowMs) : 0,
        count: rt.punishCount,
        maxShocks: cfg.punishMaxShocks,
        cooldownRemainingMs: rt.lastPunishShockAtMs > 0
          ? Math.max(0, PUNISH_MIN_INTERVAL_MS - (nowMs - rt.lastPunishShockAtMs))
          : 0,
      },
      gather: {
        remainingMs: gather && rt.gatherEndsAtMs > 0 ? Math.max(0, rt.gatherEndsAtMs - nowMs) : null,
        sharing: !!rt.sharePositions && !paused,
      },
      distM: sharePos && rt.smoothedDistM != null ? round1(rt.smoothedDistM) : null,
      hasMPos: !!rt.mPos,
      mPos: showMPos && rt.mPos ? { lat: round6(rt.mPos.lat), lon: round6(rt.mPos.lon), acc: round1(rt.mPos.acc) } : null,
      sPos: sharePos && rt.sPos ? { lat: round6(rt.sPos.lat), lon: round6(rt.sPos.lon), acc: round1(rt.sPos.acc) } : null,
      live,
      scanPing: rt.scanPing ? { ...rt.scanPing } : null,
      fencePing: rt.fencePing ? { ...rt.fencePing } : null,
      lastError: rt.lastError ? { ...rt.lastError } : null,
      stats: {
        shocks: rt.stats.shocks,
        scans: rt.stats.scans,
        jamVibe: rt.stats.jamVibe,
        jamShock: rt.stats.jamShock,
        pauses: rt.stats.pauses,
      },
      logs: rt.logs.map((row) => ({ ...row })),
    };
  }

  // ---- 回合框架 ----

  _beginTurn() {
    this._effects = [];
    this._turnLogs = [];
    this._turnView = 'host';
  }

  _ok(nowMs) {
    if (Number.isFinite(nowMs)) this.rt.lastUpdateTs = nowMs;
    return {
      ok: true,
      snapshot: this.snapshot(this._turnView),
      effects: this._effects.slice(),
      logs: this._turnLogs.slice(),
      nextWakeAtMs: this._nextWake(nowMs),
    };
  }

  _fail(code, message) {
    return {
      ok: false,
      code,
      message,
      snapshot: this.snapshot(this._turnView),
      effects: [],
      logs: this._turnLogs.slice(),
      nextWakeAtMs: null,
    };
  }

  _reject(code, message, nowMs, actionName) {
    const rt = this.rt;
    rt.errorSeq += 1;
    rt.lastError = {
      seq: rt.errorSeq,
      action: actionName || '',
      code,
      message,
      atMs: Number.isFinite(nowMs) ? nowMs : (rt.lastUpdateTs || 0),
    };
    this._log('warn', `拒绝操作 ${actionName || ''}：${message}`, rt.lastUpdateTs, { event: 'reject', code, action: actionName || '' });
    if (Number.isFinite(nowMs)) rt.lastUpdateTs = nowMs;
    return {
      ok: false,
      code,
      message,
      snapshot: this.snapshot(this._turnView),
      effects: [],
      logs: this._turnLogs.slice(),
      nextWakeAtMs: null,
    };
  }

  _log(level, message, atMs, detail) {
    const rt = this.rt;
    const entry = { level, message, atMs: Number.isFinite(atMs) ? atMs : (rt.lastUpdateTs || 0) };
    if (detail && typeof detail === 'object') {
      for (const key of Object.keys(detail)) {
        if (entry[key] === undefined) entry[key] = detail[key];
      }
    }
    this._turnLogs.push(entry);
    if (this._turnLogs.length > LOG_LIMIT) this._turnLogs.splice(0, this._turnLogs.length - LOG_LIMIT);
    rt.logs.push(entry);
    if (rt.logs.length > LOG_LIMIT) rt.logs.splice(0, rt.logs.length - LOG_LIMIT);
  }

  // ---- 内部：配置与状态 ----

  _applyParams(input, strict) {
    const values = strict ? {} : defaultParams();
    if (!input) return { values };
    for (const spec of PARAMS) {
      if (!Object.prototype.hasOwnProperty.call(input, spec.key)) continue;
      const raw = input[spec.key];
      if (spec.type === 'boolean') {
        if (typeof raw !== 'boolean') {
          if (!strict) continue;
          return { error: `${spec.key} 必须是布尔值` };
        }
        values[spec.key] = raw;
        continue;
      }
      if (spec.type === 'enum') {
        if (!Array.isArray(spec.enum) || !spec.enum.includes(raw)) {
          if (!strict) continue;
          return { error: `${spec.key} 取值非法` };
        }
        values[spec.key] = raw;
        continue;
      }
      const normalized = normalizeNumber(raw, spec);
      if (normalized == null) {
        if (!strict) continue;
        return { error: `${spec.key} 不是合法数字` };
      }
      values[spec.key] = normalized;
    }
    if (strict) {
      const merged = { ...this.cfg, ...values };
      merged.shockVoltage = clamp(merged.shockVoltage, 0, MAX_VOLTAGE_HARD);
      return { values: merged };
    }
    values.shockVoltage = clamp(values.shockVoltage, 0, MAX_VOLTAGE_HARD);
    return { values };
  }

  _limits() {
    const cfg = this.cfg;
    const silent = cfg.silentDistM;
    const continuous = clamp(cfg.continuousStartM, 1, silent);
    const near = clamp(cfg.nearDistM, 1, continuous);
    const veryNear = clamp(cfg.veryNearDistM, 0, near);
    const maxVibe = clamp(cfg.maxVibeDistM, 0, continuous);
    return { silent, continuous, near, veryNear, maxVibe };
  }

  _toStrength(pct) {
    const p = clamp(Number(pct) || 0, 0, 100);
    const maxPct = clamp(Number(this.cfg.vibeMaxPct) || 100, 10, 100);
    return clamp(Math.round((p / 100) * (maxPct / 100) * 255), 0, 255);
  }

  _emitStrength(value, force = false) {
    const rt = this.rt;
    if (rt.gpsStale) return;
    const v = clamp(Math.round(Number(value) || 0), 0, 255);
    if (!force && v === rt.lastEmittedStrength) return;
    rt.lastEmittedStrength = v;
    rt.vibStrength = v;
    rt.vibActive = v > 0;
    rt.vibPct = Math.round((v / 255) * 100);
    this._effects.push({ type: 'device.set-strength', role: 'toy', value: v });
  }

  _stopStrengthNow() {
    const rt = this.rt;
    if (rt.vibActive || rt.vibStrength !== 0 || rt.vibStrengthFloat !== 0 || rt.lastEmittedStrength !== 0) {
      this._effects.push({ type: 'device.stop-strength', role: 'toy' });
      rt.vibActive = false;
      rt.vibStrength = 0;
      rt.vibStrengthFloat = 0;
      rt.vibPct = 0;
      rt.lastEmittedStrength = 0;
    }
  }

  _clampCurrentVibeToMax() {
    const rt = this.rt;
    const maxVal = this._toStrength(100);
    const curFloat = Number.isFinite(rt.vibStrengthFloat) ? rt.vibStrengthFloat : 0;
    if (rt.vibStrength > maxVal || curFloat > maxVal) {
      rt.vibStrengthFloat = maxVal;
      rt.vibStrength = maxVal;
      rt.vibActive = maxVal > 0;
      rt.vibPct = Math.round((maxVal / 255) * 100);
      this._emitStrength(maxVal, true);
    }
  }

  _shockMinGapMs() {
    const raw = Number(this.cfg.shockMinGapMs);
    const gap = Number.isFinite(raw) ? Math.round(raw) : 800;
    return Math.max(SHOCK_MIN_GAP_FLOOR_MS, gap);
  }

  _shockGapRemainingMs(nowMs) {
    const rt = this.rt;
    if (!(rt.shockOffSinceMs > 0)) return 0;
    return Math.max(0, this._shockMinGapMs() - (nowMs - rt.shockOffSinceMs));
  }

  _canStartShock(nowMs) {
    const rt = this.rt;
    if (rt.gpsStale) return false;
    if (rt.shockActive) return false;
    return this._shockGapRemainingMs(nowMs) <= 0;
  }

  _stopShockNow(nowMs) {
    const rt = this.rt;
    if (!rt.shockActive) return;
    this._effects.push({ type: 'device.shock-stop', role: 'shock' });
    rt.shockActive = false;
    rt.shockSource = '';
    rt.shockEndsAtMs = 0;
    rt.shockOffSinceMs = Number.isFinite(nowMs) ? nowMs : (rt.lastUpdateTs || 0);
  }

  _disableShockNow(nowMs) {
    const rt = this.rt;
    this._stopShockNow(nowMs);
    if (rt.activeJam === 'shock') {
      rt.activeJam = '';
      rt.jamShockPending = [];
      rt.jamEndsAtMs = 0;
    }
    rt.shockRangeActive = false;
    rt.lastDistanceShockAtMs = 0;
    rt.lastOutShockAtMs = 0;
  }

  _lockEntries() {
    return Object.values(this.rt.locks || {});
  }

  _ensureLockEntry(id) {
    const rt = this.rt;
    const key = id || 'restraint';
    if (!rt.locks[key]) {
      rt.locks[key] = { id: key, battery: null, reportedOpen: null, desiredOpen: null, lastCommandAtMs: 0, unconfirmed: false };
    }
    return rt.locks[key];
  }

  _refreshLockBattery() {
    const rt = this.rt;
    const known = this._lockEntries().filter((e) => e.battery != null).map((e) => e.battery);
    rt.lockBattery = known.length ? Math.min(...known) : null;
  }

  _anyLockLowBattery() {
    return this._lockEntries().some((e) => e.battery != null && e.battery < LOCK_MIN_BATTERY);
  }

  _sendLockCommand(open, nowMs, reason) {
    const rt = this.rt;
    this._effects.push({ type: 'device.lock', role: 'restraint', open: !!open });
    for (const entry of this._lockEntries()) {
      entry.desiredOpen = !!open;
      entry.lastCommandAtMs = nowMs;
      entry.unconfirmed = entry.reportedOpen !== !!open;
    }
    void reason;
  }

  _lockUnconfirmedInfo() {
    const entries = this._lockEntries().filter((e) => e.unconfirmed && e.desiredOpen === true);
    if (!entries.length) return { unconfirmed: false, warning: null };
    return { unconfirmed: true, warning: 'unlock-unconfirmed' };
  }

  _retryUnconfirmedLocks(nowMs) {
    if (!this.rt.deviceOnline.restraint) return;
    const entries = this._lockEntries().filter((e) => e.unconfirmed && e.desiredOpen === true && e.lastCommandAtMs > 0);
    if (!entries.length) return;
    const due = entries.filter((e) => nowMs - e.lastCommandAtMs >= LOCK_RETRY_MS);
    if (!due.length) return;
    this._effects.push({ type: 'device.lock', role: 'restraint', open: true });
    for (const entry of entries) entry.lastCommandAtMs = nowMs;
  }

  _hasTurnEffect(type, role, open) {
    return this._effects.some((e) => e && e.type === type
      && (role == null || e.role === role)
      && (open === undefined || e.open === open));
  }

  _resyncReconnectedDevices(nowMs) {
    const rt = this.rt;
    const slots = Object.keys(rt.reconnectedSlots || {});
    if (!slots.length) return;
    rt.reconnectedSlots = {};
    for (const slot of slots) {
      if (!rt.deviceOnline[slot]) continue;
      if (slot === 'toy') this._resyncToy();
      else if (slot === 'shock') this._resyncShock(nowMs);
      else if (slot === 'restraint') this._resyncRestraint(nowMs);
    }
  }

  _resyncToy() {
    const rt = this.rt;
    if (this._hasTurnEffect('device.set-strength', 'toy') || this._hasTurnEffect('device.stop-strength', 'toy')) return;
    if (!rt.gpsStale && rt.vibStrength > 0) {
      this._effects.push({ type: 'device.set-strength', role: 'toy', value: rt.vibStrength });
      rt.lastEmittedStrength = rt.vibStrength;
    } else {
      this._effects.push({ type: 'device.stop-strength', role: 'toy' });
      rt.lastEmittedStrength = 0;
    }
  }

  _resyncShock(nowMs) {
    const rt = this.rt;
    if (this._hasTurnEffect('device.shock', 'shock') || this._hasTurnEffect('device.shock-stop', 'shock')) return;
    if (!rt.gpsStale && rt.shockActive && nowMs < rt.shockEndsAtMs) {
      const voltage = clamp(Math.round(Number(this.cfg.shockVoltage) || 0), 0, MAX_VOLTAGE_HARD);
      const durationMs = Math.max(1, Math.round(rt.shockEndsAtMs - nowMs));
      this._effects.push({ type: 'device.shock', role: 'shock', voltage, durationMs });
    } else {
      this._effects.push({ type: 'device.shock-stop', role: 'shock' });
    }
  }

  _resyncRestraint(nowMs) {
    const rt = this.rt;
    if (this.cfg.useLock === false) return;
    if (this._hasTurnEffect('device.lock', 'restraint')) return;
    this._sendLockCommand(!rt.locked, nowMs, 'reconnect');
  }

  _rand() {
    let v;
    try {
      v = this.random();
    } catch (_) {
      v = 0.5;
    }
    const n = Number(v);
    if (!Number.isFinite(n)) return 0.5;
    if (n <= 0) return 0;
    if (n >= 1) return 0.999999;
    return n;
  }

  _resetRuntime(nowMs) {
    this.rt = {
      running: false,
      paused: false,
      ended: false,
      phase: PHASE.IDLE,
      endReason: '',
      winner: null,
      stopByM: false,
      startedAtMs: 0,
      endedAtMs: 0,
      lastUpdateTs: nowMs || 0,
      hideEndsAtMs: 0,
      huntEndsAtMs: 0,
      huntEndReason: '',
      pauseStartedAtMs: 0,
      pauseCount: 0,
      pausedBy: '',
      pausedUnlocked: false,
      pendingLock: false,
      locked: false,
      lockBattery: null,
      lockWarning: null,
      lockNeedsRelock: false,
      lockUnknownLogged: false,
      locks: {},
      deviceOnline: { toy: true, shock: true, restraint: true },
      deviceOfflineSinceMs: { toy: 0, shock: 0, restraint: 0 },
      deviceIds: {},
      reconnectedSlots: {},
      mPos: null,
      sPos: null,
      posBuf: { m: {}, s: {} },
      posHistory: [],
      distSamples: [],
      smoothedDistM: null,
      fenceCenter: null,
      outSinceMs: 0,
      outOfBounds: false,
      outLoseAtMs: 0,
      lastOutShockAtMs: 0,
      fenceFreezeAtMs: 0,
      fenceWarn: false,
      fenceStatus: 'unknown',
      zone: null,
      pulseActive: false,
      pulseEndsAtMs: 0,
      lastPulseStartMs: 0,
      nextPulseAtMs: 0,
      vibStrength: 0,
      vibStrengthFloat: 0,
      vibPct: 0,
      vibActive: false,
      lastEmittedStrength: 0,
      lastSmoothAtMs: 0,
      shockActive: false,
      shockEndsAtMs: 0,
      shockSource: '',
      shockOffSinceMs: 0,
      shockRangeActive: false,
      lastDistanceShockAtMs: 0,
      entryArmed: true,
      mRunning: false,
      activeJam: '',
      jamEndsAtMs: 0,
      jamVibeNextChangeAtMs: 0,
      jamVibeCooldownUntilMs: 0,
      jamShockCooldownUntilMs: 0,
      jamShockPending: [],
      scanCooldownUntilMs: 0,
      scansUsed: 0,
      scanSeq: 0,
      scanLast: null,
      scanPing: null,
      proximitySeen: false,
      nearActive: false,
      nearSinceMs: 0,
      caughtCooldownUntilMs: 0,
      caughtArmedAtMs: 0,
      caughtPendingAtMs: 0,
      punishEndsAtMs: 0,
      punishCount: 0,
      lastPunishShockAtMs: 0,
      gatherEndsAtMs: 0,
      gatherReason: '',
      sharePositions: false,
      lastError: null,
      errorSeq: 0,
      fencePing: null,
      pingSeq: 0,
      gpsStale: false,
      gpsStaleWho: '',
      gpsStaleSinceMs: 0,
      gpsFreezeAtMs: 0,
      gpsJustRecovered: false,
      gpsStaleTimeout: false,
      stats: { shocks: 0, scans: 0, jamVibe: 0, jamShock: 0, pauses: 0 },
      logs: [],
    };
  }

  // ---- 设备事件 ----

  _slotForRole(role) {
    if (role === 'toy') return 'toy';
    if (role === 'shock') return 'shock';
    if (role === 'restraint' || role === 'lock') return 'restraint';
    return '';
  }

  _resolveDeviceSlot(ev) {
    const byRole = this._slotForRole(typeof ev.role === 'string' ? ev.role : '');
    if (byRole) return byRole;
    const id = typeof ev.deviceId === 'string' ? ev.deviceId : '';
    if (id) {
      for (const slot of Object.keys(this.rt.deviceIds || {})) {
        if (this.rt.deviceIds[slot] === id) return slot;
      }
    }
    return '';
  }

  _markDeviceOffline(slot, nowMs, ev) {
    const rt = this.rt;
    if (!rt.deviceOnline[slot]) return;
    rt.deviceOnline[slot] = false;
    rt.deviceOfflineSinceMs[slot] = Number.isFinite(nowMs) ? nowMs : (rt.lastUpdateTs || 0);
    const deviceId = ev && typeof ev.deviceId === 'string' ? ev.deviceId : '';
    this._log('warn', `设备断连：${slot}（游戏继续，等待重连）`, nowMs, {
      event: 'device-offline', role: slot, ...(deviceId ? { deviceId } : {}),
    });
  }

  _markDeviceOnline(slot, nowMs, ev, reason) {
    const rt = this.rt;
    if (rt.deviceOnline[slot]) return false;
    rt.deviceOnline[slot] = true;
    rt.deviceOfflineSinceMs[slot] = 0;
    rt.reconnectedSlots[slot] = true;
    const deviceId = ev && typeof ev.deviceId === 'string' ? ev.deviceId : '';
    this._log('info', `设备重连：${slot}，将重新同步输出`, nowMs, {
      event: 'device-online', role: slot, reason: reason || 'seed', ...(deviceId ? { deviceId } : {}),
    });
    return true;
  }

  _applyEvents(nowMs, rows) {
    for (const ev of rows) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.type === 'device-property') {
        this._applyPropertyEvent(ev, nowMs);
      } else if (ev.type === 'device-event') {
        const slot = this._resolveDeviceSlot(ev);
        if (!slot) continue;
        const name = typeof ev.name === 'string' ? ev.name : '';
        if (['disconnected', 'disconnect', 'offline'].includes(name)) this._markDeviceOffline(slot, nowMs, ev);
        else if (['connected', 'connect', 'reconnected', 'reconnect', 'online'].includes(name)) {
          this._markDeviceOnline(slot, nowMs, ev, name);
        }
      }
    }
  }

  _applyPropertyEvent(ev, nowMs) {
    const rt = this.rt;
    const role = typeof ev.role === 'string' ? ev.role : '';
    const name = typeof ev.name === 'string' ? ev.name : '';
    const value = ev.value;
    const seed = ev.seed === true;
    const slot = this._slotForRole(role);
    if (slot && typeof ev.deviceId === 'string' && ev.deviceId.trim()) {
      rt.deviceIds[slot] = ev.deviceId.trim();
    }
    if (slot && seed && !rt.deviceOnline[slot]) {
      this._markDeviceOnline(slot, nowMs, ev, 'seed');
    }
    if (name === 'latitude' || name === 'longitude' || name === 'accuracy') {
      if (role !== 'selfM' && role !== 'selfS') return;
      const side = role === 'selfM' ? 'm' : 's';
      const val = toFinite(value);
      if (val == null) return;
      const buf = rt.posBuf[side] || (rt.posBuf[side] = {});
      if (name === 'latitude') buf.lat = val;
      else if (name === 'longitude') buf.lon = val;
      else buf.acc = Math.max(0, val);
      if (buf.lat != null && buf.lon != null && buf.lat >= -90 && buf.lat <= 90 && buf.lon >= -180 && buf.lon <= 180) {
        if (!rt.paused) {
          this._updatePosition(side, buf.lat, buf.lon, buf.acc == null ? 0 : buf.acc, nowMs, seed);
        }
      }
      return;
    }
    if (role === 'restraint' || role === 'lock') {
      const devId = typeof ev.deviceId === 'string' && ev.deviceId.trim() ? ev.deviceId.trim() : 'restraint';
      if (name === 'battery') {
        const b = toFinite(value);
        if (b != null) {
          const entry = this._ensureLockEntry(devId);
          entry.battery = clamp(Math.round(b), 0, 100);
          this._refreshLockBattery();
          if (rt.running && !rt.ended && rt.locked && this._anyLockLowBattery()) {
            this._sendLockCommand(true, nowMs, 'low-battery');
            rt.locked = false;
            rt.lockWarning = 'low-battery';
            rt.lockNeedsRelock = false;
            this._log('warn', `自动锁电量低于 ${LOCK_MIN_BATTERY}%，已开锁`, nowMs, {
              event: 'lock', locked: false, reason: 'low-battery',
            });
          }
        }
        return;
      }
      if (name === 'open' || name === 'locked') {
        let isOpen = null;
        if (typeof value === 'boolean') isOpen = name === 'locked' ? !value : value;
        else if (value === 1 || value === '1' || value === 'true') isOpen = name === 'locked' ? false : true;
        else if (value === 0 || value === '0' || value === 'false') isOpen = name === 'locked' ? true : false;
        if (isOpen != null) {
          const entry = this._ensureLockEntry(devId);
          entry.reportedOpen = isOpen;
          if (entry.desiredOpen != null && entry.desiredOpen === isOpen) {
            if (entry.unconfirmed) {
              entry.unconfirmed = false;
              this._log('info', isOpen ? '开锁已确认' : '上锁已确认', nowMs, { event: 'lock-ack', locked: !isOpen, deviceId: devId });
            }
          } else if (entry.desiredOpen != null && entry.desiredOpen !== isOpen) {
            entry.unconfirmed = true;
          }
        }
        return;
      }
    }
    if (name === 'running' && (role === 'selfM' || role === 'self' || role === 'm')) {
      rt.mRunning = value === true || value === 1 || value === '1' || value === 'true';
      return;
    }
    if (name === 'near' || name === 'proximityNear' || name === 'proximity_near') {
      if (role !== 'selfM' && role !== 'selfS' && role !== 'proximity' && role !== 'self') return;
      if (!seed) rt.proximitySeen = true;
      const near = value === true || value === 1 || value === '1' || value === 'true';
      this._setNear(near, nowMs, seed);
    }
  }

  _setNear(near, nowMs, seed) {
    const rt = this.rt;
    if (near === rt.nearActive) {
      if (seed) rt.nearSinceMs = nowMs;
      return;
    }
    if (near) {
      rt.nearActive = true;
      rt.nearSinceMs = nowMs;
      return;
    }
    rt.nearActive = false;
    rt.nearSinceMs = 0;
    if (rt.caughtArmedAtMs > 0 && !seed) {
      rt.caughtArmedAtMs = 0;
      rt.caughtCooldownUntilMs = nowMs + Math.max(0, this.cfg.caughtCooldownSec) * 1000;
      this._log('info', '抓到判定中断：不再靠近', nowMs, { event: 'caught-cancel' });
    }
  }

  _doPendingLock(nowMs) {
    const rt = this.rt;
    if (this.cfg.useLock === false) {
      rt.pendingLock = false;
      rt.locked = false;
      rt.lockWarning = null;
      return;
    }
    const entries = this._lockEntries();
    const low = entries.filter((e) => e.battery != null && e.battery < LOCK_MIN_BATTERY);
    if (low.length) {
      rt.pendingLock = false;
      rt.locked = false;
      rt.lockWarning = 'low-battery';
      this._log('warn', `自动锁电量低于 ${LOCK_MIN_BATTERY}%（${low.map((e) => `${e.id}:${e.battery}%`).join(', ')}），不上锁`, nowMs, {
        event: 'lock', locked: false, reason: 'low-battery',
      });
      return;
    }
    const allKnown = entries.length > 0 && entries.every((e) => e.battery != null);
    if (!allKnown) {
      rt.lockWarning = 'battery-unknown';
      if (!rt.lockUnknownLogged) {
        rt.lockUnknownLogged = true;
        this._log('warn', '自动锁电量未知，暂不上锁，等待电量上报', nowMs, {
          event: 'lock', locked: false, reason: 'battery-unknown',
        });
      }
      return;
    }
    rt.pendingLock = false;
    rt.locked = true;
    rt.lockWarning = null;
    this._sendLockCommand(false, nowMs, 'auto');
    this._log('info', '自动锁已上锁', nowMs, { event: 'lock', locked: true });
  }

  // ---- 位置与距离 ----

  _handlePos(who, data, nowMs) {
    const lat = toFinite(data.lat);
    const lon = toFinite(data.lon);
    const accRaw = data.acc == null ? 0 : toFinite(data.acc);
    if (lat == null || lon == null || lat < -90 || lat > 90 || lon < -180 || lon > 180 || accRaw == null || accRaw < 0) {
      return this._reject('INVALID_POS', '位置参数非法', nowMs, 'pos');
    }
    // 暂停期间冻结，忽略位置更新
    if (this.rt.paused) return this._ok(nowMs);
    this._updatePosition(who, lat, lon, accRaw, nowMs, false);
    return this._ok(nowMs);
  }

  _updatePosition(who, lat, lon, acc, nowMs, seed) {
    const rt = this.rt;
    const pos = { lat, lon, acc: acc == null ? 0 : Math.max(0, acc), ts: nowMs };
    if (who === 'm') {
      rt.mPos = pos;
      if (!rt.fenceCenter) rt.fenceCenter = { lat, lon };
      rt.posHistory.push({ ts: nowMs, lat, lon, acc: pos.acc });
      if (rt.posHistory.length > POS_HISTORY_MAX) rt.posHistory.splice(0, rt.posHistory.length - POS_HISTORY_MAX);
    } else if (who === 's') {
      rt.sPos = pos;
    }
    this._recomputeDistance();
    void seed;
  }

  _recomputeDistance() {
    const rt = this.rt;
    if (!rt.mPos || !rt.sPos) {
      rt.distSamples = [];
      rt.smoothedDistM = null;
      return;
    }
    const raw = haversineMeters(rt.mPos.lat, rt.mPos.lon, rt.sPos.lat, rt.sPos.lon);
    rt.distSamples.push(raw);
    if (rt.distSamples.length > DIST_SMOOTH_MAX) rt.distSamples.splice(0, rt.distSamples.length - DIST_SMOOTH_MAX);
    let sum = 0;
    for (const v of rt.distSamples) sum += v;
    rt.smoothedDistM = sum / rt.distSamples.length;
  }

  _updateGpsFreshness(nowMs) {
    const rt = this.rt;
    const staleMs = Math.max(1, Number(this.cfg.gpsStaleSec) || 10) * 1000;
    const mOk = !!rt.mPos && (nowMs - rt.mPos.ts) <= staleMs;
    const sOk = !!rt.sPos && (nowMs - rt.sPos.ts) <= staleMs;
    const stale = !mOk || !sOk;
    const who = !mOk && !sOk ? 'both' : (!mOk ? 'm' : (!sOk ? 's' : ''));
    if (stale && !rt.gpsStale) {
      rt.gpsStaleSinceMs = nowMs;
      rt.gpsFreezeAtMs = nowMs;
      this._log('warn', `GPS 失效（${who}）`, nowMs, { event: 'gps-stale', who });
    } else if (!stale && rt.gpsStale) {
      rt.gpsStaleSinceMs = 0;
      rt.gpsFreezeAtMs = 0;
      rt.gpsJustRecovered = true;
      this._log('info', 'GPS 恢复', nowMs, { event: 'gps-ok' });
    } else if (stale && rt.gpsStale && who !== rt.gpsStaleWho) {
      this._log('warn', `GPS 失效（${who}）`, nowMs, { event: 'gps-stale', who });
    }
    rt.gpsStale = stale;
    rt.gpsStaleWho = who;
  }

  _shiftFrozenTimers(dt) {
    if (!(dt > 0)) return;
    const rt = this.rt;
    const add = (v) => (v > 0 ? v + dt : v);
    rt.hideEndsAtMs = add(rt.hideEndsAtMs);
    rt.huntEndsAtMs = add(rt.huntEndsAtMs);
    rt.punishEndsAtMs = add(rt.punishEndsAtMs);
    rt.gatherEndsAtMs = add(rt.gatherEndsAtMs);
    rt.outSinceMs = add(rt.outSinceMs);
    rt.outLoseAtMs = add(rt.outLoseAtMs);
    rt.fenceFreezeAtMs = add(rt.fenceFreezeAtMs);
  }

  _stopAllOutputsForStale(nowMs) {
    const rt = this.rt;
    if (rt.shockActive) this._stopShockNow(nowMs);
    this._stopStrengthNow();
    rt.pulseActive = false;
    rt.pulseEndsAtMs = 0;
    rt.lastPulseStartMs = 0;
    rt.nextPulseAtMs = 0;
    if (rt.activeJam) {
      const kind = rt.activeJam;
      rt.activeJam = '';
      rt.jamShockPending = [];
      rt.jamEndsAtMs = 0;
      this._log('info', kind === 'vibe' ? '震动干扰结束（GPS 失效）' : '电击干扰结束（GPS 失效）', nowMs, {
        event: 'jam-end', kind,
      });
    }
    rt.shockRangeActive = false;
    rt.lastDistanceShockAtMs = 0;
    rt.lastOutShockAtMs = 0;
  }

  _handleGpsStaleTick(nowMs) {
    const rt = this.rt;
    if (rt.gpsFreezeAtMs > 0) {
      const dt = Math.max(0, nowMs - rt.gpsFreezeAtMs);
      if (dt > 0) this._shiftFrozenTimers(dt);
    }
    rt.gpsFreezeAtMs = nowMs;
    if (!(rt.gpsStaleSinceMs > 0)) rt.gpsStaleSinceMs = nowMs;
    this._stopAllOutputsForStale(nowMs);
    rt.zone = 'stale';
    if (nowMs - rt.gpsStaleSinceMs >= GPS_STALE_END_MS) {
      this._endByGpsStale(nowMs);
    }
  }

  _onGpsRecovered(nowMs) {
    const rt = this.rt;
    rt.gpsJustRecovered = false;
    rt.shockOffSinceMs = nowMs;
    rt.lastDistanceShockAtMs = 0;
    rt.lastOutShockAtMs = 0;
    rt.lastPunishShockAtMs = 0;
    rt.shockRangeActive = false;
    rt.lastSmoothAtMs = nowMs;
    rt.fenceFreezeAtMs = 0;
  }

  _endByGpsStale(nowMs) {
    const rt = this.rt;
    this._stopShockNow(nowMs);
    this._stopStrengthNow();
    this._sendLockCommand(true, nowMs, 'gps-stale');
    this._effects.push({ type: 'device.stop-all' });
    rt.running = false;
    rt.ended = true;
    rt.endedAtMs = nowMs;
    rt.endReason = 'gps-stale';
    rt.winner = null;
    rt.stopByM = false;
    rt.phase = PHASE.ENDED;
    rt.paused = false;
    rt.pausedBy = '';
    rt.pausedUnlocked = false;
    rt.pendingLock = false;
    rt.locked = false;
    rt.lockNeedsRelock = false;
    rt.vibActive = false;
    rt.vibStrength = 0;
    rt.vibStrengthFloat = 0;
    rt.vibPct = 0;
    rt.lastEmittedStrength = 0;
    rt.shockActive = false;
    rt.shockSource = '';
    rt.shockEndsAtMs = 0;
    rt.activeJam = '';
    rt.jamShockPending = [];
    rt.jamEndsAtMs = 0;
    rt.pulseActive = false;
    rt.pulseEndsAtMs = 0;
    rt.lastPulseStartMs = 0;
    rt.nextPulseAtMs = 0;
    rt.caughtArmedAtMs = 0;
    rt.caughtPendingAtMs = 0;
    rt.sharePositions = false;
    rt.gatherEndsAtMs = 0;
    rt.punishEndsAtMs = 0;
    rt.huntEndsAtMs = 0;
    rt.hideEndsAtMs = 0;
    rt.outOfBounds = false;
    rt.outSinceMs = 0;
    rt.outLoseAtMs = 0;
    rt.lastOutShockAtMs = 0;
    rt.fenceStatus = 'unknown';
    rt.fenceWarn = false;
    rt.fenceFreezeAtMs = 0;
    rt.zone = null;
    rt.gpsStaleTimeout = true;
    rt.gpsStale = true;
    rt.mPos = null;
    rt.sPos = null;
    rt.posBuf = { m: {}, s: {} };
    rt.posHistory = [];
    rt.distSamples = [];
    rt.smoothedDistM = null;
    rt.fenceCenter = null;
    rt.scanLast = null;
    rt.scanPing = null;
    rt.fencePing = null;
    this._log('warn', 'GPS 持续失效超过 3 分钟，本局结束（无胜负）', nowMs, {
      event: 'gps-stale-end', winner: null,
    });
  }

  // ---- 每 tick 推进 ----

  _advance(nowMs) {
    const rt = this.rt;
    // 电击到期显式停电（记录断电时刻，强制最小断电间隔）
    if (rt.shockActive && nowMs >= rt.shockEndsAtMs) {
      this._stopShockNow(nowMs);
    }
    this._updateGpsFreshness(nowMs);
    if (rt.gpsStale) {
      this._handleGpsStaleTick(nowMs);
      return;
    }
    if (rt.gpsJustRecovered) this._onGpsRecovered(nowMs);
    if (rt.phase === PHASE.HIDING) {
      if (nowMs >= rt.hideEndsAtMs) {
        rt.phase = PHASE.HUNT;
        rt.huntEndsAtMs = nowMs + Math.max(1, this.cfg.huntMin) * 60000;
        rt.lastSmoothAtMs = nowMs;
        this._log('info', '狩猎期开始', nowMs, { event: 'phase', phase: PHASE.HUNT });
      }
      return;
    }
    if (rt.phase === PHASE.HUNT) {
      if (rt.huntEndsAtMs > 0 && nowMs >= rt.huntEndsAtMs) {
        this._finishHunt(nowMs, 'timeout', 'm');
        return;
      }
      this._updateProximity(nowMs);
      if (rt.phase !== PHASE.HUNT) return;
      this._updateFence(nowMs);
      if (rt.phase !== PHASE.HUNT) return;
      this._updateVibration(nowMs);
      this._updateShocks(nowMs);
      return;
    }
    if (rt.phase === PHASE.PUNISH) {
      if (nowMs >= rt.punishEndsAtMs) this._enterGather(nowMs, 'punish-end');
      return;
    }
    if (rt.phase === PHASE.GATHER) {
      const holdMs = Math.max(0, this.cfg.caughtNearSec) * 1000;
      if (rt.nearActive && nowMs - rt.nearSinceMs >= holdMs) {
        this._endGather(nowMs, 'near');
        return;
      }
      if (rt.gatherEndsAtMs > 0 && nowMs >= rt.gatherEndsAtMs) {
        this._endGather(nowMs, 'timeout');
      }
    }
  }

  _updateProximity(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (rt.caughtPendingAtMs > 0) {
      const elapsed = nowMs - rt.caughtPendingAtMs;
      if (elapsed >= CONFIRM_CAUGHT_TIMEOUT_MS) {
        rt.caughtPendingAtMs = 0;
        rt.caughtCooldownUntilMs = nowMs + Math.max(0, cfg.caughtCooldownSec) * 1000;
        this._log('info', '抓到确认超时，自动取消', nowMs, { event: 'caught-cancel', reason: 'timeout' });
        return;
      }
      if (!rt.gpsStale && rt.smoothedDistM != null && rt.smoothedDistM > CONFIRM_CAUGHT_MAX_DIST_M) {
        rt.caughtPendingAtMs = 0;
        rt.caughtCooldownUntilMs = nowMs + Math.max(0, cfg.caughtCooldownSec) * 1000;
        this._log('warn', `距离超过 ${CONFIRM_CAUGHT_MAX_DIST_M} 米，自动拒绝抓到`, nowMs, {
          event: 'caught-cancel',
          reason: 'too-far',
          distM: round1(rt.smoothedDistM),
        });
        return;
      }
      return;
    }
    if (!(rt.caughtArmedAtMs > 0)) return;
    if (!rt.nearActive) {
      rt.caughtArmedAtMs = 0;
      rt.caughtCooldownUntilMs = nowMs + Math.max(0, this.cfg.caughtCooldownSec) * 1000;
      this._log('info', '抓到判定中断：不再靠近', nowMs, { event: 'caught-cancel' });
      return;
    }
    const holdMs = Math.max(0, this.cfg.caughtNearSec) * 1000;
    if (nowMs - rt.caughtArmedAtMs >= holdMs) {
      rt.caughtArmedAtMs = 0;
      this._finishHunt(nowMs, 'caught', 's');
    }
  }

  _updateFence(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    const lowAcc = !!rt.mPos && rt.mPos.acc > cfg.gpsAccuracyLimitM;
    if (!rt.mPos || !rt.fenceCenter || rt.gpsStale || lowAcc) {
      // GPS 失效 / 精度不足：冻结出界计时，不发出界电击
      if (rt.fenceFreezeAtMs > 0) {
        const dt = Math.max(0, nowMs - rt.fenceFreezeAtMs);
        if (dt > 0) this._shiftFenceTimers(dt);
      }
      rt.fenceFreezeAtMs = nowMs;
      if (rt.shockActive && rt.shockSource === 'out') this._stopShockNow(nowMs);
      rt.fenceStatus = rt.gpsStale ? 'unknown' : (lowAcc ? 'lowAccuracy' : 'unknown');
      rt.fenceWarn = false;
      return;
    }
    rt.fenceFreezeAtMs = 0;
    const dist = haversineMeters(rt.mPos.lat, rt.mPos.lon, rt.fenceCenter.lat, rt.fenceCenter.lon);
    const inside = dist <= cfg.fenceRadiusM;
    if (inside) {
      if (rt.outOfBounds) {
        rt.outOfBounds = false;
        rt.outLoseAtMs = 0;
        rt.lastOutShockAtMs = 0;
        if (rt.shockSource === 'out' && rt.shockActive) this._stopShockNow(nowMs);
        this._log('info', '回到围栏内', nowMs, { event: 'fence', outOfBounds: false });
      }
      rt.outSinceMs = 0;
      rt.fenceStatus = 'inside';
      const warn = (cfg.fenceRadiusM - dist) <= cfg.fenceWarnDistM;
      if (warn && !rt.fenceWarn) {
        rt.pingSeq += 1;
        rt.fencePing = { seq: rt.pingSeq, atMs: nowMs, kind: 'warn' };
        this._log('info', '接近围栏边界', nowMs, { event: 'fence-warn' });
      }
      rt.fenceWarn = warn;
      return;
    }
    // 界外
    rt.fenceWarn = false;
    if (rt.outSinceMs === 0) {
      rt.outSinceMs = nowMs;
      this._log('warn', '离开围栏范围', nowMs, { event: 'fence-out' });
    }
    if (!rt.outOfBounds) {
      const graceMs = Math.max(0, cfg.outOfBoundsGraceSec) * 1000;
      if (nowMs - rt.outSinceMs >= graceMs) {
        rt.outOfBounds = true;
        rt.outLoseAtMs = nowMs + Math.max(0, cfg.outOfBoundsLoseSec) * 1000;
        rt.lastOutShockAtMs = nowMs;
        rt.pingSeq += 1;
        rt.fencePing = { seq: rt.pingSeq, atMs: nowMs, kind: 'out' };
        this._log('warn', '确认出界', nowMs, { event: 'fence', outOfBounds: true });
      } else {
        rt.fenceStatus = 'pending';
        return;
      }
    }
    rt.fenceStatus = 'out';
    if (rt.outLoseAtMs > 0 && nowMs >= rt.outLoseAtMs) {
      this._finishHunt(nowMs, 'out-of-bounds', 's');
    }
  }

  _shiftFenceTimers(dt) {
    const rt = this.rt;
    if (rt.outSinceMs > 0) rt.outSinceMs += dt;
    if (rt.outLoseAtMs > 0) rt.outLoseAtMs += dt;
    if (rt.lastOutShockAtMs > 0) rt.lastOutShockAtMs += dt;
  }

  // ---- 距离 → 震动 ----

  _updateVibration(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    const lim = this._limits();
    const d = rt.smoothedDistM;
    let zone = 'silent';
    if (rt.gpsStale || d == null) zone = 'stale';
    else if (rt.outOfBounds) zone = 'out';
    else if (d > lim.silent) zone = 'silent';
    else if (d >= lim.continuous) zone = 'far';
    else if (d >= lim.near) zone = 'mid';
    else if (d >= lim.veryNear) zone = 'near';
    else zone = 'veryNear';
    const prev = rt.zone;
    rt.zone = zone;

    if (rt.activeJam === 'vibe' && nowMs >= rt.jamEndsAtMs) {
      rt.activeJam = '';
      rt.jamEndsAtMs = 0;
      rt.lastPulseStartMs = 0;
      this._log('info', '震动干扰结束', nowMs, { event: 'jam-end', kind: 'vibe' });
    }

    // GPS 失效：全局停机，任何震动路径都不发
    if (rt.gpsStale) {
      rt.pulseActive = false;
      rt.pulseEndsAtMs = 0;
      rt.zone = 'stale';
      this._stopStrengthNow();
      return;
    }

    // 震动干扰优先：30%~100% 随机乱跳
    if (rt.activeJam === 'vibe') {
      rt.pulseActive = false;
      rt.pulseEndsAtMs = 0;
      if (nowMs >= rt.jamVibeNextChangeAtMs) {
        const pct = JAM_VIBE_MIN_PCT + this._rand() * (JAM_VIBE_MAX_PCT - JAM_VIBE_MIN_PCT);
        const val = this._toStrength(pct);
        rt.jamVibeNextChangeAtMs = nowMs + JAM_VIBE_STEP_MS;
        rt.vibStrengthFloat = val;
        rt.vibStrength = val;
        rt.vibActive = val > 0;
        rt.vibPct = Math.round((val / 255) * 100);
        rt.lastEmittedStrength = val;
        this._effects.push({ type: 'device.set-strength', role: 'toy', value: val });
      }
      return;
    }

    // 间隔震动段：200~120 米
    if (zone === 'far') {
      if (prev !== 'far') {
        rt.pulseActive = false;
        rt.pulseEndsAtMs = 0;
        rt.lastPulseStartMs = 0;
        rt.nextPulseAtMs = nowMs;
      }
      const baseVal = this._toStrength(cfg.baseVibePct);
      const span = Math.max(1e-6, lim.silent - lim.continuous);
      const t = clamp((lim.silent - d) / span, 0, 1);
      const intervalMs = Math.max(PULSE_MS + 100, (cfg.intervalMaxSec + (cfg.intervalMinSec - cfg.intervalMaxSec) * t) * 1000);
      if (rt.pulseActive && nowMs >= rt.pulseEndsAtMs) {
        rt.pulseActive = false;
        this._emitStrength(0);
      }
      rt.nextPulseAtMs = rt.lastPulseStartMs > 0 ? rt.lastPulseStartMs + intervalMs : nowMs;
      if (!rt.pulseActive && nowMs >= rt.nextPulseAtMs) {
        rt.pulseActive = true;
        rt.lastPulseStartMs = nowMs;
        rt.pulseEndsAtMs = nowMs + PULSE_MS;
        rt.vibStrengthFloat = baseVal;
        rt.vibStrength = baseVal;
        rt.vibActive = baseVal > 0;
        rt.vibPct = Math.round((baseVal / 255) * 100);
        this._emitStrength(baseVal);
      }
      return;
    }

    // 离开间隔段
    if (rt.pulseActive) {
      rt.pulseActive = false;
      rt.pulseEndsAtMs = 0;
      if (zone === 'silent' || zone === 'stale') this._emitStrength(0);
    }
    rt.lastPulseStartMs = 0;

    // 静默 / GPS 失效：停止震动
    if (zone === 'silent' || zone === 'stale') {
      this._stopStrengthNow();
      return;
    }

    // 持续震动：120 米内逐渐增强；出界 100%
    let targetPct = 100;
    if (zone !== 'out') {
      const span = Math.max(1e-6, lim.continuous - lim.maxVibe);
      const u = clamp((lim.continuous - d) / span, 0, 1);
      const shaped = cfg.strengthCurve === 'fast' ? u * u : u;
      targetPct = cfg.baseVibePct + (100 - cfg.baseVibePct) * shaped;
    }
    const targetVal = this._toStrength(targetPct);
    if (prev === 'far') {
      // 与间隔段强度平滑衔接：强制下发起始强度，避免去重跳过导致设备没收到
      const startVal = this._toStrength(cfg.baseVibePct);
      rt.vibStrengthFloat = startVal;
      rt.vibStrength = startVal;
      rt.vibActive = startVal > 0;
      rt.vibPct = Math.round((startVal / 255) * 100);
      rt.lastSmoothAtMs = 0;
      this._emitStrength(startVal, true);
    }
    if (nowMs - rt.lastSmoothAtMs >= SMOOTH_INTERVAL_MS) {
      rt.lastSmoothAtMs = nowMs;
      const cur = Number.isFinite(rt.vibStrengthFloat) ? rt.vibStrengthFloat : 0;
      const diff = targetVal - cur;
      let next = Math.abs(diff) <= 0.5 ? targetVal : cur + diff * SMOOTH_ALPHA;
      if (next !== targetVal && Math.round(next) === Math.round(cur)) next = cur + Math.sign(diff);
      rt.vibStrengthFloat = next;
      const rounded = clamp(Math.round(next), 0, 255);
      rt.vibActive = rounded > 0;
      rt.vibStrength = rounded;
      rt.vibPct = Math.round((rounded / 255) * 100);
      if (rounded > 0 || rt.lastEmittedStrength !== 0) this._emitStrength(rounded);
    }
  }

  // ---- 电击 ----

  _startShock(nowMs, durationMs, source) {
    const rt = this.rt;
    if (!this._canStartShock(nowMs)) return false;
    const cfg = this.cfg;
    const voltage = clamp(Math.round(Number(cfg.shockVoltage) || 0), 0, MAX_VOLTAGE_HARD);
    const dur = Math.max(1, Math.round(Number(durationMs) || 0));
    this._effects.push({ type: 'device.shock', role: 'shock', voltage, durationMs: dur });
    rt.shockActive = true;
    rt.shockEndsAtMs = nowMs + dur;
    rt.shockSource = source || '';
    rt.shockOffSinceMs = 0;
    rt.stats.shocks += 1;
    this._log('warn', `电击 ${voltage}V ${dur}ms（${source}）`, nowMs, { event: 'shock', voltage, durationMs: dur, source });
    return true;
  }

  _stopActiveShock(sourceFilter, nowMs) {
    const rt = this.rt;
    if (!rt.shockActive) return;
    if (sourceFilter && rt.shockSource !== sourceFilter) return;
    this._stopShockNow(Number.isFinite(nowMs) ? nowMs : (rt.lastUpdateTs || 0));
  }

  _updateShocks(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    const lim = this._limits();

    // GPS 失效：一切电击（距离/干扰/出界）都停，显式断电
    if (rt.gpsStale) {
      this._stopShockNow(nowMs);
      rt.shockRangeActive = false;
      rt.lastDistanceShockAtMs = 0;
      rt.lastOutShockAtMs = 0;
      return;
    }

    // 电击干扰：窗口内随机若干次
    if (rt.activeJam === 'shock') {
      while (rt.jamShockPending.length && nowMs >= rt.jamShockPending[0]) {
        if (!cfg.shockEnabled) break;
        if (!this._canStartShock(nowMs)) break;
        rt.jamShockPending.shift();
        this._startShock(nowMs, cfg.shockDurationMs, 'jam');
      }
      if (nowMs >= rt.jamEndsAtMs) {
        rt.activeJam = '';
        rt.jamShockPending = [];
        rt.jamEndsAtMs = 0;
        rt.lastDistanceShockAtMs = nowMs;
        this._log('info', '电击干扰结束', nowMs, { event: 'jam-end', kind: 'shock' });
      }
    }

    // 电击总开关关闭：任何电击都不发，立即停电
    if (!cfg.shockEnabled) {
      this._disableShockNow(nowMs);
      return;
    }

    // 出界期间：100% 震动另算，这里负责出界电击（精度不足/失效时不发）
    if (rt.outOfBounds) {
      if (rt.fenceStatus !== 'out' || !rt.mPos || rt.mPos.acc > cfg.gpsAccuracyLimitM) {
        if (rt.shockActive && rt.shockSource === 'out') this._stopShockNow(nowMs);
        rt.shockRangeActive = false;
        rt.lastDistanceShockAtMs = 0;
        return;
      }
      const interval = Math.max(1, cfg.outOfBoundsShockIntervalSec) * 1000;
      if (rt.lastOutShockAtMs === 0) rt.lastOutShockAtMs = nowMs;
      if (nowMs - rt.lastOutShockAtMs >= interval && this._canStartShock(nowMs)) {
        this._startShock(nowMs, cfg.shockDurationMs, 'out');
        rt.lastOutShockAtMs = nowMs;
      }
      rt.shockRangeActive = false;
      rt.lastDistanceShockAtMs = 0;
      return;
    }

    const d = rt.smoothedDistM;
    if (d == null || d >= lim.continuous) {
      rt.shockRangeActive = false;
      rt.lastDistanceShockAtMs = 0;
      if (cfg.entryReminderRepeat && d != null && d > lim.continuous + ENTRY_REARM_EXTRA_M) {
        rt.entryArmed = true;
      }
      return;
    }

    const runningBlocked = !!cfg.runGuard && !!rt.mRunning;

    // 进入 120 米提醒（每局一次，可配置重复）
    if (rt.entryArmed) {
      if (!cfg.entryReminderEnabled) {
        rt.entryArmed = false;
      } else if (!runningBlocked && rt.activeJam !== 'shock' && this._canStartShock(nowMs)) {
        if (this._startShock(nowMs, cfg.entryReminderMs, 'entry')) {
          rt.entryArmed = false;
          rt.shockRangeActive = true;
          rt.lastDistanceShockAtMs = nowMs;
        }
      }
    }

    if (!rt.shockRangeActive) {
      rt.shockRangeActive = true;
      if (rt.lastDistanceShockAtMs === 0) rt.lastDistanceShockAtMs = nowMs;
    }

    // 跑动保护：跑动时跳过定时电击
    if (runningBlocked) {
      rt.lastDistanceShockAtMs = nowMs;
      return;
    }
    // 电击干扰期间暂停距离定时电击
    if (rt.activeJam === 'shock') {
      rt.lastDistanceShockAtMs = nowMs;
      return;
    }

    const interval = Math.max(1, d < lim.near ? cfg.nearShockIntervalSec : cfg.farShockIntervalSec) * 1000;
    if (nowMs - rt.lastDistanceShockAtMs >= interval && this._canStartShock(nowMs)) {
      this._startShock(nowMs, cfg.shockDurationMs, 'distance');
      rt.lastDistanceShockAtMs = nowMs;
    }
  }

  // ---- S 工具：扫描 / 干扰 / 抓到 / 惩罚 ----

  _isLastFive(nowMs) {
    const rt = this.rt;
    return rt.phase === PHASE.HUNT && rt.huntEndsAtMs > 0 && (rt.huntEndsAtMs - nowMs) <= ENDGAME_WINDOW_MS;
  }

  _pickHistory(targetMs) {
    const rows = this.rt.posHistory;
    if (!rows.length) return null;
    // 历史不足延迟要求：最早一条也比目标时间新，不能拿过新位置冒充延迟位置
    if (rows[0].ts > targetMs) return null;
    let best = rows[0];
    for (const row of rows) {
      if (row.ts <= targetMs) best = row;
      else break;
    }
    return best;
  }

  _makeScanResult(nowMs, sample, live, delayMs) {
    const rt = this.rt;
    let distM = null;
    let bearing = null;
    if (sample && rt.sPos) {
      distM = round1(haversineMeters(rt.sPos.lat, rt.sPos.lon, sample.lat, sample.lon));
      bearing = Math.round(bearingDeg(rt.sPos.lat, rt.sPos.lon, sample.lat, sample.lon)) % 360;
    }
    return {
      seq: rt.scanSeq,
      live: !!live,
      atMs: nowMs,
      scannedAgoMs: 0,
      sampleTs: sample ? sample.ts : 0,
      ageMs: sample ? Math.max(0, nowMs - sample.ts) : 0,
      delaySec: Math.round(delayMs / 1000),
      distM,
      bearingDeg: bearing,
      accuracyM: sample ? round1(sample.acc) : null,
    };
  }

  _handleScan(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (rt.gpsStale && (rt.phase === PHASE.HUNT || rt.phase === PHASE.GATHER)) {
      return this._reject('GPS_STALE', 'GPS 失效中，扫描已冻结', nowMs, 'scan');
    }
    if (rt.phase === PHASE.GATHER) {
      if (!rt.mPos) return this._reject('NO_POSITION', '还没有 M 的位置', nowMs, 'scan');
      rt.scanSeq += 1;
      const sample = { lat: rt.mPos.lat, lon: rt.mPos.lon, acc: rt.mPos.acc, ts: nowMs };
      rt.scanLast = this._makeScanResult(nowMs, sample, true, 0);
      this._log('info', '集合阶段实时定位', nowMs, { event: 'scan', seq: rt.scanSeq, live: true });
      return this._ok(nowMs);
    }
    if (rt.phase !== PHASE.HUNT) return this._reject('NOT_HUNTING', '只能狩猎期扫描', nowMs, 'scan');
    if (rt.scansUsed >= cfg.scanMaxCount) return this._reject('SCAN_EXHAUSTED', '扫描次数已用完', nowMs, 'scan');
    if (nowMs < rt.scanCooldownUntilMs) return this._reject('SCAN_COOLDOWN', '扫描冷却中', nowMs, 'scan');
    if (!rt.posHistory.length) return this._reject('NO_HISTORY', '还没有 M 的位置记录', nowMs, 'scan');
    const lastFive = this._isLastFive(nowMs);
    const delayMs = Math.round((lastFive ? cfg.scanDelaySec / 2 : cfg.scanDelaySec) * 1000);
    const cooldownMs = Math.round((lastFive ? cfg.scanCooldownSec / 2 : cfg.scanCooldownSec) * 1000);
    const sample = this._pickHistory(nowMs - delayMs);
    if (!sample) return this._reject('NO_EARLIER_POSITION', '暂无更早位置', nowMs, 'scan');
    rt.scansUsed += 1;
    rt.stats.scans += 1;
    rt.scanSeq += 1;
    rt.scanLast = this._makeScanResult(nowMs, sample, false, delayMs);
    rt.scanCooldownUntilMs = nowMs + cooldownMs;
    rt.scanPing = { seq: rt.scanSeq, atMs: nowMs };
    this._log('info', `S 扫描（第 ${rt.scansUsed}/${cfg.scanMaxCount} 次）`, nowMs, {
      event: 'scan',
      seq: rt.scanSeq,
      delaySec: rt.scanLast.delaySec,
    });
    return this._ok(nowMs);
  }

  _handleJamVibe(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (rt.phase !== PHASE.HUNT) return this._reject('NOT_HUNTING', '只能狩猎期使用干扰', nowMs, 'jam-vibe');
    if (rt.gpsStale) return this._reject('GPS_STALE', 'GPS 失效中，干扰已停用', nowMs, 'jam-vibe');
    if (rt.activeJam) return this._reject('JAM_ACTIVE', '已有干扰生效中', nowMs, 'jam-vibe');
    if (nowMs < rt.jamVibeCooldownUntilMs) return this._reject('JAM_VIBE_COOLDOWN', '震动干扰冷却中', nowMs, 'jam-vibe');
    rt.activeJam = 'vibe';
    rt.jamEndsAtMs = nowMs + Math.max(1, cfg.jamVibeSec) * 1000;
    rt.jamVibeCooldownUntilMs = nowMs + Math.max(0, cfg.jamVibeCooldownSec) * 1000;
    rt.pulseActive = false;
    rt.pulseEndsAtMs = 0;
    rt.lastPulseStartMs = 0;
    const pct = JAM_VIBE_MIN_PCT + this._rand() * (JAM_VIBE_MAX_PCT - JAM_VIBE_MIN_PCT);
    const val = this._toStrength(pct);
    rt.jamVibeNextChangeAtMs = nowMs + JAM_VIBE_STEP_MS;
    rt.vibStrengthFloat = val;
    rt.vibStrength = val;
    rt.vibActive = val > 0;
    rt.vibPct = Math.round((val / 255) * 100);
    rt.lastEmittedStrength = val;
    this._effects.push({ type: 'device.set-strength', role: 'toy', value: val });
    rt.stats.jamVibe += 1;
    this._log('info', 'S 发动震动干扰', nowMs, { event: 'jam', kind: 'vibe' });
    return this._ok(nowMs);
  }

  _handleJamShock(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (rt.phase !== PHASE.HUNT) return this._reject('NOT_HUNTING', '只能狩猎期使用干扰', nowMs, 'jam-shock');
    if (rt.gpsStale) return this._reject('GPS_STALE', 'GPS 失效中，干扰已停用', nowMs, 'jam-shock');
    if (!cfg.shockEnabled) return this._reject('SHOCK_DISABLED', 'M 未开启电击', nowMs, 'jam-shock');
    if (rt.activeJam) return this._reject('JAM_ACTIVE', '已有干扰生效中', nowMs, 'jam-shock');
    if (nowMs < rt.jamShockCooldownUntilMs) return this._reject('JAM_SHOCK_COOLDOWN', '电击干扰冷却中', nowMs, 'jam-shock');
    const windowMs = Math.max(1, cfg.jamShockWindowSec) * 1000;
    const count = clamp(Math.round(cfg.jamShockCount), 1, 10);
    const dur = Math.min(cfg.shockDurationMs, windowMs);
    const slot = windowMs / count;
    const times = [];
    for (let i = 0; i < count; i += 1) {
      const maxOffset = Math.max(0, slot - dur);
      const offset = this._rand() * maxOffset;
      times.push(Math.round(nowMs + i * slot + offset));
    }
    times.sort((a, b) => a - b);
    rt.activeJam = 'shock';
    rt.jamEndsAtMs = nowMs + windowMs;
    rt.jamShockCooldownUntilMs = nowMs + Math.max(0, cfg.jamShockCooldownSec) * 1000;
    rt.jamShockPending = times;
    rt.lastDistanceShockAtMs = nowMs;
    rt.stats.jamShock += 1;
    this._log('info', `S 发动电击干扰（${count} 次 / ${cfg.jamShockWindowSec} 秒）`, nowMs, { event: 'jam', kind: 'shock' });
    return this._ok(nowMs);
  }

  _handleCaught(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (rt.phase !== PHASE.HUNT) return this._reject('NOT_HUNTING', '只能狩猎期抓人', nowMs, 'caught');
    if (rt.gpsStale) return this._reject('GPS_STALE', 'GPS 失效中，抓人已冻结', nowMs, 'caught');
    if (nowMs < rt.caughtCooldownUntilMs) return this._reject('CAUGHT_COOLDOWN', '抓人冷却中', nowMs, 'caught');
    if (rt.caughtArmedAtMs > 0 || rt.caughtPendingAtMs > 0) {
      return this._reject('CAUGHT_PENDING', '正在判定抓到', nowMs, 'caught');
    }
    if (!rt.proximitySeen) {
      // 平台未提供蓝牙接近：进入待 M 确认
      rt.caughtPendingAtMs = nowMs;
      this._log('info', 'S 说抓到，等待 M 确认', nowMs, { event: 'caught-pending' });
      return this._ok(nowMs);
    }
    if (!rt.nearActive) {
      rt.caughtCooldownUntilMs = nowMs + Math.max(0, cfg.caughtCooldownSec) * 1000;
      return this._reject('NOT_NEAR', '不在 2 米内，点按无效', nowMs, 'caught');
    }
    rt.caughtArmedAtMs = nowMs;
    this._log('info', '开始判定抓到（保持接近 3 秒）', nowMs, { event: 'caught-arm' });
    return this._ok(nowMs);
  }

  _handlePunishShock(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (rt.phase !== PHASE.PUNISH) return this._reject('NOT_PUNISH', '不在惩罚环节', nowMs, 'punish-shock');
    if (rt.gpsStale) return this._reject('GPS_STALE', 'GPS 失效中，电击已停用', nowMs, 'punish-shock');
    if (!cfg.shockEnabled) return this._reject('SHOCK_DISABLED', 'M 未开启电击', nowMs, 'punish-shock');
    if (rt.punishCount >= cfg.punishMaxShocks) return this._reject('PUNISH_LIMIT', '惩罚电击次数已用完', nowMs, 'punish-shock');
    if (rt.lastPunishShockAtMs > 0 && nowMs - rt.lastPunishShockAtMs < PUNISH_MIN_INTERVAL_MS) {
      return this._reject('PUNISH_COOLDOWN', '惩罚电击间隔至少 3 秒', nowMs, 'punish-shock');
    }
    if (rt.shockActive) return this._reject('SHOCK_ACTIVE', '电击进行中', nowMs, 'punish-shock');
    if (this._shockGapRemainingMs(nowMs) > 0) {
      return this._reject('SHOCK_GAP', '电击最小断电间隔中，请稍后再试', nowMs, 'punish-shock');
    }
    if (!this._startShock(nowMs, PUNISH_SHOCK_MS, 'punish')) {
      return this._reject('SHOCK_ACTIVE', '电击进行中', nowMs, 'punish-shock');
    }
    rt.punishCount += 1;
    rt.lastPunishShockAtMs = nowMs;
    return this._ok(nowMs);
  }

  // ---- M 随时可调 ----

  _handleSetShockEnabled(data, nowMs) {
    if (typeof data.enabled !== 'boolean') {
      return this._reject('INVALID_VALUE', 'enabled 必须是布尔值', nowMs, 'set-shock-enabled');
    }
    const rt = this.rt;
    this.cfg.shockEnabled = data.enabled;
    if (!data.enabled) this._disableShockNow(nowMs);
    this._log('info', data.enabled ? 'M 开启电击' : 'M 关闭电击', nowMs, { event: 'setting', shockEnabled: data.enabled });
    return this._ok(nowMs);
  }

  _handleSetShockLevel(data, nowMs) {
    const value = toFinite(data.value);
    if (value == null) return this._reject('INVALID_VALUE', 'value 必须是数字', nowMs, 'set-shock-level');
    this.cfg.shockVoltage = clamp(Math.round(value), 0, MAX_VOLTAGE_HARD);
    this._log('info', `M 设置电击强度 ${this.cfg.shockVoltage}V`, nowMs, { event: 'setting', shockVoltage: this.cfg.shockVoltage });
    return this._ok(nowMs);
  }

  _handleSetVibeMax(data, nowMs) {
    const value = toFinite(data.value);
    if (value == null) return this._reject('INVALID_VALUE', 'value 必须是数字', nowMs, 'set-vibe-max');
    this.cfg.vibeMaxPct = clamp(Math.round(value), 10, 100);
    this.rt.lastSmoothAtMs = 0;
    this._clampCurrentVibeToMax();
    this._log('info', `M 设置震动上限 ${this.cfg.vibeMaxPct}%`, nowMs, { event: 'setting', vibeMaxPct: this.cfg.vibeMaxPct });
    return this._ok(nowMs);
  }

  _handleSetRunGuard(data, nowMs) {
    if (typeof data.enabled !== 'boolean') {
      return this._reject('INVALID_VALUE', 'enabled 必须是布尔值', nowMs, 'set-run-guard');
    }
    this.cfg.runGuard = data.enabled;
    this._log('info', data.enabled ? 'M 开启跑动保护' : 'M 关闭跑动保护', nowMs, { event: 'setting', runGuard: data.enabled });
    return this._ok(nowMs);
  }

  _handleRequestPause(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (rt.paused) return this._reject('ALREADY_PAUSED', '游戏已暂停', nowMs, 'request-pause');
    if (rt.phase !== PHASE.HIDING && rt.phase !== PHASE.HUNT) {
      return this._reject('CANNOT_PAUSE', '当前阶段不能暂停', nowMs, 'request-pause');
    }
    if (rt.pauseCount >= cfg.pauseMaxCount) return this._reject('PAUSE_LIMIT', '暂停次数已用完', nowMs, 'request-pause');
    rt.pauseCount += 1;
    rt.stats.pauses += 1;
    this._pauseInternal(nowMs, 'm');
    return this._ok(nowMs);
  }

  _handleRequestResume(nowMs) {
    const rt = this.rt;
    if (!rt.paused) return this._reject('NOT_PAUSED', '游戏未暂停', nowMs, 'request-resume');
    this._resumeInternal(nowMs, 'm');
    return this._ok(nowMs);
  }

  _handleMStop(nowMs) {
    const rt = this.rt;
    if (rt.phase === PHASE.GATHER) {
      this._endGather(nowMs, 'm-stop');
      return this._ok(nowMs);
    }
    rt.shockActive = false;
    rt.shockSource = '';
    rt.shockEndsAtMs = 0;
    rt.activeJam = '';
    rt.jamShockPending = [];
    rt.jamEndsAtMs = 0;
    rt.pulseActive = false;
    rt.pulseEndsAtMs = 0;
    rt.lastPulseStartMs = 0;
    rt.caughtArmedAtMs = 0;
    rt.caughtPendingAtMs = 0;
    rt.winner = null;
    rt.huntEndReason = 'm-stop';
    rt.stopByM = true;
    this._log('warn', 'M 按下停止', nowMs, { event: 'm-stop' });
    this._enterGather(nowMs, 'm-stop');
    return this._ok(nowMs);
  }

  _handleLock(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (cfg.useLock === false) return this._reject('LOCK_DISABLED', '未启用自动锁', nowMs, 'lock');
    if (rt.paused) return this._reject('PAUSED', '游戏已暂停', nowMs, 'lock');
    if (rt.ended) return this._reject('ENDED', '游戏已结束', nowMs, 'lock');
    if (rt.locked) return this._ok(nowMs);
    if (this._anyLockLowBattery()) return this._reject('LOW_BATTERY', '自动锁电量低于 50%，不能上锁', nowMs, 'lock');
    rt.pendingLock = false;
    rt.locked = true;
    rt.lockNeedsRelock = false;
    const entries = this._lockEntries();
    const allKnown = entries.length > 0 && entries.every((e) => e.battery != null);
    rt.lockWarning = allKnown ? null : 'battery-unknown';
    this._sendLockCommand(false, nowMs, 'manual');
    this._log('info', 'M 手动上锁', nowMs, { event: 'lock', locked: true, reason: 'manual' });
    return this._ok(nowMs);
  }

  _handleConfirmCaught(data, nowMs) {
    const rt = this.rt;
    if (rt.paused) return this._reject('PAUSED', '游戏已暂停', nowMs, 'confirm-caught');
    if (rt.phase !== PHASE.HUNT || !(rt.caughtPendingAtMs > 0)) {
      return this._reject('NO_CAUGHT_PENDING', '没有待确认的抓到', nowMs, 'confirm-caught');
    }
    if (typeof data.accept !== 'boolean') {
      return this._reject('INVALID_VALUE', 'accept 必须是布尔值', nowMs, 'confirm-caught');
    }
    rt.caughtPendingAtMs = 0;
    if (data.accept) {
      this._log('info', 'M 确认被抓', nowMs, { event: 'caught-confirm' });
      this._finishHunt(nowMs, 'caught', 's');
      return this._ok(nowMs);
    }
    rt.caughtCooldownUntilMs = nowMs + Math.max(0, this.cfg.caughtCooldownSec) * 1000;
    this._log('info', 'M 否认抓到', nowMs, { event: 'caught-deny' });
    return this._ok(nowMs);
  }

  _handleGathered(nowMs) {
    const rt = this.rt;
    if (rt.phase !== PHASE.GATHER) return this._reject('NOT_GATHER', '不在集合阶段', nowMs, 'gathered');
    this._endGather(nowMs, 'gathered');
    return this._ok(nowMs);
  }

  // ---- 阶段切换：惩罚 / 集合 / 结束 ----

  _stopOutputs(nowMs) {
    const rt = this.rt;
    this._effects.push({ type: 'device.stop-strength', role: 'toy' });
    this._effects.push({ type: 'device.shock-stop', role: 'shock' });
    if (rt.shockActive) rt.shockOffSinceMs = Number.isFinite(nowMs) ? nowMs : (rt.lastUpdateTs || 0);
    rt.shockActive = false;
    rt.shockSource = '';
    rt.shockEndsAtMs = 0;
    rt.vibActive = false;
    rt.vibStrength = 0;
    rt.vibStrengthFloat = 0;
    rt.vibPct = 0;
    rt.lastEmittedStrength = 0;
  }

  _finishHunt(nowMs, reason, winner) {
    const rt = this.rt;
    const cfg = this.cfg;
    rt.activeJam = '';
    rt.jamShockPending = [];
    rt.jamEndsAtMs = 0;
    rt.pulseActive = false;
    rt.pulseEndsAtMs = 0;
    rt.lastPulseStartMs = 0;
    rt.caughtArmedAtMs = 0;
    rt.caughtPendingAtMs = 0;
    rt.winner = winner || null;
    rt.huntEndReason = reason || '';
    rt.entryArmed = false;
    this._log('info', `狩猎结束（${reason}）`, nowMs, { event: 'hunt-end', reason, winner });
    if (winner === 's' && cfg.punishSec > 0 && cfg.punishMaxShocks > 0) {
      this._stopOutputs(nowMs);
      rt.phase = PHASE.PUNISH;
      rt.punishEndsAtMs = nowMs + cfg.punishSec * 1000;
      rt.punishCount = 0;
      rt.lastPunishShockAtMs = 0;
      rt.zone = null;
      this._log('info', '进入惩罚环节', nowMs, { event: 'phase', phase: PHASE.PUNISH });
    } else {
      this._enterGather(nowMs, reason);
    }
  }

  _enterGather(nowMs, reason) {
    const rt = this.rt;
    const cfg = this.cfg;
    this._stopOutputs(nowMs);
    rt.shockActive = false;
    rt.shockSource = '';
    rt.shockEndsAtMs = 0;
    rt.activeJam = '';
    rt.jamShockPending = [];
    rt.jamEndsAtMs = 0;
    rt.pulseActive = false;
    rt.pulseEndsAtMs = 0;
    rt.lastPulseStartMs = 0;
    rt.caughtArmedAtMs = 0;
    rt.caughtPendingAtMs = 0;
    this._sendLockCommand(true, nowMs, 'gather');
    this._effects.push({ type: 'device.stop-all' });
    rt.locked = false;
    rt.pendingLock = false;
    rt.pausedUnlocked = false;
    rt.lockNeedsRelock = false;
    rt.lockWarning = null;
    rt.phase = PHASE.GATHER;
    rt.paused = false;
    rt.pauseStartedAtMs = 0;
    rt.pausedBy = '';
    rt.gatherEndsAtMs = cfg.gatherMaxMin > 0 ? nowMs + cfg.gatherMaxMin * 60000 : 0;
    rt.gatherReason = reason || '';
    rt.sharePositions = true;
    rt.zone = null;
    rt.gpsStaleTimeout = false;
    if (rt.nearActive) rt.nearSinceMs = nowMs;
    this._log('info', '进入集合阶段', nowMs, { event: 'phase', phase: PHASE.GATHER, reason: reason || '' });
  }

  _endGather(nowMs, reason) {
    const rt = this.rt;
    this._effects.push({ type: 'device.stop-all' });
    this._sendLockCommand(true, nowMs, 'gather-end');
    rt.phase = PHASE.ENDED;
    rt.running = false;
    rt.ended = true;
    rt.paused = false;
    rt.pausedBy = '';
    rt.pausedUnlocked = false;
    rt.endedAtMs = nowMs;
    rt.endReason = reason || 'gathered';
    rt.sharePositions = false;
    rt.gatherEndsAtMs = 0;
    rt.locked = false;
    rt.pendingLock = false;
    rt.lockNeedsRelock = false;
    rt.lockWarning = null;
    rt.zone = null;
    rt.nearActive = false;
    rt.nearSinceMs = 0;
    rt.caughtArmedAtMs = 0;
    rt.caughtPendingAtMs = 0;
    rt.activeJam = '';
    rt.jamShockPending = [];
    rt.pulseActive = false;
    rt.lastPulseStartMs = 0;
    // 隐私：结束清空位置记录
    rt.mPos = null;
    rt.sPos = null;
    rt.posBuf = { m: {}, s: {} };
    rt.posHistory = [];
    rt.distSamples = [];
    rt.smoothedDistM = null;
    rt.fenceCenter = null;
    rt.scanLast = null;
    rt.scanPing = null;
    rt.fencePing = null;
    rt.gpsStale = false;
    rt.gpsStaleWho = '';
    rt.gpsStaleTimeout = false;
    rt.gpsStaleSinceMs = 0;
    rt.gpsFreezeAtMs = 0;
    this._log('info', `集合结束（${rt.endReason}）`, nowMs, { event: 'gather-end', reason: rt.endReason });
  }

  // ---- 暂停 / 恢复 ----

  _pauseInternal(nowMs, by) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (rt.paused) return;
    rt.paused = true;
    rt.pauseStartedAtMs = nowMs;
    rt.pausedBy = by || 'host';
    this._effects.push({ type: 'device.stop-strength', role: 'toy' });
    this._effects.push({ type: 'device.shock-stop', role: 'shock' });
    if (rt.shockActive) rt.shockOffSinceMs = nowMs;
    rt.shockActive = false;
    rt.shockSource = '';
    rt.shockEndsAtMs = 0;
    rt.vibActive = false;
    rt.vibStrength = 0;
    rt.vibStrengthFloat = 0;
    rt.vibPct = 0;
    rt.lastEmittedStrength = 0;
    rt.pulseActive = false;
    rt.pulseEndsAtMs = 0;
    rt.lastPulseStartMs = 0;
    rt.nextPulseAtMs = 0;
    if (cfg.unlockOnPause && rt.locked) {
      this._sendLockCommand(true, nowMs, 'pause');
      rt.locked = false;
      rt.lockNeedsRelock = false;
      rt.pausedUnlocked = true;
    }
    this._log('info', by === 'm' ? 'M 请求暂停' : '已暂停', nowMs, { event: 'pause', by: rt.pausedBy, phase: rt.phase });
  }

  _resumeInternal(nowMs, by) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (!rt.paused) return;
    const dt = Math.max(0, nowMs - (rt.pauseStartedAtMs || nowMs));
    rt.paused = false;
    rt.pauseStartedAtMs = 0;
    rt.pausedBy = '';
    this._shiftTimers(dt);
    rt.lastSmoothAtMs = nowMs;
    rt.fenceFreezeAtMs = 0;
    rt.shockOffSinceMs = nowMs;
    if (rt.phase === PHASE.HUNT) {
      rt.lastDistanceShockAtMs = nowMs;
      rt.lastOutShockAtMs = nowMs;
      rt.shockRangeActive = false;
    }
    if (rt.gpsStale) rt.gpsFreezeAtMs = nowMs;
    if (rt.pausedUnlocked) {
      rt.pausedUnlocked = false;
      const lowBattery = this._anyLockLowBattery();
      if (by === 'pause-timeout') {
        // 暂停超时自动恢复：不自动重新上锁，保持开锁并等 M 手动上锁
        rt.locked = false;
        rt.lockNeedsRelock = cfg.useLock !== false;
        rt.lockWarning = lowBattery ? 'low-battery' : (rt.lockNeedsRelock ? 'manual-relock' : null);
        this._log('warn', '暂停超时自动恢复：自动锁保持打开，等待 M 手动重新上锁', nowMs, {
          event: 'lock', locked: false, reason: 'manual-relock',
        });
      } else if (cfg.useLock !== false && !lowBattery) {
        rt.locked = true;
        rt.lockNeedsRelock = false;
        rt.lockWarning = null;
        this._sendLockCommand(false, nowMs, 'resume');
        this._log('info', '恢复：自动锁重新上锁', nowMs, { event: 'lock', locked: true });
      }
    }
    this._log('info', by === 'pause-timeout' ? '暂停超时自动恢复' : '已继续', nowMs, { event: 'resume', by });
  }

  _shiftTimers(dt) {
    if (!(dt > 0)) return;
    const rt = this.rt;
    const add = (v) => (v > 0 ? v + dt : v);
    rt.hideEndsAtMs = add(rt.hideEndsAtMs);
    rt.huntEndsAtMs = add(rt.huntEndsAtMs);
    rt.punishEndsAtMs = add(rt.punishEndsAtMs);
    rt.gatherEndsAtMs = add(rt.gatherEndsAtMs);
    rt.scanCooldownUntilMs = add(rt.scanCooldownUntilMs);
    rt.jamVibeCooldownUntilMs = add(rt.jamVibeCooldownUntilMs);
    rt.jamShockCooldownUntilMs = add(rt.jamShockCooldownUntilMs);
    rt.caughtCooldownUntilMs = add(rt.caughtCooldownUntilMs);
    rt.caughtArmedAtMs = add(rt.caughtArmedAtMs);
    rt.caughtPendingAtMs = add(rt.caughtPendingAtMs);
    if (rt.activeJam) {
      rt.jamEndsAtMs = add(rt.jamEndsAtMs);
      rt.jamVibeNextChangeAtMs = add(rt.jamVibeNextChangeAtMs);
      rt.jamShockPending = rt.jamShockPending.map((t) => t + dt);
    }
    rt.pulseEndsAtMs = add(rt.pulseEndsAtMs);
    rt.lastPulseStartMs = add(rt.lastPulseStartMs);
    rt.nextPulseAtMs = add(rt.nextPulseAtMs);
    rt.shockEndsAtMs = add(rt.shockEndsAtMs);
    rt.shockOffSinceMs = add(rt.shockOffSinceMs);
    rt.lastDistanceShockAtMs = add(rt.lastDistanceShockAtMs);
    rt.lastOutShockAtMs = add(rt.lastOutShockAtMs);
    rt.outSinceMs = add(rt.outSinceMs);
    rt.outLoseAtMs = add(rt.outLoseAtMs);
    rt.lastPunishShockAtMs = add(rt.lastPunishShockAtMs);
    // 不后移 mPos/sPos/posHistory 的时间戳：位置新鲜度按真实时间算，暂停久了即判 GPS 失效
    if (rt.gpsStaleSinceMs > 0) rt.gpsStaleSinceMs += dt;
    if (rt.nearSinceMs > 0) rt.nearSinceMs += dt;
  }

  // ---- 宿主唤醒 ----

  _nextWake(nowMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (!rt.running || rt.paused || rt.phase === PHASE.ENDED || rt.phase === PHASE.IDLE) return null;
    const times = [];
    const push = (t) => {
      if (Number.isFinite(t) && t > nowMs) times.push(t);
    };
    if (rt.gpsStale) {
      if (rt.gpsStaleSinceMs > 0) push(rt.gpsStaleSinceMs + GPS_STALE_END_MS);
      push(nowMs + 500);
    }
    if (rt.shockOffSinceMs > 0) push(rt.shockOffSinceMs + this._shockMinGapMs());
    for (const entry of this._lockEntries()) {
      if (entry.unconfirmed && entry.lastCommandAtMs > 0) push(entry.lastCommandAtMs + LOCK_RETRY_MS);
    }
    if (rt.phase === PHASE.HIDING) push(rt.hideEndsAtMs);
    if (rt.phase === PHASE.HUNT) {
      push(rt.huntEndsAtMs);
      if (rt.shockActive) push(rt.shockEndsAtMs);
      if (rt.activeJam) {
        push(rt.jamEndsAtMs);
        if (rt.activeJam === 'vibe') push(rt.jamVibeNextChangeAtMs);
        if (rt.jamShockPending.length) push(rt.jamShockPending[0]);
      }
      if (rt.pulseActive) push(rt.pulseEndsAtMs);
      else if (rt.zone === 'far') push(rt.nextPulseAtMs);
      push(rt.lastSmoothAtMs + SMOOTH_INTERVAL_MS);
      if (rt.mPos) push(rt.mPos.ts + cfg.gpsStaleSec * 1000 + 1);
      if (rt.sPos) push(rt.sPos.ts + cfg.gpsStaleSec * 1000 + 1);
      if (rt.gpsStale) push(nowMs + 500);
      if (rt.outOfBounds) {
        push(rt.outLoseAtMs);
        push(rt.lastOutShockAtMs + cfg.outOfBoundsShockIntervalSec * 1000);
      }
      if (rt.shockRangeActive && rt.smoothedDistM != null) {
        const lim = this._limits();
        if (rt.smoothedDistM < lim.continuous) {
          const interval = Math.max(1, rt.smoothedDistM < lim.near ? cfg.nearShockIntervalSec : cfg.farShockIntervalSec) * 1000;
          push(rt.lastDistanceShockAtMs + interval);
        }
      }
      if (rt.caughtArmedAtMs > 0) push(rt.caughtArmedAtMs + cfg.caughtNearSec * 1000);
      if (rt.caughtPendingAtMs > 0) push(rt.caughtPendingAtMs + CONFIRM_CAUGHT_TIMEOUT_MS);
    }
    if (rt.phase === PHASE.PUNISH) push(rt.punishEndsAtMs);
    if (rt.phase === PHASE.GATHER) {
      if (rt.gatherEndsAtMs > 0) push(rt.gatherEndsAtMs);
      if (rt.nearActive) push(rt.nearSinceMs + cfg.caughtNearSec * 1000);
    }
    if (!times.length) return null;
    let min = times[0];
    for (const t of times) {
      if (t < min) min = t;
    }
    return min;
  }
}

const ANYTIME_PARAMS = new Set(['vibeMaxPct', 'shockEnabled', 'shockVoltage', 'runGuard']);
const S_ONLY_ACTIONS = new Set(['scan', 'jam-vibe', 'jam-shock', 'caught', 'punish-shock']);
const M_ONLY_ACTIONS = new Set([
  'set-shock-enabled',
  'set-shock-level',
  'set-vibe-max',
  'set-run-guard',
  'request-pause',
  'request-resume',
  'confirm-caught',
  'lock',
  'stop',
]);

module.exports = {
  RadarHuntCore,
  GAME_ID,
  VERSION,
  TITLE,
  PARAMS,
  DEFAULT_PARAMS,
  DEVICE_SLOTS,
  PHASE,
  MAX_VOLTAGE_HARD,
  haversineMeters,
  bearingDeg,
  defaultParams,
};
