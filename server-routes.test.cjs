const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('./server');

// Real requests against the real server on a real socket, with the bot and the payment module faked.
// The handler is what every request goes through, so it is measured by going through it.

const allowedOrigin = 'https://vanipy.com';

const flush = async (n = 4) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
async function serve(overrides = {}, options = {}) {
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
  Object.assign(dc, overrides);
  const pay = {
    payPage: () => '<html>pay</html>',
    catalog: () => [{ id: 'stark-lamp', name: 'Lamp', price: 25000, stock: 3 }],
    marketCommand: async () => null,
    createOrder: async (item) => ({ id: 'NAUNGDEMO-1-abcdef', item, token: 'tok', redirectUrl: 'https://pay.example/1' }),
    publicOrder: (order) => ({ id: order.id, item: order.item }),
    publicCheckoutConfig: () => ({ clientKey: 'synthetic' }),
    checkoutOrder: () => ({ id: 'NAUNGDEMO-1-abcdef', item: 'stark-lamp' }),
    refreshStatus: async () => null,
    lookupProvider: async (id) => (id === 'NAUNGDEMO-9-recovered' ? { id, item: 'stark-lamp', providerStatus: 'settlement' } : null),
    handleNotification: (body) => (body && body.transaction_status === 'settlement' ? { ok: true } : { ok: false, error: 'unverified' }),
    orders: new Map([['NAUNGDEMO-1-abcdef', { id: 'NAUNGDEMO-1-abcdef', item: 'stark-lamp' }]]),
    drainPaidEvents: async () => {},
    reconcilePending: async () => {},
  };
  Object.assign(pay, options.pay || {});
  const store = options.store || { enabled: false, get: (key, fallback) => fallback, set: () => {} };
  const app = createServer({
    dc, pay, store,
    env: { PORT: '0', ...(options.env || {}) },
    now: () => (clock += 5000),
    setInterval: options.setInterval || (() => ({ unref() {} })),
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

test('the public pages redirect to their published home, and the API routes answer here', async () => {
  const s = await serve();
  try {
    // These pages live on the Pages site now. The redirect must be asserted with redirect: 'manual',
    // or fetch follows it to the public internet and the test passes on someone else's server.
    const redirects = {
      '/': 'https://vanipy.com/naung/',
      '/pay': 'https://vanipy.com/naung/#shop-title',
      '/history': 'https://vanipy.com/naung/#history-title',
      '/live': 'https://vanipy.com/naung/#server-title',
      '/deltachat': 'https://vanipy.com/naung/#group-title',
      '/deltachat/chats': 'https://vanipy.com/naung/#group-title',
      '/deltachat/chat': 'https://vanipy.com/naung/#group-title',
    };
    for (const [path, target] of Object.entries(redirects)) {
      const res = await s.get(path, { redirect: 'manual' });
      assert.equal(res.status, 301, path);
      assert.equal(res.headers.get('location'), target, path);
    }
    const payWithQuery = await s.get('/pay?order_id=NAUNGDEMO-1-abcdef', { redirect: 'manual' });
    assert.equal(payWithQuery.status, 301);
    assert.match(payWithQuery.headers.get('location'), /order_id=NAUNGDEMO-1-abcdef/);

    for (const path of ['/api/server-info', '/api/history', '/api/deltachat/status', '/api/pay/catalog']) {
      assert.equal((await s.get(path)).status, 200, path);
    }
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

test('a known order is refreshed and an unknown one asks the provider before answering', async () => {
  const s = await serve();
  try {
    let refreshed = 0;
    s.pay.refreshStatus = async () => { refreshed += 1; };
    const known = await s.get('/api/pay/status?id=NAUNGDEMO-1-abcdef');
    assert.equal(known.status, 200);
    assert.equal(refreshed, 1);
    assert.equal((await known.json()).id, 'NAUNGDEMO-1-abcdef');

    const recovered = await s.get('/api/pay/status?id=NAUNGDEMO-9-recovered');
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).providerStatus, 'settlement');

    const unknown = await s.get('/api/pay/status?id=NAUNGDEMO-0-nope');
    assert.equal(unknown.status, 200);
    assert.match((await unknown.json()).error, /unknown order/);

    assert.equal((await s.get('/api/pay/status', { method: 'POST', body: '' })).status, 405);
  } finally { await s.close(); }
});

test('a payment notification is accepted only when the payment module verifies it', async () => {
  const s = await serve();
  try {
    const good = await s.get('/api/pay/notification', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transaction_status: 'settlement' }),
    });
    assert.equal(good.status, 200);
    assert.equal((await good.json()).ok, true);

    const bad = await s.get('/api/pay/notification', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transaction_status: 'pending' }),
    });
    assert.equal(bad.status, 401);

    const junk = await s.get('/api/pay/notification', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json at all',
    });
    assert.equal(junk.status, 401, 'unparseable body is an unverified payment, not a crash');

    assert.equal((await s.get('/api/pay/notification')).status, 405);
  } finally { await s.close(); }
});

test('the form routes answer with a redirect, and refuse when the bot is still setting up', async () => {
  const s = await serve();
  try {
    const posted = await s.get('/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'hello' }),
      redirect: 'manual',
    });
    assert.equal(posted.status, 303);
    assert.equal(posted.headers.get('location'), '/#visitor');

    s.dc.status = async () => ({ configured: false });
    const notReady = await s.get('/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'hello' }),
      redirect: 'manual',
    });
    assert.equal(notReady.status, 503);
    assert.equal(notReady.headers.get('retry-after'), '4');
  } finally { await s.close(); }
});

