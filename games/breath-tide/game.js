(() => {
  const $ = id => document.getElementById(id);
  if (typeof GameI18n.register === 'function') {
    GameI18n.register({ en: {
      '等待信号': 'Waiting',
      '静默': 'Quiet',
      '呼吸中': 'Breathing',
      '第 {round} 轮': 'Round {round}',
      '按总时长循环': 'Cycles until total time',
      '接下来可停顿 {pause} 秒': 'Next: optional {pause}-second pause',
      '自然呼吸 {breath} 秒 · 停顿 {pause} 秒 · 总时长 {total} 秒': '{breath}s breathing · {pause}s pause · {total}s total',
    } });
  }
  const t = (zh, vars) => GameI18n.t(zh, vars);
  GameI18n.apply();
  const timingFrom = params => {
    const p = params || {};
    return { breathSeconds: p.breathSeconds ?? 12, pauseSeconds: p.pauseSeconds ?? 2, totalSeconds: p.totalSeconds ?? 60 };
  };
  let game = new TideSession(timingFrom(typeof DeviceAPI !== 'undefined' ? DeviceAPI.params : null));
  const titles = {
    free: t('自然呼吸', 'Breathe normally'), hold: t('轻轻停顿', 'Brief pause'),
    recover: t('检测到呼吸', 'Breath detected'), rest: t('恢复自然呼吸', 'Breathe normally'),
    lost: t('信号中断，练习已结束', 'Signal lost · session ended'),
    shock_lost: t('电刺激设备中断，练习已结束', 'Shock device lost · session ended'),
    stopped: t('练习已停止', 'Session stopped'), done: t('练习结束', 'Session complete')
  };
  const breathLabels = {
    waiting: t('等待信号', 'Waiting'),
    quiet: t('静默', 'Quiet'),
    breathing: t('呼吸中', 'Breathing'),
  };
  // 兼容新老固件：0 为静默，1 和 2 均视为呼吸中，不再区分呼气/吸气
  const breathKeyOf = (fresh, state) => {
    if (!fresh) return 'waiting';
    if (state === 0 || state === '0') return 'quiet';
    if (state === 1 || state === 2 || state === '1' || state === '2') return 'breathing';
    return 'waiting';
  };
  function renderSignal(fresh, state) {
    const key = breathKeyOf(fresh, state);
    document.body.dataset.breath = key;
    const el = $('signal');
    if (!el) return;
    el.dataset ||= {};
    el.dataset.state = key;
    el.textContent = 'HX01 · ' + breathLabels[key];
  }
  const details = {
    hold: t('不必勉强，随时可以呼吸', 'Breathe whenever you need to'),
    recover: t('本轮停顿已结束，恢复自然呼吸', 'Pause ended. Breathe normally.'),
    rest: t('放松，保持舒适', 'Relax and stay comfortable')
  };
  const seconds = value => Math.max(1, Math.round(Number(value) || 0));
  const roundText = round => round ? t('第 {round} 轮', { round }) : t('按总时长循环');
  const freeDetail = pause => t('接下来可停顿 {pause} 秒', { pause });
  const timingSummary = (breath, pause, total) => t('自然呼吸 {breath} 秒 · 停顿 {pause} 秒 · 总时长 {total} 秒', { breath, pause, total });
  let audio;
  function unlock() {
    if (!$('sound').checked) return;
    try {
      audio ??= new AudioContext();
      audio.resume().catch(() => { $('sound').checked = false; });
    } catch { $('sound').checked = false; }
  }
  function chime() {
    if (!$('sound').checked || audio?.state !== 'running') return;
    const tone = audio.createOscillator(), gain = audio.createGain();
    const now = audio.currentTime;
    tone.frequency.value = 523;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(0.06, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.38);
    tone.connect(gain).connect(audio.destination);
    tone.start(now);
    tone.stop(now + 0.4);
  }
  $('sound').onchange = unlock;
  const hostBridge = (typeof window !== 'undefined' && window.GameRuntimeBridge
    && ['host', 'remote'].includes(window.GameRuntimeBridge.mode)) ? window.GameRuntimeBridge : null;

  if (hostBridge) {
    let lastCues = 0, hadSnapshot = false, shockWasMapped = false, sessionEnded = false;
    const send = (name, payload) => {
      try { hostBridge.sendAction(name, payload || {}).catch(() => {}); } catch (_) {}
    };
    const shockMapped = status => {
      if (status && status.deviceMap) shockWasMapped = Array.isArray(status.deviceMap.shock) && status.deviceMap.shock.length > 0;
      return shockWasMapped;
    };
    function renderHost(status, snapshot) {
      sessionEnded = Boolean(snapshot?.ended || (status && status.active === false && status.ended === true));
      if (!snapshot) {
        document.body.dataset.shocking = 'false';
        renderSignal(false, null);
        $('phase').textContent = t('连接中断，正在重连…', 'Connection lost. Reconnecting…');
        $('start').disabled = true;
        $('skip').hidden = true;
        $('stop').hidden = true;
        return;
      }
      const snap = snapshot, running = !!snap.running, phase = snap.phase || 'idle';
      const mapped = shockMapped(status);
      const enabled = snap.params?.shockEnabled === true;
      const outputActive = !!snap.isShocking && mapped && enabled;
      document.body.dataset.phase = phase;
      document.body.dataset.shocking = outputActive ? 'true' : 'false';
      renderSignal(snap.fresh, snap.state);
      $('round').textContent = roundText(snap.round);
      const phaseLeft = running ? Math.max(0, Number(snap.remainingMs) || 0) : 0;
      const totalLeft = running && Number.isFinite(Number(snap.totalRemainingMs))
        ? Math.max(0, Number(snap.totalRemainingMs)) : Infinity;
      const left = Math.min(phaseLeft, totalLeft);
      $('clock').textContent = running ? String(Math.ceil(left / 1000)) : '≈';
      const level = running && snap.durationMs ? Math.max(0, Math.min(100, phaseLeft / snap.durationMs * 100)) : 45;
      $('clock').style.setProperty('--level', `${level}%`);
      const title = titles[phase] || (snap.ready ? t('准备就绪', 'Ready') : t('保持自然呼吸', 'Breathe normally'));
      if ($('phase').textContent !== title) $('phase').textContent = title;
      const params = snap.params || {};
      const pauseSec = seconds(params.pauseSeconds ?? 2);
      const breathSec = seconds(params.breathSeconds ?? 12);
      const totalSec = seconds(params.totalSeconds ?? 60);
      let detail = phase === 'free' ? freeDetail(pauseSec) : details[phase];
      if (snap.skipped && running) detail = t('本轮将跳过停顿', 'Pause will be skipped');
      else if (!detail) {
        if (!snap.hasSignal) detail = t('请连接一台 HX01', 'Connect one HX01');
        else if (snap.round) detail = `${t('本次提醒', 'Cues')}: ${snap.cues} · ${t('保持自然呼吸', 'Breathe normally')}`;
        else detail = timingSummary(breathSec, pauseSec, totalSec);
      }
      if (outputActive) detail = `${t('微电流提醒中', 'Microcurrent reminder active')} · ${snap.lastShockVoltage}V / ${snap.lastShockDurationMs}ms`;
      $('detail').textContent = detail;
      $('start').hidden = running || !!snap.ended;
      $('start').disabled = !snap.ready || running || !!snap.ended;
      $('skip').hidden = !!snap.skipped || !['hold', 'free'].includes(phase) || !running;
      $('stop').hidden = !running;
      const statusEl = $('shock-status');
      if (statusEl) {
        statusEl.dataset ||= {};
        if (outputActive) { statusEl.dataset.state = 'active'; statusEl.textContent = t('微电流提醒中', 'Microcurrent reminder active'); }
        else if (mapped && enabled && snap.shockLimitReached) { statusEl.dataset.state = 'off'; statusEl.textContent = t('本局微电流提醒已达上限 · 仅声画', 'Shock reminder limit reached · sound & visual'); }
        else if (mapped && enabled) { statusEl.dataset.state = 'ready'; statusEl.textContent = t('电刺激提醒已就绪', 'Shock reminder ready'); }
        else if (mapped) { statusEl.dataset.state = 'off'; statusEl.textContent = t('电刺激提醒未启用 · 仅声画', 'Shock reminder off · sound & visual'); }
        else { statusEl.dataset.state = 'off'; statusEl.textContent = t('未映射电刺激设备 · 仅声画', 'No shock device · sound & visual'); }
      }
      if (hadSnapshot && Number(snap.cues) > lastCues && snap.cues > 0) chime();
      lastCues = Number(snap.cues) || 0;
      hadSnapshot = true;
    }
    $('start').onclick = () => { unlock(); send('start', {}); };
    $('skip').onclick = () => send('skip', {});
    $('stop').onclick = () => send('stop', { reason: 'user_stop' });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && !sessionEnded) send('stop', { reason: 'hidden' });
    });
    window.addEventListener('pagehide', () => {
      if (!sessionEnded) send('stop', { reason: 'pagehide' });
    });
    hostBridge.onSnapshot(renderHost);
    hostBridge.start();
    return;
  }

  // 页面自驱动回退：没有后台托管看门狗时只保留声画提醒，不直接下发电刺激。
  let sensor, timer;
  function render() {
    const now = performance.now();
    game.tick(now);
    const { phase, running, round, cues } = game;
    const fresh = now - game.last < 1500;
    const ready = game.ready(now);
    document.body.dataset.phase = phase;
    document.body.dataset.shocking = 'false';
    renderSignal(fresh, game.state);
    $('round').textContent = roundText(round);
    const phaseLeft = running ? Math.max(0, game.until - now) : 0;
    const totalLeft = running ? Math.max(0, game.startedAt + game.totalMs - now) : 0;
    const left = Math.min(phaseLeft, totalLeft);
    $('clock').textContent = running ? String(Math.ceil(left / 1000)) : '≈';
    $('clock').style.setProperty('--level', running ? `${phaseLeft / game.duration * 100}%` : '45%');
    const title = titles[phase] || (ready ? t('准备就绪', 'Ready') : t('保持自然呼吸', 'Breathe normally'));
    if ($('phase').textContent !== title) $('phase').textContent = title;
    const pauseSec = seconds(game.holdMs / 1000);
    const breathSec = seconds(game.freeMs / 1000);
    const totalSec = seconds(game.totalMs / 1000);
    $('detail').textContent = game.skipped && running ? t('本轮将跳过停顿', 'Pause will be skipped')
      : (phase === 'free' ? freeDetail(pauseSec) : details[phase]) || (!sensor ? t('请连接一台 HX01', 'Connect one HX01')
      : round ? `${t('本次提醒', 'Cues')}: ${cues} · ${t('保持自然呼吸', 'Breathe normally')}`
        : timingSummary(breathSec, pauseSec, totalSec));
    $('start').hidden = !sensor || running;
    $('start').disabled = !ready;
    $('skip').hidden = game.skipped || !['hold', 'free'].includes(phase);
    $('stop').hidden = !running;
    const statusEl = $('shock-status');
    if (statusEl) { statusEl.dataset ||= {}; statusEl.dataset.state = 'off'; statusEl.textContent = t('托管未连接 · 仅声画', 'Host offline · sound & visual only'); }
  }
  function sample(value) {
    if (!document.hidden && game.sample(value, performance.now())) chime();
  }
  function message(data) {
    if (data?.method === 'update') sample(data.key === 'breath_state' ? data.value : data.breath_state);
  }
  $('start').onclick = () => { unlock(); game.start(performance.now()); render(); };
  $('skip').onclick = () => { game.skip(performance.now()); render(); };
  $('stop').onclick = () => { game.stop(); render(); };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) game.stop();
    render();
  });
  let closed = false;
  window.addEventListener('pagehide', () => {
    closed = true;
    game.stop();
    clearInterval(timer);
    sensor?.offMessage(message);
    sensor?.offValue('breath', sample);
    audio?.close();
  });
  render();
  DeviceAPI.ready.then(() => {
    if (closed) return;
    game = new TideSession(timingFrom(DeviceAPI.params));
    const ids = DeviceAPI.deviceMap.sensor;
    const device = DeviceAPI.device('sensor');
    if (!device.isMapped() || (Array.isArray(ids) && ids.length !== 1)) return;
    sensor = device;
    // The semantic bridge suppresses repeated values. Raw updates prove freshness.
    sensor.onMessage(message);
    sensor.onValue('breath', sample);
    timer = setInterval(render, 100);
    render();
  });
})();
