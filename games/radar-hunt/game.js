// 雷达追猎 — 托管渲染页面（HostRuntime）
// 同一页面按宿主 mode 区分：M（host 执行端）与 S（remote 控制端）。
// 只渲染宿主快照、发送 game.action；不直接访问设备，也不主动读取浏览器定位。
(function () {
  'use strict';

  function L() { return (typeof GameI18n !== 'undefined' && GameI18n.t) ? GameI18n.t : function (zh) { return zh; }; }
  function t(zh, vars) { return L()(zh, vars); }
  function $(sel) { return sel ? document.querySelector(sel) : null; }
  function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }
  function fmtTime(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '--:--';
    var total = Math.max(0, Math.ceil(Number(ms) / 1000));
    var m = Math.floor(total / 60);
    var s = total % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }
  function fmtSec(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '--';
    return String(Math.max(0, Math.ceil(Number(ms) / 1000)));
  }
  function fmtCoord(v) {
    var n = Number(v);
    return Number.isFinite(n) ? n.toFixed(5) : '--';
  }

  var bridge = (typeof window !== 'undefined' && window.GameRuntimeBridge) ? window.GameRuntimeBridge : null;
  var mode = bridge ? bridge.mode : '';
  var previewRole = 'm';
  try {
    var qs = new URLSearchParams((typeof location !== 'undefined' && location.search) ? location.search : '');
    if (qs.get('role') === 's') previewRole = 's';
  } catch (_) {}
  var role = mode === 'remote' ? 's' : (mode === 'host' ? 'm' : previewRole);
  var authorized = true;
  var lastSnapshot = null;
  var snapAt = 0;
  var lastErrorSeq = 0;
  var lastScanPingSeq = 0;
  var lastFencePingSeq = 0;
  var cachedScan = null;
  var cachedScanAt = 0;
  var cachedGameStartMs = null;
  var headingDeg = null;
  var compassBound = false;
  var compassPermAsked = false;
  var toastTimer = null;
  var dragging = '';
  var draggingUntil = 0;

  function myWho() { return role === 's' ? 's' : 'm'; }

  function send(action, payload) {
    if (!bridge) {
      showToast(t('未连接宿主，仅预览'));
      return null;
    }
    if (!authorized) return null;
    var body = {};
    if (payload && typeof payload === 'object') {
      for (var key in payload) {
        if (Object.prototype.hasOwnProperty.call(payload, key)) body[key] = payload[key];
      }
    }
    body.who = myWho();
    try {
      var result = bridge.sendAction(action, body);
      if (result && typeof result.catch === 'function') result.catch(function () {});
      return result;
    } catch (_) {
      return null;
    }
  }

  // 平台注入的定位入口：S 端调用后通过 action pos 上报（who=s），M 端即 who=m。
  // 真实定位由平台原生能力采集后调用，本页不主动读浏览器定位。
  function reportPosition(lat, lon, acc) {
    var la = Number(lat);
    var lo = Number(lon);
    var ac = acc == null ? 0 : Number(acc);
    if (!Number.isFinite(la) || !Number.isFinite(lo)) return false;
    send('pos', { lat: la, lon: lo, acc: Number.isFinite(ac) && ac >= 0 ? ac : 0 });
    return true;
  }
  function renderHeading() {
    var g = $('#radarHeading');
    if (!g) return;
    if (headingDeg == null || !Number.isFinite(headingDeg)) {
      g.classList.add('hidden');
      return;
    }
    var deg = ((headingDeg % 360) + 360) % 360;
    g.setAttribute('transform', 'rotate(' + deg.toFixed(1) + ' 120 120)');
    g.classList.remove('hidden');
  }

  function reportHeading(deg) {
    var n = Number(deg);
    if (!Number.isFinite(n)) return false;
    headingDeg = ((n % 360) + 360) % 360;
    renderHeading();
    return true;
  }

  function onDeviceOrientation(ev) {
    if (!ev) return;
    var deg = null;
    if (typeof ev.webkitCompassHeading === 'number' && Number.isFinite(ev.webkitCompassHeading)) {
      deg = ev.webkitCompassHeading;
    } else if (typeof ev.alpha === 'number' && Number.isFinite(ev.alpha)) {
      var scr = (typeof screen !== 'undefined' && screen.orientation && typeof screen.orientation.angle === 'number')
        ? screen.orientation.angle : (typeof window !== 'undefined' && typeof window.orientation === 'number' ? window.orientation : 0);
      deg = (360 - ev.alpha + scr) % 360;
    }
    if (deg != null) reportHeading(deg);
  }

  function startCompass() {
    if (compassBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    compassBound = true;
    if ('ondeviceorientationabsolute' in window) {
      window.addEventListener('deviceorientationabsolute', onDeviceOrientation, true);
    } else {
      window.addEventListener('deviceorientation', onDeviceOrientation, true);
    }
  }

  function requestCompassOnGesture() {
    if (compassPermAsked || typeof window === 'undefined') return;
    var DOE = window.DeviceOrientationEvent;
    if (DOE && typeof DOE.requestPermission === 'function') {
      compassPermAsked = true;
      try {
        var p = DOE.requestPermission();
        if (p && typeof p.then === 'function') p.then(function (r) { if (r === 'granted') startCompass(); }).catch(function () {});
      } catch (_) {}
    } else {
      startCompass();
    }
  }

  if (typeof window !== 'undefined') {
    window.reportPosition = reportPosition;
    window.reportHeading = reportHeading;
    window.RadarHunt = {
      role: role,
      mode: mode,
      reportPosition: reportPosition,
      reportHeading: reportHeading,
      send: send,
      getSnapshot: function () { return lastSnapshot; },
    };
  }

  function showToast(text) {
    var el = $('#toast');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 2600);
  }

  function setTone(el, tone) {
    if (!el) return;
    if (tone) el.setAttribute('data-tone', tone);
    else el.removeAttribute('data-tone');
  }

  function setText(sel, text) {
    var el = $(sel);
    if (el) el.textContent = text;
  }

  function setDisabled(sel, disabled) {
    var el = $(sel);
    if (el) el.disabled = !!disabled;
  }

  function setHidden(sel, hidden) {
    var el = $(sel);
    if (el) el.classList.toggle('hidden', !!hidden);
  }

  function phaseLabel(phase) {
    if (phase === 'hiding') return t('躲藏期');
    if (phase === 'hunt') return t('狩猎期');
    if (phase === 'punish') return t('惩罚环节');
    if (phase === 'gather') return t('集合');
    if (phase === 'ended') return t('已结束');
    return t('未开始');
  }

  function bearingDir(deg) {
    var d = ((Number(deg) % 360) + 360) % 360;
    var idx = Math.round(d / 45) % 8;
    var keys = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
    return t(keys[idx]);
  }

  function bearingLabel(deg) {
    if (deg == null || !Number.isFinite(Number(deg))) return '--';
    var d = ((Number(deg) % 360) + 360) % 360;
    return bearingDir(d) + ' ' + Math.round(d) + '°';
  }

  function gpsWhoLabel(who) {
    if (who === 'm') return t('M 定位');
    if (who === 's') return t('S 定位');
    return t('定位');
  }

  function offlineDeviceNames(s) {
    var devs = (s && s.devices) || {};
    var names = [];
    if (devs.toy && devs.toy.online === false) names.push(t('跳蛋'));
    if (devs.shock && devs.shock.online === false) names.push(t('电击设备'));
    if (devs.restraint && devs.restraint.online === false) names.push(t('自动锁'));
    return names;
  }

  function lockLabel(s) {
    if (!s) return '--';
    if (!s.useLock) return t('未用');
    if (s.lockWarning === 'unlock-unconfirmed') return t('开锁未确认');
    if (s.lockWarning === 'lock-unconfirmed') return t('上锁未确认');
    if (s.lockWarning === 'low-battery') return t('电量低未锁');
    if (s.lockWarning === 'battery-unknown') return t('电量未知未锁');
    if (s.lockWarning === 'manual-relock') return t('待重新上锁');
    return s.locked ? t('已锁') : t('已开');
  }

  function remainMs(snap, valueMs) {
    if (valueMs == null || !Number.isFinite(Number(valueMs))) return null;
    var elapsed = snapAt ? Math.max(0, Date.now() - snapAt) : 0;
    return Math.max(0, Number(valueMs) - elapsed);
  }

  function setConn(state) {
    var pill = $('#connPill');
    var el = $('#connText');
    if (!el) return;
    if (state === 'ok') {
      el.textContent = t('在线');
      setTone(pill, 'ok');
    } else if (state === 'lost') {
      el.textContent = t('离线');
      setTone(pill, 'danger');
    } else {
      el.textContent = t('等待');
      setTone(pill, 'warn');
    }
  }

  // ---- 头部与横幅 ----

  function renderHeader(s) {
    var badge = $('#roleBadge');
    if (badge) badge.textContent = role === 's' ? t('S 控制端') : (mode === 'host' ? t('M 执行端') : t('预览 · M'));
    setText('#phaseText', s ? phaseLabel(s.phase) : '--');
    var clock = '--:--';
    if (s) {
      if (s.paused) clock = fmtTime(remainMs(s, s.pauseRemainingMs));
      else if (s.phase === 'gather' && s.gather.remainingMs == null) clock = '∞';
      else clock = fmtTime(remainMs(s, s.phaseRemainingMs));
    }
    setText('#clockText', clock);
    setText('#lockText', s ? lockLabel(s) : '--');
    renderBanner(s);
  }

  function renderBanner(s) {
    var el = $('#banner');
    if (!el) return;
    if (!s) { el.classList.add('hidden'); return; }
    var text = '';
    var tone = '';
    if (s.paused) {
      text = t('M 暂停中') + ' · ' + fmtTime(remainMs(s, s.pauseRemainingMs));
      tone = 'danger';
    } else if (s.gpsStaleTimeout) {
      text = t('GPS 持续失效，本局结束（无胜负）');
      tone = 'danger';
    } else if (s.gpsStale) {
      var staleLeft = s.gpsStaleRemainingMs != null ? fmtTime(remainMs(s, s.gpsStaleRemainingMs)) : '--:--';
      text = t('GPS 失效，已停止震动与电击，{time} 后结束', { time: staleLeft });
      tone = 'danger';
    } else if (s.phase === 'hunt' && s.fence.outOfBounds) {
      text = t('M 已出界，位置已共享');
      tone = 'danger';
    } else if (s.lockWarning === 'low-battery') {
      text = t('自动锁电量低于 50%，未上锁');
      tone = '';
    } else if (s.anyDeviceOffline && !s.ended) {
      if (role === 's') {
        text = t('M 设备重连中…');
      } else {
        var offNames = offlineDeviceNames(s);
        text = offNames.length ? t('设备重连中…（{names}）', { names: offNames.join(' / ') }) : t('设备重连中…');
      }
      tone = '';
    } else if (s.phase === 'hiding') {
      text = t('躲藏期：M 出发，S 原地等待');
      tone = '';
    } else if (s.phase === 'punish') {
      text = t('S 抓到 M，惩罚环节');
      tone = '';
    } else if (s.phase === 'gather' && s.stopByM) {
      text = t('M 已停止本局，集合阶段');
      tone = 'ok';
    } else if (s.phase === 'gather') {
      text = t('本局结束，集合阶段');
      tone = 'ok';
    } else if (s.phase === 'ended') {
      var reason = s.winner === 's' ? t('S 胜') : (s.winner === 'm' ? t('M 胜') : t('已停止'));
      text = t('已结束') + ' · ' + reason;
      tone = '';
    }
    if (!text) { el.classList.add('hidden'); return; }
    el.textContent = text;
    el.className = 'banner' + (tone ? ' ' + tone : '');
  }

  // ---- S 视图 ----

  function setHero(labelSel, toneArg, subSel, extraSel, label, tone, sub, extra) {
    void toneArg;
    var el = $(labelSel);
    if (el) {
      el.textContent = label;
      if (tone) el.setAttribute('data-tone', tone); else el.removeAttribute('data-tone');
    }
    setText(subSel, sub || '');
    setText(extraSel, extra || '');
  }

  function pickRadarStepM(needM) {
    var steps = [10, 20, 25, 50, 100, 150, 200, 300, 500];
    var target = Math.max(30, Number(needM) || 0);
    for (var i = 0; i < steps.length; i += 1) {
      if (steps[i] * 3 >= target) return steps[i];
    }
    return Math.ceil(target / 300) * 100;
  }

  function setRadarScale(stepM) {
    var s = Math.max(10, Number(stepM) || 50);
    setText('#rScale1', s + 'm');
    setText('#rScale2', (s * 2) + 'm');
    setText('#rScale3', (s * 3) + 'm');
  }

  function fmtAgo(ms) {
    var sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (sec < 5) return t('刚刚');
    if (sec < 60) return t('{n} 秒前', { n: sec });
    var m = Math.floor(sec / 60);
    var rem = sec % 60;
    if (rem === 0) return t('{m} 分钟前', { m: m });
    return t('{m} 分 {s} 秒前', { m: m, s: rem });
  }

  function placeRadar(dotSel, errSel, groupSel, res, maxM) {
    var group = $(groupSel);
    if (!group) return;
    if (!res || res.distM == null || res.bearingDeg == null) {
      group.classList.add('hidden');
      return;
    }
    var acc = Math.max(0, Number(res.accuracyM) || 0);
    var dist = Math.max(0, Number(res.distM) || 0);
    var scale = Math.max(Number(maxM) || 150, 30);
    var r = clamp(102 * (dist / scale), 0, 102);
    var errR = clamp(102 * (acc / scale), 4, 84);
    var rad = ((Number(res.bearingDeg) || 0) * Math.PI) / 180;
    var x = 120 + r * Math.sin(rad);
    var y = 120 - r * Math.cos(rad);
    var dot = $(dotSel);
    var err = $(errSel);
    if (dot) { dot.setAttribute('cx', x.toFixed(1)); dot.setAttribute('cy', y.toFixed(1)); }
    if (err) { err.setAttribute('cx', x.toFixed(1)); err.setAttribute('cy', y.toFixed(1)); err.setAttribute('r', errR.toFixed(1)); }
    group.classList.remove('hidden');
  }

  function renderS(s) {
    var paused = !!s.paused;
    var hunting = s.phase === 'hunt' && !paused;
    var gather = s.phase === 'gather' && !paused;

    if (s.phase === 'ended' || (s.startedAtMs != null && cachedGameStartMs !== s.startedAtMs)) {
      cachedScan = null;
      cachedScanAt = 0;
      cachedGameStartMs = s.startedAtMs;
    }

    // 扫描与雷达
    var scan = s.scan || {};
    var cd = remainMs(s, scan.cooldownRemainingMs);
    var scanMeta = gather
      ? t('实时无冷却')
      : (scan.used + '/' + scan.maxCount + ' · ' + (cd > 0 ? t('冷却') + ' ' + fmtTime(cd) : t('可用')));
    setText('#sScanMeta', scanMeta);
    var scanSub = '';
    var scanDisabled = true;
    if (gather) { scanSub = t('实时位置'); scanDisabled = !(s.hasMPos != null ? s.hasMPos : !!s.mPos); }
    else if (hunting) {
      scanSub = t('延迟 {n} 秒', { n: scan.delaySec }) + (scan.lastFive ? ' · ' + t('冷却 {n} 秒', { n: scan.cooldownSec }) : '');
      scanDisabled = scan.used >= scan.maxCount || cd > 0;
    } else {
      scanSub = paused ? t('暂停中') : t('仅狩猎期可用');
      scanDisabled = true;
    }
    setText('#scanBtnSub', scanSub);
    setDisabled('#scanBtn', scanDisabled);

    var incoming = scan.last;
    if (!paused && incoming && incoming.distM != null) {
      cachedScan = incoming;
      cachedScanAt = snapAt || Date.now();
    }
    var shown = paused ? null : ((incoming && incoming.distM != null) ? incoming : cachedScan);
    var liveRes = (!paused && s.live && s.live.distM != null && (gather || s.fence.outOfBounds)) ? s.live : null;
    var needM = 150;
    if (shown && shown.distM != null) needM = Math.max(needM, Number(shown.distM) + (Number(shown.accuracyM) || 0));
    if (liveRes && liveRes.distM != null) needM = Math.max(needM, Number(liveRes.distM) + (Number(liveRes.accuracyM) || 0));
    if ((shown && !liveRes && Number(shown.distM) <= 75) || (liveRes && !shown && Number(liveRes.distM) <= 75)) {
      var ref = liveRes || shown;
      needM = Math.max(30, Number(ref.distM) + (Number(ref.accuracyM) || 0));
    }
    var stepM = pickRadarStepM(needM);
    var maxM = stepM * 3;
    setRadarScale(stepM);

    var infoEl = $('#scanInfo');
    if (shown && shown.distM != null) {
      var baseAgo = shown.scannedAgoMs != null ? Number(shown.scannedAgoMs) : 0;
      var deltaAgo = cachedScanAt ? Math.max(0, Date.now() - cachedScanAt) : 0;
      var agoText = fmtAgo(baseAgo + deltaAgo);
      var delayPart = shown.live ? t('实时位置') : t('当时 {n} 秒前位置', { n: Math.max(0, Math.round((shown.delaySec != null ? shown.delaySec : (shown.ageMs || 0) / 1000))) });
      var info = '<b>' + Math.round(shown.distM) + ' ' + t('米') + ' · ' + bearingLabel(shown.bearingDeg) + '</b>'
        + '<span class="dim">' + t('上次扫描：{ago}', { ago: agoText }) + ' · ' + delayPart
        + ' · ' + t('误差') + ' ±' + (shown.accuracyM == null ? '--' : Math.round(shown.accuracyM)) + ' ' + t('米') + '</span>';
      if (infoEl) { infoEl.innerHTML = info; infoEl.classList.remove('hidden'); }
      placeRadar('#radarDot', '#radarErr', '#radarScan', shown, maxM);
    } else if (liveRes) {
      var lInfo = '<b>' + Math.round(liveRes.distM) + ' ' + t('米') + ' · ' + bearingLabel(liveRes.bearingDeg) + '</b>'
        + '<span class="dim">' + t('实时位置') + ' · ' + t('误差') + ' ±' + (liveRes.accuracyM == null ? '--' : Math.round(liveRes.accuracyM)) + ' ' + t('米') + '</span>';
      if (infoEl) { infoEl.innerHTML = lInfo; infoEl.classList.remove('hidden'); }
      placeRadar('#radarDot', '#radarErr', '#radarScan', null, maxM);
    } else if (incoming && incoming.live) {
      if (infoEl) { infoEl.textContent = t('位置共享中，等待 S 定位'); infoEl.classList.remove('hidden'); }
      placeRadar('#radarDot', '#radarErr', '#radarScan', null, maxM);
    } else {
      if (infoEl) { infoEl.textContent = ''; infoEl.classList.add('hidden'); }
      placeRadar('#radarDot', '#radarErr', '#radarScan', null, maxM);
    }
    placeRadar('#radarLiveDot', '#radarLiveErr', '#radarLive', liveRes, maxM);

    // 干扰
    var jv = s.jamVibe;
    var js = s.jamShock;
    var jamBusy = jv.active || js.active;
    var jvCd = remainMs(s, jv.cooldownRemainingMs);
    var jsCd = remainMs(s, js.cooldownRemainingMs);
    setDisabled('#jamVibeBtn', !hunting || jamBusy || jvCd > 0);
    setText('#jamVibeSub', jv.active ? t('生效 {n} 秒', { n: fmtSec(remainMs(s, jv.remainingMs)) })
      : (js.active ? t('另一干扰生效中') : (jvCd > 0 ? t('冷却 {n} 秒', { n: fmtSec(jvCd) }) : t('可用'))));
    setDisabled('#jamShockBtn', !hunting || jamBusy || jsCd > 0 || !s.shockEnabled);
    setText('#jamShockSub', !s.shockEnabled ? t('M 未开电击')
      : (js.active ? t('生效 {n} 秒', { n: fmtSec(remainMs(s, js.remainingMs)) })
        : (jv.active ? t('另一干扰生效中') : (jsCd > 0 ? t('冷却 {n} 秒', { n: fmtSec(jsCd) }) : t('可用')))));
    var jamHint = '';
    if (jv.active) jamHint = t('震动干扰生效中');
    else if (js.active) jamHint = t('电击干扰生效中，剩余 {n} 次', { n: js.remainingShocks });
    else jamHint = t('两种干扰冷却独立，同一时间只能生效一种');
    setText('#jamHint', jamHint);

    // 抓到
    var caught = s.caught || {};
    var cCd = remainMs(s, caught.cooldownRemainingMs);
    var cPending = !!caught.pendingConfirm;
    var cBluetooth = !!caught.bluetooth;
    setDisabled('#caughtBtn', !hunting || caught.armed || cPending || cCd > 0);
    var caughtSub = '';
    if (caught.armed) caughtSub = t('判定中…');
    else if (cPending) caughtSub = t('等待 M 确认');
    else if (cCd > 0) caughtSub = t('冷却 {n} 秒', { n: fmtSec(cCd) });
    else if (cBluetooth) caughtSub = caught.near ? t('接近中，点按判定') : t('需 2 米内');
    else caughtSub = t('点按后等 M 确认');
    setText('#caughtBtnSub', caughtSub);
    var caughtHint = '';
    if (caught.armed) caughtHint = t('保持接近 3 秒即抓到');
    else if (cPending) caughtHint = t('等待 M 确认 · 剩余 {n} 秒，超时自动取消', { n: Math.max(0, Math.ceil((Number(caught.pendingRemainingMs) || 0) / 1000)) });
    else if (cBluetooth) caughtHint = t('点按后两部手机需持续 3 秒在 2 米内');
    else caughtHint = t('点按后由 M 手机确认（距离超过 30 米会自动拒绝）');
    setText('#caughtHint', caughtHint);

    // 惩罚
    var showPunish = s.phase === 'punish';
    setHidden('#sPunishPanel', !showPunish);
    if (showPunish) {
      var pCd = remainMs(s, s.punish.cooldownRemainingMs);
      setText('#punishMeta', t('剩余 {time} · {count}/{max}', {
        time: fmtTime(remainMs(s, s.punish.remainingMs)),
        count: s.punish.count,
        max: s.punish.maxShocks,
      }));
      setDisabled('#punishShockBtn', !s.shockEnabled || s.punish.count >= s.punish.maxShocks || pCd > 0 || s.shockActive);
      setText('#punishShockSub', !s.shockEnabled ? t('M 未开电击')
        : (s.punish.count >= s.punish.maxShocks ? t('次数已用完')
          : (pCd > 0 ? t('间隔冷却 {n} 秒', { n: fmtSec(pCd) }) : t('每次 1 秒'))));
      setText('#punishHint', t('惩罚环节可手动电击：每次 1 秒，间隔至少 3 秒'));
    }

    // 集合
    var showGather = s.phase === 'gather';
    setHidden('#sGatherPanel', !showGather);
    if (showGather) {
      var gInfo = '';
      if (paused) gInfo = t('M 暂停中');
      else {
        var distText = s.distM != null ? (Math.round(s.distM) + ' ' + t('米')) : '--';
        var remText = s.gather.remainingMs == null ? t('不限时') : fmtTime(remainMs(s, s.gather.remainingMs));
        gInfo = '<div>' + t('距离') + ' <b>' + distText + '</b></div><div>' + t('剩余') + ' ' + remText + '</div><div class="dim">' + t('扫描实时可用，无冷却无延迟') + '</div>';
      }
      var gEl = $('#sGatherInfo');
      if (gEl) gEl.innerHTML = gInfo;
    }
  }

  // ---- M 视图 ----

  function renderM(s) {
    var paused = !!s.paused;
    var hunting = s.phase === 'hunt' && !paused;
    var zone = s.zone;
    var label = '--';
    var tone = 'dim';
    var sub = '';
    if (paused) {
      label = t('已暂停'); tone = 'warn'; sub = t('恢复后继续计时');
    } else if (s.phase === 'hiding') {
      label = t('躲藏中'); tone = 'dim'; sub = t('躲藏期 · S 原地等待');
    } else if (s.phase === 'hunt') {
      if (s.gpsStale) { label = t('GPS 失效'); tone = 'danger'; sub = t('已停止震动与电击'); }
      else if (s.fence.outOfBounds) { label = t('出界'); tone = 'danger'; sub = t('100% 震动 + 电击，尽快回到围栏内'); }
      else if (zone === 'silent') { label = t('安全'); tone = 'dim'; sub = t('200 米外，不震'); }
      else if (zone === 'far') { label = t('远处'); tone = 'warn'; sub = t('间隔震动'); }
      else if (zone === 'mid') { label = t('中距'); tone = 'warn'; sub = t('持续震动'); }
      else if (zone === 'near') { label = t('近'); tone = 'danger'; sub = t('持续震动增强'); }
      else if (zone === 'veryNear') { label = t('很近'); tone = 'danger'; sub = t('最强震动'); }
      else if (zone === 'stale') { label = t('GPS 失效'); tone = 'danger'; sub = t('已停止震动与电击'); }
    } else if (s.phase === 'punish') {
      label = t('惩罚中'); tone = 'danger'; sub = t('S 可手动电击');
    } else if (s.phase === 'gather') {
      label = t('集合'); tone = 'ok'; sub = t('位置共享中');
    } else if (s.phase === 'ended') {
      var win = s.gpsStaleTimeout ? t('GPS 持续失效 · 无胜负')
        : (s.winner === 's' ? t('S 胜') : (s.winner === 'm' ? t('M 胜') : t('已停止')));
      label = t('已结束'); tone = 'dim'; sub = win;
    }
    setHero('#mStateLabel', tone, '#mStateSub', '', label, tone, sub, '');

    var mCaught = s.caught || {};
    var mPending = !!mCaught.pendingConfirm;
    setHidden('#mConfirmCard', !mPending);
    if (mPending) {
      var confirmSec = Math.max(0, Math.ceil((Number(mCaught.pendingRemainingMs) || 0) / 1000));
      setText('#mConfirmSub', t('剩余 {n} 秒确认，超时自动取消', { n: confirmSec }));
    }

    var pct = clamp(Number(s.vibPct) || 0, 0, 100);
    var bar = $('#mVibeBar');
    if (bar) bar.style.width = pct + '%';
    setText('#mVibeText', pct + '%');
    setText('#mShockText', !s.shockEnabled ? t('关') : (s.shockActive ? t('电击中') + ' ' + s.shockVoltage + 'V' : s.shockVoltage + 'V ' + t('待命')));

    var toggle = $('#shockEnabledToggle');
    if (toggle && toggle.checked !== !!s.shockEnabled) toggle.checked = !!s.shockEnabled;
    var level = $('#shockLevelSlider');
    if (level && dragging !== 'shockLevel' && Number(level.value) !== Number(s.shockVoltage)) level.value = String(s.shockVoltage);
    setText('#shockLevelText', s.shockVoltage + ' V');
    var vmax = $('#vibeMaxSlider');
    if (vmax && dragging !== 'vibeMax' && Number(vmax.value) !== Number(s.vibeMaxPct)) vmax.value = String(s.vibeMaxPct);
    setText('#vibeMaxText', Math.round(s.vibeMaxPct) + '%');
    var rg = $('#runGuardToggle');
    if (rg && rg.checked !== !!s.runGuard) rg.checked = !!s.runGuard;

    var canPausePhase = s.phase === 'hiding' || s.phase === 'hunt';
    var pauseDisabled = !s.running || s.ended || (!s.paused && (!canPausePhase || s.pauseCount >= s.pauseMaxCount));
    setDisabled('#pauseBtn', pauseDisabled);
    setText('#pauseBtn', s.paused ? t('继续') : t('暂停'));
    setDisabled('#stopBtn', !s.running || s.ended);
    var pauseHint = s.paused
      ? t('暂停中 · 最长剩余 {time}', { time: fmtTime(remainMs(s, s.pauseRemainingMs)) })
      : t('本局剩余 {n} 次暂停', { n: Math.max(0, s.pauseMaxCount - s.pauseCount) });
    setText('#mPauseHint', pauseHint);

    var gpsText = s.gpsStale
      ? (gpsWhoLabel(s.gpsStaleWho) + t('失效') + (s.gpsStaleRemainingMs ? ' · ' + fmtTime(remainMs(s, s.gpsStaleRemainingMs)) : ''))
      : t('正常');
    setText('#mGpsText', gpsText);
    var fenceText = '--';
    if (s.fence.status === 'inside') fenceText = t('界内');
    else if (s.fence.status === 'pending') fenceText = t('界外确认中');
    else if (s.fence.status === 'out') fenceText = t('已出界');
    else if (s.fence.status === 'lowAccuracy') fenceText = t('定位误差大，不判');
    else if (s.fence.status === 'hidden') fenceText = '--';
    if (s.fence.warn) fenceText += ' · ' + t('接近边界');
    if (s.fence.outOfBounds && s.fence.loseRemainingMs != null) fenceText += ' · ' + fmtTime(remainMs(s, s.fence.loseRemainingMs));
    setText('#mFenceText', fenceText);
    var lockText = s.useLock ? lockLabel(s) : t('未使用');
    if (s.lockBattery != null) lockText += ' · ' + Math.round(s.lockBattery) + '%';
    setText('#mLockText', lockText);
    var devNames = offlineDeviceNames(s);
    var devText = devNames.length
      ? t('重连中：{names}', { names: devNames.join(' / ') })
      : (s.anyDeviceOffline ? t('设备重连中…') : t('全部在线'));
    if (devNames.length && s.deviceReconnectHint) devText += ' · ' + t('已断开较久，请检查蓝牙');
    setText('#mDevicesText', devText);
    var showLockBtn = !!s.useLock && !s.locked && !s.ended && s.phase !== 'gather';
    setHidden('#lockBtn', !showLockBtn);
    setDisabled('#lockBtn', paused || s.lockWarning === 'low-battery');
    var lockHint = '';
    if (s.lockNeedsRelock) lockHint = t('暂停超时恢复：自动锁保持打开，请点【上锁】重新上锁');
    else if (s.lockWarning === 'unlock-unconfirmed') lockHint = t('开锁指令未确认，正在重试');
    else if (s.lockWarning === 'battery-unknown') lockHint = t('电量未知，暂不上锁');
    setText('#mLockHint', lockHint);
    setText('#mPauseCount', s.pauseCount + ' / ' + s.pauseMaxCount);

    var showGather = s.phase === 'gather' && !s.ended;
    setHidden('#mGatherWrap', !showGather);
    if (showGather) {
      var distText = s.distM != null ? (Math.round(s.distM) + ' ' + t('米')) : '--';
      var html = '<div>' + t('距离') + ' <b>' + distText + '</b></div>';
      if (s.mPos) html += '<div>' + t('M') + ': ' + fmtCoord(s.mPos.lat) + ', ' + fmtCoord(s.mPos.lon) + '</div>';
      if (s.sPos) html += '<div>' + t('S') + ': ' + fmtCoord(s.sPos.lat) + ', ' + fmtCoord(s.sPos.lon) + '</div>';
      html += '<div class="dim">' + t('点下方按钮结束位置共享') + '</div>';
      var gEl = $('#mGatherInfo');
      if (gEl) gEl.innerHTML = html;
    }
  }

  function renderAll(s) {
    renderHeader(s);
    if (!s) {
      if (role === 's') {
        setRadarScale(50);
        var infoEl = $('#scanInfo');
        if (infoEl) { infoEl.textContent = ''; infoEl.classList.add('hidden'); }
      }
      return;
    }
    if (role === 's') renderS(s);
    else renderM(s);
    var errEl = $('#lastErrorText');
    if (errEl) errEl.textContent = s.lastError ? (t('最近拒绝') + '：' + s.lastError.message) : '';
    setText('#modeText', mode ? String(mode).toUpperCase() : 'PREVIEW');
  }

  function vibrate(pattern) {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(pattern);
    } catch (_) {}
  }

  function checkPings(s, first) {
    if (role !== 'm') return;
    var sp = s.scanPing;
    var fp = s.fencePing;
    if (first) {
      lastScanPingSeq = sp ? Number(sp.seq) || 0 : 0;
      lastFencePingSeq = fp ? Number(fp.seq) || 0 : 0;
      return;
    }
    if (sp && Number(sp.seq) > lastScanPingSeq) {
      lastScanPingSeq = Number(sp.seq);
      showToast(t('被扫描提示：长-短-长'));
      vibrate([300, 120, 300]);
    }
    if (fp && Number(fp.seq) > lastFencePingSeq) {
      lastFencePingSeq = Number(fp.seq);
      if (fp.kind === 'out') {
        showToast(t('已出界！'));
        vibrate([500, 150, 500, 150, 500]);
      } else {
        showToast(t('接近围栏边界'));
        vibrate([200, 100, 200]);
      }
    }
  }

  function checkError(s, first) {
    if (!s.lastError) return;
    var seq = Number(s.lastError.seq) || 0;
    if (first) { lastErrorSeq = seq; return; }
    if (seq > lastErrorSeq) {
      lastErrorSeq = seq;
      showToast(t('操作被拒绝') + '：' + s.lastError.message);
    }
  }

  function onSnapshot(status, snapshot) {
    if (status && status.authorized === false) authorized = false;
    if (!snapshot) {
      lastSnapshot = null;
      setConn('lost');
      renderAll(null);
      return;
    }
    var first = !lastSnapshot;
    setConn('ok');
    snapAt = Date.now();
    lastSnapshot = snapshot;
    if (snapshot && snapshot.scan && snapshot.scan.last && snapshot.scan.last.distM != null && !snapshot.paused) {
      cachedScan = snapshot.scan.last;
      cachedScanAt = snapAt;
    }
    checkError(snapshot, first);
    checkPings(snapshot, first);
    renderAll(snapshot);
  }

  function renderNoSnapshot() {
    setConn('lost');
    renderAll(null);
    if (role !== 's') {
      setHero('#mStateLabel', 'dim', '#mStateSub', '', '--', 'dim', t('等待宿主连接'), '');
    }
  }

  // ---- 交互绑定 ----

  function bind(id, evt, fn) {
    var el = $(id);
    if (el) el.addEventListener(evt, fn);
  }

  function bindSlider(id, action, key) {
    var el = $(id);
    if (!el) return;
    var start = function () { dragging = key; };
    var end = function () { dragging = ''; };
    el.addEventListener('pointerdown', start);
    el.addEventListener('touchstart', start);
    el.addEventListener('pointerup', end);
    el.addEventListener('touchend', end);
    el.addEventListener('blur', end);
    el.addEventListener('input', function () {
      var value = Number(el.value);
      if (!Number.isFinite(value)) return;
      var payload = {};
      payload[key] = value;
      send(action, payload);
    });
  }

  function bindControls() {
    bind('#scanBtn', 'click', function () { requestCompassOnGesture(); send('scan', {}); });
    bind('#radar', 'click', requestCompassOnGesture);
    bind('#jamVibeBtn', 'click', function () { send('jam-vibe', {}); });
    bind('#jamShockBtn', 'click', function () { send('jam-shock', {}); });
    bind('#caughtBtn', 'click', function () { send('caught', {}); });
    bind('#confirmCaughtBtn', 'click', function () { send('confirm-caught', { accept: true }); });
    bind('#denyCaughtBtn', 'click', function () { send('confirm-caught', { accept: false }); });
    bind('#punishShockBtn', 'click', function () { send('punish-shock', {}); });
    bind('#sGatheredBtn', 'click', function () { send('gathered', {}); });
    bind('#mGatheredBtn', 'click', function () { send('gathered', {}); });
    bind('#pauseBtn', 'click', function () {
      var paused = !!(lastSnapshot && lastSnapshot.paused);
      send(paused ? 'request-resume' : 'request-pause', {});
    });
    bind('#stopBtn', 'click', function () { send('stop', {}); });
    bind('#lockBtn', 'click', function () { send('lock', {}); });
    bind('#shockEnabledToggle', 'change', function () {
      var el = $('#shockEnabledToggle');
      send('set-shock-enabled', { enabled: !!(el && el.checked) });
    });
    bind('#runGuardToggle', 'change', function () {
      var el = $('#runGuardToggle');
      send('set-run-guard', { enabled: !!(el && el.checked) });
    });
    bindSlider('#shockLevelSlider', 'set-shock-level', 'value');
    bindSlider('#vibeMaxSlider', 'set-vibe-max', 'value');
  }

  function tick() {
    if (lastSnapshot) renderAll(lastSnapshot);
  }

  function boot() {
    var viewS = $('#viewS');
    var viewM = $('#viewM');
    if (viewS) viewS.classList.toggle('hidden', role !== 's');
    if (viewM) viewM.classList.toggle('hidden', role !== 'm');
    if (typeof GameI18n !== 'undefined' && GameI18n.apply) GameI18n.apply();
    bindControls();
    if (role === 's') {
      var DOE = typeof window !== 'undefined' ? window.DeviceOrientationEvent : null;
      if (!DOE || typeof DOE.requestPermission !== 'function') startCompass();
      renderHeading();
    }
    setConn(bridge ? 'wait' : 'lost');
    setInterval(tick, 250);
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