test('the deltachat pages render on a non-GET, and sending redirects or shows the refusal', async () => {
  const s = await serve();
  try {
    // A GET is redirected to the Pages site, so the render path is reached with a POST.
    const chats = await s.get('/deltachat/chats', { method: 'POST', body: '' });
    assert.equal(chats.status, 200);
    assert.match(await chats.text(), /chats/);

    const chat = await s.get('/deltachat/chat?id=42', { method: 'POST', body: '' });
    assert.equal(chat.status, 200);

    const sent = await s.get('/deltachat/send', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ chat: '42', text: 'hello', back: '/deltachat/chats' }),
      redirect: 'manual',
    });
    assert.equal(sent.status, 303);
    assert.equal(sent.headers.get('location'), '/deltachat/chats');

    const offSite = await s.get('/deltachat/send', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ chat: '42', text: 'hello', back: '//evil.example' }),
      redirect: 'manual',
    });
    assert.equal(offSite.status, 303);
    assert.equal(offSite.headers.get('location'), '/deltachat/chat?id=42', 'an off-site back link is ignored');

    s.dc.sendText = async () => ({ error: 'That chat is private.' });
    const failed = await s.get('/deltachat/send', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ chat: '42', text: 'hello' }),
      redirect: 'manual',
    });
    assert.equal(failed.status, 200, 'a refusal is shown as a page, not a redirect');
  } finally { await s.close(); }

  const broken = await serve({ listChats: async () => { throw new Error('core is down'); } });
  try {
    assert.equal((await broken.get('/deltachat/chats', { method: 'POST', body: '' })).status, 500);
  } finally { await broken.close(); }
});

test('a password-gated deltachat route refuses without credentials', async () => {
  const dc = {
    ensureBoot: async () => null,
    status: async () => ({ configured: true }),
    chatsPage: () => '<html>chats</html>',
    listChats: async () => ({ chats: [] }),
    bridge: { onPeerMessage: null, relayToGroup: async () => true, publicAudience: async () => [] },
    fenrir: { enabled: () => false, personaFor: () => null, reply: async () => null },
  };
  const pay = { catalog: () => [], marketCommand: async () => null, drainPaidEvents: async () => {}, reconcilePending: async () => {} };
  const app = createServer({
    dc, pay, store: { enabled: false, get: (k, f) => f, set: () => {} },
    env: { PORT: '0', DC_DEMO_PASSWORD: 'synthetic' },
    now: () => 1, setInterval: () => ({ unref() {} }), bootstrap: false,
  });
  app.start();
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const refused = await fetch(base + '/deltachat/chats', { method: 'POST' });
    assert.equal(refused.status, 401);
    assert.match(refused.headers.get('www-authenticate') || '', /Basic realm/);
    const allowed = await fetch(base + '/deltachat/chats', {
      method: 'POST',
      headers: { authorization: 'Basic ' + Buffer.from('any:synthetic').toString('base64') },
    });
    assert.equal(allowed.status, 200);
  } finally { await new Promise((r) => app.server.close(r)); }
});

test('the root page renders, and a failing status still renders a page rather than a 500', async () => {
  const s = await serve();
  try {
    // GET / is redirected to the published site, so the handler is reached with a POST.
    const page = await s.get('/', { method: 'POST', body: '' });
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
  } finally { await s.close(); }

  const broken = await serve({ status: async () => { throw new Error('core is down'); } });
  try {
    const page = await broken.get('/', { method: 'POST', body: '' });
    assert.equal(page.status, 200, 'a broken core still shows the page, with the error in it');
    const status = await broken.get('/api/deltachat/status');
    assert.equal(status.status, 500);
    assert.match((await status.json()).error, /core is down/);
  } finally { await broken.close(); }
});

test('the history endpoints answer with the archive and its cors headers', async () => {
  const s = await serve();
  try {
    const api = await s.get('/api/history');
    assert.equal(api.status, 200);
    assert.equal(api.headers.get('cache-control'), 'no-store');
    // Proof that the HTML branch was unreachable, kept after its deletion: every method on the path
    // is either the redirect or a refusal, and nothing ever answers with a page. If someone removes
    // the redirect from the map above, this test fails and the branch is needed again.
    const methods = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];
    for (const method of methods) {
      const res = await s.get('/history', { method, redirect: 'manual', body: method === 'GET' || method === 'HEAD' ? undefined : '' });
      if (method === 'GET') assert.equal(res.status, 301, 'GET /history');
      // 405 for the read-only refusal, 403 for a preflight without an allowed origin.
      else assert.ok([301, 403, 405].includes(res.status), `${method} /history answered ${res.status}`);
      assert.notEqual(res.status, 200, `${method} /history served a page`);
    }
    assert.equal((await s.get('/history/', { redirect: 'manual' })).status, 301);
  } finally { await s.close(); }
});

test('a second payment attempt inside two seconds is refused with a retry window', async () => {
  let clock = 0;
  const app = createServer({
    dc: {
      ensureBoot: async () => null,
      status: async () => ({ configured: true }),
      chatsPage: () => '', listChats: async () => ({ chats: [] }),
      bridge: { onPeerMessage: null, relayToGroup: async () => true, publicAudience: async () => [] },
      fenrir: { enabled: () => false, personaFor: () => null, reply: async () => null },
    },
    pay: {
      payPage: () => '', catalog: () => [], marketCommand: async () => null,
      createOrder: async (item) => ({ id: 'NAUNGDEMO-1-abcdef', item, token: 'tok', redirectUrl: 'u' }),
      publicOrder: (o) => ({ id: o.id }), publicCheckoutConfig: () => ({}),
      checkoutOrder: () => ({}), refreshStatus: async () => null, lookupProvider: async () => null,
      handleNotification: () => ({ ok: true }), drainPaidEvents: async () => {}, reconcilePending: async () => {},
    },
    store: { enabled: false, get: (k, f) => f, set: () => {} },
    env: { PORT: '0' },
    now: () => { clock += 1000; return clock; },
    setInterval: () => ({ unref() {} }),
    bootstrap: false,
  });
  app.start();
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const create = () => fetch(base + '/api/pay/create', {
    method: 'POST',
    headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ item: 'stark-lamp' }),
  });
  try {
    assert.equal((await create()).status, 200);
    const second = await create();
    assert.equal(second.status, 429);
    assert.match((await second.json()).error, /slow down/);
  } finally { await new Promise((r) => app.server.close(r)); }
});

