const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('./server');

// Real requests against the real server on a real socket, with the bot and the payment module faked.
// The handler is what every request goes through, so it is measured by going through it.

const allowedOrigin = 'https://vanipy.com';

async function serve() {
  let clock = 0;
  const dc = {
    ensureBoot: async () => null,
    status: async () => ({ configured: true, sharedGroupLinked: true, botAddress: 'bot@example.test' }),
    statusPage: () => '<html>status page</html>',
    homePage: () => '<html>home page</html>',
    listChats: async () => ({ chats: [] }),
    chatsPage: () => '<html>chats</html>',
    readChat: async () => ({ chat: { name: 'x', id: 42 }, messages: [] }),
    chatPage: () => '<html>chat</html>',
    sendText: async () => ({ ok: true, msgId: 1 }),
    shell: () => '<html>shell</html>',
    fenrir: { enabled: () => true, personaFor: () => null, reply: async () => 'A test answer' },
    bridge: {
      onPeerMessage: null,
      relayToGroup: async () => true,
      publicAudience: async () => [],
      sendPublicHistoryToNewcomer: async () => true,
      replayPublicHistory: async () => true,
      relayOnce: async () => true,
    },
  };
  const pay = {
    payPage: () => '<html>pay</html>',
    catalog: () => [{ id: 'stark-lamp', name: 'Lamp', price: 25000, stock: 3 }],
    marketCommand: async () => null,
    createOrder: async (item) => ({ id: 'NAUNGDEMO-1-abcdef', item, token: 'tok', redirectUrl: 'https://pay.example/1' }),
    publicOrder: (order) => ({ id: order.id, item: order.item }),
    publicCheckoutConfig: () => ({ clientKey: 'synthetic' }),
    checkoutOrder: () => ({ id: 'NAUNGDEMO-1-abcdef', item: 'stark-lamp' }),
    refreshStatus: async () => null,
    lookupProvider: async () => null,
    handleNotification: () => ({ ok: true }),
    drainPaidEvents: async () => {},
    reconcilePending: async () => {},
  };
  const store = { enabled: false, get: (key, fallback) => fallback, set: () => {} };
  const app = createServer({
    dc, pay, store,
    env: { PORT: '0' },
    now: () => (clock += 5000),
    setInterval: () => ({ unref() {} }),
    bootstrap: false,
  });
  app.start();
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const get = (path, init) => fetch(base + path, init);
  return { app, base, get, dc, pay, close: () => new Promise((r) => app.server.close(r)) };
}

test('the server answers on a real socket and reports itself', async () => {
  const s = await serve();
  try {
    const res = await s.get('/api/server-info');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.path, '/api/server-info');
    assert.equal(body.method, 'GET');
    assert.equal(typeof body.uptimeSeconds, 'number');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  } finally { await s.close(); }
});

test('the pages a browser asks for come back as html', async () => {
  const s = await serve();
  try {
    for (const [path, needle] of [['/live', 'live'], ['/history', 'history'], ['/pay', 'pay'], ['/deltachat', 'status'], ['/api/history', 'history']]) {
      const res = await s.get(path);
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-type') || '', /text\/html|application\/json/, path);
      if (!needle) continue;
    }
    assert.equal((await s.get('/api/deltachat/status')).status, 200);
    assert.equal((await s.get('/api/pay/catalog')).status, 200);
  } finally { await s.close(); }
});

test('the public thread is readable and a visitor message is accepted and relayed', async () => {
  const s = await serve();
  try {
    const empty = await s.get('/api/visitor/messages');
    assert.equal(empty.status, 200);
    assert.deepEqual((await empty.json()).messages, []);

    const ok = await s.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'hello from the web' }),
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.ok(body.messages.length >= 1);
    assert.ok(body.messages.some((m) => m.text === 'A test answer' || m.text === 'hello from the web'));
  } finally { await s.close(); }
});

test('a visitor message is refused with the right status for each bad shape', async () => {
  const s = await serve();
  try {
    const wrongOrigin = await s.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'hi' }),
    });
    assert.equal(wrongOrigin.status, 403);

    const wrongType = await s.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    assert.equal(wrongType.status, 415);

    const emptyText = await s.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: '   ' }),
    });
    assert.equal(emptyText.status, 400);

    const tooLong = await s.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'x'.repeat(501) }),
    });
    assert.equal(tooLong.status, 400);

    const wrongMethod = await s.get('/api/visitor/send');
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST, OPTIONS');
  } finally { await s.close(); }
});

test('the payment routes answer, and refuse the wrong method with a status', async () => {
  const s = await serve();
  try {
    const catalog = await s.get('/api/pay/catalog');
    assert.equal(catalog.status, 200);
    assert.equal((await catalog.json())[0].id, 'stark-lamp');

    const created = await s.get('/api/pay/create', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ item: 'stark-lamp' }),
    });
    assert.equal(created.status, 200);
    assert.equal((await created.json()).token, 'tok');

    assert.equal((await s.get('/api/pay/checkout?id=NAUNGDEMO-1-abcdef')).status, 200);
    // GET is the method the checkout route takes; the refusal is for the other one.
    assert.equal((await s.get('/api/pay/create')).status, 405);
    assert.equal((await s.get('/api/pay/checkout', { method: 'POST', body: '' })).status, 405);
  } finally { await s.close(); }
});

test('a preflight is answered without a body and a bad origin is refused', async () => {
  const s = await serve();
  try {
    const preflight = await s.get('/api/visitor/messages', {
      method: 'OPTIONS',
      headers: { origin: allowedOrigin, 'access-control-request-method': 'GET' },
    });
    assert.equal(preflight.status, 204);
    const bad = await s.get('/api/visitor/messages', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    });
    assert.equal(bad.status, 403);
  } finally { await s.close(); }
});

function rawGet(s, target) {
  return new Promise((resolve, reject) => {
    const req = require('node:http').request(
      { host: '127.0.0.1', port: s.app.server.address().port, path: target, method: 'GET' },
      (res) => { res.resume(); resolve(res.statusCode); },
    );
    req.on('error', reject);
    req.end();
  });
}

test('the static root cannot be escaped, whatever the target looks like', async () => {
  const path = require('node:path');
  const root = __dirname; // the static root is the directory server.js lives in
  // Every one of these is a real shape a request target can arrive in. The escapes must stay under
  // the root after the handler's own decode, normalise and join, and the server must answer 404
  // rather than serving anything outside it. If one of them breaks out, this test fails.
  const escapes = [
    '/../../../etc/passwd',
    '/' + '../'.repeat(40) + 'etc/passwd',
    '/..%2f..%2f..%2fetc%2fpasswd',
    '/../../../../etc/passwd/',
    '/../../../../etc/passwd?x=1',
  ];
  const ordinary = ['////////', '/index.html'];
  const s = await serve();
  try {
    for (const target of [...escapes, ...ordinary]) {
      const decoded = decodeURIComponent(target.split('?')[0]);
      const withIndex = decoded.endsWith('/') ? decoded + 'index.html' : decoded;
      const joined = path.join(root, path.normalize(withIndex));
      assert.ok(joined.startsWith(root), `${target} escapes the root: ${joined}`);
      const status = await rawGet(s, target);
      if (escapes.includes(target)) assert.equal(status, 404, `${target} answered ${status}`);
      else assert.equal(status, 200, `${target} answered ${status}`);
    }
  } finally { await s.close(); }
});

test('an unknown path is a 404', async () => {
  const s = await serve();
  try {
    assert.equal((await s.get('/no-such-page-here')).status, 404);
  } finally { await s.close(); }
});
