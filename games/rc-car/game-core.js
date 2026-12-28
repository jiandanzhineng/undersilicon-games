// 遥控车 — 分离式游戏核心（纯逻辑，宿主后端加载）
// 契约：docs/architecture/split-game-contract.md；设计：docs/plans/2026-10-26-rc-car-game.md；
// 规则：docs/adr/2026-10-26-rc-car-game-rules.md。
// 本文件不碰 DOM / 计时器 / 网络 / 文件；时间只来自 nowMs，随机只用注入的 random()（本玩法暂不用随机）。
//
// 事件（宿主 → 核心，manifest 声明 "events":"v2"）：
//   { type:'device-property', role:'imu', name:'quat'|'accel'|'gyro', value:'<hex>', seed? }
//   { type:'device-property', role:'imu', name:'mag_accuracy', value:0..3, seed? }
//   { type:'device-property', role:'sensor', name:'pressure'|'sphincterPressure', value:number, seed? }
//   { type:'device-event', role, deviceId, name:'disconnected', payload:{} }
// 宿主按属性名转发，同一设备映射到多个角色时 role 只带一个，所以这里按 name 判断（契约第 3 节）。
// 开局补发的事件带 seed:true：只作为基线/状态，不触发违规判定。
// 姿态解码移植 frontend/src/utils/dan01Attitude.ts：quat int16×1/32768 归一化，
// accel int16×0.00478515625 m/s²，gyro int16×0.0625 °/s，小端十六进制。

const GAME_ID = 'rc-car';
const VERSION = '1.0.15';
const TITLE = '遥控车';

const LOG_LIMIT = 20;
const MOTION_WINDOW_MS = 1000;      // 动作能量统计窗口
const HEADING_SMOOTH_WINDOW_MS = 600; // 直线移动跑偏判定的航向平滑窗口
const HEADING_HISTORY_MIN_INTERVAL_MS = 200; // 指令航向历史最小采样间隔
const HEADING_HISTORY_EXTRA_MS = 1000; // 航向历史在判定窗口外多保留的余量
const OFF_HEADING_WINDOW_MIN_MS = 2000; // 朝向偏离滑动窗口下限（反应时间更短时按 2 秒算）
const MAX_HEADING_SAMPLES = 60;     // 约 3 秒 @50ms
const HOLD_KEEPALIVE_MS = 1200;     // 按住指令重发超时（契约 1200ms）
const IMU_OFFLINE_MS = 2000;        // IMU 无数据多久视为离线
const ACTIVITY_TURN_WINDOW_MS = 1000; // 测试面板状态估计：转向看最近 1 秒航向变化
const ACTIVITY_TURN_DEG = 8;        // 最近 1 秒航向变化达到多少度算在转
const SENSOR_WAIT_MS = 2000;        // 附加规则开启后等 sensor 数据的额外时长（calibSec 之后）
const PRESSURE_BASELINE_MS = 1000;  // 校准后才有压力数据时，用这段时长内的样本平均作基线
const ADDON_NO_SENSOR_MS = 3000;    // 校准结束后多久仍无压力数据 → addon.state = no-sensor
const MAX_YAW_JUMP_DEG = 90;        // 单帧转角最大合理跳变上限
const MAX_YAW_RATE_DPS = 360;       // 合理最大偏航角速度 (°/s)，用于按 dt 限速
const MIN_YAW_JUMP_LIMIT_DEG = 25;  // 短 dt 下的单帧跳变门限下限
const HEADING_MAX_DT_MS = IMU_OFFLINE_MS; // 与 IMU 在线超时对齐，避免稀疏在线帧恢复死锁
const HEADING_RECOVER_FRAMES = 6;   // 异常/低磁精度恢复滞回所需连续稳定帧数
const HEADING_TILT_FREEZE_RATE_DPS = 260;  // 倾角突变冻结门限 (°/s)，正常爬行晃动约 100~150°/s
const HEADING_TILT_FREEZE_MIN_DEG = 15;    // 短 dt 下的倾角冻结下限
const HEADING_TILT_SETTLED_RATE_DPS = 200; // 恢复滞回时的倾角稳定门限 (°/s)
const HEADING_TILT_SETTLED_MIN_DEG = 10;   // 短 dt 下的倾角稳定下限
const HEADING_TWIST_NORM_MIN = 0.25;     // Swing-Twist Z 分量接近 180° 奇点门限
const HEADING_REANCHOR_TWIST_NORM = 0.4; // 姿态稳定且离锚点较远时主动无损重锚
const MAG_ACCURACY_MIN_OK = 2;      // 磁力计精度 0~3：<2 视为强磁干扰或未校准
const GRAVITY_LP_ALPHA = 0.2;       // 传感器系加速度低通系数（无 quat 时兜底）
const MAX_MOTION_SAMPLES = 240;     // 约 12 秒 @50ms
const MAX_CALIB_SAMPLES = 400;
const MANUAL_SHOCK_COOLDOWN_MS = 1000;
const PRESSURE_STALL_MS = 10000;         // 压力读数多久几乎不变视为可能没接好
const PRESSURE_STALL_DELTA_KPA = 0.05;   // 10 秒内变化小于此值视为几乎不变
const HEALTH_LOG_MIN_INTERVAL_MS = 5000; // 同类传感器健康日志最小间隔
const JUDGE_PASS_LOG_INTERVAL_MS = 2000; // 同一判定通过日志最小间隔
const COMMAND_IGNORE_LOG_INTERVAL_MS = 2000; // 同类忽略指令日志最小间隔
const STATE_LOG_INTERVAL_MS = 5000; // 状态摘要日志最小间隔（不参与唤醒调度）
const RECALIB_TILT_DEG = 120;       // 相对校准基准倾角超过此值视为基准失效（提示重新校准，不电击）
const RECALIB_TILT_HOLD_MS = 1000;  // 超过阈值持续多久才确认（过滤单帧突跳）
const QUAT_SCALE = 1 / 32768;
const ACCEL_SCALE = 0.00478515625;
const GYRO_SCALE = 0.0625;

const PHASE = {
  WAIT_CALIB: 'WAIT_CALIB',
  COUNTDOWN: 'COUNTDOWN',
  CALIBRATING: 'CALIBRATING',
  STOPPED: 'STOPPED',
  MOVING: 'MOVING',
  TURNING: 'TURNING',
  POSTURE: 'POSTURE',
};

const POSTURE = {
  PRONE: 'prone',
  STANDING: 'standing',
};

const CMD_TEXT = {
  forward: '前进',
  backward: '后退',
  left: '左转',
  right: '右转',
  stand: '立起来',
  prone: '爬下',
};

const DRIVE_CMDS = new Set(['forward', 'backward']);
const TURN_CMDS = new Set(['left', 'right']);
const POSTURE_CMDS = new Set(['stand', 'prone']);
const CMD_SET = new Set(['forward', 'backward', 'left', 'right', 'stand', 'prone']);

// 与 index.html 内联 manifest 的 params 一致（键 / 默认值 / 边界）
const PARAMS = [
  { key: 'durationMin', type: 'number', default: 15, min: 0, max: 180, step: 1, label: '游戏时长', unit: '分钟', group: 'core', description: '0 表示不限时' },
  { key: 'reactionSec', type: 'number', default: 3, min: 1, max: 10, step: 0.5, label: '反应时间', unit: '秒', group: 'core', description: '按下后给多久起步；转向窗口长度' },
  { key: 'turnDeg', type: 'number', default: 20, min: 5, max: 90, step: 1, label: '转向角度', unit: '°', group: 'core', description: '一个窗口内须累计转过的角度' },
  { key: 'calibSec', type: 'number', default: 3, min: 2, max: 10, step: 1, label: '校准时长', unit: '秒', group: 'core', description: '开局保持静止采集基线的时长' },
  { key: 'calibCountdownSec', type: 'number', default: 5, min: 0, max: 15, step: 1, label: '校准倒计时', unit: '秒', group: 'core', description: '点开始校准后，等几秒再开始采集，留时间趴好' },
  { key: 'voiceEnabled', type: 'boolean', default: true, label: '语音播报', group: 'core', description: '执行端是否播放口令语音' },
  { key: 'testMode', type: 'boolean', default: false, label: '测试模式', group: 'core', description: '只预测动作，不发口令、不判违规、不电击', required: false },
  { key: 'motionAccelStd', type: 'number', default: 0.15, min: 0.05, max: 5, step: 0.05, label: '动作加速度阈值', unit: 'm/s²', group: 'difficulty', description: '加速度模长标准差超过基线多少算在动', required: false },
  { key: 'motionGyroDps', type: 'number', default: 20, min: 2, max: 200, step: 1, label: '动作角速度阈值', unit: '°/s', group: 'difficulty', description: '角速度均值超过基线多少算在动', required: false },
  { key: 'headingTolerance', type: 'number', default: 35, min: 10, max: 90, step: 1, label: '朝向容差', unit: '°', group: 'difficulty', description: '前进/后退时允许在短时间窗口内偏离参考朝向的角度（窗口取反应时间与 2 秒的较大值）', required: false },
  { key: 'stopGraceSec', type: 'number', default: 1.5, min: 0.5, max: 5, step: 0.5, label: '停止缓冲', unit: '秒', group: 'difficulty', description: '喊停后仍允许动的缓冲时间', required: false },
  { key: 'postureSec', type: 'number', default: 4, min: 1, max: 15, step: 0.5, label: '起趴时限', unit: '秒', group: 'difficulty', description: '立起来或爬下口令的完成时限', required: false },
  { key: 'standAngleDeg', type: 'number', default: 55, min: 35, max: 85, step: 1, label: '直立判定角', unit: '°', group: 'difficulty', description: '相对趴姿重力方向夹角达到多少度算站直', required: false },
  { key: 'proneAngleDeg', type: 'number', default: 25, min: 10, max: 45, step: 1, label: '趴下判定角', unit: '°', group: 'difficulty', description: '相对趴姿重力方向夹角回到多少度以内算趴好', required: false },
  { key: 'shockVoltage', type: 'number', default: 10, min: 0, max: 100, step: 1, label: '起始电压', unit: 'V', group: 'punish', description: '1 档电击电压；高于最高电压时按最高电压算' },
  { key: 'voltageStep', type: 'number', default: 5, min: 0, max: 50, step: 1, label: '每档增量', unit: 'V', group: 'punish', description: '每升一档增加的电压；0 表示不升压，只有 1 档' },
  { key: 'maxVoltage', type: 'number', default: 40, min: 0, max: 100, step: 1, label: '最高电压', unit: 'V', group: 'punish', description: '电压上限，同时决定档位数量' },
  { key: 'shockDurationMs', type: 'number', default: 1000, min: 100, max: 5000, step: 100, label: '电击时长', unit: 'ms', group: 'punish', description: '每次电击持续时间' },
  { key: 'escalation', type: 'boolean', default: true, label: '逐级加强', group: 'punish', description: '违规升档、连续完成降档' },
  { key: 'deescalateAfter', type: 'number', default: 5, min: 1, max: 50, step: 1, label: '降档完成数', unit: '条', group: 'punish', description: '连续完成多少条指令降一档' },
  { key: 'addonMode', type: 'number', default: 0, min: 0, max: 2, label: '附加规则', group: 'device', device: 'sensor', description: '0 无 / 1 提肛 / 2 寸止' },
  { key: 'pelvicDelta', type: 'number', default: 3, min: 0.5, max: 30, step: 0.5, label: '提肛压力增量', unit: 'kPa', group: 'device', device: 'sensor', description: '压力须高于基线多少' },
  { key: 'pelvicGraceSec', type: 'number', default: 2, min: 0.5, max: 10, step: 0.5, label: '提肛宽限', unit: '秒', group: 'device', device: 'sensor', description: '压力不达标多久判违规' },
  { key: 'pelvicOnlyMoving', type: 'boolean', default: false, label: '仅移动时要求', group: 'device', device: 'sensor', description: '只在移动/转向时检查提肛压力' },
  { key: 'edgingMid', type: 'number', default: 8, min: 0, max: 100, step: 0.5, label: '寸止中间压力', unit: 'kPa', group: 'device', device: 'sensor', description: '达到即进入中段' },
  { key: 'edgingCritical', type: 'number', default: 15, min: 0, max: 150, step: 0.5, label: '寸止临界压力', unit: 'kPa', group: 'device', device: 'sensor', description: '达到即电击' },
  { key: 'turnInvert', type: 'boolean', default: false, label: '转向反向', group: 'advanced', description: '左右转向反了时打开', required: false },
];

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function toFinite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round1(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : 0;
}

function round2(value) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

function round4(value) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n * 10000) / 10000;
  return rounded === 0 ? 0 : rounded;
}

function roundVec4(value) {
  if (!Array.isArray(value) || value.length < 3) return null;
  const out = value.slice(0, 3).map(round4);
  return out.every((n) => n != null) ? out : null;
}

function parseCalibVector(raw) {
  if (!Array.isArray(raw) || raw.length !== 3) return null;
  const nums = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return null;
    nums.push(item);
  }
  if (!(Math.hypot(nums[0], nums[1], nums[2]) > 0.5)) return null;
  return normalize3(nums);
}

// 校验并规范化页面提供的上次校准数据（offer-saved-calib）
function parseSavedCalibration(raw) {
  if (!isPlainObject(raw) || raw.version !== 1) return null;
  const savedAtMs = toFinite(raw.savedAtMs);
  if (savedAtMs == null || savedAtMs <= 0) return null;
  const accelStd = toFinite(raw.accelStd);
  const gyroMean = toFinite(raw.gyroMean);
  if (accelStd == null || accelStd < 0 || gyroMean == null || gyroMean < 0) return null;
  const quatGravity = parseCalibVector(raw.quatGravity);
  if (!quatGravity) return null;
  const gravity = parseCalibVector(raw.gravity);
  if (raw.gravity != null && !gravity) return null;
  return {
    version: 1,
    savedAtMs,
    quatGravity,
    gravity,
    accelStd: round4(accelStd),
    gyroMean: round4(gyroMean),
  };
}

function fmtFixed(value, digits = 1) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits) : '--';
}

// 违规原因里的角度：整数就不带小数，否则保留 1 位
function fmtAngleShort(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '--';
  return String(Math.round(n * 10) / 10);
}

// 实际角度显示：四舍五入后仍要能看出与要求的大小关系（under=不足，over=超出）
function fmtAngleSide(value, limit, side) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '--';
  const limitShown = Number(fmtAngleShort(limit));
  if (!Number.isFinite(limitShown)) return fmtAngleShort(n);
  let text = fmtAngleShort(n);
  for (let decimals = 2; decimals <= 6; decimals += 1) {
    const shown = Number(text);
    const ok = side === 'under' ? shown < limitShown : shown > limitShown;
    if (ok) break;
    const factor = Math.pow(10, decimals);
    text = String(Math.round(n * factor) / factor);
  }
  return text;
}

function mean(rows) {
  if (!rows.length) return 0;
  return rows.reduce((sum, value) => sum + value, 0) / rows.length;
}

function stdDev(rows) {
  if (!rows.length) return 0;
  const avg = mean(rows);
  return Math.sqrt(mean(rows.map((value) => (value - avg) * (value - avg))));
}

function defaultParams() {
  const out = {};
  for (const spec of PARAMS) out[spec.key] = spec.default;
  return out;
}

function normalizeNumber(raw, spec) {
  const n = toFinite(raw);
  if (n == null) return null;
  // 与配置页一致只限制 min/max，不按步长取整
  return clamp(n, spec.min, spec.max);
}

// 移植 dan01Attitude.decodeInt16Hex：小端 int16 × 比例
function decodeInt16Hex(value, count, scale) {
  if (typeof value !== 'string' || value.length !== count * 4 || !/^[0-9a-f]+$/i.test(value)) {
    return null;
  }
  const result = [];
  for (let index = 0; index < count; index += 1) {
    const offset = index * 4;
    const low = Number.parseInt(value.slice(offset, offset + 2), 16);
    const high = Number.parseInt(value.slice(offset + 2, offset + 4), 16);
    const unsigned = low | (high << 8);
    const signed = unsigned >= 0x8000 ? unsigned - 0x10000 : unsigned;
    result.push(signed * scale);
  }
  return result;
}

function decodeQuat(value) {
  const raw = decodeInt16Hex(value, 4, QUAT_SCALE);
  if (!raw) return null;
  const norm = Math.hypot(raw[0], raw[1], raw[2], raw[3]);
  if (!(norm > 0.0001)) return null;
  return { w: raw[0] / norm, x: raw[1] / norm, y: raw[2] / norm, z: raw[3] / norm };
}

// 兼容测试/调试直接给数组（已经是换算后的物理量）
function decodeVector(value, count, scale) {
  if (Array.isArray(value)) {
    if (value.length < count) return null;
    const nums = value.slice(0, count).map(Number);
    return nums.every(Number.isFinite) ? nums : null;
  }
  return decodeInt16Hex(value, count, scale);
}

function quatConj(q) {
  return { w: q.w, x: -q.x, y: -q.y, z: -q.z };
}

function quatMul(a, b) {
  return {
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  };
}

function rotateVec(q, v) {
  const pure = { w: 0, x: v[0], y: v[1], z: v[2] };
  const out = quatMul(quatMul(q, pure), quatConj(q));
  return [out.x, out.y, out.z];
}

function normalize3(v) {
  const n = Math.hypot(v[0], v[1], v[2]);
  if (!(n > 1e-9)) return null;
  return [v[0] / n, v[1] / n, v[2] / n];
}

function alignQuatHemisphere(qPrev, qNew) {
  if (!qPrev || !qNew) return qNew;
  const dot = qPrev.w * qNew.w + qPrev.x * qNew.x + qPrev.y * qNew.y + qPrev.z * qNew.z;
  return dot < 0 ? { w: -qNew.w, x: -qNew.x, y: -qNew.y, z: -qNew.z } : qNew;
}

// 由机体到世界（world +Z 向上）的单位四元数反推机体系下的单位重力（向上）方向
function gravityFromQuat(q) {
  if (!q) return null;
  return normalize3(rotateVec(quatConj(q), [0, 0, 1]));
}

function vecAngleDeg(a, b) {
  if (!a || !b) return 0;
  const ua = normalize3(a);
  const ub = normalize3(b);
  if (!ua || !ub) return 0;
  const dot = clamp(ua[0] * ub[0] + ua[1] * ub[1] + ua[2] * ub[2], -1, 1);
  return (Math.acos(dot) * 180) / Math.PI;
}

function unwrapAngleDeg(prevDeg, rawDeg) {
  let diff = rawDeg - prevDeg;
  while (diff > 180) diff -= 360;
  while (diff < -180) diff += 360;
  return prevDeg + diff;
}