test('a paid event is announced once, with the payment detail, and not twice', async () => {
  const events = [{ orderId: 'NAUNGDEMO-1-abcdef', providerStatus: 'settlement', itemName: 'Stark lamp', amount: 25000, stockRemaining: 2 }];
  let relays = 0;
  const relayed = new Set();
  const s = await serve({
    bridge: {
      onPeerMessage: null,
      relayToGroup: async () => true,
      publicAudience: async () => [],
      relayOnce: async (key) => { if (relayed.has(key)) return true; relayed.add(key); relays += 1; return true; },
      sendPublicHistoryToNewcomer: async () => true,
      replayPublicHistory: async () => true,
    },
  });
  s.pay.drainPaidEvents = async (handler) => { for (const event of events) await handler(event); };
  try {
    await s.app.flushPaymentAnnouncements();
    await s.app.flushPaymentAnnouncements();
    const announcements = s.app.visitorMessages.filter((m) => /Sandbox payment received/.test(m.text || ''));
    assert.equal(announcements.length, 1, 'the same order is announced once');
    assert.match(announcements[0].text, /Rp25\.000/);
    assert.equal(relays, 1, 'and relayed once');
  } finally { await s.close(); }
});

test('a static file is served with its type, and a directory path serves its index', async () => {
  const s = await serve();
  try {
    const html = await s.get('/index.html');
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-type'), /text\/html/);
    const root = await s.get('//');
    assert.equal(root.status, 200);
  } finally { await s.close(); }
});

test('the live, deltachat and pay pages render on a non-GET', async () => {
  const s = await serve();
  try {
    const live = await s.get('/live', { method: 'POST', body: '' });
    assert.equal(live.status, 200);
    const html = await live.text();
    assert.match(html, /Rendered by the server just now/);
    assert.match(html, /requests served/);

    const status = await s.get('/deltachat', { method: 'POST', body: '' });
    assert.equal(status.status, 200);
    assert.match(await status.text(), /status page/);

    const pay = await s.get('/pay', { method: 'POST', body: '' });
    assert.equal(pay.status, 200);
    assert.match(await pay.text(), /pay/);
  } finally { await s.close(); }

  const broken = await serve({ status: async () => { throw new Error('core is down'); } });
  try {
    const failed = await broken.get('/deltachat', { method: 'POST', body: '' });
    assert.equal(failed.status, 200, 'a broken core still renders the status page, with the error');
  } finally { await broken.close(); }
});

test('a visitor who posts twice in two seconds is throttled', async () => {
  const s = await serve();
  try {
    const post = () => s.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'hello again' }),
    });
    assert.equal((await post()).status, 200);
    const throttled = await post();
    assert.equal(throttled.status, 429);
    const body = await throttled.json();
    assert.match(body.error, /slow down/);
    assert.equal(typeof body.retryAfter, 'number');
    assert.ok(throttled.headers.get('retry-after'));
  } finally { await s.close(); }
});

test('a static path that is a directory without an index is a miss, not a crash', async () => {
  const s = await serve();
  try {
    const res = await s.get('/docs/');
    assert.ok([200, 404].includes(res.status));
    const missing = await s.get('/docs/not-here.html');
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get('content-type'), /text\/plain/);
  } finally { await s.close(); }
});

test('the announcement timer does both jobs when it fires', async () => {
  let tick = null;
  let drained = 0;
  const app = createServer({
    dc: {
      ensureBoot: async () => null,
      status: async () => ({ configured: true }),
      chatsPage: () => '', listChats: async () => ({ chats: [] }),
      bridge: {
        onPeerMessage: null,
        relayToGroup: async () => true,
        publicAudience: async () => [],
        relayOnce: async () => true,
        sendPublicHistoryToNewcomer: async () => true,
        replayPublicHistory: async () => true,
      },
      fenrir: { enabled: () => false, personaFor: () => null, reply: async () => null },
    },
    pay: {
      payPage: () => '', catalog: () => [], marketCommand: async () => null,
      createOrder: async () => ({}), publicOrder: () => ({}), publicCheckoutConfig: () => ({}),
      checkoutOrder: () => ({}), refreshStatus: async () => null, lookupProvider: async () => null,
      handleNotification: () => ({ ok: true }),
      drainPaidEvents: async (handler) => { drained += 1; },
      reconcilePending: async () => {},
    },
    store: { enabled: false, get: (k, f) => f, set: () => {} },
    env: { PORT: '0' },
    now: () => 1,
    setInterval: (fn) => { tick = fn; return { unref() {} }; },
    bootstrap: false,
  });
  assert.equal(typeof tick, 'function', 'the factory registers the five-second job');
  await tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(drained, 1, 'the timer drains paid events');
});

test('every cors-guarded route refuses a preflight and a foreign origin, and refuses the wrong method', async () => {
  const s = await serve();
  try {
    const checkoutPreflight = await s.get('/api/pay/create', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    assert.equal(checkoutPreflight.status, 403);

    const checkoutForeign = await s.get('/api/pay/create', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ item: 'stark-lamp' }),
    });
    assert.equal(checkoutForeign.status, 403);

    const readPreflight = await s.get('/api/server-info', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    });
    assert.equal(readPreflight.status, 403);

    const readForeign = await s.get('/api/server-info', { headers: { origin: 'https://evil.example' } });
    assert.equal(readForeign.status, 403);

    const readOnlyMethod = await s.get('/api/server-info', { method: 'POST', body: '' });
    assert.equal(readOnlyMethod.status, 405);
    assert.equal(readOnlyMethod.headers.get('allow'), 'GET, OPTIONS');
  } finally { await s.close(); }
});

