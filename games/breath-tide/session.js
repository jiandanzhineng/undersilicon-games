'use strict';

// 页面自驱动回退用的轻量会话：与托管核心使用相同的可调时长语义，但不发设备输出。
class TideSession {
  constructor(options = {}) {
    this.freeMs = Math.round((options.breathSeconds ?? 12) * 1000);
    this.holdMs = Math.round((options.pauseSeconds ?? 2) * 1000);
    this.totalMs = Math.round((options.totalSeconds ?? 60) * 1000);
    this.phase = 'idle';
    this.round = this.cues = 0;
    this.last = this.active = -Infinity;
    this.startedAt = 0;
  }

  get running() { return ['free', 'hold', 'recover', 'rest'].includes(this.phase); }
  ready(now) { return now - this.last < 1500 && now - this.active < 5000; }

  start(now) {
    if (this.running || !this.ready(now)) return;
    this.round = 1;
    this.cues = 0;
    this.startedAt = now;
    this.enter('free', now, this.freeMs);
  }

  enter(phase, now, duration) {
    this.phase = phase;
    this.skipped = false;
    this.duration = duration;
    this.until = now + duration;
  }

  stop(reason = 'stopped') {
    if (this.running) this.phase = reason;
    this.last = this.active = -Infinity;
  }

  sample(value, now) {
    if (![0, 1, 2, '0', '1', '2'].includes(value)) return;
    if (this.running && now >= this.startedAt + this.totalMs) {
      this.stop('done');
      return false;
    }
    if (this.running && now - this.last >= 1500) this.stop('lost');
    this.last = now;
    this.state = Number(value);
    if (this.state) this.active = now;
    this.tick(now);
    if (this.state && this.phase === 'hold') {
      this.cues++;
      this.enter('recover', now, 3000);
      return true;
    }
  }

  skip(now) {
    this.tick(now);
    if (this.phase === 'free') this.skipped = true;
    if (this.phase === 'hold') this.enter('rest', now, 3000);
  }

  tick(now) {
    if (!this.running) return;
    if (now >= this.startedAt + this.totalMs) return this.stop('done');
    if (now - this.last >= 1500) return this.stop('lost');
    if (now < this.until) return;
    if (this.phase === 'free') {
      if (this.skipped || !this.ready(now)) return this.enter('rest', now, 3000);
      this.enter('hold', now, this.holdMs);
    } else if (this.phase === 'hold') {
      this.enter('rest', now, 3000);
    } else {
      this.round++;
      this.enter('free', now, this.freeMs);
    }
  }
}

if (typeof module !== 'undefined') module.exports = TideSession;
