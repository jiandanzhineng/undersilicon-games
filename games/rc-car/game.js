// 遥控车 — 托管渲染页面（HostRuntime）
// 只渲染宿主快照、发送操作、在 host 模式播放语音；不直接访问设备。
(function () {
  'use strict';

  function L() { return (typeof GameI18n !== 'undefined' && GameI18n.t) ? GameI18n.t : function (zh) { return zh; }; }
  function t(zh, vars) { return L()(zh, vars); }
  function $(sel) { return document.querySelector(sel); }
  function $$(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }
  function fmtDeg(v) { var n = Number(v); return (Number.isFinite(n) ? n.toFixed(1) : '0.0') + '°'; }
  function fmtSigned(v) { var n = Number(v) || 0; return (n >= 0 ? '+' : '') + n.toFixed(1) + '°'; }
  function fmtDuration(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '--:--';
    var total = Math.max(0, Math.round(Number(ms) / 1000));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    var mm = String(m).padStart(2, '0');
    var ss = String(s).padStart(2, '0');
    return h > 0 ? String(h) + ':' + mm + ':' + ss : mm + ':' + ss;
  }
  function fmtNum(v, digits) {
    var n = Number(v);
    return Number.isFinite(n) ? n.toFixed(digits == null ? 1 : digits) : '--';
  }
  function fmtSavedAt(ms) {
    var n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    var d = new Date(n);
    function p2(v) { return String(v).padStart(2, '0'); }
    return p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }
  function escapeHtml(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  // 快照时刻的核心时间（与 startedAtMs / lastViolation.atMs 同一时基），extraMs 为收到快照后的流逝
  function coreNow(s, extraMs) {
    return (Number(s && s.startedAtMs) || 0) + (Number(s && s.elapsedMs) || 0) + (extraMs || 0);
  }
  function fmtAgo(ms) {
    var sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (sec < 60) return t('{n} 秒前', { n: sec });
    var min = Math.floor(sec / 60);
    if (min < 60) return t('{n} 分钟前', { n: min });
    return t('{n} 小时前', { n: Math.floor(min / 60) });
  }

  var CMD_LABEL = { forward: '前进', backward: '后退', left: '左转', right: '右转', stand: '立起来', prone: '爬下' };
  var CMD_GLYPH = { forward: '▲', backward: '▼', left: '◀', right: '▶', stand: '⤒', prone: '⤓' };
  var POSTURE_CMDS = { stand: true, prone: true };
  var POSTURE_LABEL = { prone: '趴姿', standing: '直立' };
  var PHASE_LABEL = { WAIT_CALIB: '等待校准', COUNTDOWN: '校准倒计时', CALIBRATING: '校准中', STOPPED: '待命', MOVING: '移动中', TURNING: '转向中', POSTURE: '起趴中' };
  var PROMPT_TEXT = {
    calib_start: '校准开始：保持不动',
    calib_done: '校准完成',
    cmd_forward: '前进',
    cmd_backward: '后退',
    cmd_left: '左转',
    cmd_right: '右转',
    cmd_stand: '立起来',
    cmd_prone: '爬下',
    cmd_stop: '停',
    violation: '没有照做',
    level_up: '加强一档',
    level_down: '减弱一档',
    pelvic_remind: '收紧提肛',
    edging_peak: '寸止到了',
    sensor_lost: '传感器断开',
    game_end: '游戏结束'
  };
  var VOICE_KEYS = {};
  Object.keys(PROMPT_TEXT).forEach(function (key) { VOICE_KEYS[key] = true; });
  var EDGING_LABEL = { CALM: '平静', MIDDLE: '中段', EDGING: '临界' };
  var END_LABEL = { time: '时间到', stop: '已停止', action: '已停止', 'remote-stop': '已停止' };

  function voiceLocale() {
    try {
      if (typeof GameI18n !== 'undefined' && typeof GameI18n.locale === 'function') {
        return GameI18n.locale() === 'en' ? 'en' : 'zh';
      }
    } catch (_) { /* 跟随中文 */ }
    return 'zh';
  }

  // 语音播放器：intro/critical/state 优先级 + 自动播放被拦时等一次用户手势（同 surge-edging）
  function createVoicePlayer(basePath) {
    var enabled = true;
    var current = null;
    var queuedState = null;
    var pendingGesture = null;
    var gestureHandler = null;

    function isValid(event) {
      if (!event || typeof event.isValid !== 'function') return true;
      try { return !!event.isValid(); } catch (_) { return false; }
    }
    function logFailure(event, error) {
      var detail = error && error.message ? ': ' + error.message : '';
      try { console.warn('语音播放失败 ' + event.key + ' (' + event.url + ')' + detail); } catch (_) {}
    }
    function unbindGesture() {
      if (!gestureHandler) return;
      document.removeEventListener('pointerdown', gestureHandler);
      document.removeEventListener('keydown', gestureHandler);
      gestureHandler = null;
    }
    function stopEntry(entry) {
      if (!entry) return;
      entry.audio.removeEventListener('ended', entry.onEnded);
      entry.audio.removeEventListener('error', entry.onError);
      try { entry.audio.pause(); entry.audio.currentTime = 0; } catch (_) {}
    }
    function playQueuedState() {
      var event = queuedState;
      queuedState = null;
      if (event && isValid(event)) startEvent(event);
    }
    function finishEntry(entry, failed) {
      if (current !== entry) return;
      entry.audio.removeEventListener('ended', entry.onEnded);
      entry.audio.removeEventListener('error', entry.onError);
      current = null;
      if (failed) logFailure(entry.event);
      playQueuedState();
    }
    function bindGesture() {
      if (gestureHandler) return;
      gestureHandler = function () {
        var event = pendingGesture;
        pendingGesture = null;
        unbindGesture();
        if (event && isValid(event)) startEvent(event);
        else playQueuedState();
      };
      document.addEventListener('pointerdown', gestureHandler);
      document.addEventListener('keydown', gestureHandler);
    }
    function handlePlayRejection(event, entry, error) {
      if (current !== entry) return;
      stopEntry(entry);
      current = null;
      logFailure(event, error);
      if (error && error.name === 'NotAllowedError') {
        pendingGesture = event.kind !== 'critical' && queuedState && isValid(queuedState) ? queuedState : event;
        queuedState = null;
        bindGesture();
      } else {
        playQueuedState();
      }
    }
    function startEvent(event) {
      if (!enabled || !isValid(event)) return false;
      try {
        var audio = new Audio(event.url);
        var entry = { audio: audio, event: event, retried: false };
        entry.onEnded = function () { finishEntry(entry, false); };
        entry.onError = function () {
          // 英文语音缺失时回落中文，不影响口令节奏
          if (event.fallbackUrl && !entry.retried) {
            entry.retried = true;
            stopEntry(entry);
            if (current === entry) current = null;
            startEvent({ key: event.key, kind: event.kind, isValid: event.isValid, url: event.fallbackUrl });
            return;
          }
          finishEntry(entry, true);
        };
        audio.volume = 1.0;
        audio.addEventListener('ended', entry.onEnded);
        audio.addEventListener('error', entry.onError);
        current = entry;
        var result = audio.play();
        if (result && typeof result.catch === 'function') {
          result.catch(function (error) { handlePlayRejection(event, entry, error); });
        }
        return true;
      } catch (error) {
        logFailure(event, error);
        playQueuedState();
        return false;
      }
    }
    function play(key, options) {
      if (!enabled || !key) return false;
      var opts = options || {};
      var locale = voiceLocale();
      var event = {
        key: key,
        kind: opts.kind || 'info',
        isValid: opts.isValid,
        url: [basePath, locale, key + '.mp3'].join('/'),
        fallbackUrl: locale === 'en' ? [basePath, 'zh', key + '.mp3'].join('/') : ''
      };
      if (pendingGesture && !isValid(pendingGesture)) {
        pendingGesture = null;
        unbindGesture();
      }
      if (pendingGesture) {
        if (event.kind === 'critical') {
          pendingGesture = null;
          queuedState = null;
          unbindGesture();
        } else {
          if (event.kind === 'state' && pendingGesture.kind !== 'critical') {
            pendingGesture = event;
            queuedState = null;
          }
          return false;
        }
      }
      if (!current) return startEvent(event);
      if (current.event.key === key) return false;
      if (event.kind === 'critical') {
        queuedState = null;
        stopEntry(current);
        current = null;
        return startEvent(event);
      }
      if (event.kind === 'state') {
        queuedState = event;
        return false;
      }
      return false;
    }
    function stop() {
      if (current) stopEntry(current);
      current = null;
      queuedState = null;
      pendingGesture = null;
      unbindGesture();
    }
    function setEnabled(nextEnabled) {
      enabled = !!nextEnabled;
      if (!enabled) stop();
    }
    return { play: play, stop: stop, setEnabled: setEnabled };
  }

  var voicePlayer = createVoicePlayer('voices');
  // ---- 托管桥 ----
  var bridge = (typeof window !== 'undefined' && window.GameRuntimeBridge) ? window.GameRuntimeBridge : null;
  var mode = bridge ? bridge.mode : '';
  var authorized = bridge ? bridge.mode !== 'remote' : false;
  var lastSnapshot = null;
  var snapAt = 0;
  var startedAtMs = -1;
  var lastPromptSeq = 0;
  var lastShocks = 0;
  var lastViolationAt = 0;
  var lastToastViolationAt = 0;
  var toastBaseline = false;
  var shockBaseline = false;
  var voiceEnabled = true;
  var flashTimer = null;
  var ui = { levelMax: 0, cmdKey: '', deadlineMs: 0, cmdTotal: 1, calibSec: 0 };
  // ---- 上次校准本地保存（仅主机端读写 localStorage，失败退回内存） ----
  var STORAGE_KEY = 'rc-car:lastCalibration';
  var toastTimer = null;
  var lastStoredCalibAtMs = 0;
  var wasWaitCalib = false;
  var offeredCalibKey = '';

  function memoryStorage() {
    var map = {};
    return {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
      setItem: function (k, v) { map[k] = String(v); },
      removeItem: function (k) { delete map[k]; }
    };
  }

  function safeStorage() {
    try {
      var st = window.localStorage;
      st.setItem('__rc_probe__', '1');
      st.removeItem('__rc_probe__');
      return st;
    } catch (_) {
      return memoryStorage();
    }
  }

  var storage = null;

  function getStorage() {
    if (!storage) storage = safeStorage();
    return storage;
  }

  function loadSavedCalib() {
    try {
      var raw = getStorage().getItem(STORAGE_KEY);
      if (!raw) return null;
      var data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || data.version !== 1) return null;
      return data;
    } catch (_) {
      return null;
    }
  }

  function storeSavedCalib(cal) {
    if (!cal || typeof cal !== 'object') return;
    savedCalib = cal;
    try { getStorage().setItem(STORAGE_KEY, JSON.stringify(cal)); } catch (_) {}
  }

  var savedCalib = null;

  function setConn(state) {
    var el = $('#connText');
    var pill = el ? el.closest('.pill') : null;
    if (!el) return;
    if (state === 'ok') {
      el.textContent = t('在线');
      if (pill) pill.setAttribute('data-tone', 'ok');
    } else if (state === 'lost') {
      el.textContent = t('离线');
      if (pill) pill.setAttribute('data-tone', 'danger');
    } else {
      el.textContent = t('等待指令');
      if (pill) pill.setAttribute('data-tone', 'warn');
    }
  }

  function flashHud() {
    try {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    } catch (_) {}
    var el = $('#flash');
    if (!el) return;
    el.classList.add('on');
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(function () { el.classList.remove('on'); }, 450);
  }

  // 只在 host 模式（执行端）发声；remote 只显示文字
  function handleVoice(snapshot) {
    if (!bridge || bridge.mode !== 'host') return;
    var prompt = snapshot && snapshot.prompt;
    if (!prompt || !Number.isFinite(Number(prompt.seq))) return;
    var seq = Number(prompt.seq);
    if (seq === lastPromptSeq) return;
    lastPromptSeq = seq;
    if (!voiceEnabled) return;
    var key = String(prompt.key || '');
    if (!VOICE_KEYS[key]) return;
    var kind = (key === 'violation' || key.indexOf('cmd_') === 0) ? 'critical' : 'state';
    voicePlayer.play(key, { kind: kind });
  }

  function handleShockFlash(snapshot) {
    var shocks = Number(snapshot.stats && snapshot.stats.shocks) || 0;
    var violationAt = Number(snapshot.lastViolation && snapshot.lastViolation.atMs) || 0;
    if (!shockBaseline) {
      shockBaseline = true;
      lastShocks = shocks;
      lastViolationAt = violationAt;
      return;
    }
    if (shocks > lastShocks || violationAt !== lastViolationAt) flashHud();
    lastShocks = shocks;
    lastViolationAt = violationAt;
  }

  // 新的惩罚（atMs 变化）弹 3 秒 toast；开局首帧只记基线
  function handleViolationToast(snapshot) {
    var lv = snapshot && snapshot.lastViolation;
    var at = lv ? Number(lv.atMs) : NaN;
    if (!toastBaseline) {
      toastBaseline = true;
      lastToastViolationAt = Number.isFinite(at) ? at : -1;
      return;
    }
    if (!lv || !Number.isFinite(at)) return;
    if (at === lastToastViolationAt) return;
    lastToastViolationAt = at;
    showToast(lv.message || lv.label || '', 3000);
  }
  // ---- 罗盘 ----
  var COUNTDOWN_C = 2 * Math.PI * 42;
  var SHOCK_C = 2 * Math.PI * 54;

  function polar(cx, cy, r, deg) {
    var rad = (deg - 90) * Math.PI / 180;
    return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
  }
  function arcPath(cx, cy, r, startDeg, endDeg) {
    if (Math.abs(endDeg - startDeg) < 0.01) return '';
    var s = polar(cx, cy, r, startDeg);
    var e = polar(cx, cy, r, endDeg);
    var large = Math.abs(endDeg - startDeg) > 180 ? 1 : 0;
    var sweep = endDeg > startDeg ? 1 : 0;
    return 'M ' + s[0].toFixed(2) + ' ' + s[1].toFixed(2) +
      ' A ' + r + ' ' + r + ' 0 ' + large + ' ' + sweep + ' ' + e[0].toFixed(2) + ' ' + e[1].toFixed(2);
  }
  function buildCompassTicks() {
    var g = $('#compassTicks');
    if (!g) return;
    var svgNs = g.namespaceURI;
    // 屏幕角度：0 在正上，顺时针增大。core 里正角 = 左转，所以左 90 = +90°，右 90 = -90°。
    var LABELS = { 0: '0', 90: 'R90', 180: '180', 270: 'L90' };
    for (var i = 0; i < 36; i += 1) {
      var deg = i * 10;
      var major = deg % 90 === 0;
      var a = polar(160, 160, major ? 110 : 119, deg);
      var b = polar(160, 160, 128, deg);
      var line = document.createElementNS(svgNs, 'line');
      line.setAttribute('x1', a[0].toFixed(2));
      line.setAttribute('y1', a[1].toFixed(2));
      line.setAttribute('x2', b[0].toFixed(2));
      line.setAttribute('y2', b[1].toFixed(2));
      line.setAttribute('class', 'tick' + (major ? ' major' : ''));
      g.appendChild(line);
      if (major) {
        var pos = polar(160, 160, 96, deg);
        var label = document.createElementNS(svgNs, 'text');
        label.setAttribute('x', pos[0].toFixed(2));
        label.setAttribute('y', pos[1].toFixed(2));
        label.setAttribute('class', 'tick-label');
        label.textContent = LABELS[deg] || String(deg);
        g.appendChild(label);
      }
    }
  }

  function buildEnergy() {
    var track = $('#energyTrack');
    if (!track) return;
    for (var i = 0; i < 12; i += 1) {
      var seg = document.createElement('div');
      seg.className = 'energy-seg';
      track.appendChild(seg);
    }
  }

  function buildLevelSegs(max) {
    var box = $('#levelSegs');
    if (!box) return;
    box.innerHTML = '';
    var count = Math.max(1, Math.min(20, Math.round(max) || 1));
    for (var i = 0; i < count; i += 1) {
      var seg = document.createElement('div');
      seg.className = 'seg';
      box.appendChild(seg);
    }
    ui.levelMax = max;
  }
  function renderCompass(s) {
    var now = Date.now();
    var delta = Number(s.headingDelta) || 0;
    var needle = $('#needle');
    if (needle) needle.setAttribute('transform', 'rotate(' + (-delta).toFixed(2) + ' 160 160)');
    var hv = $('#headingValue');
    if (hv) hv.textContent = fmtDeg(s.heading);
    var hd = $('#headingDelta');
    if (hd) hd.textContent = fmtSigned(delta);
    var pv = $('#postureValue');
    if (pv) pv.textContent = t(POSTURE_LABEL[s.posture] || '趴姿');
    var tv = $('#tiltValue');
    if (tv) tv.textContent = fmtDeg(s.tiltDeg);

    var cmd = s.command;
    var targetD = '';
    var progressD = '';
    var glyphText = '·';
    if (cmd) {
      glyphText = CMD_GLYPH[cmd.cmd] || '·';
      if (cmd.cmd === 'left' || cmd.cmd === 'right') {
        var sign = cmd.cmd === 'left' ? 1 : -1; // core: 正角 = 左转
        var target = Math.max(0, Number(cmd.targetDeg) || 0);
        var progress = clamp(Number(cmd.progressDeg) || 0, 0, target);
        targetD = arcPath(160, 160, 116, 0, -sign * target);
        progressD = progress > 0.2 ? arcPath(160, 160, 116, 0, -sign * progress) : '';
      }
    }
    var targetArc = $('#targetArc');
    var progressArc = $('#progressArc');
    if (targetArc) { targetArc.setAttribute('d', targetD); targetArc.style.display = targetD ? '' : 'none'; }
    if (progressArc) { progressArc.setAttribute('d', progressD); progressArc.style.display = progressD ? '' : 'none'; }
    var glyph = $('#cmdGlyph');
    if (glyph) {
      glyph.textContent = glyphText;
      glyph.style.fill = cmd && cmd.status === 'violating' ? 'var(--danger)' : '';
    }

    var ring = $('#countdownRing');
    var val = $('#countdownValue');
    var txt = $('#countdownText');
    if (cmd && Number(cmd.deadlineMs) > 0) {
      var key = String(cmd.cmd) + ':' + String(cmd.sinceMs);
      if (key !== ui.cmdKey) { ui.cmdKey = key; ui.deadlineMs = 0; }
      if (Number(cmd.deadlineMs) !== ui.deadlineMs) {
        ui.cmdTotal = Math.max(0.1, (Number(cmd.deadlineMs) - now) / 1000);
        ui.deadlineMs = Number(cmd.deadlineMs);
      }
      var remain = Math.max(0, Number(cmd.deadlineMs) - now);
      var frac = clamp((remain / 1000) / ui.cmdTotal, 0, 1);
      if (val) val.setAttribute('stroke-dashoffset', (COUNTDOWN_C * (1 - frac)).toFixed(2));
      if (txt) txt.textContent = (remain / 1000).toFixed(1) + 's';
      if (ring) ring.setAttribute('class', cmd.status === 'violating' ? 'danger' : (remain < 1000 ? 'warn' : ''));
    } else {
      if (val) val.setAttribute('stroke-dashoffset', COUNTDOWN_C.toFixed(2));
      if (txt) txt.textContent = '--';
      if (ring) ring.setAttribute('class', '');
    }
  }

  function renderEnergy(s) {
    var motion = s.motion || {};
    var energy = clamp(Number(motion.energy) || 0, 0, 1);
    var active = Math.round(energy * 12);
    $$('#energyTrack .energy-seg').forEach(function (el, i) { el.classList.toggle('on', i < active); });
    var box = $('#energy');
    if (box) box.classList.toggle('moving', !!motion.moving);
    var pct = $('#energyPct');
    if (pct) pct.textContent = Math.round(energy * 100) + '%';
    var st = $('#motionState');
    if (st) st.textContent = t(motion.moving ? '运动中' : '静止');
  }
  function renderLevel(s) {
    var max = Math.max(1, Math.round(Number(s.maxLevel) || 1));
    var lv = clamp(Math.round(Number(s.level) || 1), 1, max);
    if (ui.levelMax !== max) buildLevelSegs(max);
    var segs = $$('#levelSegs .seg');
    var count = segs.length || 1;
    segs.forEach(function (el, i) {
      var lo = Math.round(i * max / count) + 1;
      var hi = Math.round((i + 1) * max / count);
      el.classList.toggle('on', hi <= lv);
      el.classList.toggle('current', lv >= lo && lv <= hi);
    });
    var lt = $('#levelText');
    if (lt) lt.textContent = lv + ' / ' + max;
    var vt = $('#voltageText');
    if (vt) vt.textContent = (Number(s.voltage) || 0) + ' V';
    var st = $('#streakText');
    if (st) st.textContent = String(Number(s.compliantStreak) || 0);
  }

  function phaseLabel(s) {
    if (s.ended) return t('已结束');
    if (s.paused) return t('已暂停');
    return t(PHASE_LABEL[s.phase] || s.phase || '-');
  }

  function renderTiles(s) {
    var stats = s.stats || {};
    var phase = phaseLabel(s);
    var phaseText = $('#phaseText');
    if (phaseText) {
      phaseText.textContent = phase;
      var pill = phaseText.closest('.pill');
      if (pill) {
        var tone = 'ok';
        if (s.ended || !s.running) tone = 'warn';
        else if (s.command && s.command.status === 'violating') tone = 'danger';
        else if (s.phase === 'CALIBRATING' || s.phase === 'WAIT_CALIB' || s.phase === 'COUNTDOWN' || s.paused) tone = 'warn';
        pill.setAttribute('data-tone', tone);
      }
    }
    var tilePhase = $('#tilePhase');
    if (tilePhase) tilePhase.textContent = phase;
    var postureText = t(POSTURE_LABEL[s.posture] || '趴姿');
    var tilePosture = $('#tilePosture');
    if (tilePosture) {
      tilePosture.textContent = postureText;
      tilePosture.className = 'v' + (s.posture === 'standing' ? ' warn' : '');
    }
    var tileTilt = $('#tileTilt');
    if (tileTilt) tileTilt.innerHTML = fmtNum(s.tiltDeg, 1) + '<small>°</small>';
    var elapsed = Number(s.elapsedMs) || 0;
    var mission = $('#missionTime');
    if (mission) mission.textContent = fmtDuration(elapsed);
    var tileElapsed = $('#tileElapsed');
    if (tileElapsed) tileElapsed.textContent = fmtDuration(elapsed);
    var tileRemain = $('#tileRemain');
    if (tileRemain) tileRemain.textContent = s.remainingMs == null ? t('无限') : fmtDuration(s.remainingMs);
    var comp = $('#tileCompliance');
    if (comp) comp.innerHTML = String(Number(stats.compliance) || 0) + '<small>%</small>';
    var cmds = $('#tileCommands');
    if (cmds) cmds.textContent = String(Number(stats.commands) || 0);
    var viol = $('#tileViolations');
    if (viol) viol.textContent = String(Number(stats.violations) || 0);
    var shocks = $('#tileShocks');
    if (shocks) shocks.textContent = String(Number(stats.shocks) || 0);
    var online = !!s.sensorOnline;
    var sensor = $('#tileSensor');
    if (sensor) sensor.className = 'v ' + (online ? 'ok' : 'bad');
    var sensorText = $('#sensorText');
    if (sensorText) sensorText.textContent = t(online ? '在线' : '离线');
  }

  function fmtArr(v) {
    if (!v) return '--';
    if (Array.isArray(v)) return '[' + v.map(function (x) { return fmtNum(x, 2); }).join(', ') + ']';
    if (typeof v === 'object') return '[' + ['w', 'x', 'y', 'z'].map(function (k) { return fmtNum(v[k], 3); }).join(', ') + ']';
    return '--';
  }

  function renderAddon(s) {
    var addon = s.addon || {};
    var on = addon.mode === 1 || addon.mode === 2;
    var panel = $('#addonPanel');
    if (panel) panel.classList.toggle('show', on);
    if (!on) return;
    var p = Number(addon.pressure);
    var base = Number(addon.baseline);
    var target = Number(addon.target);
    var hasPressure = Number.isFinite(p);
    var scale = Math.max((Number.isFinite(target) ? target : 0) * 1.5, Number.isFinite(p) ? p * 1.1 : 0, Number.isFinite(base) ? base * 1.1 : 0, 1);
    var bad = addon.mode === 1 ? addon.ok === false : addon.edgingPhase === 'EDGING';
    var bar = $('#addonBar');
    if (bar) {
      bar.style.width = hasPressure ? (clamp(p / scale, 0, 1) * 100).toFixed(1) + '%' : '0%';
      bar.classList.toggle('bad', !!bad);
    }
    var mark = $('#addonMark');
    if (mark) mark.style.left = Number.isFinite(target) ? (clamp(target / scale, 0, 1) * 100).toFixed(1) + '%' : '0%';
    var pr = $('#addonPressure');
    if (pr) pr.textContent = hasPressure ? fmtNum(p, 1) + ' kPa' : '--';
    var bl = $('#addonBaseline');
    if (bl) bl.textContent = Number.isFinite(base) ? fmtNum(base, 1) + ' kPa' : '--';
    var tg = $('#addonTarget');
    if (tg) tg.textContent = Number.isFinite(target) ? fmtNum(target, 1) + ' kPa' : '--';
    var state = '--';
    if (addon.mode === 1) state = addon.ok == null ? '--' : t(addon.ok ? '达标' : '不达标');
    else state = t(EDGING_LABEL[addon.edgingPhase] || '--');
    var ast = $('#addonState');
    if (ast) {
      ast.textContent = state;
      ast.style.color = bad ? 'var(--danger)' : (addon.ok === true ? 'var(--ok)' : '');
    }
    var warn = $('#addonWarn');
    if (warn) warn.classList.toggle('show', addon.state === 'no-sensor');
  }
  function countdownText(s, extraMs) {
    var remain = Math.max(0, (Number(s.calibCountdownRemainMs) || 0) - (extraMs || 0));
    var sec = Math.max(1, Math.ceil(remain / 1000));
    return t('{n} 秒后开始校准，请趴好别动', { n: sec });
  }

  function renderPrompt(s) {
    var banner = $('#promptBanner');
    var text = $('#promptText');
    var msg = '';
    if (!s) msg = t('等待宿主连接');
    else if (s.ended) msg = t('游戏结束') + ' · ' + t(END_LABEL[s.endReason] || '已停止');
    else if (s.paused) msg = t('已暂停');
    else if (s.phase === 'WAIT_CALIB') {
      msg = s.calibInvalidTiltDeg != null
        ? t('姿态和校准时相差太大（{deg}°），请趴好后重新校准', { deg: fmtNum(s.calibInvalidTiltDeg, 1) })
        : t('B 手和膝盖着地趴好，DAN01 绑紧在后腰或背上，准备好后点「开始校准」');
    }
    else if (s.phase === 'COUNTDOWN') msg = countdownText(s, 0);
    else if (s.phase === 'CALIBRATING') msg = t(s.calibRetries > 0 ? '检测到移动，重新校准' : '校准中');
    else if (s.prompt && PROMPT_TEXT[s.prompt.key]) {
      var testViolation = s.testMode && (s.prompt.key === 'violation' || s.prompt.key === 'edging_peak');
      var lv = s.lastViolation;
      var isViolationPrompt = s.prompt.key === 'violation' || s.prompt.key === 'edging_peak';
      if (testViolation) {
        var testText = lv && lv.test ? (lv.message || lv.label || '') : '';
        msg = t('违规（测试，未电击）') + (testText ? ' · ' + t(testText) : '');
      } else if (isViolationPrompt && lv && lv.message) {
        msg = t(PROMPT_TEXT[s.prompt.key]) + ' · ' + t(lv.message);
      } else {
        msg = t(PROMPT_TEXT[s.prompt.key]);
      }
    }
    else msg = t('等待指令');
    if (text) text.textContent = msg;
    if (banner) banner.classList.toggle('violating', !!(s && s.command && s.command.status === 'violating'));
  }

  function showToast(msg, durationMs) {
    var el = $('#toast');
    if (!el || !msg) return;
    el.textContent = msg;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    var ms = Number(durationMs) > 0 ? Number(durationMs) : 1500;
    toastTimer = setTimeout(function () {
      el.classList.remove('show');
      toastTimer = null;
    }, ms);
  }

  // 按键无效原因提示（与 isCmdAllowed 的判断顺序对应）
  function blockedHint(cmd, s) {
    if (!s) return t('等待宿主连接');
    if (s.ended) return t('游戏已结束');
    if (!s.running) return t('游戏未开始');
    if (s.paused) return t('已暂停');
    if (s.phase === 'WAIT_CALIB' || s.phase === 'COUNTDOWN' || s.phase === 'CALIBRATING') return t('请先完成校准');
    var posture = s.posture === 'standing' ? 'standing' : 'prone';
    var curCmd = s.command && s.command.cmd ? String(s.command.cmd) : '';
    if ((cmd === 'forward' || cmd === 'backward') && posture === 'standing') return t('直立时不能爬行');
    if (cmd === 'stand' && (curCmd === 'stand' || (posture === 'standing' && curCmd !== 'prone'))) return t('已经直立了');
    if (cmd === 'prone' && (curCmd === 'prone' || (posture === 'prone' && curCmd !== 'stand'))) return t('已经在趴姿了');
    return t('当前无法执行该指令');
  }

  // 按键无效原因（发给核心 press-ignored 的 reason，核心会加 ui- 前缀记录）
  function blockedReason(cmd, s) {
    if (!s || !s.running) return 'not-running';
    if (s.ended) return 'ended';
    if (s.paused) return 'paused';
    if (s.phase === 'WAIT_CALIB') return 'wait-calib';
    if (s.phase === 'COUNTDOWN' || s.phase === 'CALIBRATING') return 'calibrating';
    var posture = s.posture === 'standing' ? 'standing' : 'prone';
    var curCmd = s.command && s.command.cmd ? String(s.command.cmd) : '';
    if ((cmd === 'forward' || cmd === 'backward') && posture === 'standing') return 'standing';
    if (cmd === 'stand' && (curCmd === 'stand' || (posture === 'standing' && curCmd !== 'prone'))) return 'already-standing';
    if (cmd === 'prone' && (curCmd === 'prone' || (posture === 'prone' && curCmd !== 'stand'))) return 'already-prone';
    return 'blocked';
  }

  function renderCalibOverlay(s, extraMs) {
    var overlay = $('#calibOverlay');
    if (!overlay) return;
    var phase = s ? s.phase : '';
    var show = !!(s && s.running && !s.ended
      && (phase === 'WAIT_CALIB' || phase === 'COUNTDOWN' || phase === 'CALIBRATING'));
    overlay.classList.toggle('hidden', !show);
    if (!show) {
      ui.calibSec = 0;
      return;
    }
    var can = !!bridge && authorized;
    var enabled = can && !!s.running && !s.ended;
    var pausedRow = $('#calibPausedRow');
    if (pausedRow) pausedRow.classList.toggle('hidden', !s.paused);
    var pauseBtn = $('#calibPauseBtn');
    if (pauseBtn) {
      pauseBtn.disabled = !enabled;
      pauseBtn.textContent = t(s.paused ? '继续' : '暂停');
    }
    var stopBtn = $('#calibStopBtn');
    if (stopBtn) stopBtn.disabled = !enabled;
    var waitView = $('#calibWaitView');
    var countdownView = $('#calibCountdownView');
    var calibratingView = $('#calibCalibratingView');
    if (waitView) waitView.classList.toggle('hidden', phase !== 'WAIT_CALIB');
    if (countdownView) countdownView.classList.toggle('hidden', phase !== 'COUNTDOWN');
    if (calibratingView) calibratingView.classList.toggle('hidden', phase !== 'CALIBRATING');
    if (phase === 'WAIT_CALIB') {
      renderCalibWait(s, enabled);
      return;
    }
    ui.calibSec = phase === 'COUNTDOWN' ? ui.calibSec : 0;
    if (phase === 'COUNTDOWN') renderCalibCountdown(s, extraMs || 0);
    else renderCalibProgress(s, extraMs || 0);
  }

  function renderCalibWait(s, enabled) {
    var tiltWarn = $('#calibTiltWarn');
    if (tiltWarn) {
      var hasTilt = s.calibInvalidTiltDeg != null;
      tiltWarn.textContent = hasTilt
        ? t('姿态和校准时相差太大（{deg}°），请重新校准', { deg: fmtNum(s.calibInvalidTiltDeg, 1) })
        : '';
      tiltWarn.classList.toggle('hidden', !hasTilt);
    }
    var rejectWarn = $('#calibRejectWarn');
    if (rejectWarn) rejectWarn.classList.toggle('hidden', !s.savedCalibRejected);
    var startBtn = $('#calibStartBtn');
    if (startBtn) startBtn.disabled = !enabled;
    var savedWrap = $('#calibSavedWrap');
    var blocked = s.savedCalibBlockedReason === 'addon';
    var hasSaved = !!s.savedCalibAvailable;
    if (savedWrap) savedWrap.classList.toggle('hidden', !(hasSaved || blocked));
    var useSaved = $('#calibUseSavedBtn');
    if (useSaved) {
      if (blocked) {
        useSaved.disabled = true;
        useSaved.classList.add('is-blocked');
        useSaved.textContent = t('附加规则开启时需要重新校准（采压力基线）');
      } else {
        useSaved.disabled = !enabled;
        useSaved.classList.remove('is-blocked');
        var at = fmtSavedAt(s.savedCalibAtMs);
        useSaved.textContent = at
          ? t('使用上次校准（{time}）', { time: at })
          : t('使用上次校准');
      }
    }
    var note = $('#calibSavedNote');
    if (note) note.classList.toggle('hidden', blocked);
  }

  function renderCalibCountdown(s, extraMs) {
    var num = $('#calibCountdownNum');
    if (!num) return;
    var remain = Math.max(0, (Number(s.calibCountdownRemainMs) || 0) - (s.paused ? 0 : extraMs));
    var sec = Math.max(1, Math.ceil(remain / 1000));
    if (sec !== ui.calibSec) {
      ui.calibSec = sec;
      num.textContent = String(sec);
      num.classList.remove('pop');
      try { if (typeof num.offsetWidth === 'number') void num.offsetWidth; } catch (_) {}
      num.classList.add('pop');
    }
  }

  function renderCalibProgress(s, extraMs) {
    var total = Number(s.calibTotalMs) || 0;
    var remain = Math.max(0, (Number(s.calibRemainMs) || 0) - (s.paused ? 0 : extraMs));
    var frac = total > 0 ? clamp(1 - remain / total, 0, 1) : 0;
    var bar = $('#calibProgressBar');
    if (bar) bar.style.width = (frac * 100).toFixed(1) + '%';
    var retry = $('#calibRetryText');
    if (retry) retry.classList.toggle('hidden', !((Number(s.calibRetries) || 0) > 0));
  }

  function renderDir(s) {
    var panel = $('#dirPanel');
    if (!panel) return;
    panel.classList.remove('hidden');
    var raw = s.raw || {};
    var set = function (id, value) { var el = $('#' + id); if (el) el.textContent = value; };
    set('dtHeading', fmtDeg(s.heading));
    set('dtDelta', fmtSigned(s.headingDelta));
    set('dtPosture', t(POSTURE_LABEL[s.posture] || '趴姿'));
    set('dtTilt', fmtDeg(s.tiltDeg));
    var motion = s.motion || {};
    set('dtEnergy', fmtNum(motion.energy, 2));
    set('dtAccel', fmtNum(motion.accelStd, 2) + ' m/s²');
    set('dtGyro', fmtNum(motion.gyroMean, 1) + ' °/s');
    var magAcc = s.magAccuracy;
    var conf = s.headingConfidence === 'low' ? t('低') : t('高');
    set('dtHeadingConf', (magAcc == null ? '--' : String(magAcc) + '/3') + ' · ' + conf);
    set('dtRaw', 'q ' + fmtArr(raw.quat) + ' | a ' + fmtArr(raw.accel) + ' | g ' + fmtArr(raw.gyro));
    var hint = $('#dirHint');
    if (hint) hint.textContent = s.ended ? t('已结束：显示最后一份快照的原始数据。') : t('左转时累计转角应增大；方向反了就打开「转向反向」。');
  }

  function renderHeadingWarn(s) {
    var warn = $('#headingWarn');
    if (!warn) return;
    var low = !!(s && s.headingConfidence === 'low');
    var reason = s && s.headingConfidenceReason ? String(s.headingConfidenceReason) : '';
    var text = '';
    if (low && reason === 'mag') {
      text = t('磁场受干扰或未校准，方向偏离判定已暂停');
    } else if (low && (reason === 'jump' || reason === 'gap')) {
      text = t('姿态信号波动，正在等待航向稳定');
    }
    warn.textContent = text;
    warn.classList.toggle('show', !!text);
  }

  // ---- 最近判定（两种模式都显示） ----
  function lastViolationMetaText(s, extraMs) {
    var lv = s && s.lastViolation;
    if (!lv) return '';
    var parts = [];
    var at = Number(lv.atMs);
    if (Number.isFinite(at)) parts.push(fmtAgo(coreNow(s, extraMs) - at));
    if (lv.cmd) parts.push(t(CMD_LABEL[lv.cmd] || lv.cmd));
    else if (lv.label) parts.push(t(lv.label));
    if (lv.test) parts.push(t('测试模式 未电击'));
    else if (lv.voltage != null) parts.push(t('电击 {v}V', { v: Number(lv.voltage) }));
    return parts.join(' · ');
  }

  function resultText(row) {
    if (!row) return '';
    if (row.kind === 'complete') {
      var cmd = row.cmd ? t(CMD_LABEL[row.cmd] || row.cmd) : '';
      return cmd ? cmd + ' ' + t('完成') : t(row.message || '完成');
    }
    return t(row.message || row.label || '');
  }

  function renderRecent(s, extraMs) {
    var lv = s && s.lastViolation;
    var msgEl = $('#lastViolationMsg');
    if (msgEl) {
      msgEl.textContent = lv ? (lv.message || lv.label || '') : t('还没有惩罚');
      msgEl.className = 'lv-main' + (lv ? (lv.test ? ' test' : '') : ' none');
    }
    var metaEl = $('#lastViolationMeta');
    if (metaEl) metaEl.textContent = lv ? lastViolationMetaText(s, extraMs || 0) : '';
    var list = $('#recentResults');
    if (!list) return;
    var rows = Array.isArray(s && s.recentResults) ? s.recentResults : [];
    if (!rows.length) {
      list.innerHTML = '<li class="rr-empty">' + escapeHtml(t('暂无判定记录')) + '</li>';
      return;
    }
    var start = Number(s.startedAtMs) || 0;
    list.innerHTML = rows.map(function (row) {
      var kind = row.kind === 'complete' ? 'complete' : 'violation';
      var kindText = t(kind === 'complete' ? '完成' : '违规');
      var time = fmtDuration(Math.max(0, (Number(row.atMs) || 0) - start));
      var text = resultText(row);
      if (kind === 'violation' && row.test) text += ' · ' + t('未电击');
      var detail = kind === 'violation' && row.detail
        ? '<span class="rr-detail">' + escapeHtml(t(row.detail)) + '</span>'
        : '';
      return '<li class="rr-item ' + kind + '">'
        + '<span class="rr-time">' + escapeHtml(time) + '</span>'
        + '<span class="rr-kind">' + escapeHtml(kindText) + '</span>'
        + '<span class="rr-text">' + escapeHtml(text) + '</span>'
        + detail
        + '</li>';
    }).join('');
  }

  function updateRecentAge(s, extraMs) {
    if (!s || !s.lastViolation) return;
    var metaEl = $('#lastViolationMeta');
    if (metaEl) metaEl.textContent = lastViolationMetaText(s, extraMs || 0);
  }

  // ---- 测试面板（仅测试模式显示） ----
  function headingReasonText(reason) {
    if (reason === 'mag') return t('磁场受干扰或未校准，方向偏离判定已暂停');
    if (reason === 'jump' || reason === 'gap') return t('姿态信号波动，正在等待航向稳定');
    if (reason === 'posture') return t('起趴姿态中，方向偏离判定已暂停');
    if (reason === 'tilt-jump') return t('姿态突变，方向判定暂停');
    return '';
  }
  function setTone(id, tone) {
    var el = $('#' + id);
    if (el) el.setAttribute('data-tone', tone);
  }
  function setVal(id, text) {
    var el = $('#' + id);
    if (el) el.textContent = text;
  }
  var ACTIVITY_TEXT = {
    offline: '传感器没数据',
    calibrating: '校准中',
    standing: '站着',
    rising: '正在起身或趴下',
    crawling: '趴着在爬',
    still: '趴着不动'
  };
  function testActivityText(activity) {
    var a = activity || {};
    var key = a.key || 'offline';
    if (key === 'turning') return t(a.turn === 'right' ? '趴着在右转' : '趴着在左转');
    return t(ACTIVITY_TEXT[key] || '传感器没数据');
  }
  function testActivityTone(activity) {
    var key = activity && activity.key;
    if (key === 'offline') return 'bad';
    if (key === 'calibrating' || key === 'rising') return 'warn';
    return 'ok';
  }
  function testRequireText(s, j, remainSec) {
    var expect = j.expect || 'idle';
    var cmd = s.command || {};
    if (expect === 'move') {
      var back = cmd.cmd === 'backward';
      if (remainSec == null) return t(back ? '后退' : '前进');
      return t(back ? '后退（剩 {n} 秒）' : '前进（剩 {n} 秒）', { n: fmtNum(remainSec, 1) });
    }
    if (expect === 'turn') {
      var left = cmd.cmd !== 'right';
      return t(left ? '左转 {deg}°' : '右转 {deg}°', { deg: fmtNum(cmd.targetDeg, 0) });
    }
    if (expect === 'stand') return t('立起来');
    if (expect === 'prone') return t('爬下');
    if (expect === 'stop') return t('停下别动');
    if (expect === 'calibrate') return t('校准时别动');
    return t('保持静止');
  }
  function testVerdictInfo(verdict) {
    if (verdict === 'ok') return { text: t('✓ 符合'), tone: 'ok' };
    if (verdict === 'bad') return { text: t('✗ 不符合'), tone: 'bad' };
    if (verdict === 'wait') return { text: t('… 进行中'), tone: 'warn' };
    return { text: '--', tone: 'dim' };
  }
  function testVerdictHint(s, j) {
    var expect = j.expect || 'idle';
    var cmd = s.command || {};
    if (expect === 'move') return t('要动起来');
    if (expect === 'turn') {
      if (j.verdict == null && (j.heading || {}).confidence === 'low') return t('方向信号弱，暂不判定');
      return t(cmd.cmd === 'right' ? '要往右转' : '要往左转');
    }
    if (expect === 'stand') return t('要立起来');
    if (expect === 'prone') return t('要趴下');
    if (expect === 'stop' || expect === 'idle') {
      var key = (j.activity || {}).key;
      if (s.posture === 'prone' && (key === 'standing' || key === 'rising')) return t('要趴回去');
      if (s.posture === 'standing' && key !== 'standing') return t('要站回去');
    }
    if (expect === 'stop' || expect === 'idle' || expect === 'calibrate') return t('要停下');
    return '';
  }
  function renderTestTop(s, j, remainSec) {
    var activity = j.activity || { key: 'offline' };
    setTone('tpActivityLight', testActivityTone(activity));
    setVal('tpActivityVal', testActivityText(activity));
    setVal('tpRequireVal', testRequireText(s, j, remainSec));
    var v = testVerdictInfo(j.verdict);
    setTone('tpVerdictBadge', v.tone);
    setVal('tpVerdictBadge', v.text);
    var hintEl = $('#tpVerdictHint');
    if (hintEl) {
      var hint = j.verdict === 'bad' || (j.verdict == null && j.expect === 'turn')
        ? testVerdictHint(s, j) : '';
      hintEl.textContent = hint;
      hintEl.classList.toggle('hidden', !hint);
    }
  }
  function testExpectText(s, j, remainSec) {
    var expect = j.expect || 'idle';
    var cmd = s.command || {};
    var heading = j.heading || {};
    var remain = remainSec == null ? '' : ' · ' + t('剩余 {n} 秒', { n: remainSec });
    if (expect === 'calibrate') return t('先完成校准') + remain;
    if (expect === 'idle') return t('待命：保持静止，按方向键或起趴键试动作');
    if (expect === 'move') {
      var tol = fmtNum(Number(heading.tolerance) || 0, 0);
      var key = cmd.cmd === 'backward' ? '后退中：要一直在动，朝向偏差不超过 {tol}°' : '前进中：要一直在动，朝向偏差不超过 {tol}°';
      return t(key, { tol: tol }) + remain;
    }
    if (expect === 'turn') {
      var turnKey = cmd.cmd === 'right' ? '右转：已转 {progress}°/{target}°' : '左转：已转 {progress}°/{target}°';
      return t(turnKey, { progress: fmtNum(cmd.progressDeg, 0), target: fmtNum(cmd.targetDeg, 0) }) + remain;
    }
    if (expect === 'stop') return t('已停下：缓冲结束后要保持静止') + remain;
    if (expect === 'stand') return t('要在 {n} 秒内站直', { n: remainSec == null ? '--' : remainSec });
    if (expect === 'prone') return t('要在 {n} 秒内趴好', { n: remainSec == null ? '--' : remainSec });
    return t('待命');
  }

  function testExpectTone(s, j) {
    var expect = j.expect || 'idle';
    var motion = j.motion || {};
    var heading = j.heading || {};
    var posture = j.posture || {};
    var cmd = s.command || {};
    if (expect === 'calibrate') return 'warn';
    if (expect === 'move') {
      if (!motion.moving) return 'bad';
      if (heading.confidence !== 'low' && Math.abs(Number(heading.delta) || 0) > (Number(heading.tolerance) || 0)) return 'bad';
      return 'ok';
    }
    if (expect === 'turn') return (Number(cmd.progressDeg) || 0) >= (Number(cmd.targetDeg) || 0) ? 'ok' : 'warn';
    if (expect === 'stop') return motion.moving ? 'bad' : 'ok';
    if (expect === 'stand') return (Number(posture.tiltDeg) || 0) >= (Number(posture.standAngleDeg) || 0) ? 'ok' : 'warn';
    if (expect === 'prone') return (Number(posture.tiltDeg) || 0) <= (Number(posture.proneAngleDeg) || 0) ? 'ok' : 'warn';
    return 'ok';
  }

  function renderTestPanel(s, extraMs) {
    var test = !!(s && s.testMode);
    var panel = $('#testPanel');
    if (panel) panel.classList.toggle('hidden', !test);
    var pill = $('#testModePill');
    if (pill) pill.classList.toggle('hidden', !test);
    if (!test) return;
    var j = s.judge || {};
    var deadline = j.expectDeadlineMs == null ? null : Number(j.expectDeadlineMs);
    var remainMs = deadline != null && Number.isFinite(deadline)
      ? Math.max(0, deadline - coreNow(s, extraMs || 0))
      : null;
    var remainSec = remainMs == null ? null : Math.ceil(remainMs / 1000);
    var remainSec1 = remainMs == null ? null : Math.round(remainMs / 100) / 10;
    renderTestTop(s, j, remainSec1);
    renderTestSensor(s);
    renderTestMotion(s, j);
    renderTestPosture(s, j);
    renderTestHeading(s, j);
    renderTestExpect(s, j, remainSec);
  }

  function renderTestSensor(s) {
    var j = s.judge || {};
    var online = !!s.sensorOnline;
    var age = j.imuAgeMs;
    var hasAge = age != null && Number.isFinite(Number(age));
    var mag = s.magAccuracy;
    var magOk = mag == null ? true : Number(mag) >= 2;
    setTone('tpSensorLight', !online ? 'bad' : ((hasAge && Number(age) > 500) || !magOk ? 'warn' : 'ok'));
    setVal('tpSensorVal', t(online ? '在线' : '离线'));
    var inCalib = s.phase === 'WAIT_CALIB' || s.phase === 'COUNTDOWN' || s.phase === 'CALIBRATING';
    var calibrated = !!s.running && !s.ended && !inCalib;
    var cal = s.lastCalibration;
    var calTime = cal ? fmtSavedAt(cal.savedAtMs) : '';
    setTone('tpCalibLight', calibrated ? 'ok' : 'warn');
    setVal('tpCalibVal', calibrated ? t('已校准') : t('未校准'));
    setVal('tpSensorDetail', t('数据间隔') + ' ' + (hasAge ? Math.round(Number(age)) + ' ms' : '--')
      + ' · ' + t('磁精度') + ' ' + (mag == null ? '--' : String(mag)) + '/3'
      + (calTime ? ' · ' + t('上次校准') + ' ' + calTime : ''));
  }

  function renderTestMotion(s, j) {
    var m = j.motion || {};
    var expect = j.expect || 'idle';
    var moving = !!m.moving;
    var accelStd = Number(m.accelStd) || 0;
    var accelLimit = Number(m.accelLimit) || 0;
    var gyroMean = Number(m.gyroMean) || 0;
    var gyroLimit = Number(m.gyroLimit) || 0;
    var tone = 'ok';
    if (expect === 'move' && !moving) tone = 'bad';
    else if (expect === 'stop' && moving) tone = 'bad';
    else if (!moving) tone = 'warn';
    setTone('tpMotionLight', tone);
    setVal('tpMotionVal', t(moving ? '在动' : '静止')
      + ' · ' + t('加速度波动') + ' ' + fmtNum(accelStd, 2) + '/' + fmtNum(accelLimit, 2) + ' m/s²'
      + ' · ' + t('角速度') + ' ' + fmtNum(gyroMean, 1) + '/' + fmtNum(gyroLimit, 1) + ' °/s');
    var aBar = $('#tpAccelBar');
    if (aBar) {
      aBar.style.width = (accelLimit > 0 ? clamp(accelStd / (accelLimit * 2), 0, 1) * 100 : 0).toFixed(1) + '%';
      aBar.classList.toggle('over', accelStd > accelLimit);
    }
    var gBar = $('#tpGyroBar');
    if (gBar) {
      gBar.style.width = (gyroLimit > 0 ? clamp(gyroMean / (gyroLimit * 2), 0, 1) * 100 : 0).toFixed(1) + '%';
      gBar.classList.toggle('over', gyroMean > gyroLimit);
    }
  }

  function renderTestPosture(s, j) {
    var p = j.posture || {};
    var expect = j.expect || 'idle';
    var tilt = Number(p.tiltDeg) || 0;
    var standDeg = Number(p.standAngleDeg) || 0;
    var proneDeg = Number(p.proneAngleDeg) || 0;
    var prone = p.posture !== 'standing';
    var tone = 'ok';
    if (expect === 'stand' || expect === 'prone') {
      var reached = expect === 'stand' ? tilt >= standDeg : tilt <= proneDeg;
      tone = reached ? 'ok' : 'warn';
    } else if (prone && tilt > Math.min(standDeg - 10, proneDeg + 20)) tone = 'bad';
    else if (!prone && tilt < Math.max(proneDeg + 10, standDeg - 15)) tone = 'bad';
    setTone('tpPostureLight', tone);
    setVal('tpPostureVal', t(prone ? '趴姿' : '直立') + ' · ' + t('倾角') + ' ' + fmtDeg(tilt)
      + ' · ' + t('趴下 ≤ {prone}°，直立 ≥ {stand}°', { prone: fmtNum(proneDeg, 0), stand: fmtNum(standDeg, 0) }));
  }

  function renderTestHeading(s, j) {
    var h = j.heading || {};
    var expect = j.expect || 'idle';
    var delta = Number(h.delta) || 0;
    var tol = Number(h.tolerance) || 0;
    var low = h.confidence === 'low';
    var tone = low ? 'warn' : (expect === 'move' && Math.abs(delta) > tol ? 'bad' : 'ok');
    setTone('tpHeadingLight', tone);
    setVal('tpHeadingVal', t('偏差') + ' ' + fmtSigned(delta) + ' / ' + t('容差') + ' ' + fmtDeg(tol)
      + ' · ' + t(low ? '置信度低' : '置信度高'));
    var sub = $('#tpHeadingSub');
    if (sub) {
      var reasonText = low ? headingReasonText(h.reason || '') : '';
      sub.textContent = reasonText;
      sub.classList.toggle('hidden', !reasonText);
    }
  }

  function renderTestExpect(s, j, remainSec) {
    setTone('tpExpectLight', testExpectTone(s, j));
    setVal('tpExpectVal', testExpectText(s, j, remainSec));
  }

  function renderSnapshot(s) {
    renderPrompt(s);
    renderCalibOverlay(s, 0);
    renderCompass(s);
    renderHeadingWarn(s);
    renderEnergy(s);
    renderLevel(s);
    renderRecent(s, 0);
    renderTiles(s);
    renderAddon(s);
    renderTestPanel(s, 0);
    renderDir(s);
  }

  function renderNoSnapshot() {
    setConn('lost');
    var text = $('#promptText');
    if (text) text.textContent = t('连接中断，正在重连');
    var banner = $('#promptBanner');
    if (banner) banner.classList.remove('violating');
    renderCalibOverlay(null, 0);
    renderTestPanel(null, 0);
    updateControls(null);
  }

  // 主机端：保存最新校准，进入 WAIT_CALIB 时把本地保存的上次校准提供给核心（每次进入发一次）
  function handleHostCalibration(snapshot) {
    if (!bridge || bridge.mode !== 'host') return;
    var cal = snapshot && snapshot.lastCalibration;
    if (cal && typeof cal === 'object') {
      var calAt = Number(cal.savedAtMs) || 0;
      if (calAt > 0 && calAt !== lastStoredCalibAtMs) {
        lastStoredCalibAtMs = calAt;
        storeSavedCalib(cal);
      }
    }
    var waiting = !!(snapshot && snapshot.running && !snapshot.ended && snapshot.phase === 'WAIT_CALIB');
    if (!waiting) {
      wasWaitCalib = false;
      offeredCalibKey = '';
      return;
    }
    if (!wasWaitCalib) {
      wasWaitCalib = true;
      offeredCalibKey = '';
    }
    // 附加规则开启时不提供复用（需要重新校准采压力基线）
    if (snapshot.addon && Number(snapshot.addon.mode) > 0) return;
    if (!savedCalib) savedCalib = loadSavedCalib();
    if (!savedCalib || savedCalib.version !== 1) return;
    var atMs = Number(savedCalib.savedAtMs) || 0;
    if (!(atMs > 0)) return;
    if (snapshot.savedCalibAvailable && Number(snapshot.savedCalibAtMs) === atMs) return;
    var key = String(snapshot.startedAtMs || 0) + ':' + atMs;
    if (offeredCalibKey === key) return;
    offeredCalibKey = key;
    send('offer-saved-calib', { calibration: savedCalib });
  }

  function onSnapshot(status, snapshot) {
    if (bridge && bridge.mode === 'remote') {
      var ok = !status || status.authorized !== false;
      if (ok !== authorized) {
        authorized = ok;
        if (!ok) release();
      }
    }
    if (!snapshot) {
      lastSnapshot = null;
      renderNoSnapshot();
      return;
    }
    setConn('ok');
    snapAt = Date.now();
    var started = Number(snapshot.startedAtMs) || 0;
    if (started !== startedAtMs) {
      startedAtMs = started;
      lastPromptSeq = 0;
      lastShocks = 0;
      lastViolationAt = 0;
      lastToastViolationAt = 0;
      toastBaseline = false;
      shockBaseline = false;
      ui.cmdKey = '';
      wasWaitCalib = false;
      offeredCalibKey = '';
      lastStoredCalibAtMs = 0;
    }
    lastSnapshot = snapshot;
    voiceEnabled = snapshot.voiceEnabled !== false;
    voicePlayer.setEnabled(voiceEnabled);
    handleVoice(snapshot);
    handleShockFlash(snapshot);
    handleViolationToast(snapshot);
    handleHostCalibration(snapshot);
    renderSnapshot(snapshot);
    updateControls(snapshot);
  }
  // ---- 操作 ----
  var HOLD_RESEND_MS = 400;
  var active = { cmd: '', source: '', key: '', pointerId: null, timer: null, seq: 0 };
  var tapFlashTimer = null;

  function send(action, payload) {
    if (!bridge || !authorized) return;
    try {
      var result = bridge.sendAction(action, payload || {});
      if (result && typeof result.catch === 'function') result.catch(function () {});
    } catch (_) {}
  }

  function setPressed(cmd, on) {
    $$('[data-cmd]').forEach(function (btn) {
      if (btn.getAttribute('data-cmd') === cmd) btn.classList.toggle('pressed', !!on);
    });
  }

  function isCmdAllowed(cmd, s) {
    if (!s || !s.running || s.ended) return false;
    if (s.phase === 'CALIBRATING' || s.phase === 'WAIT_CALIB' || s.phase === 'COUNTDOWN' || s.paused) return false;
    var posture = s.posture === 'standing' ? 'standing' : 'prone';
    var curCmd = s.command && s.command.cmd ? String(s.command.cmd) : '';
    if ((cmd === 'forward' || cmd === 'backward') && posture === 'standing') return false;
    if (cmd === 'stand' && (curCmd === 'stand' || (posture === 'standing' && curCmd !== 'prone'))) return false;
    if (cmd === 'prone' && (curCmd === 'prone' || (posture === 'prone' && curCmd !== 'stand'))) return false;
    return true;
  }

  function clearActiveLocal() {
    if (!active.cmd) return;
    var cmd = active.cmd;
    if (active.timer) { clearInterval(active.timer); active.timer = null; }
    active.cmd = '';
    active.source = '';
    active.key = '';
    active.pointerId = null;
    setPressed(cmd, false);
  }

  function sendBlockedPress(cmd, s) {
    send('press-ignored', { cmd: cmd, reason: blockedReason(cmd, s) });
    showToast(blockedHint(cmd, s));
  }

  function tapPosture(cmd) {
    if (!bridge || !authorized) return;
    if (!isCmdAllowed(cmd, lastSnapshot)) {
      sendBlockedPress(cmd, lastSnapshot);
      return;
    }
    if (active.cmd) clearActiveLocal();
    active.seq += 1;
    send('press', { cmd: cmd, seq: active.seq });
    setPressed('stand', cmd === 'stand');
    setPressed('prone', cmd === 'prone');
    if (tapFlashTimer) clearTimeout(tapFlashTimer);
    tapFlashTimer = setTimeout(function () {
      setPressed('stand', false);
      setPressed('prone', false);
    }, 180);
  }

  function triggerStop() {
    if (!bridge || !authorized) return;
    if (!lastSnapshot || !lastSnapshot.running || lastSnapshot.ended) return;
    clearActiveLocal();
    send('stop');
  }

  function press(cmd, source, key, pointerId) {
    if (!bridge || !authorized) return;
    if (!isCmdAllowed(cmd, lastSnapshot)) {
      sendBlockedPress(cmd, lastSnapshot);
      return;
    }
    if (POSTURE_CMDS[cmd]) {
      tapPosture(cmd);
      return;
    }
    if (active.cmd) {
      if (active.cmd === cmd && active.source === source && active.pointerId === pointerId) return;
      clearActiveLocal();
    }
    active.cmd = cmd;
    active.source = source;
    active.key = key || '';
    active.pointerId = pointerId == null ? null : pointerId;
    active.seq += 1;
    var seq = active.seq;
    send('press', { cmd: cmd, seq: seq });
    active.timer = setInterval(function () {
      if (active.cmd === cmd) send('press', { cmd: cmd, seq: seq });
    }, HOLD_RESEND_MS);
    setPressed(cmd, true);
  }

  function release() {
    if (!active.cmd) return;
    var cmd = active.cmd;
    clearActiveLocal();
    send('release', { cmd: cmd });
  }

  function isShockBlocked(s) {
    if (!s) return false;
    if (s.phase === 'WAIT_CALIB' || s.phase === 'COUNTDOWN' || s.phase === 'CALIBRATING') return true;
    if (s.calibTiltOver) return true;
    return Number(s.tiltDeg) > 120;
  }

  function updateControls(s) {
    var can = !!bridge && authorized;
    var running = !!s && !!s.running && !s.ended;
    if (active.cmd && (!can || !isCmdAllowed(active.cmd, s))) release();
    $$('[data-cmd]').forEach(function (btn) {
      var cmd = btn.getAttribute('data-cmd');
      var allowed = can && isCmdAllowed(cmd, s);
      // 不用 disabled 属性：禁用的方向键仍要能收到 pointerdown 并发送一次 press 让核心记录原因
      btn.disabled = false;
      btn.classList.toggle('is-disabled', !allowed);
      btn.setAttribute('aria-disabled', allowed ? 'false' : 'true');
    });
    var shock = $('#shockBtn');
    if (shock) {
      var readyAt = Number(s && s.manualShockReadyAtMs) || 0;
      shock.disabled = !can || !running || isShockBlocked(s) || Date.now() < readyAt;
    }
    var pause = $('#pauseBtn');
    if (pause) {
      pause.disabled = !can || !running;
      pause.textContent = t(s && s.paused ? '继续' : '暂停');
    }
    var recal = $('#recalBtn');
    if (recal) {
      recal.disabled = !can || !running;
      recal.textContent = t(s && s.phase === 'WAIT_CALIB' ? '开始校准' : '重新校准');
    }
    var testRecal = $('#testRecalBtn');
    if (testRecal) {
      testRecal.disabled = !can || !running;
      testRecal.textContent = t(s && s.phase === 'WAIT_CALIB' ? '开始校准' : '重新校准');
    }
    var stopBtn = $('#stopBtn');
    if (stopBtn) {
      stopBtn.disabled = !can || !running;
      stopBtn.textContent = t('急停');
    }
  }

  function tickClocks() {
    var s = lastSnapshot;
    if (!s) return;
    var now = Date.now();
    var extra = s.running && !s.paused ? Math.max(0, now - snapAt) : 0;
    var elapsed = (Number(s.elapsedMs) || 0) + extra;
    var mission = $('#missionTime');
    if (mission) mission.textContent = fmtDuration(elapsed);
    var tileElapsed = $('#tileElapsed');
    if (tileElapsed) tileElapsed.textContent = fmtDuration(elapsed);
    var tileRemain = $('#tileRemain');
    if (tileRemain) tileRemain.textContent = s.remainingMs == null ? t('无限') : fmtDuration(Math.max(0, Number(s.remainingMs) - extra));
    if (s.running && !s.paused && s.phase === 'COUNTDOWN') {
      var pt = $('#promptText');
      if (pt) pt.textContent = countdownText(s, extra);
    }
    renderCalibOverlay(s, extra);
    renderCompass(s);
    updateRecentAge(s, extra);
    renderTestPanel(s, extra);
    var readyAt = Number(s.manualShockReadyAtMs) || 0;
    var left = Math.max(0, readyAt - now);
    var val = $('#shockValue');
    if (val) val.setAttribute('stroke-dashoffset', (SHOCK_C * (1 - clamp(left / 1000, 0, 1))).toFixed(2));
    var shock = $('#shockBtn');
    if (shock && s.running && !s.ended) shock.disabled = !(bridge && authorized) || left > 0 || isShockBlocked(s);
  }
  function bindControls() {
    $$('[data-cmd]').forEach(function (btn) {
      var cmd = btn.getAttribute('data-cmd');
      btn.addEventListener('pointerdown', function (e) {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        if (POSTURE_CMDS[cmd]) {
          tapPosture(cmd);
          return;
        }
        try { btn.setPointerCapture(e.pointerId); } catch (_) {}
        press(cmd, 'pointer', '', e.pointerId);
      });
      btn.addEventListener('click', function (e) {
        if (e.detail === 0 && POSTURE_CMDS[cmd]) tapPosture(cmd);
      });
      var up = function (e) {
        if (active.source === 'pointer' && active.pointerId === e.pointerId) release();
      };
      btn.addEventListener('pointerup', up);
      btn.addEventListener('pointercancel', up);
      btn.addEventListener('lostpointercapture', up);
      btn.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    });

    var shock = $('#shockBtn');
    if (shock) {
      shock.addEventListener('click', function () {
        if (!shock.disabled) send('shock');
      });
    }
    var pause = $('#pauseBtn');
    if (pause) {
      pause.addEventListener('click', function () {
        if (!lastSnapshot) return;
        send(lastSnapshot.paused ? 'resume' : 'pause');
      });
    }
    var recal = $('#recalBtn');
    if (recal) {
      recal.addEventListener('click', function () { send('recalibrate'); });
    }
    var testRecal = $('#testRecalBtn');
    if (testRecal) {
      testRecal.addEventListener('click', function () {
        if (!testRecal.disabled) send('recalibrate');
      });
    }
    var stopBtn = $('#stopBtn');
    if (stopBtn) {
      stopBtn.addEventListener('click', function () {
        if (!stopBtn.disabled) triggerStop();
      });
    }
    var calibStart = $('#calibStartBtn');
    if (calibStart) calibStart.addEventListener('click', function () { send('recalibrate'); });
    var calibUse = $('#calibUseSavedBtn');
    if (calibUse) {
      calibUse.addEventListener('click', function () {
        if (!calibUse.disabled) send('use-saved-calib');
      });
    }
    var calibStop = $('#calibStopBtn');
    if (calibStop) {
      calibStop.addEventListener('click', function () {
        if (!calibStop.disabled) triggerStop();
      });
    }
    var calibPause = $('#calibPauseBtn');
    if (calibPause) {
      calibPause.addEventListener('click', function () {
        if (calibPause.disabled) return;
        send(lastSnapshot && lastSnapshot.paused ? 'resume' : 'pause');
      });
    }

    var KEY_CMD = {
      KeyW: 'forward', ArrowUp: 'forward',
      KeyS: 'backward', ArrowDown: 'backward',
      KeyA: 'left', ArrowLeft: 'left',
      KeyD: 'right', ArrowRight: 'right',
      KeyE: 'stand',
      KeyC: 'prone'
    };
    function isTyping(target) {
      if (!target) return false;
      var tag = String(target.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      return !!target.isContentEditable;
    }
    document.addEventListener('keydown', function (e) {
      if (e.repeat) return;
      if (e.code === 'Escape' || e.key === 'Escape') {
        var es = $('#stopBtn');
        if (es && !es.disabled) {
          e.preventDefault();
          triggerStop();
        }
        return;
      }
      if (isTyping(e.target)) return;
      if (e.code === 'Space') {
        // 焦点在按钮 / 折叠摘要等原生交互元素上时保留原生激活（Tab 键盘操作）
        var tag = String((e.target && e.target.tagName) || '').toUpperCase();
        if (tag === 'BUTTON' || tag === 'SUMMARY' || tag === 'A' || tag === 'DETAILS') return;
        if (e.target && typeof e.target.closest === 'function'
          && e.target.closest('button, summary, details, a')) return;
        e.preventDefault();
        var btn = $('#shockBtn');
        if (btn && !btn.disabled) send('shock');
        return;
      }
      var cmd = KEY_CMD[e.code];
      if (!cmd) return;
      e.preventDefault();
      if (POSTURE_CMDS[cmd]) {
        tapPosture(cmd);
        return;
      }
      if (active.source === 'key' && active.key === e.code) return;
      press(cmd, 'key', e.code, null);
    });
    document.addEventListener('keyup', function (e) {
      var cmd = KEY_CMD[e.code];
      if (!cmd || POSTURE_CMDS[cmd]) return;
      if (active.source === 'key' && active.key === e.code) release();
    });
    window.addEventListener('blur', release);
    window.addEventListener('pagehide', release);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) release();
    });
  }

  function boot() {
    buildCompassTicks();
    buildEnergy();
    buildLevelSegs(7);
    if (typeof GameI18n !== 'undefined' && GameI18n.apply) GameI18n.apply();
    var modeText = $('#modeText');
    if (modeText) modeText.textContent = mode ? String(mode).toUpperCase() : '--';
    setConn(bridge ? 'wait' : 'lost');
    bindControls();
    setInterval(tickClocks, 100);
    if (bridge) {
      bridge.onSnapshot(onSnapshot);
      bridge.start();
    } else {
      renderNoSnapshot();
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