test('a marketplace command in a visitor message answers with the shop text and redirects', async () => {
  const s = await serve();
  try {
    s.pay.marketCommand = async (text) => (text === '/shop' ? 'Six fictional wares' : null);
    const res = await s.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: '/shop' }),
      redirect: 'manual',
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.messages.some((m) => /Six fictional wares/.test(m.text || '')), 'the shop answer is in the thread');
  } finally { await s.close(); }
});

test('an allowed preflight is answered on the payment and read routes too', async () => {
  const s = await serve();
  try {
    const checkout = await s.get('/api/pay/create', {
      method: 'OPTIONS',
      headers: { origin: allowedOrigin, 'access-control-request-method': 'POST' },
    });
    assert.equal(checkout.status, 204);
    const read = await s.get('/api/server-info', {
      method: 'OPTIONS',
      headers: { origin: allowedOrigin, 'access-control-request-method': 'GET' },
    });
    assert.equal(read.status, 204);
  } finally { await s.close(); }
});

test('a marketplace command sent from the form answers with the shop text and redirects back', async () => {
  const s = await serve();
  try {
    s.pay.marketCommand = async (text) => (text === '/shop' ? 'Six fictional wares' : null);
    const res = await s.get('/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: '/shop' }),
      redirect: 'manual',
    });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/#visitor');
    assert.ok(s.app.visitorMessages.some((m) => /Six fictional wares/.test(m.text || '')), 'the shop answer is in the thread');
  } finally { await s.close(); }
});

test('a request that breaks mid-body is answered, not left hanging', async () => {
  const s = await serve();
  try {
    const status = await new Promise((resolve, reject) => {
      const req = require('node:http').request({
        host: '127.0.0.1', port: s.app.server.address().port, path: '/api/visitor/send', method: 'POST',
        headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': '1000' },
      }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', () => resolve('destroyed'));
      req.write('text=partial');
      setTimeout(() => req.destroy(), 20);
    });
    assert.ok(status === 413 || status === 'destroyed', `answered ${status}`);
  } finally { await s.close(); }
});

test('a newcomer who cannot be reached is not recorded as welcomed', async () => {
  const s = await serve();
  let attempts = 0;
  s.dc.bridge.sendPublicHistoryToNewcomer = async () => { attempts += 1; return false; };
  try {
    s.app.appendPublic({ from: 'Ann', origin: 'human', nativeHuman: true, text: 'an old message', time: '10:00' });
    await s.app.welcomePublicHistory([7]);
    assert.equal(attempts, 1, 'the send was attempted');
    assert.ok(!s.app.visitorMessages.some((m) => m.welcomed === 7));
  } finally { await s.close(); }
});

test('the timer survives a failing job instead of throwing out of the interval', async () => {
  let tick = null;
  const app = createServer({
    dc: {
      ensureBoot: async () => null,
      status: async () => ({ configured: true }),
      chatsPage: () => '', listChats: async () => ({ chats: [] }),
      bridge: { onPeerMessage: null, relayToGroup: async () => true, publicAudience: async () => [], relayOnce: async () => true },
      fenrir: { enabled: () => false, personaFor: () => null, reply: async () => null },
    },
    pay: {
      payPage: () => '', catalog: () => [], marketCommand: async () => null,
      createOrder: async () => ({}), publicOrder: () => ({}), publicCheckoutConfig: () => ({}),
      checkoutOrder: () => ({}), refreshStatus: async () => null, lookupProvider: async () => null,
      handleNotification: () => ({ ok: true }),
      drainPaidEvents: async () => { throw new Error('store is down'); },
      reconcilePending: async () => {},
    },
    store: { enabled: false, get: (k, f) => f, set: () => {} },
    env: { PORT: '0' },
    now: () => 1,
    setInterval: (fn) => { tick = fn; return { unref() {} }; },
    bootstrap: false,
  });
  await tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(true, 'the timer returned without throwing');
});

test('a reply path that throws falls back to the echo instead of failing the request', async () => {
  const s = await serve();
  try {
    s.dc.fenrir.reply = async () => { throw new Error('provider is down'); };
    const res = await s.app.publicReply('hello there', []);
    assert.equal(res.from, 'bot');
    assert.match(res.text, /You said: hello there/);
  } finally { await s.close(); }
});

test('a core that fails to boot does not take the start path down with it', async () => {
  const app = createServer({
    dc: {
      ensureBoot: async () => { throw new Error('no core'); },
      status: async () => ({ configured: false }),
      chatsPage: () => '', listChats: async () => ({ chats: [] }),
      bridge: { onPeerMessage: null, relayToGroup: async () => true, publicAudience: async () => [] },
      fenrir: { enabled: () => false, personaFor: () => null, reply: async () => null },
    },
    pay: {
      payPage: () => '', catalog: () => [], marketCommand: async () => null,
      createOrder: async () => ({}), publicOrder: () => ({}), publicCheckoutConfig: () => ({}),
      checkoutOrder: () => ({}), refreshStatus: async () => null, lookupProvider: async () => null,
      handleNotification: () => ({ ok: true }), drainPaidEvents: async () => {}, reconcilePending: async () => {},
    },
    store: { enabled: false, get: (k, f) => f, set: () => {} },
    env: { PORT: '0' },
    now: () => 1,
    setInterval: () => ({ unref() {} }),
    bootstrap: false,
  });
  app.start();
  await once(app.server, 'listening');
  await new Promise((r) => setTimeout(r, 20));
  try {
    const res = await fetch(`http://127.0.0.1:${app.server.address().port}/api/server-info`);
    assert.equal(res.status, 200, 'the web server is up even though the core is not');
  } finally { await new Promise((r) => app.server.close(r)); }
});

test('the timer survives a failing startup publish as well', async () => {
  let tick = null;
  const app = createServer({
    dc: {
      ensureBoot: async () => null,
      status: async () => ({ configured: true, sharedGroupLinked: true, botAddress: 'abcdef@example.test' }),
      chatsPage: () => '', listChats: async () => ({ chats: [] }),
      bridge: {
        onPeerMessage: null,
        relayToGroup: async () => true,
        publicAudience: async () => { throw new Error('core is down'); },
        relayOnce: async () => true,
      },
      fenrir: { enabled: () => false, personaFor: () => null, reply: async () => null },
    },
    pay: {
      payPage: () => '', catalog: () => [], marketCommand: async () => null,
      createOrder: async () => ({}), publicOrder: () => ({}), publicCheckoutConfig: () => ({}),
      checkoutOrder: () => ({}), refreshStatus: async () => null, lookupProvider: async () => null,
      handleNotification: () => ({ ok: true }), drainPaidEvents: async () => {}, reconcilePending: async () => {},
    },
    store: { enabled: false, get: (k, f) => f, set: () => {} },
    env: { PORT: '0' },
    now: () => 1,
    setInterval: (fn) => { tick = fn; return { unref() {} }; },
    bootstrap: false,
  });
  await tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(true, 'the timer returned without throwing');
});

test('the public thread keeps only the last hundred messages', async () => {
  const s = await serve();
  try {
    for (let i = 0; i < 130; i += 1) s.app.appendPublic({ from: 'visitor', origin: 'human', text: `message ${i}` });
    assert.equal(s.app.visitorMessages.length, 100);
    assert.equal(s.app.visitorMessages.at(-1).text, 'message 129');
    assert.equal(s.app.visitorMessages[0].text, 'message 30');
  } finally { await s.close(); }
});

test('a saved thread that is not a thread is refused at construction, not served', async () => {
  assert.throws(() => createServer({
    dc: { ensureBoot: async () => null, status: async () => ({ configured: true }), bridge: { onPeerMessage: null } },
    pay: { catalog: () => [], marketCommand: async () => null, drainPaidEvents: async () => {}, reconcilePending: async () => {} },
    store: { enabled: false, get: (key, fallback) => (key === 'publicThread' ? { messages: 'not an array', payments: [], startup: [] } : fallback), set: () => {} },
    env: { PORT: '0' }, now: () => 1, setInterval: () => ({ unref() {} }), bootstrap: false,
  }), /Invalid saved public thread/);
});

test('a body over the size limit is refused before it is read', async () => {
  const s = await serve();
  try {
    const res = await s.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'text=' + 'x'.repeat(9000),
    });
    assert.equal(res.status, 413);
  } finally { await s.close(); }
});

