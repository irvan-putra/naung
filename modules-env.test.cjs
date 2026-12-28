const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Some modules read the environment when they load, so the only honest way to test both sides is to
// load them again under a different environment. Each test file runs in its own process, so the
// cache juggling here cannot reach another file's modules.
function reload(name) {
  const resolved = require.resolve('./' + name);
  delete require.cache[resolved];
  return require(resolved);
}

function withEnv(vars, body) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try { return body(); } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('the payment module is sandbox by default, and says so when it has no keys', () => {
  const unconfigured = withEnv({ MIDTRANS_SERVER_KEY: undefined, MIDTRANS_CLIENT_KEY: undefined, PUBLIC_BASE_URL: undefined }, () => reload('pay'));
  assert.equal(unconfigured.configured(), false);
  assert.deepEqual(unconfigured.publicCheckoutConfig(), { sandbox: true, unavailable: true });
  assert.match(unconfigured.SNAP_JS, /app\.sandbox\.midtrans\.com\/snap\/snap\.js/);
  let shellArgs = null;
  unconfigured.payPage((title, body, noBack) => { shellArgs = { title, body, noBack }; return '<html>shell</html>'; });
  assert.ok(shellArgs, 'the page is built through the shell the caller passes in');
  assert.match(shellArgs.body, /stark-holo|Demo|store/i);
  assert.equal(typeof shellArgs.title, 'string');

  const configured = withEnv({ MIDTRANS_SERVER_KEY: 'server-key', MIDTRANS_CLIENT_KEY: 'client-key', PUBLIC_BASE_URL: 'https://example.test/base/' }, () => reload('pay'));
  assert.equal(configured.configured(), true);
  const config = configured.publicCheckoutConfig();
  assert.equal(config.sandbox, true);
  assert.equal(config.clientKey, 'client-key');
  assert.equal(config.snapJs, configured.SNAP_JS);
});

test('a state directory that is a root, relative or inside the source tree is refused', () => {
  assert.throws(() => withEnv({ NAUNG_DATA_DIR: '/' }, () => reload('state-store')), /non-root absolute path/);
  assert.throws(() => withEnv({ NAUNG_DATA_DIR: 'relative/dir' }, () => reload('state-store')), /non-root absolute path/);
  assert.throws(() => withEnv({ NAUNG_DATA_DIR: __dirname }, () => reload('state-store')), /outside the served source tree/);
  assert.throws(() => withEnv({ NAUNG_DATA_DIR: path.join(__dirname, 'inside') }, () => reload('state-store')), /outside the served source tree/);
});

test('a native data directory that is relative or inside the served tree is refused', () => {
  assert.throws(() => withEnv({ NAUNG_DATA_DIR: undefined, NAUNG_NATIVE_TEST_DIR: 'relative/dir' }, () => reload('dc')), /Native data directory must be private and outside served files/);
  assert.throws(() => withEnv({ NAUNG_DATA_DIR: undefined, NAUNG_NATIVE_TEST_DIR: __dirname }, () => reload('dc')), /Native data directory/);
  assert.throws(() => withEnv({ NAUNG_DATA_DIR: undefined, NAUNG_NATIVE_TEST_DIR: path.join(__dirname, 'inside') }, () => reload('dc')), /Native data directory/);
});

test('a state directory outside the tree is used, and keeps what it is given', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naung-state-'));
  const store = withEnv({ NAUNG_DATA_DIR: dir }, () => reload('state-store'));
  assert.equal(store.enabled, true);
  store.set('probe', { hello: 'there' });
  assert.deepEqual(store.get('probe'), { hello: 'there' });
  assert.equal(store.get('missing', 'fallback'), 'fallback');
  const again = withEnv({ NAUNG_DATA_DIR: dir }, () => reload('state-store'));
  assert.deepEqual(again.get('probe'), { hello: 'there' }, 'the value survives a reload');
});

test('the history seed refuses a bad seed, a bad record and a bad catalog', () => {
  const seed = reload('history-seed');
  assert.throws(() => seed.validate(null), /Invalid history seed/);
  assert.throws(() => seed.validate({ version: 2, capturedAt: 'x', records: [], catalog: [] }), /Invalid history seed/);
  assert.throws(() => seed.validate({ version: 1, capturedAt: 'x', records: 'not an array', catalog: [] }), /Invalid history seed/);
  assert.throws(() => seed.validate({ version: 1, capturedAt: 'x', records: [{ source: 'web-feed', from: 'a', text: 1, time: '10:00' }], catalog: [] }), /Invalid historical record/);
  assert.throws(() => seed.validate({ version: 1, capturedAt: 'x', records: [], catalog: 'no' }), /Invalid seed catalog/);
  assert.throws(() => seed.validate({ version: 1, capturedAt: 'x', records: [], catalog: [{ id: 'Bad Id', seller: 'a', name: 'b', pitch: 'c', price: 1, stock: 0, available: 0 }] }), /Invalid seed stock/);
  const ok = seed.validate({ version: 1, capturedAt: 'x', records: [], catalog: [] });
  assert.equal(ok.version, 1);
});

test('the history seed refuses to take both a bundled and a private seed', () => {
  const seed = reload('history-seed');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'naung-seed-')), 'seed.json');
  fs.writeFileSync(file, JSON.stringify({ capturedAt: '2026-11-23T00:00:00Z', records: [] }));
  assert.throws(
    () => withEnv({ NAUNG_BUNDLED_HISTORY: '1', NAUNG_HISTORY_SEED_PATH: file }, () => seed.bootstrap()),
    /Choose bundled or private history seed, not both/,
  );
});