// 相对锚点四元数 qAnchor 的世界系 +Z 轴 Swing-Twist 偏航角（度，[-180, 180]）。
// qNew = qRel * qAnchor，绕世界 +Z 轴的 twist 分量为 (qRel.w, 0, 0, qRel.z)。
// 左转（俯视逆时针）为正；接近 180° 翻转奇点时 twistNorm 趋近 0，调用方应冻结或重锚。
function relativeYawZDeg(qAnchor, qNew) {
  if (!qAnchor || !qNew) return null;
  let qr = quatMul(qNew, quatConj(qAnchor));
  if (qr.w < 0) qr = { w: -qr.w, x: -qr.x, y: -qr.y, z: -qr.z };
  const twistNorm = Math.hypot(qr.w, qr.z);
  if (!(twistNorm > 1e-9)) return { deg: 0, twistNorm: 0 };
  const deg = (2 * Math.atan2(qr.z, qr.w) * 180) / Math.PI;
  return { deg, twistNorm };
}

// 相邻两帧的世界系相对旋转（qNew * qPrev^-1）→ 旋转矢量在竖直轴上的投影，单位度。
// 保留导出供纯函数测试与工具使用。
// 四元数 w<0 时整体取反（最短弧），单帧跳变 > MAX_YAW_JUMP_DEG 返回 null（忽略）。
// 轴朝上（world +Z）时，正角度 = 从上往下看的逆时针 = 左转。
function yawDeltaDeg(qPrev, qNew, axis) {
  if (!qPrev || !qNew) return null;
  let dq = quatMul(qNew, quatConj(qPrev));
  if (dq.w < 0) dq = { w: -dq.w, x: -dq.x, y: -dq.y, z: -dq.z };
  const len = Math.hypot(dq.x, dq.y, dq.z);
  if (!(len > 1e-9)) return 0;
  const angle = 2 * Math.atan2(len, dq.w);
  const unit = normalize3(Array.isArray(axis) ? axis : [0, 0, 1]) || [0, 0, 1];
  const dot = (dq.x * unit[0] + dq.y * unit[1] + dq.z * unit[2]) / len;
  const delta = (angle * dot * 180) / Math.PI;
  if (Math.abs(delta) > MAX_YAW_JUMP_DEG) return null;
  return delta;
}

// 一句话：同一 tick 里只保留最重要的一条 prompt（violation > cmd_* > 其它），
// 但每次发 prompt 都会递增 seq，页面按 seq 变化决定是否播报。
function promptPriority(key) {
  if (key === 'violation') return 3;
  if (key.indexOf('cmd_') === 0) return 2;
  return 1;
}

class RcCarCore {
  constructor({ params, random } = {}) {
    this.random = typeof random === 'function' ? random : () => 0.5;
    this.cfg = defaultParams();
    // 开局参数不严格：单个非法值只回落默认值，不整体报错（契约：setParams 不崩）
    const initial = this._applyParams(params || {}, false);
    if (!initial.error) this.cfg = initial.values;
    this._effects = [];
    this._turnLogs = [];
    this._resetRuntime(0);
  }

  // ---- 生命周期 ----