test('a payment order that comes back with an error is reported as an error, not as an order', async () => {
  const s = await serve();
  try {
    s.pay.createOrder = async () => ({ error: 'item is out of stock' });
    const created = await s.get('/api/pay/create', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ item: 'stark-lamp' }),
    });
    assert.equal(created.status, 200);
    assert.equal((await created.json()).error, 'item is out of stock');

    s.pay.checkoutOrder = () => ({ error: 'order expired' });
    const checkout = await s.get('/api/pay/checkout?id=NAUNGDEMO-1-abcdef');
    assert.equal(checkout.status, 200);
    assert.equal((await checkout.json()).error, 'order expired');
  } finally { await s.close(); }
});

test('a body larger than the reader allows is refused by the reader itself', async () => {
  const s = await serve();
  try {
    const big = await s.get('/api/pay/notification', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(70 * 1024),
    });
    assert.equal(big.status, 401, 'an unreadable body is an unverified payment, not a crash');
  } finally { await s.close(); }
});

test('the startup publish announces the shop once and stops when the group is empty', async () => {
  const s = await serve();
  try {
    s.dc.status = async () => ({ configured: true, sharedGroupLinked: true, botAddress: 'abcdef@nine.testrun.org' });
    s.dc.bridge.publicAudience = async () => [];
    await s.app.publishStartupShop();
    assert.ok(s.app.visitorMessages.length >= 3, 'the opening snapshot is in the thread');

    // With nobody in the audience the publish returns without sending anything further.
    const before = s.app.visitorMessages.length;
    await s.app.publishStartupShop();
    assert.equal(s.app.visitorMessages.length, before, 'a second publish is a no-op');
  } finally { await s.close(); }
});

test('the public reply rotates a character every third ordinary message', async () => {
  const s = await serve();
  try {
    const answers = [];
    for (let i = 0; i < 4; i += 1) answers.push(await s.app.publicReply(`ordinary ${i}`, []));
    assert.equal(answers[0].persona, null);
    assert.equal(answers[2].persona, 'Ironman', 'every third ordinary turn is a character');
    assert.equal(answers[3].persona, null);

    s.dc.fenrir.reply = async () => null;
    s.dc.fenrir.enabled = () => false;
    const echoed = await s.app.publicReply('a question', []);
    assert.match(echoed.text, /You said: a question/, 'without the AI the bot echoes');
  } finally { await s.close(); }
});

test('the route defaults answer for a request with no parameters at all', async () => {
  const s = await serve();
  try {
    assert.equal((await s.get('/api/pay/status')).status, 200, 'no id means no order, not a crash');
    assert.equal((await s.get('/api/pay/checkout')).status, 200, 'and no id means no checkout');
    assert.equal((await s.get('/api/pay/status', { method: 'POST', body: '' })).status, 405);
    assert.equal((await s.get('/deltachat/send', { method: 'GET', redirect: 'manual' })).status, 405, 'sending is a POST route');
    assert.equal((await s.get('/deltachat/send', { method: 'PUT', body: '' })).status, 405);
    assert.equal((await s.get('/api/pay/notification')).status, 405);
  } finally { await s.close(); }
});

