const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const [dir, version] = process.argv.slice(2);
const id = path.basename(dir);
const read = name => fs.readFileSync(path.join(dir, name), 'utf8');
const dependency = `./${id}-manifest`;
const source = read('game-core.js');
const data = fs.existsSync(path.join(dir, `${dependency}.js`))
  ? read(`${dependency}.js`) : '';
const adapter = fs.readFileSync(path.join(__dirname, 'adapter.js'), 'utf8');
const bundle = `(function () {
  const compiledCore = (function (module) {
    function require(name) {
      if (name !== ${JSON.stringify(dependency)} || ${!data}) throw Error('Unknown dependency: ' + name);
      return (function(module) {
${data}
        return module.exports;
      })({exports: {}});
    }
${source}
    return module.exports;
  })({exports: {}});
  if (typeof module === 'object' && module.exports) module.exports = compiledCore;
${adapter}
  const names = Object.keys(compiledCore).filter(k => /Core$/.test(k) && typeof compiledCore[k] === 'function');
  if (names.length !== 1) throw Error('Expected one Core constructor');
  mobileAdapter(names[0]);
})();\n`;

// Exercise the two entry points independently with no devices or host modules.
const pc = {module: {exports: {}}}, mobile = {};
for (const ctx of [pc, mobile]) vm.runInNewContext(bundle, ctx, {timeout: 3000});
const api = pc.module.exports;
assert.equal(api.VERSION, version);
if (api.GAME_ID) assert.equal(api.GAME_ID, id);
const Constructor = api[Object.keys(api).find(k => /Core$/.test(k) && typeof api[k] === 'function')];
const instance = new Constructor({params: {}, random: () => 0.5});
for (const method of ['start', 'step', 'snapshot', 'pause', 'resume', 'stop', 'setParams', 'action']) {
  assert.equal(typeof instance[method], 'function', `${id}: missing ${method}`);
}
mobile.GameCore.create({params: {}, randomSeed: 42});
for (const result of [instance.start(0), mobile.GameCore.dispatch({nowMs: 0, events: []})]) {
  assert.notEqual(result.ok, false);
  assert.ok(Array.isArray(result.effects));
}
instance.stop(1000);
mobile.GameCore.dispatch({nowMs: 1000, events: [{type: 'stop'}]});
mobile.GameCore.dispose();
process.stdout.write(bundle);