  start(nowMs) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (this.rt.running) return this._fail('ALREADY_RUNNING', '游戏已在运行');
    this._resetRuntime(nowMs);
    const rt = this.rt;
    rt.running = true;
    rt.paused = false;
    rt.ended = false;
    rt.startedAtMs = nowMs;
    rt.endTimeMs = this.cfg.durationMin > 0 ? nowMs + this.cfg.durationMin * 60000 : 0;
    // 1.0.11：开局不自动校准，等 B 端趴好并主动点「开始校准」再倒计时、采集基线
    rt.phase = PHASE.WAIT_CALIB;
    rt.calibEndMs = 0;
    rt.calibCountdownEndMs = 0;
    rt.level = 1;
    rt.manualShockReadyAtMs = nowMs;
    rt.stateLogAtMs = nowMs;
    this._effects.push({ type: 'device.set-report-delay', role: 'imu', ms: 50 });
    if (this.cfg.addonMode > 0) {
      // 附加规则读括约肌压力：与 pressure-edging-v2 一致把上报间隔压到 100ms。
      // 没映射 sensor 角色时宿主 _invokeMapped 拿到空列表直接返回，不会报错。
      this._effects.push({ type: 'device.set-report-delay', role: 'sensor', ms: 100 });
    }
    this._effects.push({ type: 'device.shock-stop', role: 'punish' });
    const addonLabel = this.cfg.addonMode === 0 ? '无' : (this.cfg.addonMode === 1 ? '提肛' : '寸止');
    const startVoltage = Math.min(this.cfg.shockVoltage, this.cfg.maxVoltage);
    this._log(
      'info',
      `遥控车启动，等待校准（附加规则 ${addonLabel}，电压 ${startVoltage}-${this.cfg.maxVoltage}V 步进 ${this.cfg.voltageStep}V，反应 ${this.cfg.reactionSec}s）`,
      nowMs,
      {
        event: 'start',
        addonMode: this.cfg.addonMode,
        shockVoltage: this.cfg.shockVoltage,
        voltageStep: this.cfg.voltageStep,
        maxVoltage: this.cfg.maxVoltage,
        maxLevel: this._maxLevel(),
        reactionSec: this.cfg.reactionSec,
        turnDeg: this.cfg.turnDeg,
        calibSec: this.cfg.calibSec,
        calibCountdownSec: this.cfg.calibCountdownSec,
        durationMin: this.cfg.durationMin,
        shockDurationMs: this.cfg.shockDurationMs,
        escalation: !!this.cfg.escalation,
        calibEndMs: rt.calibEndMs,
      },
    );
    return this._ok(nowMs);
  }

  pause(nowMs) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (!this.rt.running) return this._fail('NOT_RUNNING', '游戏未运行');
    if (this.rt.paused) return this._ok(nowMs);
    this.rt.paused = true;
    // 暂停立即停掉正在进行的电击
    this._effects.push({ type: 'device.shock-stop', role: 'punish' });
    this._log('info', '已暂停', nowMs, {
      event: 'pause',
      action: 'pause',
      phase: this.rt.phase,
      cmd: this.rt.command ? this.rt.command.cmd : null,
      level: this.rt.level,
    });
    return this._ok(nowMs);
  }

  resume(nowMs) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (!this.rt.running) return this._fail('NOT_RUNNING', '游戏未运行');
    if (!this.rt.paused) return this._fail('NOT_PAUSED', '游戏未暂停');
    const rt = this.rt;
    rt.paused = false;
    // 暂停期间不计时：恢复后按当前状态重新起算窗口，避免一恢复就按过期的截止时间判违规。
    // 总时长（endTimeMs）与其他宿主核心一致，不顺延。
    rt.motionSamples = [];
    rt.addonBelowSinceMs = 0;
    if (rt.phase === PHASE.COUNTDOWN) {
      // 暂停期间倒计时不计时：继续后重新倒计时（与 CALIBRATING 一致）
      rt.calibCountdownEndMs = nowMs + Math.max(0, this.cfg.calibCountdownSec) * 1000;
      rt.calibAccel = [];
      rt.calibAccelVecs = [];
      rt.calibQuatGravityVecs = [];
      rt.calibGyro = [];
      rt.calibPressure = [];
    } else if (rt.phase === PHASE.CALIBRATING) {
      rt.calibEndMs = nowMs + Math.max(1, this.cfg.calibSec) * 1000;
      rt.calibAccel = [];
      rt.calibAccelVecs = [];
      rt.calibQuatGravityVecs = [];
      rt.calibGyro = [];
      rt.calibPressure = [];
    } else if (rt.command) {
      rt.command.windowRef = this._heading();
      if (DRIVE_CMDS.has(rt.command.cmd)) this._resetHeadingEpoch(nowMs, this._heading());
      const windowSec = POSTURE_CMDS.has(rt.command.cmd) ? this.cfg.postureSec : this.cfg.reactionSec;
      rt.command.deadlineMs = nowMs + Math.max(0, windowSec) * 1000;
      if (!rt.command.violated) rt.command.status = 'pending';
      if (rt.command.held) rt.command.lastPressMs = nowMs;
    } else if (rt.phase === PHASE.STOPPED) {
      rt.stoppedAtMs = nowMs;
      rt.stopCheckAtMs = nowMs + Math.max(0, this.cfg.stopGraceSec) * 1000;
    }
    this._log('info', '已继续', nowMs, {
      event: 'pause',
      action: 'resume',
      phase: rt.phase,
      cmd: rt.command ? rt.command.cmd : null,
      level: rt.level,
    });
    return this._ok(nowMs);
  }

  stop(nowMs, reason = 'stop') {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (!this.rt.running) return this._ok(nowMs);
    this._finish(nowMs, reason || 'stop');
    return this._ok(nowMs);
  }

  setParams(params) {
    this._beginTurn();
    if (!isPlainObject(params)) return this._fail('INVALID_PARAMS', '参数必须是对象');
    const previousDuration = this.cfg.durationMin;
    const previousMode = this.cfg.addonMode;
    const next = this._applyParams(params, true);
    if (next.error) return this._fail('INVALID_PARAMS', next.error);
    const changes = {};
    for (const spec of PARAMS) {
      if (next.values[spec.key] !== this.cfg[spec.key]) {
        changes[spec.key] = { from: this.cfg[spec.key], to: next.values[spec.key] };
      }
    }
    Object.assign(this.cfg, next.values);
    const rt = this.rt;
    if (rt.running && rt.endTimeMs && this.cfg.durationMin !== previousDuration) {
      // 与其它宿主 core 一致：运行中改时长顺延结束时间（0 表示不限时）
      if (this.cfg.durationMin > 0) rt.endTimeMs += (this.cfg.durationMin - previousDuration) * 60000;
      else rt.endTimeMs = 0;
    }
    rt.level = clamp(rt.level, 1, this._maxLevel());
    if (previousMode !== this.cfg.addonMode) this._resetAddon(rt.lastUpdateTs);
    const judging = rt.running && ![PHASE.WAIT_CALIB, PHASE.COUNTDOWN, PHASE.CALIBRATING].includes(rt.phase);
    if (changes.testMode && judging && this.cfg.testMode) {
      // 进入纯预测：结束当前指令和待结算检查，停掉正在输出的电击
      rt.command = null;
      rt.pendingCheck = null;
      rt.stopCheckAtMs = 0;
      rt.stoppedAtMs = 0;
      rt.phase = PHASE.STOPPED;
      rt.prompt = null;
      this._effects.push({ type: 'device.shock-stop', role: 'punish' });
    } else if (changes.testMode && judging) {
      // 退出纯预测：测试期间姿态、压力锁存、停止窗口都不可信，重新校准后再开始判罚
      this._recalibrate(rt.lastUpdateTs);
    }
    this._log('info', '参数已更新', rt.lastUpdateTs, {
      event: 'params',
      changes,
      level: rt.level,
      maxLevel: this._maxLevel(),
    });
    return this._ok(rt.lastUpdateTs);
  }

  action(name, payload, nowMs) {
    if (name === 'start') return this.start(nowMs);
    if (name === 'pause') return this.pause(nowMs);
    if (name === 'resume') return this.resume(nowMs);
    if (name === 'stop') return this.stop(nowMs, 'action');
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    if (!this.rt.running) return this._fail('NOT_RUNNING', '游戏未运行');
    const data = isPlainObject(payload) ? payload : {};
    if (this.cfg.testMode && ['press', 'press-ignored', 'release', 'shock'].includes(name)) return this._ok(nowMs);
    // 页面已判定按键无效：只记日志，不建立指令、不改状态、不出 effects（暂停中也允许记录）
    if (name === 'press-ignored') {
      const ignoredCmd = String(data.cmd || '');
      if (!CMD_SET.has(ignoredCmd)) return this._fail('INVALID_ACTION', '未知指令');
      const rawReason = String(data.reason || 'blocked').trim() || 'blocked';
      this._commandIgnored(nowMs, ignoredCmd, `ui-${rawReason}`);
      return this._ok(nowMs);
    }
    // 暂停中只接受松开，不接受方向键和手动电击
    if (this.rt.paused && name !== 'release') {
      if (name === 'press') {
        const pausedCmd = String(data.cmd || '');
        if (CMD_SET.has(pausedCmd)) this._commandIgnored(nowMs, pausedCmd, 'paused');
      }
      return this._fail('PAUSED', '游戏已暂停');
    }
    if (name === 'press') {
      const cmd = String(data.cmd || '');
      if (!CMD_SET.has(cmd)) return this._fail('INVALID_ACTION', '未知指令');
      // 校准期间按方向键忽略：不建指令、不发口令（否则校准永远不会完成）
      if (this.rt.phase === PHASE.WAIT_CALIB) {
        this._commandIgnored(nowMs, cmd, 'wait-calib');
        return this._ok(nowMs);
      }
      if (this.rt.phase === PHASE.CALIBRATING || this.rt.phase === PHASE.COUNTDOWN) {
        this._commandIgnored(nowMs, cmd, 'calibrating');
        return this._ok(nowMs);
      }
      // 姿态与校准基准相差过大（含疑似突跳帧）时先确认/暂缓，避免 _startCommand → _resolveStopCheck 直接判违规
      if (!this._checkCalibrationTilt(nowMs)) {
        this._commandIgnored(nowMs, cmd, 'calib-tilt');
        return this._ok(nowMs);
      }
      this._onPress(nowMs, cmd);
    } else if (name === 'release') {
      const cmd = String(data.cmd || '');
      if (!CMD_SET.has(cmd)) return this._fail('INVALID_ACTION', '未知指令');
      this._onRelease(nowMs, cmd);
    } else if (name === 'shock') {
      this._manualShock(nowMs);
    } else if (name === 'recalibrate') {
      this._recalibrate(nowMs);
    } else if (name === 'offer-saved-calib') {
      return this._offerSavedCalib(nowMs, data);
    } else if (name === 'use-saved-calib') {
      return this._useSavedCalib(nowMs);
    } else {
      return this._fail('UNKNOWN_ACTION', '未知操作');
    }
    return this._ok(nowMs);
  }

  // 宿主每 80ms 调一次；设备事件会触发一次即时 step（同一步内出电击意图）
  step({ nowMs, events } = {}) {
    this._beginTurn();
    if (!Number.isFinite(nowMs)) return this._fail('INVALID_TIME', 'nowMs 必须是有限数字');
    const rows = Array.isArray(events) ? events : [];
    const hasEvents = rows.some((event) => !!event && typeof event === 'object');
    if (!this.rt.running) {
      if (hasEvents) this._log('debug', '游戏未运行，忽略设备事件', nowMs);
      return this._ok(nowMs);
    }
    // 已映射设备断开：立即结束本局，由宿主复位全部映射设备
    if (rows.some((e) => e?.type === 'device-event' && ['disconnected', 'disconnect', 'offline'].includes(e.name))) {
      return this.stop(nowMs, 'disconnected');
    }
    if (hasEvents) this._applyEvents(nowMs, rows);
    this.rt.lastUpdateTs = nowMs;
    // 暂停：只记状态，不推进时间、不判定、不出电击
    if (!this.rt.paused) this._advance(nowMs);
    return this._ok(nowMs);
  }

  // 页面只渲染这份快照（键名按「接口约定 → snapshot」）
  snapshot() {
    const rt = this.rt;
    const nowMs = rt.lastUpdateTs || 0;
    const heading = this._heading();
    const tiltDeg = round1(this._tiltDeg());
    const motion = this._motionStats(nowMs);
    const command = rt.command
      ? {
        cmd: rt.command.cmd,
        held: !!rt.command.held,
        sinceMs: rt.command.sinceMs,
        deadlineMs: rt.command.deadlineMs,
        progressDeg: round1(this._commandProgress()),
        targetDeg: round1(this._commandTarget()),
        status: rt.command.status,
      }
      : null;
    const headingRef = rt.command ? rt.command.headingRef : heading;
    const maxLevel = this._maxLevel();
    const stats = rt.stats;
    return {
      version: VERSION,
      gameId: GAME_ID,
      title: TITLE,
      running: !!rt.running,
      paused: !!rt.paused,
      ended: !!rt.ended,
      endReason: rt.endReason || '',
      phase: rt.phase,
      posture: rt.posture,
      tiltDeg,
      startedAtMs: rt.startedAtMs || 0,
      elapsedMs: rt.running || rt.ended ? Math.max(0, nowMs - (rt.startedAtMs || 0)) : 0,
      remainingMs: rt.endTimeMs ? (rt.ended ? 0 : Math.max(0, rt.endTimeMs - nowMs)) : null,
      command,
      heading: round1(heading),
      headingRef: round1(headingRef),
      headingDelta: round1(heading - headingRef),
      headingConfidence: this._headingConfidence(),
      headingConfidenceReason: this._headingConfidenceReason(),
      magAccuracy: rt.magAccuracy,
      turnInvert: !!this.cfg.turnInvert,
      voiceEnabled: this.cfg.voiceEnabled !== false,
      testMode: !!this.cfg.testMode,
      motion,
      sensorOnline: !!rt.sensorOnline,
      raw: {
        quat: rt.quat ? { ...rt.quat } : null,
        accel: rt.accel ? rt.accel.slice() : null,
        gyro: rt.gyro ? rt.gyro.slice() : null,
      },
      level: rt.level,
      maxLevel,
      voltage: this._levelVoltage(),
      compliantStreak: rt.compliantStreak,
      calibRetries: rt.calibRetries,
      calibCountdownRemainMs: rt.phase === PHASE.COUNTDOWN
        ? Math.max(0, rt.calibCountdownEndMs - nowMs)
        : null,
      calibRemainMs: rt.phase === PHASE.CALIBRATING ? Math.max(0, rt.calibEndMs - nowMs) : null,
      calibTotalMs: rt.phase === PHASE.CALIBRATING ? Math.max(1, this.cfg.calibSec) * 1000 : null,
      calibInvalidTiltDeg: rt.calibInvalidTiltDeg == null ? null : round1(rt.calibInvalidTiltDeg),
      calibTiltOver: this._isCalibTiltOver(),
      savedCalibAvailable: this.cfg.addonMode === 0 && !!rt.savedCalib,
      savedCalibAtMs: rt.savedCalib ? rt.savedCalib.savedAtMs : null,
      savedCalibBlockedReason: this.cfg.addonMode !== 0 ? 'addon' : null,
      savedCalibRejected: !!rt.savedCalibRejected,
      lastCalibration: this._lastCalibrationSnapshot(),
      stats: {
        commands: stats.commands,
        completed: stats.completed,
        violations: stats.violations,
        // 被判不服从的指令数（同一条指令多次违规只算一次），服从率的分母用它，中性指令不参与
        violatedCommands: stats.violatedCommands,
        shocks: stats.shocks,
        manualShocks: stats.manualShocks,
        compliance: stats.completed + stats.violatedCommands
          ? Math.round((stats.completed / (stats.completed + stats.violatedCommands)) * 100)
          : 100,
      },
      addon: {
        mode: this.cfg.addonMode,
        state: this._addonState(),
        pressure: rt.pressure == null ? null : round1(rt.pressure),
        // 基线：提肛/寸止都显示校准采样到的压力；target 按模式解释（提肛=基线+增量，寸止=临界值）
        baseline: this.cfg.addonMode === 0 || rt.baseline.pressure == null
          ? null
          : round1(rt.baseline.pressure),
        target: this._addonTarget(),
        ok: rt.addonOk,
        edgingPhase: this.cfg.addonMode === 2 ? rt.edgingPhase : null,
      },
      lastViolation: rt.lastViolation ? { ...rt.lastViolation } : null,
      recentResults: rt.recentResults.map((row) => ({ ...row })),
      judge: this._judgeSnapshot(nowMs, motion),
      prompt: rt.prompt ? { key: rt.prompt.key, seq: rt.prompt.seq } : null,
      manualShockReadyAtMs: rt.manualShockReadyAtMs || 0,
      // 宿主不转发 result.logs，页面要看到日志只能随快照下发（与 maid/surge 一致）
      logs: rt.logs.map((entry) => ({ ...entry })),
    };
  }

  // ---- 内部：回合框架 ----

  _beginTurn() {
    this._effects = [];
    this._turnLogs = [];
    this._turnPrompt = null;
    this._turnViolated = false;
    this._turnShock = null;
  }

  _ok(nowMs) {
    if (Number.isFinite(nowMs)) this.rt.lastUpdateTs = nowMs;
    return {
      ok: true,
      snapshot: this.snapshot(),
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
      snapshot: this.snapshot(),
      effects: [],
      logs: this._turnLogs.slice(),
      nextWakeAtMs: null,
    };
  }

  _lastCalibrationSnapshot() {
    const cal = this.rt.lastCalibration;
    if (!cal) return null;
    return {
      version: cal.version,
      savedAtMs: cal.savedAtMs,
      quatGravity: cal.quatGravity ? cal.quatGravity.slice() : null,
      gravity: cal.gravity ? cal.gravity.slice() : null,
      accelStd: cal.accelStd,
      gyroMean: cal.gyroMean,
    };
  }

  // 当前期望（测试面板展示用）：calibrate/idle/move/turn/stand/prone/stop
  _judgeExpect() {
    const rt = this.rt;
    const command = rt.command;
    let expect = 'idle';
    let expectDeadlineMs = null;
    if (rt.running && !rt.ended) {
      const phase = rt.phase;
      if (phase === PHASE.WAIT_CALIB || phase === PHASE.COUNTDOWN || phase === PHASE.CALIBRATING) {
        expect = 'calibrate';
        if (phase === PHASE.COUNTDOWN) expectDeadlineMs = rt.calibCountdownEndMs || null;
        else if (phase === PHASE.CALIBRATING) expectDeadlineMs = rt.calibEndMs || null;
      } else if (phase === PHASE.MOVING && command && DRIVE_CMDS.has(command.cmd)) {
        expect = 'move';
        expectDeadlineMs = command.deadlineMs || null;
      } else if (phase === PHASE.TURNING && command && TURN_CMDS.has(command.cmd)) {
        expect = 'turn';
        expectDeadlineMs = command.deadlineMs || null;
      } else if (phase === PHASE.POSTURE && command && POSTURE_CMDS.has(command.cmd)) {
        expect = command.cmd === 'stand' ? 'stand' : 'prone';
        expectDeadlineMs = command.deadlineMs || null;
      } else if (phase === PHASE.STOPPED && rt.stoppedAtMs > 0
        && (rt.lastUpdateTs || 0) < rt.stoppedAtMs + Math.max(0, this.cfg.stopGraceSec) * 1000) {
        // 刚停下的缓冲期；缓冲过后的持续静止检查算待命（待命也要静止）
        expect = 'stop';
        expectDeadlineMs = rt.stoppedAtMs + Math.max(0, this.cfg.stopGraceSec) * 1000;
      }
    }
    return { expect, expectDeadlineMs };
  }

  // 测试面板状态估计：只读，判断「你现在在干啥」；不参与任何判定
  _judgeActivity(nowMs, motion, imuAgeMs) {
    const rt = this.rt;
    const cfg = this.cfg;
    const moving = !!motion.moving;
    if (imuAgeMs == null || imuAgeMs > IMU_OFFLINE_MS) {
      return { key: 'offline', turn: null, moving: false };
    }
    if (rt.phase === PHASE.WAIT_CALIB || rt.phase === PHASE.COUNTDOWN || rt.phase === PHASE.CALIBRATING) {
      return { key: 'calibrating', turn: null, moving };
    }
    const tilt = this._tiltDeg();
    if (tilt > cfg.proneAngleDeg && tilt < cfg.standAngleDeg) {
      return { key: 'rising', turn: null, moving };
    }
    if ((!cfg.testMode && rt.posture === POSTURE.STANDING) || tilt >= cfg.standAngleDeg) {
      return { key: 'standing', turn: null, moving };
    }
    if (this._headingConfidence() === 'high') {
      const cutoff = nowMs - ACTIVITY_TURN_WINDOW_MS;
      let first = null;
      let last = null;
      for (const row of rt.headingSamples) {
        if (row.ts < cutoff || row.ts > nowMs) continue;
        if (!first) first = row;
        last = row;
      }
      if (first && last && last !== first) {
        const sign = cfg.turnInvert ? -1 : 1;
        const delta = sign * (last.raw - first.raw);
        if (Math.abs(delta) >= ACTIVITY_TURN_DEG) {
          return { key: 'turning', turn: delta > 0 ? 'left' : 'right', moving };
        }
      }
    }
    if (moving) return { key: 'crawling', turn: null, moving };
    return { key: 'still', turn: null, moving };
  }

  // 测试面板用：汇总当前判定相关的实时量（复用现有函数，不参与判定）
  _judgeSnapshot(nowMs, motion) {
    const rt = this.rt;
    const cfg = this.cfg;
    const command = rt.command;
    const heading = this._heading();
    const headingRef = command ? command.headingRef : heading;
    let delta = heading - headingRef;
    if (command && DRIVE_CMDS.has(command.cmd)) {
      delta = this._epochSmoothedHeading(nowMs, command) - this._offHeadingWindowRef(nowMs, command).refHeading;
    }
    const expectInfo = this._judgeExpect();
    const imuAgeMs = rt.hasImu && Number.isFinite(rt.lastImuFrameAtMs)
      ? Math.max(0, Math.round(nowMs - rt.lastImuFrameAtMs))
      : null;
    const activity = this._judgeActivity(nowMs, motion, imuAgeMs);
    const verdict = this._judgeVerdict(nowMs, activity, expectInfo);
    return {
      motion: {
        moving: !!motion.moving,
        accelStd: round2(motion.accelStd),
        accelLimit: round2(rt.baseline.accelStd + cfg.motionAccelStd),
        gyroMean: round2(motion.gyroMean),
        gyroLimit: round2(rt.baseline.gyroMean + cfg.motionGyroDps),
      },
      heading: {
        delta: round1(delta),
        tolerance: round2(cfg.headingTolerance),
        confidence: this._headingConfidence(),
        reason: this._headingConfidenceReason(),
      },
      posture: {
        posture: rt.posture,
        tiltDeg: round1(this._tiltDeg()),
        standAngleDeg: round2(cfg.standAngleDeg),
        proneAngleDeg: round2(cfg.proneAngleDeg),
      },
      imuAgeMs,
      expect: expectInfo.expect,
      expectDeadlineMs: expectInfo.expectDeadlineMs,
      activity,
      verdict,
    };
  }

  // 测试面板用：当前姿态是否仍在失守阈值内（阈值与 _isPostureBroken 一致，只读）
  _postureHeld() {
    const rt = this.rt;
    const hasQuatTilt = !!(rt.quatGravity && rt.baseline.quatGravity);
    const hasAccelTilt = !!(rt.gravity && rt.baseline.gravity);
    if (!hasQuatTilt && !hasAccelTilt) return true;
    const tilt = this._tiltDeg();
    if (tilt > RECALIB_TILT_DEG) return true;
    if (rt.posture === POSTURE.STANDING) {
      return tilt >= Math.max(this.cfg.proneAngleDeg + 10, this.cfg.standAngleDeg - 15);
    }
    if (rt.posture === POSTURE.PRONE) {
      return tilt <= Math.min(this.cfg.standAngleDeg - 10, this.cfg.proneAngleDeg + 20);
    }
    return true;
  }

  // 测试面板用：附加规则当前是否会判违规（只读，条件与 _updatePelvic/_updateEdging 一致）
  _addonViolating() {
    const rt = this.rt;
    if (!rt.running || rt.ended) return false;
    if (!rt.sensorOnline || this._inCalibrationFlow() || this._isCalibTiltOver()) return false;
    if (this._addonState() !== 'active') return false;
    if (this.cfg.addonMode === 1) {
      const target = this._pelvicTarget();
      if (target == null || rt.pressure == null) return false;
      const eligible = !this.cfg.pelvicOnlyMoving
        || rt.phase === PHASE.MOVING
        || rt.phase === PHASE.TURNING;
      return eligible && rt.pressure < target;
    }
    if (this.cfg.addonMode === 2) {
      return rt.pressure != null && this._edgingPhaseFor(rt.pressure) === 'EDGING';
    }
    return false;
  }

  // 测试面板结论：当前 activity 是否符合 expect；只读，不参与任何判定
  _judgeVerdict(nowMs, activity, expectInfo) {
    const rt = this.rt;
    const expect = expectInfo.expect;
    if (!activity || activity.key === 'offline') return null;
    const motion = this._motionStats(nowMs);
    const command = rt.command;
    let verdict = null;
    if (expect === 'move') {
      const evalHeading = command ? this._epochSmoothedHeading(nowMs, command) : 0;
      const win = command ? this._offHeadingWindowRef(nowMs, command) : null;
      const offHeading = !!command && this._headingConfidence() === 'high'
        && Math.abs(evalHeading - win.refHeading) > this.cfg.headingTolerance;
      if (this._isPostureBroken() || offHeading) verdict = 'bad';
      else if (motion.moving) verdict = 'ok';
      else if (command && !command.everMoved && Number.isFinite(command.sinceMs)
        && nowMs < command.sinceMs + Math.max(0, this.cfg.reactionSec) * 1000) verdict = 'wait';
      else verdict = 'bad';
    } else if (expect === 'turn') {
      if (this._isPostureBroken()) verdict = 'bad';
      else if (this._headingConfidence() !== 'high') verdict = null;
      else if (this._commandProgress() >= this._commandTarget()) verdict = 'ok';
      else if (command && nowMs < command.deadlineMs) verdict = 'wait';
      else verdict = 'bad';
    } else if (expect === 'stand') {
      const tilt = this._tiltDeg();
      if (tilt >= this.cfg.standAngleDeg) verdict = 'ok';
      else if (rt.posture === POSTURE.STANDING && !this._postureHeld()) verdict = 'bad';
      else if (tilt > this.cfg.proneAngleDeg) verdict = 'wait';
      else verdict = 'bad';
    } else if (expect === 'prone') {
      const tilt = this._tiltDeg();
      if (tilt <= this.cfg.proneAngleDeg) verdict = 'ok';
      else if (rt.posture === POSTURE.PRONE && !this._postureHeld()) verdict = 'bad';
      else if (tilt < this.cfg.standAngleDeg) verdict = 'wait';
      else verdict = 'bad';
    } else if (expect === 'stop' || expect === 'idle') {
      const stillMoving = rt.stoppedAtMs > 0
        ? this._motionStats(nowMs, rt.stoppedAtMs).moving
        : motion.moving;
      verdict = (!this._postureHeld() || stillMoving) ? 'bad' : 'ok';
    } else if (expect === 'calibrate') {
      verdict = motion.moving ? 'bad' : 'ok';
    }
    if (this._addonViolating()) return 'bad';
    // 本 tick 刚判违规（含 turn-timeout 后指令已结束、off-heading 后重置参考朝向）：不能显示符合
    if (rt.lastViolation && rt.lastViolation.atMs === nowMs) return 'bad';
    return verdict;
  }

  _applyParams(input, strict) {
    const values = strict ? {} : defaultParams();
    if (!input) return { values };
    for (const spec of PARAMS) {
      if (!Object.prototype.hasOwnProperty.call(input, spec.key)) continue;
      const raw = input[spec.key];
      if (spec.type === 'boolean') {
        if (typeof raw !== 'boolean') {
          if (!strict) continue; // 开局单个非法参数只回落默认值，不整体重置
          return { error: `${spec.key} 必须是布尔值` };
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
    return { values: strict ? { ...this.cfg, ...values } : values };
  }

  _resetRuntime(nowMs) {
    this.rt = {
      running: false,
      paused: false,
      ended: false,
      endReason: '',
      startedAtMs: 0,
      endedAtMs: 0,
      endTimeMs: 0,
      lastUpdateTs: nowMs || 0,
      phase: PHASE.STOPPED,
      posture: POSTURE.PRONE,
      calibEndMs: 0,
      calibCountdownEndMs: 0,
      calibDoneAtMs: 0,
      calibInvalidTiltDeg: null,
      recalibTiltSinceMs: null,
      hasImuDropout: false,
      calibRetries: 0,
      savedCalib: null,
      savedCalibRejected: false,
      lastCalibration: null,
      calibAccel: [],
      calibAccelVecs: [],
      calibQuatGravityVecs: [],
      calibGyro: [],
      calibPressure: [],
      baseline: { accelStd: 0, gyroMean: 0, pressure: null, gravity: null, quatGravity: null },
      pressurePending: false,
      sensorWaitUntilMs: 0,
      sensorWarned: false,
      pressureLateStartMs: 0,
      pressureLateSamples: [],
      addonNoSensor: false,
      pressureDeviceId: '',
      pressureDisconnected: false,
      hasPressure: false,
      pressure: null,
      pressureWatchStartMs: null,
      pressureWatchMin: null,
      pressureWatchMax: null,
      pressureStalled: false,
      healthLogAtMs: {},
      healthState: {},
      healthLastState: {},
      healthPending: {},
      confidenceHealth: null,
      stateLogAtMs: null,
      judgePassLogAtMs: {},
      judgePassSkipped: {},
      commandIgnoreAtMs: {},
      commandIgnoreSkipped: {},
      quat: null,
      accel: null,
      gyro: null,
      gravity: null,
      quatGravity: null,
      lastQuatGravity: null,
      vertical: [0, 0, 1],
      headingRaw: 0,
      headingAnchorQuat: null,
      headingAnchorDeg: 0,
      headingRelDeg: 0,
      headingSamples: [],
      lastQuatAtMs: 0,
      lastCandidateQuat: null,
      magAccuracy: null,
      headingLowReason: '',
      headingLowHealthReason: '',
      headingStableCount: 0,
      imuDeviceId: '',
      hasImu: false,
      lastImuAtMs: 0,
      lastImuFrameAtMs: null,
      sensorOnline: false,
      motionSamples: [],
      command: null,
      pendingCheck: null,
      stoppedAtMs: 0,
      stopCheckAtMs: 0,
      postureBrokenCooldownUntilMs: 0,
      level: 1,
      compliantStreak: 0,
      stats: { commands: 0, completed: 0, violations: 0, violatedCommands: 0, shocks: 0, manualShocks: 0 },
      lastViolation: null,
      recentResults: [],
      addonOk: null,
      addonBelowSinceMs: 0,
      addonPromptArmed: true,
      edgingPhase: null,
      edgingLatched: false,
      prompt: null,
      promptSeq: 0,
      manualShockReadyAtMs: 0,
      logs: [],
    };
  }

  _resetAddon(nowMs) {
    const rt = this.rt;
    rt.addonOk = null;
    rt.addonBelowSinceMs = 0;
    rt.addonPromptArmed = true;
    rt.edgingPhase = null;
    rt.edgingLatched = false;
    rt.pressurePending = this.cfg.addonMode === 1 && rt.baseline.pressure == null;
    rt.sensorWaitUntilMs = rt.pressurePending ? (nowMs || rt.lastUpdateTs || 0) + SENSOR_WAIT_MS : 0;
    rt.sensorWarned = false;
    rt.pressureLateStartMs = 0;
    rt.pressureLateSamples = [];
    rt.addonNoSensor = this.cfg.addonMode !== 0 && rt.pressureDisconnected && !!rt.calibDoneAtMs;
    this._resetPressureWatch(nowMs);
  }

  // 清空压力基线：基准失效/重新校准后不沿用旧基线；校准后无样本时走补收样本定基线路径
  _clearPressureBaseline() {
    const rt = this.rt;
    rt.baseline.pressure = null;
    rt.pressurePending = false;
    rt.sensorWaitUntilMs = 0;
    rt.sensorWarned = false;
    rt.pressureLateStartMs = 0;
    rt.pressureLateSamples = [];
  }

  // 等待校准、校准倒计时、校准采集三阶段都不判定、不电击、不采基线
  _inCalibrationFlow() {
    const phase = this.rt.phase;
    return phase === PHASE.WAIT_CALIB || phase === PHASE.COUNTDOWN || phase === PHASE.CALIBRATING;
  }

  _resetPressureWatch(nowMs) {
    const rt = this.rt;
    rt.pressureWatchStartMs = null;
    rt.pressureWatchMin = null;
    rt.pressureWatchMax = null;
    rt.pressureStalled = false;
    delete rt.healthPending.pressure;
    delete rt.healthState.pressure;
    if (this.cfg.addonMode !== 0 && !this._inCalibrationFlow()
      && rt.hasPressure && rt.pressure != null && Number.isFinite(nowMs)) {
      rt.pressureWatchStartMs = nowMs;
      rt.pressureWatchMin = rt.pressure;
      rt.pressureWatchMax = rt.pressure;
    }
  }

  // 档位：1..maxLevel。起始电压取 min(shockVoltage, maxVoltage)；增量为 0 时只有 1 档
  _maxLevel() {
    const start = Math.min(this.cfg.shockVoltage, this.cfg.maxVoltage);
    const step = this.cfg.voltageStep;
    if (!(step > 0)) return 1;
    return Math.max(1, Math.floor((this.cfg.maxVoltage - start) / step) + 1);
  }

  _levelVoltage() {
    const start = Math.min(this.cfg.shockVoltage, this.cfg.maxVoltage);
    const step = this.cfg.voltageStep > 0 ? this.cfg.voltageStep : 0;
    const raw = start + (this.rt.level - 1) * step;
    return Math.round(clamp(Math.min(raw, this.cfg.maxVoltage), 0, 100));
  }

  _pelvicTarget() {
    const baseline = this.rt.baseline.pressure;
    if (baseline == null) return null;
    return baseline + this.cfg.pelvicDelta;
  }

  // 快照里的 addon.target：模式 1 = 提肛目标压力，模式 2 = 寸止临界压力，0 = 无
  _addonTarget() {
    if (this.cfg.addonMode === 1) {
      const target = this._pelvicTarget();
      return target == null ? null : round1(target);
    }
    if (this.cfg.addonMode === 2) return round1(this.cfg.edgingCritical);
    return null;
  }

  // 附加规则状态：off 未开 / waiting 等数据或基线 / active 生效 / no-sensor 校准后 3 秒仍无数据
  _addonState() {
    const rt = this.rt;
    if (this.cfg.addonMode === 0) return 'off';
    if (rt.addonNoSensor) return 'no-sensor';
    if (!rt.hasPressure) return 'waiting';
    if (this.cfg.addonMode === 1 && rt.baseline.pressure == null) return 'waiting';
    return 'active';
  }

  // 朝向用「转向反向」参数翻转符号，判定与显示统一走这里
  _heading() {
    return this.cfg.turnInvert ? -this.rt.headingRaw : this.rt.headingRaw;
  }

  _headingConfidenceReason() {
    const rt = this.rt;
    if (rt.magAccuracy != null && rt.magAccuracy < MAG_ACCURACY_MIN_OK) return 'mag';
    if (rt.phase === PHASE.POSTURE) return 'posture';
    return rt.headingLowReason || '';
  }

  _headingConfidence() {
    return this._headingConfidenceReason() ? 'low' : 'high';
  }

  _pushHeadingSample(nowMs, rawHeading) {
    const samples = this.rt.headingSamples;
    samples.push({ ts: nowMs, raw: rawHeading });
    if (samples.length > MAX_HEADING_SAMPLES) samples.splice(0, samples.length - MAX_HEADING_SAMPLES);
  }

  _smoothedHeading(nowMs, afterMs = 0) {
    const rt = this.rt;
    const cutoff = nowMs - HEADING_SMOOTH_WINDOW_MS;
    const rows = rt.headingSamples.filter(
      (row) => row.ts >= cutoff && row.ts <= nowMs && (!(afterMs > 0) || row.ts >= afterMs),
    );
    if (!rows.length) return this._heading();
    const rawMean = mean(rows.map((row) => row.raw));
    return this.cfg.turnInvert ? -rawMean : rawMean;
  }

  _offHeadingWindowMs() {
    return Math.max(Math.max(0, this.cfg.reactionSec) * 1000, OFF_HEADING_WINDOW_MIN_MS);
  }

  // 开新航向 epoch：参考朝向、参考来源、历史与 epoch 起点一并重置
  _resetHeadingEpoch(nowMs, refHeading, refSource = 'reset') {
    const command = this.rt.command;
    if (!command) return;
    command.headingRef = refHeading;
    command.headingRefSource = refSource;
    command.headingHistory = [];
    command.headingEpochStartMs = nowMs;
  }

  // epoch 内平滑航向：只用 epochStartMs 之后的 headingSamples；epoch 内还没有样本时用 epoch 开始时的参考
  _epochSmoothedHeading(nowMs, command) {
    const epochStartMs = Number.isFinite(command.headingEpochStartMs)
      ? command.headingEpochStartMs
      : command.sinceMs;
    const cutoff = nowMs - HEADING_SMOOTH_WINDOW_MS;
    let hasEpochSample = false;
    const rows = [];
    for (const row of this.rt.headingSamples) {
      if (row.ts < epochStartMs || row.ts > nowMs) continue;
      hasEpochSample = true;
      if (row.ts >= cutoff) rows.push(row);
    }
    if (!hasEpochSample) return command.headingRef;
    if (!rows.length) return this._heading();
    const rawMean = mean(rows.map((row) => row.raw));
    return this.cfg.turnInvert ? -rawMean : rawMean;
  }

  // 指令航向历史：每 >=200ms 记一个 {t, heading}；只保留覆盖 windowMs+1 秒的样本
  // （窗口外最多留 1 个更早的样本作锚点，长静默时不丢参考），shift 摊还 O(1)。
  _recordHeadingHistory(nowMs) {
    const command = this.rt.command;
    if (!command) return;
    const history = command.headingHistory;
    const last = history[history.length - 1];
    if (!last || nowMs - last.t >= HEADING_HISTORY_MIN_INTERVAL_MS) {
      history.push({ t: nowMs, heading: this._epochSmoothedHeading(nowMs, command) });
    }
    const keepAfter = nowMs - this._offHeadingWindowMs() - HEADING_HISTORY_EXTRA_MS;
    while (history.length > 1 && history[1].t < keepAfter) history.shift();
  }

  // 窗口参考：取 t <= now - windowMs 的最近样本；历史不足一个窗口时回落到指令参考朝向
  _offHeadingWindowRef(nowMs, command) {
    const windowMs = this._offHeadingWindowMs();
    const cutoff = nowMs - windowMs;
    const history = command.headingHistory || [];
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i].t <= cutoff) {
        return { refHeading: history[i].heading, windowMs, refSource: 'window' };
      }
    }
    return {
      refHeading: command.headingRef,
      windowMs,
      refSource: command.headingRefSource || 'command-start',
    };
  }

  _reanchorHeading(q) {
    if (!q) return;
    const rt = this.rt;
    rt.headingAnchorQuat = { ...q };
    rt.headingAnchorDeg = rt.headingRaw;
    rt.headingRelDeg = 0;
  }

  _refreshActiveHeadingRef(nowMs) {
    const rt = this.rt;
    if (!rt.command) return;
    const h = this._heading();
    if (DRIVE_CMDS.has(rt.command.cmd)) {
      this._resetHeadingEpoch(nowMs, h);
      rt.headingSamples = [{ ts: nowMs, raw: rt.headingRaw }];
    } else if (TURN_CMDS.has(rt.command.cmd)) {
      rt.command.windowRef = h;
    }
  }

  _enterHeadingLow(nowMs, reason, healthReason) {
    const rt = this.rt;
    rt.headingLowReason = reason;
    rt.headingLowHealthReason = healthReason || reason;
    rt.headingStableCount = 0;
  }

  _commandProgress() {
    const c = this.rt.command;
    if (!c) return 0;
    if (POSTURE_CMDS.has(c.cmd)) return this._tiltDeg();
    if (!TURN_CMDS.has(c.cmd)) return 0;
    const dir = c.cmd === 'left' ? 1 : -1;
    return dir * (this._heading() - c.windowRef);
  }

  _commandTarget() {
    const c = this.rt.command;
    if (!c) return 0;
    if (TURN_CMDS.has(c.cmd)) return this.cfg.turnDeg;
    if (c.cmd === 'stand') return this.cfg.standAngleDeg;
    if (c.cmd === 'prone') return this.cfg.proneAngleDeg;
    return 0;
  }

  _tiltDeg() {
    const rt = this.rt;
    // 优先使用四元数反推重力方向（不受爬行/步行线性加速度冲击），无四元数基线时回落加速度基线
    if (rt.quatGravity && rt.baseline.quatGravity) {
      return vecAngleDeg(rt.quatGravity, rt.baseline.quatGravity);
    }
    if (!rt.gravity || !rt.baseline.gravity) return 0;
    return vecAngleDeg(rt.gravity, rt.baseline.gravity);
  }

  _log(level, message, atMs, detail) {
    const base = { level, message, atMs: Number.isFinite(atMs) ? atMs : this.rt.lastUpdateTs };
    const entry = isPlainObject(detail) ? { ...base, detail } : base;
    this._turnLogs.push(entry);
    // 快照里的 logs 只保留 level/message/atMs，避免 detail 撑大快照
    this.rt.logs.unshift(base);
    if (this.rt.logs.length > LOG_LIMIT) this.rt.logs.length = LOG_LIMIT;
  }

  // 忽略指令日志：同类（原因）2 秒内只写一条，被跳过的次数记到下一条
  _commandIgnored(nowMs, cmd, reason) {
    const rt = this.rt;
    const at = Number.isFinite(nowMs) ? nowMs : rt.lastUpdateTs;
    const last = rt.commandIgnoreAtMs[reason];
    if (last != null && at - last < COMMAND_IGNORE_LOG_INTERVAL_MS) {
      rt.commandIgnoreSkipped[reason] = (rt.commandIgnoreSkipped[reason] || 0) + 1;
      return false;
    }
    rt.commandIgnoreAtMs[reason] = at;
    const skipped = rt.commandIgnoreSkipped[reason] || 0;
    rt.commandIgnoreSkipped[reason] = 0;
    const texts = {
      calibrating: '校准中，忽略方向指令',
      'wait-calib': '请先校准',
      paused: '已暂停，忽略指令',
      'calib-tilt': '姿态与校准基准相差太大，请重新校准',
      'already-standing': '已处于直立姿态，忽略立起来指令',
      'already-prone': '已处于趴姿，忽略爬下指令',
      standing: '直立姿态下不能爬行，忽略指令',
    };
    const detail = {
      event: 'command', action: 'ignore', cmd, reason, phase: rt.phase, posture: rt.posture,
    };
    if (skipped > 0) detail.skipped = skipped;
    this._log('info', texts[reason] || '忽略指令', at, detail);
    return true;
  }

  // 判定通过日志：同一 check+cmd 2 秒内只写一条，被跳过的次数记到下一条的 skipped
  _judgePassLog(check, nowMs, cmd, extra) {
    const rt = this.rt;
    const at = Number.isFinite(nowMs) ? nowMs : rt.lastUpdateTs;
    const key = `${check}:${cmd || ''}`;
    const last = rt.judgePassLogAtMs[key];
    if (last != null && at - last < JUDGE_PASS_LOG_INTERVAL_MS) {
      rt.judgePassSkipped[key] = (rt.judgePassSkipped[key] || 0) + 1;
      return false;
    }
    rt.judgePassLogAtMs[key] = at;
    const skipped = rt.judgePassSkipped[key] || 0;
    rt.judgePassSkipped[key] = 0;
    const labels = { motion: '动作', turn: '转向', posture: '起趴', stop: '停止' };
    const detail = Object.assign({ event: 'judge-pass', check, cmd }, extra);
    if (skipped > 0) detail.skipped = skipped;
    this._log('info', `判定通过（${labels[check] || check}）`, at, detail);
    return true;
  }

  // 状态摘要：每 5 秒最多一条；只在自然 step 的 _advance 中顺带检查，绝不参与 nextWakeAtMs
  _maybeStateLog(nowMs) {
    const rt = this.rt;
    if (rt.stateLogAtMs != null && nowMs - rt.stateLogAtMs < STATE_LOG_INTERVAL_MS) return;
    rt.stateLogAtMs = nowMs;
    const motion = this._motionStats(nowMs);
    const cmd = rt.command ? rt.command.cmd : null;
    const tilt = round2(this._tiltDeg());
    this._log(
      'info',
      `状态：${rt.phase}${cmd ? ' ' + CMD_TEXT[cmd] : ''} ${rt.level}档 倾角 ${fmtFixed(tilt, 1)}°`,
      nowMs,
      {
        event: 'state',
        phase: rt.phase,
        cmd,
        posture: rt.posture,
        level: rt.level,
        compliantStreak: rt.compliantStreak,
        accelStd: round2(motion.accelStd),
        gyroMean: round2(motion.gyroMean),
        heading: round2(this._heading()),
        headingConfidence: this._headingConfidence(),
        headingConfidenceReason: this._headingConfidenceReason(),
        tiltDeg: tilt,
        pressure: rt.pressure == null ? null : round1(rt.pressure),
        addonState: this._addonState(),
        addonTarget: this._addonTarget(),
        imuOnline: !!rt.sensorOnline,
        magAccuracy: rt.magAccuracy,
      },
    );
  }

  // 传感器健康日志：只在状态切换时写，同类两次之间至少间隔 5 秒；
  // 被限频挡住的记入待补，间隔到了且当前状态仍是该待补状态时由 _advance 补写
  _healthLog(key, level, message, atMs, detail, stateKey = key, stateValue = key) {
    const rt = this.rt;
    const at = Number.isFinite(atMs) ? atMs : rt.lastUpdateTs;
    rt.healthState[stateKey] = stateValue;
    const last = rt.healthLogAtMs[key];
    if (last != null && at - last < HEALTH_LOG_MIN_INTERVAL_MS) {
      rt.healthPending[stateKey] = { key, level, message, detail, state: stateValue };
      return false;
    }
    rt.healthLogAtMs[key] = at;
    rt.healthLastState[stateKey] = stateValue;
    delete rt.healthPending[stateKey];
    this._log(level, message, at, detail);
    return true;
  }

  _flushHealthLogs(nowMs) {
    const rt = this.rt;
    for (const stateKey of Object.keys(rt.healthPending)) {
      const item = rt.healthPending[stateKey];
      const current = rt.healthState[stateKey];
      if (!item || current !== item.state || rt.healthLastState[stateKey] === item.state) {
        delete rt.healthPending[stateKey];
        continue;
      }
      const last = rt.healthLogAtMs[item.key];
      if (last != null && nowMs - last < HEALTH_LOG_MIN_INTERVAL_MS) continue;
      rt.healthLogAtMs[item.key] = nowMs;
      rt.healthLastState[stateKey] = item.state;
      delete rt.healthPending[stateKey];
      this._log(item.level, item.message, nowMs, item.detail);
    }
  }

  _emitPrompt(key, nowMs) {
    this.rt.promptSeq += 1;
    const entry = { key, seq: this.rt.promptSeq };
    const priority = promptPriority(key);
    // 同一 tick 只留最重要的一条；但 seq 仍然每次递增
    if (!this._turnPrompt || priority > this._turnPrompt.priority) {
      this._turnPrompt = { priority, entry };
      this.rt.prompt = entry;
    }
    return entry;
  }

  // 有截止时间的下一步：宿主可以据此提前唤醒（宿主自身仍按 80ms 定时 tick）
  _nextWake(nowMs) {
    const rt = this.rt;
    if (!rt.running || rt.paused) return null;
    const candidates = [];
    if (rt.endTimeMs) candidates.push(rt.endTimeMs);
    if (rt.phase === PHASE.COUNTDOWN) candidates.push(rt.calibCountdownEndMs);
    if (rt.phase === PHASE.CALIBRATING) candidates.push(rt.calibEndMs);
    if (rt.recalibTiltSinceMs != null && this._tiltDeg() > RECALIB_TILT_DEG) {
      candidates.push(rt.recalibTiltSinceMs + RECALIB_TILT_HOLD_MS);
    }
    if (rt.pressurePending && rt.sensorWaitUntilMs) candidates.push(rt.sensorWaitUntilMs);
    if (rt.command) {
      candidates.push(rt.command.deadlineMs);
      if (rt.command.held) candidates.push(rt.command.lastPressMs + HOLD_KEEPALIVE_MS);
    }
    if (rt.stopCheckAtMs) candidates.push(rt.stopCheckAtMs);
    if (rt.postureBrokenCooldownUntilMs && this._isPostureBroken()) {
      candidates.push(rt.postureBrokenCooldownUntilMs);
    }
    if (this.cfg.addonMode === 1 && rt.addonBelowSinceMs) {
      candidates.push(rt.addonBelowSinceMs + Math.max(0, this.cfg.pelvicGraceSec) * 1000);
    }
    if (rt.hasImu && rt.sensorOnline) candidates.push(rt.lastImuAtMs + IMU_OFFLINE_MS);
    // 注意：健康日志待补不加唤醒点。按 nextWakeAtMs 调度的宿主每次唤醒都会跑完整判定，
    // 多一次唤醒会改变判罚节奏；待补日志在下一次自然 step 时补写即可。
    const future = candidates.filter((value) => Number.isFinite(value) && value > nowMs);
    return future.length ? Math.min(...future) : nowMs + 1000;
  }

  // ---- 内部：设备事件 ----

  _applyEvents(nowMs, events) {
    for (const event of events) {
      if (!event || typeof event !== 'object') continue;
      const type = String(event.type || '');
      const name = String(event.name || '');
      const seed = event.seed === true;
      const devId = event.deviceId != null ? String(event.deviceId).trim() : '';
      if (type === 'device-event') {
        const evName = name.toLowerCase();
        if (evName === 'disconnected' || evName === 'offline' || evName === 'disconnect') {
          const role = String(event.role || '');
          const matchesPressure = devId && this.rt.pressureDeviceId
            ? this.rt.pressureDeviceId === devId
            : (role === 'sensor' || (!!devId && this.rt.pressureDeviceId === devId));
          const matchesImu = devId && this.rt.imuDeviceId
            ? this.rt.imuDeviceId === devId
            : (role === 'imu' || (!!devId && this.rt.imuDeviceId === devId));
          if (matchesPressure) this._onPressureDisconnected(nowMs);
          if (matchesImu) this._onImuDisconnected(nowMs);
        }
        continue;
      }
      if (type === 'sensor') {
        if (this._isPressureName(name)) {
          this._onPressure(nowMs, toFinite(event.value), seed, devId);
        }
        continue;
      }
      if (type !== 'device-property') continue;
      if (name === 'quat') this._onQuat(nowMs, event.value, devId);
      else if (name === 'accel') this._onAccel(nowMs, event.value, devId);
      else if (name === 'gyro') this._onGyro(nowMs, event.value, devId);
      else if (name === 'mag_accuracy') this._onMagAccuracy(nowMs, toFinite(event.value), devId);
      else if (this._isPressureName(name)) this._onPressure(nowMs, toFinite(event.value), seed, devId);
    }
  }

  _onPressureDisconnected(nowMs) {
    const rt = this.rt;
    const hadLivePressure = rt.hasPressure || rt.pressure != null;
    rt.pressure = null;
    rt.hasPressure = false;
    rt.pressureDisconnected = true;
    rt.addonOk = null;
    rt.addonBelowSinceMs = 0;
    rt.addonPromptArmed = true;
    rt.edgingPhase = null;
    rt.edgingLatched = false;
    rt.pressureLateStartMs = 0;
    rt.pressureLateSamples = [];
    this._resetPressureWatch(nowMs);
    if (rt.phase === PHASE.CALIBRATING) {
      rt.calibPressure = [];
    } else if (this.cfg.addonMode !== 0) {
      rt.addonNoSensor = true;
    }
    if (this.cfg.addonMode !== 0 && hadLivePressure) {
      this._emitPrompt('sensor_lost', nowMs);
      this._log('warn', '压力传感器断开，暂停附加规则判定', nowMs);
    }
  }

  _markImuOffline(nowMs) {
    const rt = this.rt;
    const wasOnline = rt.sensorOnline;
    rt.sensorOnline = false;
    rt.lastImuAtMs = nowMs - IMU_OFFLINE_MS - 1;
    rt.hasImuDropout = true;
    rt.motionSamples = [];
    rt.addonBelowSinceMs = 0;
    rt.stopCheckAtMs = 0;
    if (wasOnline) {
      this._emitPrompt('sensor_lost', nowMs);
      this._healthLog('imuOffline', 'warn', 'IMU 数据中断，暂停判定', nowMs, undefined, 'imu', 'offline');
    }
  }

  _onImuDisconnected(nowMs) {
    if (!this.rt.hasImu) return;
    // 立即失效并清空运动窗口，避免同批后续缓存事件跳过离线/恢复流程
    this._markImuOffline(nowMs);
  }

  _isPressureName(name) {
    return name === 'pressure' || name === 'sphincterPressure';
  }

  _touchImu(nowMs, devId = '') {
    if (devId) this.rt.imuDeviceId = devId;
    this.rt.hasImu = true;
    this.rt.lastImuAtMs = nowMs;
    if (Number.isFinite(nowMs)) this.rt.lastImuFrameAtMs = nowMs;
  }

  _onMagAccuracy(nowMs, value, devId = '') {
    if (value == null) return;
    if (devId) this.rt.imuDeviceId = devId;
    const acc = Math.round(clamp(value, 0, 3));
    const rt = this.rt;
    const prev = rt.magAccuracy;
    rt.magAccuracy = acc;
    if (acc < MAG_ACCURACY_MIN_OK) {
      this._enterHeadingLow(nowMs, 'mag');
    } else if (prev != null && prev < MAG_ACCURACY_MIN_OK && rt.headingLowReason === 'mag') {
      // 磁场精度恢复后先清零稳定计数，等待连续稳定帧滞回恢复
      rt.headingStableCount = 0;
    }
  }

  // 世界系竖直轴固定为 +Z（DAN01 融合世界系 Z 向上），不再用含运动加速度的 accel 动态构轴。
  _verticalAxis() {
    return [0, 0, 1];
  }

  _onQuat(nowMs, value, devId = '') {
    const rawQ = decodeQuat(value);
    if (!rawQ) return;
    this._touchImu(nowMs, devId);
    const rt = this.rt;
    const previous = rt.quat;
    const q = alignQuatHemisphere(previous, rawQ);
    rt.quat = q;
    rt.vertical = this._verticalAxis();

    const dtMs = rt.lastQuatAtMs > 0 ? Math.max(0, nowMs - rt.lastQuatAtMs) : 0;
    const effDtSec = Math.max(dtMs, 50) / 1000;
    const maxTiltFreezeDeg = clamp(HEADING_TILT_FREEZE_RATE_DPS * effDtSec, HEADING_TILT_FREEZE_MIN_DEG, 45);
    const maxTiltSettledDeg = clamp(HEADING_TILT_SETTLED_RATE_DPS * effDtSec, HEADING_TILT_SETTLED_MIN_DEG, 35);

    const qGravity = gravityFromQuat(q);
    const prevQGravity = rt.lastQuatGravity;
    const tiltStep = prevQGravity && qGravity ? vecAngleDeg(prevQGravity, qGravity) : 0;
    const tiltJump = prevQGravity != null && tiltStep > maxTiltFreezeDeg;
    if (qGravity) {
      rt.lastQuatGravity = qGravity;
      // 单帧倾角突跳视为疑似坏帧：暂不写入 rt.quatGravity，防止同 tick 误触发 posture-broken 电击；
      // 若下一帧仍在相近倾角（tiltStep 回落），则确认是真实姿态变化并立即采纳。
      if (!tiltJump) {
        rt.quatGravity = qGravity;
        if (rt.phase === PHASE.CALIBRATING) {
          rt.calibQuatGravityVecs.push(qGravity.slice());
          if (rt.calibQuatGravityVecs.length > MAX_CALIB_SAMPLES) rt.calibQuatGravityVecs.shift();
        } else if (!rt.baseline.quatGravity && !this._inCalibrationFlow()) {
          rt.baseline.quatGravity = qGravity.slice();
        }
      }
    }

    const prevCandidate = rt.lastCandidateQuat;
    rt.lastQuatAtMs = nowMs;
    rt.lastCandidateQuat = q;

    if (!rt.headingAnchorQuat) {
      this._reanchorHeading(q);
      this._pushHeadingSample(nowMs, rt.headingRaw);
      return;
    }

    const magLow = rt.magAccuracy != null && rt.magAccuracy < MAG_ACCURACY_MIN_OK;
    if (magLow) {
      this._enterHeadingLow(nowMs, 'mag');
      return;
    }

    const inPosture = rt.phase === PHASE.POSTURE;
    if (inPosture || tiltJump) {
      // headingLowReason 仍用 'posture' 保持原判定状态；健康日志区分倾角突跳与起趴姿态
      this._enterHeadingLow(nowMs, 'posture', inPosture ? 'posture' : 'tilt-jump');
      return;
    }

    const maxStepDeg = clamp(
      MAX_YAW_RATE_DPS * effDtSec,
      MIN_YAW_JUMP_LIMIT_DEG,
      MAX_YAW_JUMP_DEG,
    );

    // 低置信度恢复滞回：要求相邻帧角速度与倾角均连续稳定，确认稳定后再无损重锚并刷新参考
    if (rt.headingLowReason) {
      if (dtMs > HEADING_MAX_DT_MS) {
        rt.headingStableCount = 0;
        return;
      }
      const stepRel = prevCandidate ? relativeYawZDeg(prevCandidate, q) : null;
      const stepOk = !!stepRel
        && stepRel.twistNorm >= HEADING_TWIST_NORM_MIN
        && Math.abs(stepRel.deg) <= maxStepDeg
        && tiltStep <= maxTiltSettledDeg;
      if (stepOk) {
        rt.headingStableCount += 1;
        if (rt.headingStableCount >= HEADING_RECOVER_FRAMES) {
          rt.headingLowReason = '';
          rt.headingLowHealthReason = '';
          rt.headingStableCount = 0;
          this._reanchorHeading(q);
          this._refreshActiveHeadingRef(nowMs);
          this._pushHeadingSample(nowMs, rt.headingRaw);
        }
      } else {
        rt.headingStableCount = 0;
      }
      return;
    }

    const rel = relativeYawZDeg(rt.headingAnchorQuat, q);
    if (!rel || rel.twistNorm < HEADING_TWIST_NORM_MIN) {
      this._enterHeadingLow(nowMs, 'jump');
      return;
    }

    const unwrapped = unwrapAngleDeg(rt.headingRelDeg, rel.deg);
    const delta = unwrapped - rt.headingRelDeg;
    // 超过 HEADING_MAX_DT_MS 的静默：若为静止去重后微小变动（<= MIN_YAW_JUMP_LIMIT_DEG）直接放行，否则判 gap 冻结
    if (dtMs > HEADING_MAX_DT_MS) {
      if (Math.abs(delta) > MIN_YAW_JUMP_LIMIT_DEG) {
        this._enterHeadingLow(nowMs, 'gap');
        return;
      }
    } else if (Math.abs(delta) > maxStepDeg) {
      // 异常跳变：保持上一有效航向冻结，绝不拿坏帧重锚
      this._enterHeadingLow(nowMs, 'jump');
      return;
    }

    rt.headingRelDeg = unwrapped;
    rt.headingRaw = rt.headingAnchorDeg + unwrapped;
    this._pushHeadingSample(nowMs, rt.headingRaw);

    // 姿态稳定且接近奇点区边缘时无损重锚，避免继续转向进入奇点
    if (rel.twistNorm < HEADING_REANCHOR_TWIST_NORM && tiltStep <= maxTiltSettledDeg) {
      this._reanchorHeading(q);
    }
  }

  _onAccel(nowMs, value, devId = '') {
    const accel = decodeVector(value, 3, ACCEL_SCALE);
    if (!accel) return;
    this._touchImu(nowMs, devId);
    const rt = this.rt;
    rt.accel = accel;
    if (!rt.gravity) rt.gravity = accel.slice();
    else {
      rt.gravity = rt.gravity.map((old, index) => old + GRAVITY_LP_ALPHA * (accel[index] - old));
    }
    const magnitude = Math.hypot(accel[0], accel[1], accel[2]);
    this._pushMotionSample(nowMs, magnitude, null);
    if (rt.phase === PHASE.CALIBRATING) {
      rt.calibAccel.push(magnitude);
      if (rt.calibAccel.length > MAX_CALIB_SAMPLES) rt.calibAccel.shift();
      rt.calibAccelVecs.push(accel.slice());
      if (rt.calibAccelVecs.length > MAX_CALIB_SAMPLES) rt.calibAccelVecs.shift();
    } else if (!rt.baseline.gravity && !this._inCalibrationFlow()) {
      // 校准结束瞬间尚无 accel 时，在首个非空 accel 补记加速度重力基线（降级兜底）
      rt.baseline.gravity = normalize3(accel);
    }
  }

  _onGyro(nowMs, value, devId = '') {
    const gyro = decodeVector(value, 3, GYRO_SCALE);
    if (!gyro) return;
    this._touchImu(nowMs, devId);
    const rt = this.rt;
    rt.gyro = gyro;
    const magnitude = Math.hypot(gyro[0], gyro[1], gyro[2]);
    this._pushMotionSample(nowMs, null, magnitude);
    if (rt.phase === PHASE.CALIBRATING) {
      rt.calibGyro.push(magnitude);
      if (rt.calibGyro.length > MAX_CALIB_SAMPLES) rt.calibGyro.shift();
    }
  }

  _pushMotionSample(nowMs, accelMag, gyroMag) {
    const samples = this.rt.motionSamples;
    samples.push({ ts: nowMs, a: accelMag, g: gyroMag });
    if (samples.length > MAX_MOTION_SAMPLES) samples.splice(0, samples.length - MAX_MOTION_SAMPLES);
  }

  _onPressure(nowMs, value, seed, devId = '') {
    if (value == null) return;
    const rt = this.rt;
    if (devId) rt.pressureDeviceId = devId;
    const wasDisconnected = rt.pressureDisconnected;
    rt.pressureDisconnected = false;
    rt.pressure = value;
    rt.hasPressure = true;
    rt.addonNoSensor = false; // 压力数据到了，附加规则可以从 no-sensor 回到 active
    this._trackPressureHealth(nowMs, value);
    if (wasDisconnected && this.cfg.addonMode !== 0) {
      this._log('info', '压力传感器已恢复', nowMs);
    }
    if (rt.phase === PHASE.CALIBRATING) {
      rt.calibPressure.push(value);
      if (rt.calibPressure.length > MAX_CALIB_SAMPLES) rt.calibPressure.shift();
    }
    // 校准后才有第一份压力：不要拿单份抖动样本定死基线，先收 ~1 秒样本再取平均
    if (rt.baseline.pressure == null && !this._inCalibrationFlow()) {
      if (!rt.pressureLateStartMs) rt.pressureLateStartMs = nowMs;
      rt.pressureLateSamples.push(value);
      if (rt.pressureLateSamples.length > MAX_CALIB_SAMPLES) rt.pressureLateSamples.shift();
      this._settlePressureBaseline(nowMs);
    }
    if (this.cfg.addonMode === 2) {
      rt.edgingPhase = this._edgingPhaseFor(value);
      // seed 不是变化：开局就已在临界以上时只锁存，不电击
      if (seed && rt.edgingPhase === 'EDGING') rt.edgingLatched = true;
    }
    if (seed) return;
    // 违规判定统一在 _advance 里推进（同一 tick 也走那里），这里只更新状态
  }

  // 压力读数健康跟踪：10 秒内变化 < 0.05kPa 视为读数卡死；只记日志，不参与判罚
  _trackPressureHealth(nowMs, value) {
    const rt = this.rt;
    if (this.cfg.addonMode === 0 || !Number.isFinite(nowMs) || this._inCalibrationFlow()) return;
    if (rt.pressureWatchStartMs == null || rt.pressureWatchMin == null || rt.pressureWatchMax == null) {
      rt.pressureWatchStartMs = nowMs;
      rt.pressureWatchMin = value;
      rt.pressureWatchMax = value;
      return;
    }
    const min = Math.min(rt.pressureWatchMin, value);
    const max = Math.max(rt.pressureWatchMax, value);
    if (max - min >= PRESSURE_STALL_DELTA_KPA) {
      if (rt.pressureStalled) {
        rt.pressureStalled = false;
        this._healthLog(
          'pressureResume', 'info', `压力读数恢复变化（${fmtFixed(value, 1)}kPa）`, nowMs,
          undefined, 'pressure', 'changing',
        );
      }
      rt.pressureWatchStartMs = nowMs;
      rt.pressureWatchMin = value;
      rt.pressureWatchMax = value;
      return;
    }
    rt.pressureWatchMin = min;
    rt.pressureWatchMax = max;
  }

  _checkPressureHealth(nowMs) {
    const rt = this.rt;
    if (this._inCalibrationFlow()) return;
    if (this.cfg.addonMode === 0 || !rt.hasPressure || rt.pressureStalled) return;
    if (rt.pressureWatchStartMs == null || rt.pressureWatchMin == null || rt.pressureWatchMax == null) return;
    if (rt.pressureWatchMax - rt.pressureWatchMin >= PRESSURE_STALL_DELTA_KPA) return;
    if (nowMs - rt.pressureWatchStartMs < PRESSURE_STALL_MS) return;
    rt.pressureStalled = true;
    this._healthLog(
      'pressureStall',
      'warn',
      `压力读数 10 秒未变化（${fmtFixed(rt.pressure, 1)}kPa），可能传感器没接好`,
      nowMs,
      undefined,
      'pressure',
      'stalled',
    );
  }

  // 方向置信度高低切换（含 mag / posture / jump / gap），同类至少间隔 5 秒
  _checkConfidenceHealth(nowMs) {
    const rt = this.rt;
    const confidence = this._headingConfidence();
    let reason = this._headingConfidenceReason();
    if (reason === 'posture' && rt.phase !== PHASE.POSTURE && rt.headingLowHealthReason === 'tilt-jump') {
      reason = 'tilt-jump';
    }
    const prev = rt.confidenceHealth;
    if (prev && prev.confidence === confidence && prev.reason === reason) return;
    rt.confidenceHealth = { confidence, reason };
    if (confidence === 'low') {
      let message = '方向置信度低，方向偏离判定已暂停';
      if (reason === 'mag') message = '磁场受干扰或未校准，方向偏离判定已暂停';
      else if (reason === 'jump') message = '姿态突变，已冻结航向等待稳定';
      else if (reason === 'gap') message = '姿态数据间隔过大，等待重新稳定';
      else if (reason === 'posture') message = '起趴姿态中，方向偏离判定已暂停';
      else if (reason === 'tilt-jump') message = '姿态突变，方向判定暂停';
      this._healthLog(
        'headingLow', 'warn', message, nowMs,
        { event: 'heading-confidence', confidence: 'low', reason },
        'heading', `low:${reason}`,
      );
    } else if (prev && prev.confidence === 'low') {
      const message = prev.reason === 'mag'
        ? '磁场信号稳定，方向判定已恢复'
        : '航向信号稳定，已恢复方向判定';
      this._healthLog(
        'headingHigh', 'info', message, nowMs,
        { event: 'heading-confidence', confidence: 'high', reason: prev.reason },
        'heading', 'high',
      );
    }
  }

  // 校准后补到的压力样本收满 PRESSURE_BASELINE_MS 才定基线（传感器只在变化时上报也能收口）
  _settlePressureBaseline(nowMs) {
    const rt = this.rt;
    if (rt.baseline.pressure != null || !rt.pressureLateStartMs) return;
    if (nowMs - rt.pressureLateStartMs < PRESSURE_BASELINE_MS) return;
    if (!rt.pressureLateSamples.length) {
      rt.pressureLateStartMs = 0;
      return;
    }
    rt.baseline.pressure = mean(rt.pressureLateSamples);
    rt.pressureLateSamples = [];
    rt.pressureLateStartMs = 0;
    rt.pressurePending = false;
    rt.sensorWaitUntilMs = 0;
    this._log('info', `提肛压力基线 ${round1(rt.baseline.pressure)}kPa`, nowMs);
  }

  // 动作能量：1 秒滑动窗口内的 |accel| 标准差与 |gyro| 均值。
  // 能量 0..1 = clamp(max(相对阈值的倍数) / 2, 0, 1)：刚到阈值是 0.5，两倍阈值饱和。
  // afterMs > 0 时严格排除 <= afterMs 的样本（如松开瞬间及之前的爬行样本）。
  _motionStats(nowMs, afterMs = 0) {
    const rt = this.rt;
    const cutoff = nowMs - MOTION_WINDOW_MS;
    const rows = rt.motionSamples.filter(
      (row) => row.ts >= cutoff && row.ts <= nowMs && (!(afterMs > 0) || row.ts > afterMs),
    );
    const accelRows = rows.map((row) => row.a).filter((value) => Number.isFinite(value));
    const gyroRows = rows.map((row) => row.g).filter((value) => Number.isFinite(value));
    const accelStd = stdDev(accelRows);
    const gyroMean = gyroRows.length ? mean(gyroRows) : 0;
    const baseline = rt.baseline;
    const ratioA = (accelStd - baseline.accelStd) / Math.max(0.01, this.cfg.motionAccelStd);
    const ratioG = (gyroMean - baseline.gyroMean) / Math.max(0.01, this.cfg.motionGyroDps);
    const moving = accelStd > baseline.accelStd + this.cfg.motionAccelStd
      || gyroMean > baseline.gyroMean + this.cfg.motionGyroDps;
    return {
      energy: Math.round(clamp(Math.max(ratioA, ratioG) / 2, 0, 1) * 100) / 100,
      moving,
      accelStd: Math.round(accelStd * 1000) / 1000,
      gyroMean: Math.round(gyroMean * 100) / 100,
    };
  }

  _edgingPhaseFor(pressure) {
    const mid = this.cfg.edgingMid;
    const critical = Math.max(this.cfg.edgingCritical, mid + 0.1);
    if (pressure < mid) return 'CALM';
    if (pressure < critical) return 'MIDDLE';
    return 'EDGING';
  }

  // ---- 内部：推进 ----

  _advance(nowMs) {
    const rt = this.rt;
    if (!rt.running) return;
    if (rt.endTimeMs && nowMs >= rt.endTimeMs) {
      this._finish(nowMs, 'time');
      return;
    }
    this._updateSensorOnline(nowMs);
    this._checkPressureHealth(nowMs);
    this._checkConfidenceHealth(nowMs);
    this._flushHealthLogs(nowMs);
    this._maybeStateLog(nowMs);
    // 等待校准：不判定、不电击，等 B 端点「开始校准」
    if (rt.phase === PHASE.WAIT_CALIB) return;
    // 校准倒计时：不采样、不因动作重启，时间到才进入 CALIBRATING
    if (rt.phase === PHASE.COUNTDOWN) {
      this._checkCalibCountdown(nowMs);
      if (rt.phase === PHASE.COUNTDOWN) return;
    }
    if (rt.phase === PHASE.CALIBRATING) {
      this._checkCalibration(nowMs);
      if (rt.phase === PHASE.CALIBRATING) return;
    }
    if (!this.cfg.testMode) {
      this._checkAddonDeadline(nowMs);
      this._checkKeepalive(nowMs);
    }
    // IMU 离线：暂停全部判定与附加规则，只保留 A 端的按住超时处理
    if (!rt.sensorOnline) return;
    // 姿态与校准基准相差过大：确认后提示重新校准（不电击、不计违规）；未确认前也暂缓全部判定
    if (!this._checkCalibrationTilt(nowMs)) return;
    // 纯预测只保留采样、校准和连接状态，不跑游戏判罚或附加规则。
    if (this.cfg.testMode) return;
    this._updateAddon(nowMs);
    if (rt.phase === PHASE.MOVING && rt.command && DRIVE_CMDS.has(rt.command.cmd)) {
      this._recordHeadingHistory(nowMs);
    }
    this._judge(nowMs);
  }

  _updateSensorOnline(nowMs) {
    const rt = this.rt;
    const online = rt.hasImu && (nowMs - rt.lastImuAtMs) <= IMU_OFFLINE_MS;
    if (rt.sensorOnline && !online) {
      this._markImuOffline(nowMs);
    } else if (!rt.sensorOnline && online) {
      // 恢复后重新给缓冲/窗口，避免刚上线就按过期截止时间判违规
      rt.motionSamples = [];
      if (rt.phase === PHASE.MOVING && rt.command) {
        if (DRIVE_CMDS.has(rt.command.cmd)) this._resetHeadingEpoch(nowMs, this._heading());
        rt.command.deadlineMs = nowMs + Math.max(0, this.cfg.reactionSec) * 1000;
      } else if (rt.phase === PHASE.TURNING && rt.command) {
        rt.command.windowRef = this._heading();
        rt.command.deadlineMs = nowMs + Math.max(0, this.cfg.reactionSec) * 1000;
      } else if (rt.phase === PHASE.POSTURE && rt.command) {
        rt.command.deadlineMs = nowMs + Math.max(0, this.cfg.postureSec) * 1000;
      } else if (rt.phase === PHASE.STOPPED) {
        rt.stoppedAtMs = nowMs;
        rt.stopCheckAtMs = nowMs + Math.max(0, this.cfg.stopGraceSec) * 1000;
      } else if (rt.phase === PHASE.CALIBRATING && rt.hasImuDropout) {
        // 校准期间断线：恢复后重新采满 calibSec，避免拿断档前的旧样本当基线（开局首包不算断线）
        rt.calibEndMs = nowMs + Math.max(1, this.cfg.calibSec) * 1000;
        rt.calibAccel = [];
        rt.calibAccelVecs = [];
        rt.calibQuatGravityVecs = [];
        rt.calibGyro = [];
      }
      rt.addonBelowSinceMs = 0;
      this._healthLog('imuOnline', 'info', 'IMU 数据恢复', nowMs, undefined, 'imu', 'online');
    }
    rt.sensorOnline = online;
  }

  // 校准倒计时结束：进入 CALIBRATING 并开始采集（此时才发 calib_start 语音）
  _checkCalibCountdown(nowMs) {
    const rt = this.rt;
    if (nowMs < rt.calibCountdownEndMs) return;
    this._beginCalibrating(nowMs, '开始校准，请保持不动');
  }

  // 倒计时结束后进入校准采集：清空采样窗口、发 calib_start、写开始日志
  _beginCalibrating(nowMs, message) {
    const rt = this.rt;
    rt.phase = PHASE.CALIBRATING;
    rt.calibCountdownEndMs = 0;
    rt.calibEndMs = nowMs + Math.max(1, this.cfg.calibSec) * 1000;
    rt.savedCalibRejected = false;
    rt.motionSamples = []; // 倒计时/等待期间的动作不污染校准的动作检测窗口
    rt.calibAccel = [];
    rt.calibAccelVecs = [];
    rt.calibQuatGravityVecs = [];
    rt.calibGyro = [];
    rt.calibPressure = [];
    this._emitPrompt('calib_start', nowMs);
    this._log('info', message, nowMs, {
      event: 'calibration',
      action: 'start',
      calibSec: this.cfg.calibSec,
      calibEndMs: rt.calibEndMs,
      retries: rt.calibRetries,
    });
  }

  // 校准期间：IMU 断线就顺延到数据恢复；检测到动作就重新校准；
  // 静止满 calibSec 才采基线（校准时还没有基线，阈值直接和绝对值比）。
  _checkCalibration(nowMs) {
    const rt = this.rt;
    if (!rt.sensorOnline) return;
    const motion = this._motionStats(nowMs);
    if (motion.accelStd > this.cfg.motionAccelStd || motion.gyroMean > this.cfg.motionGyroDps) {
      rt.calibRetries += 1;
      rt.calibEndMs = nowMs + Math.max(1, this.cfg.calibSec) * 1000;
      rt.calibAccel = [];
      rt.calibAccelVecs = [];
      rt.calibQuatGravityVecs = [];
      rt.calibGyro = [];
      this._emitPrompt('calib_start', nowMs);
      this._log('warn', `检测到移动，重新校准（第 ${rt.calibRetries} 次）`, nowMs, {
        event: 'calibration',
        action: 'restart',
        retries: rt.calibRetries,
        accelStd: round2(motion.accelStd),
        gyroMean: round2(motion.gyroMean),
        accelThreshold: round2(this.cfg.motionAccelStd),
        gyroThreshold: round2(this.cfg.motionGyroDps),
      });
      return;
    }
    if (nowMs >= rt.calibEndMs) this._finishCalibration(nowMs);
  }

  _finishCalibration(nowMs) {
    const rt = this.rt;
    rt.baseline.accelStd = stdDev(rt.calibAccel);
    rt.baseline.gyroMean = rt.calibGyro.length ? mean(rt.calibGyro) : 0;
    if (rt.calibAccelVecs.length) {
      const meanVec = [
        mean(rt.calibAccelVecs.map((v) => v[0])),
        mean(rt.calibAccelVecs.map((v) => v[1])),
        mean(rt.calibAccelVecs.map((v) => v[2])),
      ];
      rt.baseline.gravity = normalize3(meanVec);
    } else if (rt.gravity) {
      rt.baseline.gravity = normalize3(rt.gravity);
    }
    if (rt.calibQuatGravityVecs.length) {
      const meanQuatVec = [
        mean(rt.calibQuatGravityVecs.map((v) => v[0])),
        mean(rt.calibQuatGravityVecs.map((v) => v[1])),
        mean(rt.calibQuatGravityVecs.map((v) => v[2])),
      ];
      rt.baseline.quatGravity = normalize3(meanQuatVec);
    } else if (rt.quatGravity) {
      rt.baseline.quatGravity = normalize3(rt.quatGravity);
    }
    if (rt.calibPressure.length) rt.baseline.pressure = mean(rt.calibPressure);
    rt.lastCalibration = {
      version: 1,
      savedAtMs: nowMs,
      quatGravity: roundVec4(rt.baseline.quatGravity),
      gravity: roundVec4(rt.baseline.gravity),
      accelStd: round4(rt.baseline.accelStd),
      gyroMean: round4(rt.baseline.gyroMean),
    };
    // 与 seed 锁存语义一致：校准完成时压力已在临界以上只锁存，等回落再重新武装
    if (this.cfg.addonMode === 2 && rt.pressure != null) {
      rt.edgingPhase = this._edgingPhaseFor(rt.pressure);
      if (rt.edgingPhase === 'EDGING') rt.edgingLatched = true;
    }
    this._completeCalibrationCommon(nowMs);
    this._log(
      'info',
      `校准完成（加速度基线 ${round1(rt.baseline.accelStd)}，角速度基线 ${round1(rt.baseline.gyroMean)}）`,
      nowMs,
      {
        event: 'calibration',
        action: 'end',
        accelStd: round2(rt.baseline.accelStd),
        gyroMean: round2(rt.baseline.gyroMean),
        pressureBaseline: round2(rt.baseline.pressure),
        hasGravity: !!rt.baseline.gravity,
        hasQuatGravity: !!rt.baseline.quatGravity,
        magAccuracy: rt.magAccuracy,
      },
    );
    this._awaitPressureAfterCalib(nowMs);
  }

  // 校准完成（正常校准 / 复用上次校准）共用的收尾：清采样、重锚航向、进入 STOPPED、发 calib_done
  _completeCalibrationCommon(nowMs, forceAnchor) {
    const rt = this.rt;
    rt.calibDoneAtMs = nowMs;
    rt.calibAccel = [];
    rt.calibAccelVecs = [];
    rt.calibQuatGravityVecs = [];
    rt.calibGyro = [];
    rt.calibPressure = [];
    rt.calibInvalidTiltDeg = null;
    rt.savedCalibRejected = false;
    if (rt.quat && (forceAnchor || !rt.headingLowReason)) {
      this._reanchorHeading(rt.quat);
      rt.headingSamples = [{ ts: nowMs, raw: rt.headingRaw }];
    }
    rt.posture = POSTURE.PRONE;
    rt.postureBrokenCooldownUntilMs = 0;
    this._enterStopped(nowMs);
    this._resetPressureWatch(nowMs);
    this._emitPrompt('calib_done', nowMs);
  }

  // 校准结束后附加规则仍无压力数据：进入等待补收状态
  _awaitPressureAfterCalib(nowMs) {
    const rt = this.rt;
    if (this.cfg.addonMode !== 0 && !rt.hasPressure) {
      rt.pressurePending = true;
      rt.sensorWaitUntilMs = nowMs + SENSOR_WAIT_MS;
      rt.sensorWarned = false;
      this._log('info', '附加规则等待括约肌压力数据…', nowMs);
    }
  }

  _checkAddonDeadline(nowMs) {
    const rt = this.rt;
    this._settlePressureBaseline(nowMs);
    // 校准结束 ADDON_NO_SENSOR_MS 后仍没有任何压力数据 → 附加规则判为未生效（只提示，不电）
    if (this.cfg.addonMode !== 0 && !rt.hasPressure && rt.calibDoneAtMs
      && nowMs >= rt.calibDoneAtMs + ADDON_NO_SENSOR_MS && !rt.addonNoSensor) {
      rt.addonNoSensor = true;
      this._log('warn', '附加规则未生效：没有压力数据', nowMs);
    }
    if (!rt.pressurePending) return;
    if (rt.hasPressure) {
      rt.pressurePending = false;
      rt.sensorWaitUntilMs = 0;
      return;
    }
    if (rt.sensorWaitUntilMs && nowMs >= rt.sensorWaitUntilMs) {
      rt.pressurePending = false;
      rt.sensorWarned = true;
      rt.addonOk = null;
      this._log('warn', '附加规则缺少括约肌压力数据，暂不判定（不会电击）', nowMs);
    }
  }

  _updateAddon(nowMs) {
    const rt = this.rt;
    if (this.cfg.addonMode === 1) return this._updatePelvic(nowMs);
    if (this.cfg.addonMode === 2) return this._updateEdging(nowMs);
    rt.addonOk = null;
    rt.addonBelowSinceMs = 0;
  }

  _updatePelvic(nowMs) {
    const rt = this.rt;
    const target = this._pelvicTarget();
    if (target == null || rt.pressure == null) {
      rt.addonOk = null;
      rt.addonBelowSinceMs = 0;
      return;
    }
    const ok = rt.pressure >= target;
    rt.addonOk = ok;
    if (ok) {
      rt.addonBelowSinceMs = 0;
      rt.addonPromptArmed = true;
      return;
    }
    const eligible = !this.cfg.pelvicOnlyMoving
      || rt.phase === PHASE.MOVING
      || rt.phase === PHASE.TURNING;
    if (!eligible) {
      rt.addonBelowSinceMs = 0; // 不在要求时段：不累计宽限
      return;
    }
    if (!rt.addonBelowSinceMs) {
      rt.addonBelowSinceMs = nowMs;
      if (rt.addonPromptArmed) {
        this._emitPrompt('pelvic_remind', nowMs);
        rt.addonPromptArmed = false;
        this._log('info', `提肛压力低于目标 ${round1(target)}kPa`, nowMs);
      }
    }
    if (nowMs - rt.addonBelowSinceMs >= Math.max(0, this.cfg.pelvicGraceSec) * 1000) {
      this._violate(nowMs, 'pelvic');
      rt.addonBelowSinceMs = nowMs; // 再宽限一轮，持续不达标就继续判
    }
  }

  _updateEdging(nowMs) {
    const rt = this.rt;
    if (rt.pressure == null) {
      rt.addonOk = null;
      rt.edgingPhase = null;
      return;
    }
    const phase = this._edgingPhaseFor(rt.pressure);
    rt.edgingPhase = phase;
    rt.addonOk = phase !== 'EDGING';
    if (phase === 'EDGING') {
      if (!rt.edgingLatched) {
        rt.edgingLatched = true;
        // 寸止到临界电一次；这是附加规则，不升档（文档化的设计决定）
        this._violate(nowMs, 'edging', { escalate: false, prompt: 'edging_peak' });
      }
    } else if (phase === 'CALM') {
      rt.edgingLatched = false; // 回落到中间值以下才重新武装
    }
  }

  _pushRecentResult(entry) {
    const list = this.rt.recentResults;
    list.unshift(entry);
    if (list.length > 8) list.length = 8;
  }

  _violate(nowMs, reason, options = {}) {
    const rt = this.rt;
    const testMode = !!this.cfg.testMode;
    rt.stats.violations += 1;
    rt.compliantStreak = 0;
    if (rt.command) {
      rt.command.status = 'violating';
      rt.command.violated = true;
      // 服从率按「指令」算：同一条指令反复被判只计一次
      if (!rt.command.violationCounted) {
        rt.command.violationCounted = true;
        rt.stats.violatedCommands += 1;
      }
    }
    this._emitPrompt(options.prompt || 'violation', nowMs);
    const reasonInfo = this._violationReasonInfo(nowMs, reason);
    const durationMs = Math.round(clamp(this.cfg.shockDurationMs, 100, 5000));
    const cmd = rt.command ? rt.command.cmd : null;
    if (this._turnViolated) {
      const shock = this._turnShock || { level: rt.level, voltage: this._levelVoltage(), durationMs };
      const detail = this._violationDetail(reason, reasonInfo, {
        level: shock.level,
        voltage: shock.voltage,
        durationMs: shock.durationMs,
        escalated: false,
        merged: true,
      });
      if (testMode) detail.test = true;
      rt.lastViolation = {
        reason, label: reasonInfo.label, message: reasonInfo.message,
        want: reasonInfo.want, actual: reasonInfo.actual, detail: reasonInfo.detail,
        atMs: nowMs, cmd,
        level: shock.level, voltage: shock.voltage, durationMs: shock.durationMs,
        test: testMode, merged: true,
      };
      this._pushRecentResult({
        kind: 'violation', atMs: nowMs, cmd, reason,
        label: reasonInfo.label, message: reasonInfo.message,
        want: reasonInfo.want, actual: reasonInfo.actual, detail: reasonInfo.detail,
        voltage: shock.voltage, test: testMode,
      });
      const mergedMsg = testMode
        ? `测试模式：不服从（${reasonInfo.message}），本应电击 ${shock.voltage}V，未执行`
        : `同一时刻多条违规，合并为一次电击（${reasonInfo.label}）`;
      this._log('warn', mergedMsg, nowMs, detail);
      return;
    }
    this._turnViolated = true;
    const level = rt.level;
    const voltage = this._levelVoltage();
    const escalate = !testMode && options.escalate !== false && this.cfg.escalation && rt.level < this._maxLevel();
    const detail = this._violationDetail(reason, reasonInfo, { level, voltage, durationMs, escalated: escalate });
    if (testMode) detail.test = true;
    rt.lastViolation = {
      reason, label: reasonInfo.label, message: reasonInfo.message,
      want: reasonInfo.want, actual: reasonInfo.actual, detail: reasonInfo.detail,
      atMs: nowMs, cmd, level, voltage, durationMs, test: testMode,
    };
    this._pushRecentResult({
      kind: 'violation', atMs: nowMs, cmd, reason,
      label: reasonInfo.label, message: reasonInfo.message,
      want: reasonInfo.want, actual: reasonInfo.actual, detail: reasonInfo.detail,
      voltage, test: testMode,
    });
    if (testMode) {
      this._turnShock = { level, voltage, durationMs };
      this._log('warn', `测试模式：不服从（${reasonInfo.message}），本应电击 ${voltage}V，未执行`, nowMs, detail);
      return;
    }
    rt.stats.shocks += 1;
    this._turnShock = { level, voltage, durationMs };
    this._effects.push({ type: 'device.shock', role: 'punish', voltage, durationMs });
    this._log('warn', `不服从（${reasonInfo.message}），电击 ${voltage}V`, nowMs, detail);
    if (escalate) {
      rt.level += 1;
      this._emitPrompt('level_up', nowMs);
      this._log('info', `升到 ${rt.level} 档`, nowMs);
    }
  }

  _violationDetail(reason, reasonInfo, overrides = {}) {
    const rt = this.rt;
    const detail = {
      event: 'violation',
      reason,
      cmd: rt.command ? rt.command.cmd : null,
      phase: rt.phase,
      posture: rt.posture,
      level: overrides.level != null ? overrides.level : rt.level,
      voltage: overrides.voltage,
      durationMs: overrides.durationMs,
      escalated: !!overrides.escalated,
    };
    if (overrides.merged) detail.merged = true;
    return Object.assign(detail, reasonInfo.extra || {});
  }

  _violationReasonInfo(nowMs, reason) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (reason === 'pelvic') {
      const pressure = rt.pressure;
      const baseline = rt.baseline.pressure;
      const target = this._pelvicTarget();
      const want = `提肛压力 ≥ ${fmtFixed(target, 1)} kPa`;
      const actual = `${fmtFixed(pressure, 1)} kPa`;
      return {
        label: '提肛压力不足',
        want,
        actual,
        detail: `提肛压力不足 ${fmtFixed(pressure, 1)}/${fmtFixed(target, 1)}kPa`,
        message: `要求${want}，实际${actual}`,
        extra: {
          pressure: round2(pressure),
          baseline: round2(baseline),
          target: round2(target),
          graceSec: cfg.pelvicGraceSec,
          onlyMoving: !!cfg.pelvicOnlyMoving,
        },
      };
    }
    if (reason === 'edging') {
      const pressure = rt.pressure;
      const mid = cfg.edgingMid;
      const critical = Math.max(cfg.edgingCritical, mid + 0.1);
      const want = `压力低于 ${fmtFixed(critical, 1)} kPa`;
      const actual = `${fmtFixed(pressure, 1)} kPa`;
      return {
        label: '寸止压力超临界',
        want,
        actual,
        detail: `寸止压力 ${fmtFixed(pressure, 1)}kPa 达到临界 ${fmtFixed(critical, 1)}kPa`,
        message: `要求${want}，实际${actual}`,
        extra: { pressure: round2(pressure), mid: round2(mid), critical: round2(critical) },
      };
    }
    if (reason === 'no-start' || reason === 'no-move' || reason === 'not-stopped') {
      const stats = reason === 'not-stopped'
        ? this._motionStats(nowMs, rt.stoppedAtMs)
        : this._motionStats(nowMs);
      const label = reason === 'no-start' ? '未起步' : (reason === 'no-move' ? '未继续移动' : '未停止');
      const cmd = rt.command ? rt.command.cmd : null;
      const cmdText = CMD_TEXT[cmd] || cmd || '移动';
      const accelLimit = rt.baseline.accelStd + cfg.motionAccelStd;
      const gyroLimit = rt.baseline.gyroMean + cfg.motionGyroDps;
      let want = '停下别动';
      let actual = '还在动';
      if (reason === 'no-start') { want = cmdText; actual = '没动'; }
      else if (reason === 'no-move') { want = `一直${cmdText}`; actual = '中途停了'; }
      return {
        label,
        want,
        actual,
        detail: `加速度波动 ${fmtFixed(stats.accelStd, 2)}/${fmtFixed(accelLimit, 2)}m/s²，角速度 ${fmtFixed(stats.gyroMean, 1)}/${fmtFixed(gyroLimit, 1)}°/s`,
        message: `要求${want}，实际${actual}`,
        extra: {
          accelStd: round2(stats.accelStd),
          gyroMean: round2(stats.gyroMean),
          baselineAccelStd: round2(rt.baseline.accelStd),
          baselineGyroMean: round2(rt.baseline.gyroMean),
          accelThreshold: round2(accelLimit),
          gyroThreshold: round2(gyroLimit),
          accelDelta: round2(cfg.motionAccelStd),
          gyroDelta: round2(cfg.motionGyroDps),
        },
      };
    }
    return this._violationReasonInfoExtra(nowMs, reason);
  }

  _violationReasonInfoExtra(nowMs, reason) {
    const rt = this.rt;
    const cfg = this.cfg;
    if (reason === 'off-heading') {
      const command = rt.command;
      const tolerance = cfg.headingTolerance;
      const info = command && command.lastOffHeading;
      const delta = info
        ? info.headingDelta
        : (command ? this._epochSmoothedHeading(nowMs, command) - command.headingRef : 0);
      const extra = { headingDelta: round2(delta), tolerance: round2(tolerance), confidence: this._headingConfidence() };
      if (info) {
        extra.refHeading = info.refHeading;
        extra.currentHeading = info.currentHeading;
        extra.windowMs = info.windowMs;
        extra.refSource = info.refSource;
        extra.offHeadingCount = info.offHeadingCount;
      }
      const cmdText = command ? (CMD_TEXT[command.cmd] || command.cmd) : '前进';
      const want = `直着${cmdText}（偏差 ≤ ${fmtAngleShort(tolerance)}°）`;
      const actual = `偏了 ${fmtAngleSide(Math.abs(delta), tolerance, 'over')}°`;
      return {
        label: '朝向偏离',
        want,
        actual,
        detail: `朝向偏离 ${fmtFixed(Math.abs(delta), 1)}° 超过容差 ${fmtFixed(tolerance, 1)}°`,
        message: `要求${want}，实际${actual}`,
        extra,
      };
    }
    if (reason === 'turn-timeout') {
      const progress = this._commandProgress();
      const target = this._commandTarget();
      const cmd = rt.command ? rt.command.cmd : null;
      const cmdText = CMD_TEXT[cmd] || '转向';
      const want = `${cmdText} ${fmtAngleShort(target)}°`;
      let actual;
      if (progress < 0) {
        const opposite = cmd === 'right' ? '左' : '右';
        actual = `往${opposite}转了 ${fmtAngleShort(-progress)}°`;
      } else {
        actual = `只转了 ${fmtAngleSide(progress, target, 'under')}°`;
      }
      return {
        label: '转向不足',
        want,
        actual,
        detail: `转向不足 ${fmtFixed(progress, 1)}/${fmtFixed(target, 1)}°`,
        message: `要求${want}，实际${actual}`,
        extra: { progressDeg: round2(progress), targetDeg: round2(target) },
      };
    }
    if (reason === 'posture-timeout' || reason === 'posture-broken') {
      const tilt = this._tiltDeg();
      let threshold;
      if (reason === 'posture-timeout') {
        threshold = rt.command && rt.command.cmd === 'stand' ? cfg.standAngleDeg : cfg.proneAngleDeg;
      } else if (rt.posture === POSTURE.STANDING) {
        threshold = Math.max(cfg.proneAngleDeg + 10, cfg.standAngleDeg - 15);
      } else {
        threshold = Math.min(cfg.standAngleDeg - 10, cfg.proneAngleDeg + 20);
      }
      const label = reason === 'posture-timeout' ? '起趴超时' : '姿态失守';
      let want;
      let actual;
      if (reason === 'posture-timeout') {
        const stand = !!(rt.command && rt.command.cmd === 'stand');
        want = stand
          ? `立起来（倾角 ≥ ${fmtAngleShort(cfg.standAngleDeg)}°）`
          : `爬下（倾角 ≤ ${fmtAngleShort(cfg.proneAngleDeg)}°）`;
        actual = stand
          ? `还没立起来，倾角 ${fmtAngleSide(tilt, cfg.standAngleDeg, 'under')}°`
          : `还没趴下，倾角 ${fmtAngleSide(tilt, cfg.proneAngleDeg, 'over')}°`;
      } else if (rt.posture === POSTURE.STANDING) {
        want = '保持直立';
        actual = `趴下去了，倾角 ${fmtAngleShort(tilt)}°`;
      } else {
        want = '保持趴姿';
        actual = `身体抬起来了，倾角 ${fmtAngleShort(tilt)}°`;
      }
      return {
        label,
        want,
        actual,
        detail: `${label}，倾角 ${fmtFixed(tilt, 1)}°/判定角 ${fmtFixed(threshold, 1)}°`,
        message: `要求${want}，实际${actual}`,
        extra: { tiltDeg: round2(tilt), thresholdDeg: round2(threshold) },
      };
    }
    return { label: reason, want: '', actual: '', detail: reason, message: reason, extra: {} };
  }

  // ---- 内部：指令 ----

  _onPress(nowMs, cmd) {
    const rt = this.rt;
    const current = rt.command;
    if (current && current.cmd === cmd) {
      if (POSTURE_CMDS.has(cmd)) return;
      // 按住期间每 400ms 重发：只续命，不重置窗口
      current.lastPressMs = nowMs;
      current.held = true;
      return;
    }
    if (cmd === 'stand' && rt.posture === POSTURE.STANDING && !(current && current.cmd === 'prone')) {
      this._commandIgnored(nowMs, cmd, 'already-standing');
      return;
    }
    if (cmd === 'prone' && rt.posture === POSTURE.PRONE && !(current && current.cmd === 'stand')) {
      this._commandIgnored(nowMs, cmd, 'already-prone');
      return;
    }
    if (DRIVE_CMDS.has(cmd) && rt.posture === POSTURE.STANDING) {
      this._commandIgnored(nowMs, cmd, 'standing');
      return;
    }
    this._startCommand(nowMs, cmd);
  }

  _startCommand(nowMs, cmd) {
    const rt = this.rt;
    if (rt.pendingCheck) {
      // 还在停止缓冲期内就被新指令取代：按中性取消停止检查，避免把刚结束爬行的滑动窗口余波误判为 not-stopped
      if (rt.stopCheckAtMs && nowMs < rt.stopCheckAtMs) {
        rt.pendingCheck = null;
        this._log('debug', '停止缓冲期内收到新指令，取消停止检查', nowMs);
      } else if (rt.sensorOnline) {
        this._resolveStopCheck(nowMs);
      } else {
        rt.pendingCheck = null;
      }
    }
    if (rt.command) this._endCommand(nowMs, 'replaced');
    const isPosture = POSTURE_CMDS.has(cmd);
    const windowMs = Math.max(0, isPosture ? this.cfg.postureSec : this.cfg.reactionSec) * 1000;
    const heading = this._heading();
    rt.command = {
      cmd,
      held: !isPosture,
      sinceMs: nowMs,
      deadlineMs: nowMs + windowMs,
      headingRef: heading,
      headingRefSource: 'command-start',
      headingEpochStartMs: nowMs,
      headingHistory: [],
      offHeadingCount: 0,
      lastOffHeading: null,
      windowRef: heading,
      lastPressMs: isPosture ? 0 : nowMs,
      status: 'pending',
      violated: false,
      violationCounted: false,
      judged: false,
      everMoved: false,
    };
    rt.stats.commands += 1;
    rt.phase = isPosture ? PHASE.POSTURE : (TURN_CMDS.has(cmd) ? PHASE.TURNING : PHASE.MOVING);
    rt.stoppedAtMs = 0;
    rt.stopCheckAtMs = 0;
    rt.addonBelowSinceMs = 0;
    if (isPosture) rt.postureBrokenCooldownUntilMs = 0;
    this._emitPrompt(`cmd_${cmd}`, nowMs);
    this._log('info', `指令：${CMD_TEXT[cmd]}`, nowMs, {
      event: 'command',
      action: 'start',
      cmd,
      phase: rt.phase,
      posture: rt.posture,
      level: rt.level,
      held: !isPosture,
      windowMs,
      deadlineMs: nowMs + windowMs,
      heading: round2(this._heading()),
    });
  }

  // 真正完成一条指令：只有这里能加连续完成并降档（规则：只有真完成才降档）
  _completeCommand(nowMs, cmd = null) {
    const rt = this.rt;
    rt.stats.completed += 1;
    rt.compliantStreak += 1;
    const cmdText = CMD_TEXT[cmd] || cmd || '--';
    this._pushRecentResult({
      kind: 'complete', atMs: nowMs, cmd: cmd || null, label: '完成', message: `${cmdText} 完成`,
    });
    if (this.cfg.escalation && rt.compliantStreak >= Math.max(1, Math.round(this.cfg.deescalateAfter))) {
      rt.compliantStreak = 0;
      if (rt.level > 1) {
        rt.level -= 1;
        this._emitPrompt('level_down', nowMs);
        this._log('info', `降到 ${rt.level} 档`, nowMs);
      }
    }
    this._log('info', `指令完成（${CMD_TEXT[cmd] || cmd || '--'}）`, nowMs, {
      event: 'command',
      action: 'end',
      cmd,
      reason: 'complete',
      phase: rt.phase,
      posture: rt.posture,
      level: rt.level,
      compliantStreak: rt.compliantStreak,
    });
  }

  // 指令结束但没有完成：违规过的清零连续完成；没违规的算中性，连续完成不变
  _endCommand(nowMs, reason) {
    const rt = this.rt;
    const command = rt.command;
    if (!command) return;
    rt.command = null;
    if (command.violated) rt.compliantStreak = 0;
    this._log('info', `指令结束（${reason}）`, nowMs, {
      event: 'command',
      action: 'end',
      cmd: command.cmd,
      reason,
      phase: rt.phase,
      posture: rt.posture,
      level: rt.level,
      violated: !!command.violated,
      judged: !!command.judged,
      held: !!command.held,
    });
  }

  // 前进/后退松开（含按住超时）：只有经过动作判定的指令才进入「待完成」，
  // 完成与否由之后的停止检查决定（还在爬 = not-stopped，永不完成）
  _releaseDrive(nowMs, command, reason) {
    const rt = this.rt;
    if (!command) return;
    rt.command = null;
    const outcome = command.violated ? 'violated' : (command.judged ? 'pending-stop' : 'unjudged');
    const outcomeText = command.violated ? '违规不算完成' : (command.judged ? '等待停止检查' : '未进入动作判定，中性');
    this._log('info', `指令结束（${reason}，${outcomeText}）`, nowMs, {
      event: 'command',
      action: 'end',
      cmd: command.cmd,
      reason,
      outcome,
      phase: rt.phase,
      posture: rt.posture,
      level: rt.level,
      violated: !!command.violated,
      judged: !!command.judged,
      held: false,
    });
    if (command.violated) return;
    if (!command.judged) return;
    rt.pendingCheck = { cmd: command.cmd, reason };
  }

  // 停止检查：静止 = 待完成的指令真正完成；还在爬 = not-stopped 违规，永不完成
  _resolveStopCheck(nowMs) {
    const rt = this.rt;
    const pending = rt.pendingCheck;
    rt.pendingCheck = null;
    const stats = this._motionStats(nowMs, rt.stoppedAtMs);
    if (stats.moving) {
      if (pending) rt.stats.violatedCommands += 1;
      this._violate(nowMs, 'not-stopped');
      rt.stopCheckAtMs = nowMs + Math.max(0, this.cfg.reactionSec) * 1000;
      return;
    }
    if (pending) {
      const accelLimit = rt.baseline.accelStd + this.cfg.motionAccelStd;
      const gyroLimit = rt.baseline.gyroMean + this.cfg.motionGyroDps;
      this._judgePassLog('stop', nowMs, pending.cmd, {
        accelStd: round2(stats.accelStd),
        gyroMean: round2(stats.gyroMean),
        baselineAccelStd: round2(rt.baseline.accelStd),
        baselineGyroMean: round2(rt.baseline.gyroMean),
        accelThreshold: round2(accelLimit),
        gyroThreshold: round2(gyroLimit),
        accelDelta: round2(this.cfg.motionAccelStd),
        gyroDelta: round2(this.cfg.motionGyroDps),
      });
      this._completeCommand(nowMs, pending.cmd);
    }
    rt.stopCheckAtMs = nowMs + MOTION_WINDOW_MS;
  }

  _enterStopped(nowMs) {
    const rt = this.rt;
    rt.phase = PHASE.STOPPED;
    rt.stoppedAtMs = nowMs;
    rt.stopCheckAtMs = nowMs + Math.max(0, this.cfg.stopGraceSec) * 1000;
  }

  _onRelease(nowMs, cmd) {
    const rt = this.rt;
    if (!rt.command || rt.command.cmd !== cmd) return;
    const command = rt.command;
    command.held = false;
    command.lastPressMs = 0;
    if (TURN_CMDS.has(cmd) || POSTURE_CMDS.has(cmd)) return; // 转向/起趴：等本窗口判定，不取消窗口也不播停
    this._releaseDrive(nowMs, command, 'release');
    this._enterStopped(nowMs);
    this._emitPrompt('cmd_stop', nowMs);
    this._log('info', '停', nowMs);
  }

  // A 端 1200ms 没重发就视为松开（A 断网时 B 不会被一直要求爬）
  _checkKeepalive(nowMs) {
    const rt = this.rt;
    const command = rt.command;
    if (!command || !command.held) return;
    if (nowMs - command.lastPressMs <= HOLD_KEEPALIVE_MS) return;
    command.held = false;
    command.lastPressMs = 0;
    if (TURN_CMDS.has(command.cmd) || POSTURE_CMDS.has(command.cmd)) return;
    this._releaseDrive(nowMs, command, 'keepalive');
    this._enterStopped(nowMs);
    this._emitPrompt('cmd_stop', nowMs);
    this._log('warn', '按住超时未收到重发，按松开处理', nowMs);
  }

  _judge(nowMs) {
    const phase = this.rt.phase;
    if (phase === PHASE.POSTURE) return this._judgePosture(nowMs);
    this._checkPostureHold(nowMs);
    if (phase === PHASE.MOVING) return this._judgeMoving(nowMs);
    if (phase === PHASE.TURNING) return this._judgeTurning(nowMs);
    if (phase === PHASE.STOPPED) return this._judgeStopped(nowMs);
  }

  _judgePosture(nowMs) {
    const rt = this.rt;
    const command = rt.command;
    if (!command || !POSTURE_CMDS.has(command.cmd)) {
      this._enterStopped(nowMs);
      return;
    }
    const tilt = this._tiltDeg();
    const reached = command.cmd === 'stand'
      ? tilt >= this.cfg.standAngleDeg
      : tilt <= this.cfg.proneAngleDeg;
    if (reached) {
      const threshold = command.cmd === 'stand' ? this.cfg.standAngleDeg : this.cfg.proneAngleDeg;
      this._judgePassLog('posture', nowMs, command.cmd, {
        tiltDeg: round2(tilt),
        thresholdDeg: round2(threshold),
      });
      rt.posture = command.cmd === 'stand' ? POSTURE.STANDING : POSTURE.PRONE;
      rt.postureBrokenCooldownUntilMs = 0;
      if (command.violated) {
        this._endCommand(nowMs, 'posture-after-violation');
      } else {
        rt.command = null;
        this._completeCommand(nowMs, command.cmd);
      }
      this._enterStopped(nowMs);
      return;
    }
    if (nowMs < command.deadlineMs) return;
    this._violate(nowMs, 'posture-timeout');
    command.status = 'violating';
    command.deadlineMs = nowMs + Math.max(0, this.cfg.postureSec) * 1000;
  }

  // 安全用倾角：已确认倾角与待确认候选倾角（疑似突跳帧）取较大值。
  // 候选倾角只用于暂缓判定和触发基准失效，不用于判违规。
  _calibTiltDeg() {
    const rt = this.rt;
    const confirmed = this._tiltDeg();
    let candidate = 0;
    if (rt.baseline.quatGravity && rt.lastQuatGravity) {
      candidate = vecAngleDeg(rt.lastQuatGravity, rt.baseline.quatGravity);
    }
    return Math.max(confirmed, candidate);
  }

  _isCalibTiltOver() {
    const rt = this.rt;
    if (!rt.baseline.quatGravity && !rt.baseline.gravity) return false;
    return this._calibTiltDeg() > RECALIB_TILT_DEG;
  }

  // 姿态与校准基准相差过大：持续超过 RECALIB_TILT_DEG 满 RECALIB_TILT_HOLD_MS 才确认，
  // 确认后进入 WAIT_CALIB 等重新校准（不电击、不计违规）。返回 true 表示可继续正常判定。
  _checkCalibrationTilt(nowMs) {
    const rt = this.rt;
    if (!rt.baseline.quatGravity && !rt.baseline.gravity) {
      rt.recalibTiltSinceMs = null;
      return true;
    }
    const tilt = this._calibTiltDeg();
    if (!(tilt > RECALIB_TILT_DEG)) {
      rt.recalibTiltSinceMs = null;
      return true;
    }
    if (rt.recalibTiltSinceMs == null) rt.recalibTiltSinceMs = nowMs;
    if (nowMs - rt.recalibTiltSinceMs >= RECALIB_TILT_HOLD_MS) {
      this._invalidateCalibration(nowMs, tilt);
      return false;
    }
    // 已超过阈值但未满 1 秒：先暂缓全部判定，避免同 tick 或确认前先电 posture-broken
    return false;
  }

  // 基准失效：结束当前指令、清空基线、进入 WAIT_CALIB，提示重新校准
  _invalidateCalibration(nowMs, tiltDeg) {
    const rt = this.rt;
    if (rt.command) {
      this._log('info', '指令结束（calib-invalid）', nowMs, {
        event: 'command',
        action: 'end',
        cmd: rt.command.cmd,
        reason: 'calib-invalid',
        violated: !!rt.command.violated,
        judged: !!rt.command.judged,
        phase: rt.phase,
        level: rt.level,
      });
    }
    rt.command = null;
    rt.pendingCheck = null;
    rt.posture = POSTURE.PRONE;
    rt.gravity = null;
    rt.quatGravity = null;
    rt.lastQuatGravity = null;
    rt.baseline.gravity = null;
    rt.baseline.quatGravity = null;
    rt.headingAnchorQuat = null;
    rt.headingAnchorDeg = rt.headingRaw;
    rt.headingRelDeg = 0;
    rt.headingSamples = [];
    rt.lastQuatAtMs = 0;
    rt.lastCandidateQuat = null;
    rt.headingStableCount = 0;
    rt.headingLowReason = rt.magAccuracy != null && rt.magAccuracy < MAG_ACCURACY_MIN_OK ? 'mag' : '';
    rt.headingLowHealthReason = rt.headingLowReason;
    rt.phase = PHASE.WAIT_CALIB;
    rt.calibEndMs = 0;
    rt.calibCountdownEndMs = 0;
    rt.calibInvalidTiltDeg = round1(tiltDeg);
    rt.savedCalibRejected = false;
    rt.recalibTiltSinceMs = null;
    rt.stoppedAtMs = 0;
    rt.stopCheckAtMs = 0;
    rt.postureBrokenCooldownUntilMs = 0;
    rt.addonBelowSinceMs = 0;
    rt.addonPromptArmed = true;
    rt.edgingLatched = false;
    this._clearPressureBaseline();
    this._resetPressureWatch(nowMs);
    this._effects.push({ type: 'device.shock-stop', role: 'punish' });
    this._log('warn', `姿态和校准时相差太大（${fmtFixed(tiltDeg, 1)}°），请趴好后重新校准`, nowMs, {
      event: 'calibration',
      action: 'invalid',
      tiltDeg: round2(tiltDeg),
      thresholdDeg: RECALIB_TILT_DEG,
    });
  }

  _isPostureBroken() {
    const rt = this.rt;
    const hasQuatTilt = !!(rt.quatGravity && rt.baseline.quatGravity);
    const hasAccelTilt = !!(rt.gravity && rt.baseline.gravity);
    if (!hasQuatTilt && !hasAccelTilt) return false;
    const tilt = this._tiltDeg();
    // 与基准相差过大交由 _checkCalibrationTilt 处理，避免先判 posture-broken 电击
    if (tilt > RECALIB_TILT_DEG) return false;
    if (rt.posture === POSTURE.STANDING) {
      if (rt.phase !== PHASE.STOPPED && rt.phase !== PHASE.TURNING) return false;
      const minStandDeg = Math.max(this.cfg.proneAngleDeg + 10, this.cfg.standAngleDeg - 15);
      return tilt < minStandDeg;
    }
    if (rt.posture === POSTURE.PRONE) {
      if (rt.phase !== PHASE.STOPPED && rt.phase !== PHASE.MOVING && rt.phase !== PHASE.TURNING) return false;
      const maxProneDeg = Math.min(this.cfg.standAngleDeg - 10, this.cfg.proneAngleDeg + 20);
      return tilt > maxProneDeg;
    }
    return false;
  }

  _checkPostureHold(nowMs) {
    const rt = this.rt;
    if (!this._isPostureBroken()) return;
    if (nowMs < rt.postureBrokenCooldownUntilMs) return;
    if (rt.phase === PHASE.STOPPED) {
      if (rt.pendingCheck) {
        rt.pendingCheck = null;
        rt.stats.violatedCommands += 1;
      }
      rt.stopCheckAtMs = Math.max(rt.stopCheckAtMs, nowMs + Math.max(0, this.cfg.reactionSec) * 1000);
    }
    this._violate(nowMs, 'posture-broken');
    rt.postureBrokenCooldownUntilMs = nowMs + Math.max(0, this.cfg.reactionSec) * 1000;
  }

  _judgeMoving(nowMs) {
    const rt = this.rt;
    const command = rt.command;
    if (!command) {
      this._enterStopped(nowMs);
      return;
    }
    const motion = this._motionStats(nowMs);
    if (motion.moving) command.everMoved = true;
    if (nowMs < command.deadlineMs) return;
    const evalHeading = this._epochSmoothedHeading(nowMs, command);
    const win = this._offHeadingWindowRef(nowMs, command);
    const headingDelta = evalHeading - win.refHeading;
    const offHeading = this._headingConfidence() === 'high'
      && Math.abs(headingDelta) > this.cfg.headingTolerance;
    let reason = null;
    if (!motion.moving) reason = command.everMoved ? 'no-move' : 'no-start';
    else if (offHeading) reason = 'off-heading';
    if (reason === 'off-heading') {
      command.offHeadingCount = (command.offHeadingCount || 0) + 1;
      command.lastOffHeading = {
        refHeading: round2(win.refHeading),
        currentHeading: round2(evalHeading),
        headingDelta: round2(headingDelta),
        windowMs: win.windowMs,
        refSource: win.refSource,
        offHeadingCount: command.offHeadingCount,
      };
    }
    if (reason) {
      this._violate(nowMs, reason);
      if (reason === 'off-heading') {
        // 判过一次就换参考：同一次偏离不反复电，只在新的窗口里明显偏转才再判
        this._resetHeadingEpoch(nowMs, evalHeading);
      }
      // 同一条指令连续不服从：每隔 reactionSec 再判一次
      command.deadlineMs = nowMs + Math.max(0, this.cfg.reactionSec) * 1000;
      command.status = 'violating';
    } else {
      // 通过一次动作判定：松开后才有资格算完成；附加规则判过违规的不能改回 ok
      command.judged = true;
      if (!command.violated) command.status = 'ok';
      command.deadlineMs = nowMs + MOTION_WINDOW_MS;
      const accelLimit = rt.baseline.accelStd + this.cfg.motionAccelStd;
      const gyroLimit = rt.baseline.gyroMean + this.cfg.motionGyroDps;
      this._judgePassLog('motion', nowMs, command.cmd, {
        accelStd: round2(motion.accelStd),
        gyroMean: round2(motion.gyroMean),
        baselineAccelStd: round2(rt.baseline.accelStd),
        baselineGyroMean: round2(rt.baseline.gyroMean),
        accelThreshold: round2(accelLimit),
        gyroThreshold: round2(gyroLimit),
        accelDelta: round2(this.cfg.motionAccelStd),
        gyroDelta: round2(this.cfg.motionGyroDps),
        headingDelta: round2(headingDelta),
        refHeading: round2(win.refHeading),
        currentHeading: round2(evalHeading),
        windowMs: win.windowMs,
        refSource: win.refSource,
        tolerance: round2(this.cfg.headingTolerance),
        confidence: this._headingConfidence(),
      });
    }
  }

  _judgeTurning(nowMs) {
    const rt = this.rt;
    const command = rt.command;
    if (!command) {
      this._enterStopped(nowMs);
      return;
    }
    if (nowMs < command.deadlineMs) return;
    if (this._headingConfidence() !== 'high') {
      // 方向置信度低：不电击，也不让点按转向无限卡死在 TURNING
      if (command.held) {
        this._beginTurnWindow(nowMs);
      } else {
        this._endCommand(nowMs, 'low-confidence');
        this._enterStopped(nowMs);
        this._log('info', '方向信号不可靠，跳过本次转向判定', nowMs);
      }
      return;
    }
    const progress = this._commandProgress();
    if (progress >= this.cfg.turnDeg) {
      this._judgePassLog('turn', nowMs, command.cmd, {
        progressDeg: round2(progress),
        targetDeg: round2(this.cfg.turnDeg),
      });
      if (!command.violated) command.status = 'ok';
      if (command.held) {
        this._beginTurnWindow(nowMs);
      } else if (command.violated) {
        // 按住转向时前面的窗口违规过：这条指令不算完成
        this._endCommand(nowMs, 'turned-after-violation');
        this._enterStopped(nowMs);
      } else {
        rt.command = null;
        this._completeCommand(nowMs, command.cmd);
        this._enterStopped(nowMs);
      }
      return;
    }
    this._violate(nowMs, 'turn-timeout');
    if (command.held) {
      this._beginTurnWindow(nowMs);
    } else {
      this._endCommand(nowMs, 'timeout');
      this._enterStopped(nowMs);
    }
  }

  _beginTurnWindow(nowMs) {
    const command = this.rt.command;
    if (!command) return;
    command.windowRef = this._heading();
    command.deadlineMs = nowMs + Math.max(0, this.cfg.reactionSec) * 1000;
    command.status = 'pending';
  }

  _judgeStopped(nowMs) {
    const rt = this.rt;
    if (rt.command) return;
    if (!rt.stopCheckAtMs || nowMs < rt.stopCheckAtMs) return;
    this._resolveStopCheck(nowMs);
  }

  // ---- 内部：手动电击 / 重新校准 / 结束 ----

  // 手动电击：运行中可用（暂停也算运行），冷却 1 秒；未运行由 action() 拒绝
  _manualShock(nowMs) {
    const rt = this.rt;
    // 校准流程（含倒计时）与姿态基准失效/疑似失效期间拒绝手动电击：只记日志，不电
    if (this._inCalibrationFlow()) {
      this._manualShockIgnored(nowMs, 'calibrating');
      return;
    }
    if (this._isCalibTiltOver()) {
      this._manualShockIgnored(nowMs, 'calib-tilt');
      return;
    }
    if (nowMs < rt.manualShockReadyAtMs) {
      this._log('info', '手动电击冷却中', nowMs);
      return;
    }
    rt.manualShockReadyAtMs = nowMs + MANUAL_SHOCK_COOLDOWN_MS;
    const voltage = this._levelVoltage();
    const durationMs = Math.round(clamp(this.cfg.shockDurationMs, 100, 5000));
    rt.stats.manualShocks += 1;
    rt.stats.shocks += 1;
    this._effects.push({
      type: 'device.shock',
      role: 'punish',
      voltage,
      durationMs,
    });
    this._log('warn', `手动电击 ${voltage}V`, nowMs, { event: 'manual-shock', voltage, durationMs });
  }

  // 手动电击被拒绝：按 _commandIgnored 风格限频写日志（同类 2 秒一条，记 skipped）
  _manualShockIgnored(nowMs, reason) {
    const rt = this.rt;
    const at = Number.isFinite(nowMs) ? nowMs : rt.lastUpdateTs;
    const key = `shock:${reason}`;
    const last = rt.commandIgnoreAtMs[key];
    if (last != null && at - last < COMMAND_IGNORE_LOG_INTERVAL_MS) {
      rt.commandIgnoreSkipped[key] = (rt.commandIgnoreSkipped[key] || 0) + 1;
      return false;
    }
    rt.commandIgnoreAtMs[key] = at;
    const skipped = rt.commandIgnoreSkipped[key] || 0;
    rt.commandIgnoreSkipped[key] = 0;
    const detail = { event: 'command', action: 'ignore', cmd: 'shock', reason, phase: rt.phase, posture: rt.posture };
    if (skipped > 0) detail.skipped = skipped;
    const message = reason === 'calib-tilt' ? '姿态与校准基准相差太大，不能手动电击' : '校准中，不能手动电击';
    this._log('info', message, at, detail);
    return true;
  }

  // 页面提供上次校准数据：只在等待校准阶段接受，校验失败返回 INVALID_ACTION
  _offerSavedCalib(nowMs, data) {
    const rt = this.rt;
    if (rt.phase !== PHASE.WAIT_CALIB) {
      return this._fail('INVALID_STATE', '只能在等待校准阶段提供上次校准');
    }
    const calib = parseSavedCalibration(data.calibration);
    if (!calib) return this._fail('INVALID_ACTION', '校准数据不合法');
    rt.savedCalib = calib;
    rt.savedCalibRejected = false;
    this._log('info', '已收到上次校准数据', nowMs, {
      event: 'calibration',
      action: 'offer',
      savedAtMs: calib.savedAtMs,
    });
    return this._ok(nowMs);
  }

  // 复用上次校准：附加规则开启、姿态数据不新鲜/有突跳、或姿态与保存基准夹角超过趴姿阈值都拒绝
  _useSavedCalib(nowMs) {
    const rt = this.rt;
    if (rt.phase !== PHASE.WAIT_CALIB) {
      return this._fail('INVALID_STATE', '只能在等待校准阶段使用上次校准');
    }
    if (this.cfg.addonMode !== 0) {
      return this._fail('INVALID_STATE', '附加规则开启时需要重新校准');
    }
    const saved = rt.savedCalib;
    if (!saved) return this._fail('INVALID_ACTION', '没有可用的上次校准');
    if (!saved.quatGravity) return this._fail('INVALID_ACTION', '校准数据缺少姿态基准，请重新校准');
    if (!rt.sensorOnline) {
      this._log('warn', '姿态数据未就绪，请稍候再试', nowMs, {
        event: 'calibration',
        action: 'reuse-rejected',
        reason: 'imu-not-ready',
        sensorOnline: false,
      });
      return this._fail('INVALID_STATE', 'IMU 尚未就绪');
    }
    // 姿态数据须新鲜且无待确认突跳，避免把 IMU 断线前/旧帧姿态当成当前姿态
    const quatAgeMs = rt.lastQuatAtMs > 0 ? nowMs - rt.lastQuatAtMs : null;
    const fresh = quatAgeMs != null && quatAgeMs <= 300;
    const hasQuatGravity = !!rt.quatGravity && !!rt.lastQuatGravity;
    const jumpDeg = hasQuatGravity ? vecAngleDeg(rt.quatGravity, rt.lastQuatGravity) : 0;
    if (!fresh || !rt.quat || !hasQuatGravity || jumpDeg >= 5) {
      this._log('warn', '姿态数据未就绪，请稍候再试', nowMs, {
        event: 'calibration',
        action: 'reuse-rejected',
        reason: 'imu-not-ready',
        quatAgeMs: quatAgeMs == null ? null : Math.max(0, Math.round(quatAgeMs)),
        jumpDeg: round2(jumpDeg),
      });
      return this._ok(nowMs);
    }
    const confirmedDeg = vecAngleDeg(rt.quatGravity, saved.quatGravity);
    const candidateDeg = vecAngleDeg(rt.lastQuatGravity, saved.quatGravity);
    const tiltDeg = Math.max(confirmedDeg, candidateDeg);
    const threshold = Math.min(this.cfg.standAngleDeg - 10, this.cfg.proneAngleDeg + 20);
    if (tiltDeg > threshold) {
      rt.savedCalibRejected = true;
      this._log('warn', `当前姿态和上次校准不一致（${fmtFixed(tiltDeg, 1)}°），请重新校准`, nowMs, {
        event: 'calibration',
        action: 'reuse-rejected',
        reason: 'posture-mismatch',
        tiltDeg: round2(tiltDeg),
        thresholdDeg: round2(threshold),
        savedAtMs: saved.savedAtMs,
      });
      return this._ok(nowMs);
    }
    rt.baseline.quatGravity = saved.quatGravity.slice();
    rt.baseline.gravity = saved.gravity ? saved.gravity.slice() : null;
    rt.baseline.accelStd = saved.accelStd;
    rt.baseline.gyroMean = saved.gyroMean;
    this._clearPressureBaseline();
    if (this.cfg.addonMode === 2 && rt.pressure != null) {
      rt.edgingPhase = this._edgingPhaseFor(rt.pressure);
      if (rt.edgingPhase === 'EDGING') rt.edgingLatched = true;
    }
    this._completeCalibrationCommon(nowMs, true);
    this._log('info', '已使用上次校准', nowMs, {
      event: 'calibration',
      action: 'reuse',
      savedAtMs: saved.savedAtMs,
      tiltDeg: round2(tiltDeg),
    });
    this._awaitPressureAfterCalib(nowMs);
    return this._ok(nowMs);
  }

  // 回到校准阶段：不计违规，当前指令直接丢弃（不计完成）
  _recalibrate(nowMs) {
    const rt = this.rt;
    if (rt.command) {
      this._log('info', '指令结束（recalibrate）', nowMs, {
        event: 'command',
        action: 'end',
        cmd: rt.command.cmd,
        reason: 'recalibrate',
        violated: !!rt.command.violated,
        judged: !!rt.command.judged,
        phase: rt.phase,
        level: rt.level,
      });
    }
    rt.command = null;
    rt.pendingCheck = null;
    // 停止可能还在进行的长电击，避免倒计时/校准期间继续输出
    this._effects.push({ type: 'device.shock-stop', role: 'punish' });
    rt.posture = POSTURE.PRONE;
    rt.gravity = null;
    rt.quatGravity = null;
    rt.lastQuatGravity = null;
    rt.baseline.gravity = null;
    rt.baseline.quatGravity = null;
    rt.headingAnchorQuat = null;
    rt.headingAnchorDeg = rt.headingRaw;
    rt.headingRelDeg = 0;
    rt.headingSamples = [];
    rt.lastQuatAtMs = 0;
    rt.lastCandidateQuat = null;
    rt.headingStableCount = 0;
    rt.headingLowReason = rt.magAccuracy != null && rt.magAccuracy < MAG_ACCURACY_MIN_OK ? 'mag' : '';
    rt.headingLowHealthReason = rt.headingLowReason;
    rt.calibInvalidTiltDeg = null;
    rt.savedCalibRejected = false;
    rt.recalibTiltSinceMs = null;
    rt.stoppedAtMs = 0;
    rt.stopCheckAtMs = 0;
    rt.postureBrokenCooldownUntilMs = 0;
    rt.addonBelowSinceMs = 0;
    rt.addonPromptArmed = true;
    rt.edgingLatched = false;
    this._clearPressureBaseline();
    const countdownSec = Math.max(0, this.cfg.calibCountdownSec);
    if (countdownSec > 0) {
      // 先倒计时再采集：留时间趴好（开局点开始校准、中途重新校准都走这里）
      rt.phase = PHASE.COUNTDOWN;
      rt.calibEndMs = 0;
      rt.calibCountdownEndMs = nowMs + countdownSec * 1000;
      this._resetPressureWatch(nowMs);
      this._log('info', `校准倒计时 ${countdownSec} 秒，请趴好`, nowMs, {
        event: 'calibration',
        action: 'countdown',
        countdownSec,
        countdownEndMs: rt.calibCountdownEndMs,
        retries: rt.calibRetries,
      });
      return;
    }
    rt.phase = PHASE.CALIBRATING;
    this._resetPressureWatch(nowMs);
    this._beginCalibrating(nowMs, '重新校准，请保持不动');
  }

  _finish(nowMs, reason) {
    const rt = this.rt;
    this._effects.push({ type: 'device.shock-stop', role: 'punish' });
    rt.running = false;
    rt.paused = false;
    rt.ended = true;
    rt.endReason = reason || 'stop';
    rt.endedAtMs = nowMs;
    if (rt.command) {
      this._log('info', '指令结束（game-end）', nowMs, {
        event: 'command',
        action: 'end',
        cmd: rt.command.cmd,
        reason: 'game-end',
        violated: !!rt.command.violated,
        judged: !!rt.command.judged,
        phase: rt.phase,
        level: rt.level,
      });
    }
    rt.command = null;
    rt.pendingCheck = null;
    rt.stoppedAtMs = 0;
    rt.stopCheckAtMs = 0;
    rt.postureBrokenCooldownUntilMs = 0;
    rt.addonBelowSinceMs = 0;
    rt.pressurePending = false;
    rt.sensorWaitUntilMs = 0;
    this._emitPrompt('game_end', nowMs);
    this._log('info', `游戏结束（指令 ${rt.stats.commands}，完成 ${rt.stats.completed}，违规 ${rt.stats.violations}，电击 ${rt.stats.shocks}）`, nowMs);
  }
}

module.exports = {
  RcCarCore,
  GAME_ID,
  VERSION,
  TITLE,
  PARAMS,
  PHASE,
  POSTURE,
  // 纯函数导出：方向标定与单测用
  decodeInt16Hex,
  decodeQuat,
  decodeVector,
  yawDeltaDeg,
  relativeYawZDeg,
  gravityFromQuat,
  quatMul,
  quatConj,
  rotateVec,
  normalize3,
};