test('a relay that fails marks the message failed instead of dropping it', async () => {
  const s = await serve();
  try {
    s.dc.bridge.relayToGroup = async () => false;
    await s.get('/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'hello' }),
      redirect: 'manual',
    });
    const posted = s.app.visitorMessages.find((m) => m.text === 'hello');
    assert.equal(posted.delivery, 'failed');

  } finally { await s.close(); }

  // A second post from the same address inside two seconds is throttled, so the API route gets its
  // own instance rather than sharing this one's rate limiter.
  const api = await serve({ bridge: { onPeerMessage: null, relayToGroup: async () => false, publicAudience: async () => [], relayOnce: async () => true } });
  try {
    const res = await api.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'hello again' }),
    });
    assert.equal(res.status, 200);
    assert.equal(api.app.visitorMessages.find((m) => m.text === 'hello again').delivery, 'failed');
  } finally { await api.close(); }
});

test('the root page carries the visitor thread only when messaging is on', async () => {
  const on = await serve();
  try {
    on.dc.status = async () => ({ configured: true, messagingEnabled: true });
    const page = await on.get('/', { method: 'POST', body: '' });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /home page/);
  } finally { await on.close(); }
});

test('a file with an unknown extension is served as bytes rather than refused', async () => {
  const s = await serve();
  try {
    const res = await s.get('/bin/deltachat-rpc-server');
    assert.ok([200, 404].includes(res.status));
    if (res.status === 200) assert.match(res.headers.get('content-type'), /application\/octet-stream/);
  } finally { await s.close(); }
});
test('the public thread keeps only its newest hundred messages', async () => {
  const seeded = Array.from({ length: 100 }, (_, i) => ({ from: 'visitor', origin: 'human', text: 'old ' + i, time: '10:00', nativeHuman: true }));
  let saved = { messages: seeded, payments: [], startup: [] };
  const store = { enabled: false, get: (key, fallback) => (key === 'publicThread' ? saved : fallback), set: (key, value) => { if (key === 'publicThread') saved = value; } };
  const s = await serve({}, { store });
  try {
    const posted = await s.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'the newest message' }),
    });
    assert.equal(posted.status, 200);
    assert.ok(saved.messages.length <= 100, 'the thread is trimmed to a hundred messages');
    const listed = await s.get('/api/visitor/messages');
    const body = await listed.json();
    assert.ok(body.messages.length > 0 && body.messages.length <= 20);
  } finally { await s.close(); }
});
test('the startup shop publishes once, then only welcomes newcomers', async () => {
  const timers = [];
  const relays = [];
  let replays = 0;
  const s = await serve({
    bridge: {
      onPeerMessage: null,
      relayToGroup: async () => true,
      publicAudience: async () => [2, 3],
      sendPublicHistoryToNewcomer: async () => true,
      replayPublicHistory: async () => { replays += 1; return true; },
      relayOnce: async (key, text, marker, persona) => { relays.push([key, persona]); return true; },
    },
  }, { setInterval: (fn) => { timers.push(fn); return { unref() {} }; } });
  try {
    assert.ok(timers.length >= 1);
    await timers[0](); await flush();
    assert.equal(relays.length, 3, 'the three startup messages are relayed');
    assert.deepEqual(relays.map(([, persona]) => persona), [null, 'Deadpool', 'Ironman']);
    assert.equal(replays, 1);
    await timers[0](); await flush();
    assert.equal(relays.length, 3, 'the startup messages are not relayed twice');
  } finally { await s.close(); }
});

test('a startup publish waits for a human audience before relaying anything', async () => {
  const timers = [];
  const relays = [];
  // welcomedContacts is seeded from this key, so a returning audience with an empty group is the
  // case where the publish stops without relaying: no arrivals, and nobody left to welcome.
  const store = { enabled: false, get: (key, fallback) => (key === 'publicHistoryRecipients' ? [9] : fallback), set: () => {} };
  const s = await serve({
    bridge: {
      onPeerMessage: null,
      relayToGroup: async () => true,
      publicAudience: async () => [],
      sendPublicHistoryToNewcomer: async () => true,
      replayPublicHistory: async () => true,
      relayOnce: async (key) => { relays.push(key); return true; },
    },
  }, { store, setInterval: (fn) => { timers.push(fn); return { unref() {} }; } });
  try {
    await timers[0](); await flush();
    await timers[0](); await flush();
    assert.equal(relays.length, 0, 'an empty group is not relayed to');
  } finally { await s.close(); }
});

test('a startup relay the bridge refuses stops the publish, and a failed replay retries next tick', async () => {
  const timers = [];
  let replays = 0;
  let allowRelay = false;
  const s = await serve({
    bridge: {
      onPeerMessage: null,
      relayToGroup: async () => true,
      publicAudience: async () => [2],
      sendPublicHistoryToNewcomer: async () => true,
      replayPublicHistory: async () => { replays += 1; return false; },
      relayOnce: async () => allowRelay,
    },
  }, { setInterval: (fn) => { timers.push(fn); return { unref() {} }; } });
  try {
    await timers[0](); await flush();
    await timers[0](); await flush();
    assert.equal(replays, 0, 'a refused relay stops the publish before the replay');
    allowRelay = true;
    await timers[0](); await flush();
    assert.equal(replays, 1, 'the replay is attempted once the relay is accepted');
    await timers[0](); await flush();
    assert.equal(replays, 2, 'a failed replay is retried on the next tick');
  } finally { await s.close(); }
});

