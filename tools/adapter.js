// Keep the mobile dispatch ABI and the desktop CommonJS ABI in one file.
function mobileAdapter(ctorName) {
  let core = null;
  let started = false;
  function randomFor(seed) {
    let state = (Number(seed) >>> 0) || 0x6d2b79f5;
    return function () {
      state = (state + 0x6d2b79f5) | 0;
      let value = Math.imul(state ^ (state >>> 15), 1 | state);
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
  }
  globalThis.GameCore = {
    create(input) {
      core = new compiledCore[ctorName]({ params: input.params || {}, random: randomFor(input.randomSeed) });
      started = false;
    },
    dispatch(input) {
      if (!core) throw new Error('GameCore 未创建');
      const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
      const effects = [], logs = [];
      let result;
      function collect(next) {
        if (next.ok === false) throw Object.assign(new Error(next.message), { code: next.code });
        result = next;
        effects.push(...next.effects); logs.push(...next.logs);
      }
      if (!started) { collect(core.start(nowMs)); started = true; }
      else result = core.result ? core.result(nowMs) : core._ok(nowMs);
      for (const event of input.events || []) {
        if (event.type === 'tick') collect(core.step({ nowMs, events: [] }));
        else if (event.type === 'sensor') collect(core.step({ nowMs, events: [event] }));
        else if (event.type === 'pause') collect(core.pause(nowMs));
        else if (event.type === 'resume') collect(core.resume(nowMs));
        else if (event.type === 'stop') collect(core.stop(nowMs, event.reason || 'stop'));
        else if (event.type === 'params') collect(core.setParams(event.params || {}));
        else if (event.type === 'action' && event.action) collect(core.action(event.action, event.payload || {}, nowMs));
        else collect(core.step({ nowMs, events: [event] }));
      }
      return { ...result, effects, logs };
    },
    exportCheckpoint() {
      if (!core) throw new Error('GameCore 未创建');
      return { snapshot: core.snapshot(), params: { ...core.cfg } };
    },
    dispose() { core = null; started = false; },
  };
}