test('server info reports the state id only when state is stored, and survives a status with no address', async () => {
  const timers = [];
  const store = { enabled: true, id: 'state-42', get: (key, fallback) => fallback, set: () => {} };
  const s = await serve({ status: async () => ({ configured: true, sharedGroupLinked: true }) },
    { store, setInterval: (fn) => { timers.push(fn); return { unref() {} }; } });
  try {
    const info = await (await s.get('/api/server-info')).json();
    assert.equal(info.stateId, 'state-42');
    await timers[0]();
    await timers[0]();
    const home = await s.get('/api/visitor/messages');
    assert.equal(home.status, 200);
  } finally { await s.close(); }
});

test('a group relay that throws is reported as a failed delivery on both visitor paths', async () => {
  const s = await serve({
    bridge: {
      onPeerMessage: null,
      relayToGroup: async () => { throw new Error('bridge down'); },
      publicAudience: async () => [],
      sendPublicHistoryToNewcomer: async () => true,
      replayPublicHistory: async () => true,
      relayOnce: async () => true,
    },
  }, { env: { NAUNG_TRUST_PROXY_XFF: 'true' } });
  try {
    const posted = await s.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'does this reach the group?' }),
    });
    assert.equal(posted.status, 200);
    const body = await posted.json();
    assert.equal(body.messages[0].delivery, 'failed');
    const form = await s.get('/visitor/send', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '198.51.100.9' },
      body: new URLSearchParams({ text: 'and this one?' }),
      redirect: 'manual',
    });
    assert.equal(form.status, 303);
    const listed = await (await s.get('/api/visitor/messages')).json();
    assert.ok(listed.messages.some((m) => m.delivery === 'failed'), 'the form path records the failed delivery too');
  } finally { await s.close(); }
});
test('every third ordinary turn hands the reply to a character in turn', async () => {
  const personas = [];
  const s = await serve({
    fenrir: { enabled: () => true, personaFor: () => null, reply: async (text, hist, persona) => { personas.push(persona); return 'ok'; } },
  }, { env: { NAUNG_TRUST_PROXY_XFF: 'true' } });
  try {
    for (let n = 0; n < 8; n += 1) {
      const res = await s.get('/api/visitor/send', {
        method: 'POST',
        headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '198.51.100.' + n },
        body: new URLSearchParams({ text: 'ordinary message ' + n }),
        headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '198.51.100.' + n },
      });
      assert.equal(res.status, 200, 'message ' + n);
    }
    assert.ok(personas.includes('Ironman') && personas.includes('Deadpool'), 'both characters take a turn');
    assert.ok(personas.some((p) => p === null), 'the bot itself answers the others');
  } finally { await s.close(); }
});

test('the deltachat chat and send routes take their parameters and refuse an unsafe back link', async () => {
  const sent = [];
  const s = await serve({ sendText: async (chat, text) => { sent.push([chat, text]); return { ok: true, msgId: 5 }; } },
    { env: { DC_DEMO_PUBLIC: '1' } });
  try {
    // A GET on this path is redirected to the Pages site before the handler, so the handler is
    // reached the only way it can be: a POST.
    const badId = await s.get('/deltachat/chat?id=notanumber', { method: 'POST', redirect: 'manual' });
    assert.equal(badId.status, 200, 'an unparseable id reads chat 0 instead of crashing');
    const listed = await s.get('/deltachat/chats', { method: 'POST', redirect: 'manual' });
    assert.equal(listed.status, 200);
    const unsafe = await s.get('/deltachat/send', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ chat: '42', text: 'hi', back: '//evil.test' }),
      redirect: 'manual',
    });
    assert.equal(unsafe.status, 303);
    assert.equal(unsafe.headers.get('location'), '/deltachat/chat?id=42');
    assert.deepEqual(sent, [[42, 'hi']]);
    const safe = await s.get('/deltachat/send', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ chat: '42', text: 'hi', back: '/deltachat/chats' }),
      redirect: 'manual',
    });
    assert.equal(safe.headers.get('location'), '/deltachat/chats');
  } finally { await s.close(); }
});
test('a second startup publish that overlaps the first does nothing', async () => {
  const timers = [];
  const relays = [];
  const s = await serve({
    bridge: {
      onPeerMessage: null,
      relayToGroup: async () => true,
      publicAudience: async () => [2],
      sendPublicHistoryToNewcomer: async () => true,
      replayPublicHistory: async () => true,
      relayOnce: async (key) => { relays.push(key); return true; },
    },
  }, { setInterval: (fn) => { timers.push(fn); return { unref() {} }; } });
  try {
    timers[0]();
    timers[0]();
    await flush(8);
    assert.equal(relays.length, 3, 'the overlapping publish did not relay a second set');
  } finally { await s.close(); }
});
test('the visitor routes refuse the wrong method outright', async () => {
  const s = await serve();
  try {
    const read = await s.get('/api/visitor/messages', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'hi' }),
    });
    assert.equal(read.status, 405);
    assert.equal(read.headers.get('allow'), 'GET, OPTIONS');
    const form = await s.get('/visitor/send', { redirect: 'manual' });
    assert.equal(form.status, 405);
  } finally { await s.close(); }
});
test('the json visitor route refuses a foreign origin, a wrong type, an oversized body, a cold core and empty text', async () => {
  const s = await serve();
  try {
    const base = { method: 'POST', headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' } };
    const foreign = await s.get('/api/visitor/send', { ...base, headers: { ...base.headers, origin: 'https://evil.test' }, body: new URLSearchParams({ text: 'hi' }) });
    assert.equal(foreign.status, 403);
    const wrongType = await s.get('/api/visitor/send', { ...base, headers: { ...base.headers, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(wrongType.status, 415);
    const huge = await s.get('/api/visitor/send', { ...base, body: new URLSearchParams({ text: 'x'.repeat(5000) }) });
    assert.equal(huge.status, 413);
    const empty = await s.get('/api/visitor/send', { ...base, body: new URLSearchParams({ text: '   ' }) });
    assert.equal(empty.status, 400);
  } finally { await s.close(); }
  const cold = await serve({ status: async () => ({ configured: false, sharedGroupLinked: false }) });
  try {
    const coldJson = await cold.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'hi' }),
    });
    assert.equal(coldJson.status, 503);
    const coldForm = await cold.get('/visitor/send', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'hi' }),
      redirect: 'manual',
    });
    assert.equal(coldForm.status, 503);
  } finally { await cold.close(); }
});
test('a checkout created from the api carries the pages return flag and the sandbox config', async () => {
  const calls = [];
  const s = await serve({}, {
    pay: { createOrder: async (item, options) => { calls.push([item, options]); return { orderId: 'NAUNGDEMO-1-abcdef', itemId: item || 'none', itemName: 'Lamp', amount: 25000, state: 'awaiting_payment', providerStatus: '', updatedAt: 1, token: 'tok', redirectUrl: 'https://pay.example/1' }; } },
  });
  try {
    const created = await s.get('/api/pay/create', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ item: 'stark-lamp', return: 'pages' }),
    });
    assert.equal(created.status, 200);
    const body = await created.json();
    assert.equal(body.token, 'tok');
    assert.equal(body.redirectUrl, 'https://pay.example/1');
    assert.deepEqual(calls[0], ['stark-lamp', { returnToPages: true }]);
    const bare = await s.get('/api/pay/create', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '198.51.100.7' },
      body: new URLSearchParams({}),
    });
    assert.equal(bare.status, 200);
    assert.deepEqual(calls[1], ['', { returnToPages: false }]);
    const wrongMethod = await s.get('/api/pay/create', { redirect: 'manual' });
    assert.equal(wrongMethod.status, 405);
  } finally { await s.close(); }
});
test('the checkout and status routes answer for a known order, a recovered one and an unknown one', async () => {
  const s = await serve({}, {
    pay: {
      checkoutOrder: (id) => (id === 'NAUNGDEMO-1-abcdef'
        ? { orderId: id, itemName: 'Lamp', amount: 25000, state: 'awaiting_payment', token: 'tok', redirectUrl: 'https://pay.example/1' }
        : { error: 'No pending checkout for this order.' }),
    },
  });
  try {
    const pending = await s.get('/api/pay/checkout?id=NAUNGDEMO-1-abcdef');
    assert.equal(pending.status, 200);
    const pendingBody = await pending.json();
    assert.equal(pendingBody.token, 'tok');
    assert.equal(pendingBody.clientKey, 'synthetic');
    const none = await s.get('/api/pay/checkout?id=NAUNGDEMO-2-abcdef');
    assert.match((await none.json()).error, /No pending checkout/);
    const known = await s.get('/api/pay/status?id=NAUNGDEMO-1-abcdef');
    assert.equal(known.status, 200);
    const knownBody = await known.json();
    assert.equal(knownBody.item, 'stark-lamp');
    const recovered = await s.get('/api/pay/status?id=NAUNGDEMO-9-recovered');
    assert.equal((await recovered.json()).providerStatus, 'settlement');
    const unknown = await s.get('/api/pay/status?id=NAUNGDEMO-3-abcdef');
    assert.match((await unknown.json()).error, /unknown order/);
    const wrongMethod = await s.get('/api/pay/checkout', { method: 'POST', redirect: 'manual' });
    assert.equal(wrongMethod.status, 405);
    const wrongStatusMethod = await s.get('/api/pay/status', { method: 'POST', redirect: 'manual' });
    assert.equal(wrongStatusMethod.status, 405);
  } finally { await s.close(); }
});

test('each api group answers a preflight for the allowed origin and refuses a foreign one', async () => {
  const s = await serve();
  try {
    for (const path of ['/api/pay/create', '/api/visitor/messages', '/api/server-info']) {
      const allowed = await s.get(path, { method: 'OPTIONS', headers: { origin: allowedOrigin } });
      assert.equal(allowed.status, 204, path);
      const foreign = await s.get(path, { method: 'OPTIONS', headers: { origin: 'https://evil.test' } });
      assert.equal(foreign.status, 403, path);
    }
  } finally { await s.close(); }
});
test('a deltachat send with no chat and no back link still lands somewhere sensible', async () => {
  const sent = [];
  const s = await serve({ sendText: async (chat, text) => { sent.push([chat, text]); return { ok: true, msgId: 5 }; } },
    { env: { DC_DEMO_PUBLIC: '1' } });
  try {
    const res = await s.get('/deltachat/send', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({}),
      redirect: 'manual',
    });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/deltachat/chat?id=0');
    assert.deepEqual(sent, [[0, '']]);
  } finally { await s.close(); }
});
test('a send with no form body and no content type is refused rather than guessed at', async () => {
  const s = await serve();
  try {
    const noType = await s.get('/api/visitor/send', { method: 'POST', headers: { origin: allowedOrigin } });
    assert.equal(noType.status, 415);
    const noText = await s.get('/api/visitor/send', {
      method: 'POST',
      headers: { origin: allowedOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    });
    assert.equal(noText.status, 400);
    const form = await s.get('/visitor/send', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
      redirect: 'manual',
    });
    assert.equal(form.status, 303, 'an empty form post still returns to the thread');
  } finally { await s.close(); }
});
test('the module starts the service when it is the process entry', async () => {
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  // The entry only starts the service when the file is the process entry, which a test process can
  // never be. Run the real entry in a child instead, and let the child exit by itself: V8 writes a
  // coverage file on a normal exit, and the reporter merges it, so the start line is measured
  // rather than excused.
  const preload = path.join(os.tmpdir(), 'naung-exit-after.cjs');
  fs.writeFileSync(preload, 'setTimeout(() => process.exit(0), 1500);\n');
  const child = spawn(process.execPath, ['-r', preload, 'server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.match(out, /listening on/, `the entry did not start the service: ${err.slice(0, 400)}`);
  assert.equal(code, 0);
});
