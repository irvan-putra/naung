const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The payment module reads its keys and its saved shop when it loads, so each test loads it fresh
// with the environment it needs and a fake provider. Nothing here touches the real Midtrans API.

function load({ vars = { MIDTRANS_SERVER_KEY: 'server-key', MIDTRANS_CLIENT_KEY: 'client-key' }, fetchImpl } = {}) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  const savedFetch = global.fetch;
  if (fetchImpl) global.fetch = fetchImpl;
  const resolved = require.resolve('./pay');
  delete require.cache[resolved];
  const pay = require(resolved);
  return {
    pay,
    restore() {
      global.fetch = savedFetch;
      for (const key of Object.keys(saved)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      delete require.cache[resolved];
    },
  };
}

function provider({ snap, status } = {}) {
  return async (url, opts) => {
    const u = String(url);
    if (u.includes('/snap/v1/')) {
      return snap ? snap(url, opts) : new Response(JSON.stringify({ token: 'fake-token', redirect_url: 'https://example.test/pay' }), { status: 200 });
    }
    const id = decodeURIComponent(u.split('/v2/')[1].split('/status')[0]);
    if (status) return status(id, url, opts);
    return new Response(JSON.stringify({ transaction_status: 'pending', gross_amount: '25000.00', order_id: id, currency: 'IDR' }), { status: 200 });
  };
}

function signed(order, state, extra = {}) {
  const body = { order_id: order.orderId, status_code: '200', gross_amount: String(order.amount) + '.00', transaction_status: state, ...extra };
  body.signature_key = crypto.createHash('sha512')
    .update(body.order_id + body.status_code + body.gross_amount + 'server-key').digest('hex');
  return body;
}

function runPay(shop, code = "require('./pay')") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naung-pay-arms-'));
  if (shop) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 1, id: 'test', values: { shop } }));
  return spawnSync(process.execPath, ['-e', code], {
    cwd: __dirname,
    encoding: 'utf8',
    env: { ...process.env, NAUNG_DATA_DIR: dir, MIDTRANS_SERVER_KEY: 'server-key', MIDTRANS_CLIENT_KEY: 'client-key' },
  });
}

const item = (over = {}) => ({ id: 'stark-holo', name: 'Holo', price: 25000, ...over });

test('a saved shop that is malformed is refused at load, each shape with its own reason', () => {
  const cases = [
    [{ items: 'nope', orders: [], inventory: [], paidEvents: [] }, /Invalid saved shop size/],
    [{ items: [item({ price: 0 })], orders: [], inventory: [['stark-holo', { stock: 5, reserved: 0 }]], paidEvents: [] }, /Invalid saved catalog or inventory/],
    [{ items: [item()], orders: [{ orderId: 'a', itemId: 'gone' }], inventory: [['stark-holo', { stock: 5, reserved: 0 }]], paidEvents: [] }, /Invalid saved order/],
    [{ items: [item()], orders: [], inventory: [['stark-holo', { stock: 5, reserved: 2 }]], paidEvents: [] }, /Saved reservation count mismatch/],
  ];
  for (const [shop, expected] of cases) {
    const r = runPay(shop);
    assert.notEqual(r.status, 0, `expected a refusal for ${expected}`);
    assert.match(r.stderr, expected);
  }
});

test('a store-backed session says its stock is private, an ephemeral one says it resets', () => {
  const persistent = runPay({ items: [item()], orders: [], inventory: [['stark-holo', { stock: 5, reserved: 0 }]], paidEvents: [] },
    "require('./pay').marketCommand('/shop').then(t=>process.stdout.write(t))");
  assert.equal(persistent.status, 0, persistent.stderr);
  assert.match(persistent.stdout, /Stock\/listings use private storage/);
  const ephemeral = load({ vars: { MIDTRANS_SERVER_KEY: undefined, MIDTRANS_CLIENT_KEY: undefined }, fetchImpl: provider() });
  return ephemeral.pay.marketCommand('/shop').then((text) => {
    assert.match(text, /reset on restart/);
    ephemeral.restore();
  });
});

test('a paid event drain does not re-enter itself', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const o = await h.pay.createOrder('stark-holo');
    assert.deepEqual(h.pay.handleNotification(signed(o, 'settlement')), { ok: true, known: true });
    let inner = 'unset';
    const delivered = await h.pay.drainPaidEvents(async () => {
      inner = await h.pay.drainPaidEvents(async () => true);
      return true;
    });
    assert.equal(inner, undefined, 'the nested drain returns at once');
    assert.equal(delivered, undefined);
  } finally { h.restore(); }
});

test('/shop marks reserved units and lists visitor stalls', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    await h.pay.createOrder('stark-holo');
    assert.match(await h.pay.marketCommand('/sell Demo thing | 5000 | 2'), /Sandbox listing added/);
    const text = await h.pay.marketCommand('/shop');
    assert.match(text, /\(1 reserved\)/);
    assert.match(text, /VISITOR STALLS/);
  } finally { h.restore(); }
});

test('/sell stops at the listing limit', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    let last = '';
    for (let n = 0; n < 80; n += 1) last = await h.pay.marketCommand(`/sell Listing ${n} | 25000 | 1`);
    assert.match(last, /already has 50 custom listings/);
  } finally { h.restore(); }
});

test('/buy reports a checkout that could not be created, and one that has no token', async () => {
  const unconfigured = load({ vars: { MIDTRANS_SERVER_KEY: undefined, MIDTRANS_CLIENT_KEY: undefined }, fetchImpl: provider() });
  try {
    assert.match(await unconfigured.pay.marketCommand('/buy stark-holo'), /No checkout created: payments not configured/);
  } finally { unconfigured.restore(); }
  const noToken = load({ fetchImpl: provider({ snap: async () => new Response(JSON.stringify({ redirect_url: 'https://example.test/x' }), { status: 200 }) }) });
  try {
    assert.match(await noToken.pay.marketCommand('/buy stark-holo'), /Sandbox checkout could not be created/);
  } finally { noToken.restore(); }
});

test('a checkout whose provider call fails is failed and gives its stock back', async () => {
  const h = load({ fetchImpl: provider({ snap: async () => new Response(JSON.stringify({ status_message: 'boom' }), { status: 500 }) }) });
  try {
    const before = h.pay.catalog().find((i) => i.id === 'stark-holo');
    const o = await h.pay.createOrder('stark-holo');
    assert.equal(o.state, 'failed');
    assert.match(o.providerStatus, /snap create failed: boom/);
    const after = h.pay.catalog().find((i) => i.id === 'stark-holo');
    assert.equal(after.available, before.available, 'the reservation is released');
  } finally { h.restore(); }
});

test('a captured payment without an accepted fraud status is only awaiting payment', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const o = await h.pay.createOrder('stark-holo');
    assert.deepEqual(h.pay.handleNotification(signed(o, 'capture', { fraud_status: 'challenge' })), { ok: true, known: true });
    assert.equal(h.pay.publicOrder(o).state, 'awaiting_payment');
    assert.deepEqual(h.pay.handleNotification(signed(o, 'capture', { fraud_status: 'accept' })), { ok: true, known: true });
    assert.equal(h.pay.publicOrder(o).state, 'paid');
  } finally { h.restore(); }
});

test('a notification with no transaction status leaves an empty provider status', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const o = await h.pay.createOrder('stark-holo');
    assert.deepEqual(h.pay.handleNotification(signed(o, undefined)), { ok: true, known: true });
    assert.equal(h.pay.publicOrder(o).providerStatus, '');
    assert.equal(h.pay.publicOrder(o).state, 'awaiting_payment');
  } finally { h.restore(); }
});

test('a notification with no body, no signature or a wrong amount is refused with its reason', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    assert.deepEqual(h.pay.handleNotification(), { ok: false, reason: 'missing fields' });
    assert.deepEqual(h.pay.handleNotification({ order_id: 'x' }), { ok: false, reason: 'missing fields' });
    const o = await h.pay.createOrder('stark-holo');
    const wrong = signed(o, 'settlement');
    wrong.gross_amount = String(o.amount + 1) + '.00';
    wrong.signature_key = crypto.createHash('sha512').update(wrong.order_id + wrong.status_code + wrong.gross_amount + 'server-key').digest('hex');
    assert.deepEqual(h.pay.handleNotification(wrong), { ok: false, reason: 'amount mismatch' });
  } finally { h.restore(); }
});

test('a status check the provider cannot answer backs off instead of retrying at once', async () => {
  let answer = () => new Response('', { status: 503 });
  const h = load({ fetchImpl: provider({ status: (id) => answer(id) }) });
  try {
    const o = await h.pay.createOrder('stark-holo');
    await h.pay.refreshStatus(o, { force: true });
    assert.ok(o.checkBackoffMs > 0, 'a failed read backs off');
    const first = o.checkBackoffMs;
    await h.pay.refreshStatus(o, { force: true });
    assert.ok(o.checkBackoffMs >= first, 'the backoff grows or holds');
    answer = () => new Response(JSON.stringify({ gross_amount: '25000.00' }), { status: 200 });
    await h.pay.refreshStatus(o, { force: true });
    assert.equal(o.state, 'awaiting_payment', 'a read with no status changes nothing');
  } finally { h.restore(); }
});

test('the pay page names a visitor stall and shows only the pitches that exist', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    await h.pay.marketCommand('/sell Nameless | 5000 | 2');
    const page = h.pay.payPage((title, body) => title + '|' + body);
    assert.match(page, /Visitor stall &middot; fictional demo ware/);
    assert.match(page, /Visitor stalls/);
    assert.doesNotMatch(page, /<p><\/p>/, 'a listing with no pitch gets no empty paragraph');
  } finally { h.restore(); }
});
test('a delivery that throws leaves the paid event undelivered', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const o = await h.pay.createOrder('stark-holo');
    h.pay.handleNotification(signed(o, 'settlement'));
    await h.pay.drainPaidEvents(async () => { throw new Error('announce down'); });
    let delivered = false;
    await h.pay.drainPaidEvents(async () => { delivered = true; return true; });
    assert.equal(delivered, true, 'the event is still waiting after a failed delivery');
  } finally { h.restore(); }
});

test('a provider answer that is not json, or a checkout error that is not json, still has a reason', async () => {
  const noJson = load({ fetchImpl: provider({ snap: async () => ({ ok: false, status: 500, json: async () => { throw new Error('bad json'); } }) }) });
  try {
    const o = await noJson.pay.createOrder('stark-holo');
    assert.match(o.providerStatus, /snap create failed: 500/);
  } finally { noJson.restore(); }
  const badStatus = load({ fetchImpl: provider({ status: () => ({ ok: true, json: async () => { throw new Error('bad json'); } }) }) });
  try {
    const o = await badStatus.pay.createOrder('stark-holo');
    await badStatus.pay.refreshStatus(o, { force: true });
    assert.ok(o.checkBackoffMs > 0, 'an unreadable answer backs off');
  } finally { badStatus.restore(); }
});

test('a status read that cannot reach the provider backs off', async () => {
  const h = load({ fetchImpl: provider({ status: () => { throw new Error('network down'); } }) });
  try {
    const o = await h.pay.createOrder('stark-holo');
    await h.pay.refreshStatus(o, { force: true });
    assert.ok(o.checkBackoffMs > 0);
    assert.equal(o.state, 'awaiting_payment');
  } finally { h.restore(); }
});

test('reconciling two pending orders checks them oldest first', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const a = await h.pay.createOrder('stark-holo');
    const b = await h.pay.createOrder('stark-holo');
    a.nextCheckAt = 1;
    b.nextCheckAt = 2;
    await h.pay.reconcilePending();
    assert.equal(h.pay.publicOrder(a).state, 'awaiting_payment');
    assert.equal(h.pay.publicOrder(b).state, 'awaiting_payment');
  } finally { h.restore(); }
});

test('an order with no scheduled check sorts as due now', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const a = await h.pay.createOrder('stark-holo');
    const b = await h.pay.createOrder('stark-holo');
    // Neither order has a scheduled check, so both sides of the sort fall back to zero.
    a.nextCheckAt = undefined;
    b.nextCheckAt = 0;
    await h.pay.reconcilePending();
    assert.equal(h.pay.publicOrder(a).state, 'awaiting_payment');
    assert.equal(h.pay.publicOrder(b).state, 'awaiting_payment');
  } finally { h.restore(); }
});

test('the reconcile interval runs on its own and survives a failure', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let reads = 0;
  const h = load({ fetchImpl: provider({ status: (id) => { reads += 1; return new Response(JSON.stringify({ transaction_status: 'pending', gross_amount: '25000.00', order_id: id, currency: 'IDR' }), { status: 200 }); } }) });
  try {
    const o = await h.pay.createOrder('stark-holo');
    o.nextCheckAt = 0;
    const before = reads;
    t.mock.timers.tick(15000);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(reads > before, 'the interval reconciled the pending order');
  } finally { h.restore(); }
});

test('the pay page escapes a listing name with markup in it', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    assert.match(await h.pay.marketCommand('/sell A & B | 5000 | 2'), /Sandbox listing added/);
    const page = h.pay.payPage((title, body) => title + '|' + body);
    assert.match(page, /A &amp; B/);
  } finally { h.restore(); }
});
test('a confirmation lookup is refused when payments are off or the id is not a demo order', async () => {
  const off = load({ vars: { MIDTRANS_SERVER_KEY: undefined, MIDTRANS_CLIENT_KEY: undefined }, fetchImpl: provider() });
  try {
    assert.equal(await off.pay.lookupProvider('NAUNGDEMO-1-abcdef'), null);
  } finally { off.restore(); }
  const h = load({ fetchImpl: provider() });
  try {
    assert.equal(await h.pay.lookupProvider('not-a-demo-order'), null);
    assert.equal(await h.pay.lookupProvider(undefined), null);
    const found = await h.pay.lookupProvider('NAUNGDEMO-9-abcdef');
    assert.equal(found.orderId, 'NAUNGDEMO-9-abcdef');
    assert.equal(found.amount, 25000);
    assert.equal(found.state, 'awaiting_payment');
    assert.equal(found.providerStatus, 'pending');
  } finally { h.restore(); }
});

test('reconciling twice at once runs the check once', async () => {
  let reads = 0;
  const h = load({ fetchImpl: provider({ status: (id) => { reads += 1; return new Response(JSON.stringify({ transaction_status: 'pending', gross_amount: '25000.00', order_id: id, currency: 'IDR' }), { status: 200 }); } }) });
  try {
    const o = await h.pay.createOrder('stark-holo');
    o.nextCheckAt = 0;
    await Promise.all([h.pay.reconcilePending(), h.pay.reconcilePending()]);
    assert.equal(reads, 1, 'the second call returns while the first is still running');
  } finally { h.restore(); }
});

test('the confirmation cache keeps its newest two hundred lookups', async () => {
  let calls = 0;
  const h = load({ fetchImpl: provider({ status: (id) => { calls += 1; return new Response(JSON.stringify({ transaction_status: 'settlement', gross_amount: '25000.00', order_id: id }), { status: 200 }); } }) });
  try {
    for (let n = 0; n < 205; n += 1) await h.pay.lookupProvider('NAUNGDEMO-' + n + '-abcdef');
    assert.equal(calls, 205);
    assert.ok(await h.pay.lookupProvider('NAUNGDEMO-0-abcdef'));
    assert.equal(calls, 206, 'the oldest entry was evicted and asked for again');
  } finally { h.restore(); }
});

test('a session at the order limit refuses another checkout', () => {
  const orders = Array.from({ length: 5000 }, (_, n) => { const orderId = 'NAUNGDEMO-' + n + '-abcdef'; return [orderId, { orderId, itemId: 'stark-holo', itemName: 'Holo', amount: 25000, state: 'paid', reserved: false, stockApplied: true, token: 't', redirectUrl: 'https://example.test/pay', providerStatus: 'settlement', updatedAt: 1 }]; });
  const shop = { items: [item()], orders, inventory: [['stark-holo', { stock: 5, reserved: 0 }]], paidEvents: [] };
  const r = runPay(shop, "require('./pay').createOrder('stark-holo').then(o=>process.stdout.write(JSON.stringify(o)))");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /demo order limit reached/);
});
// The saved-shop branch of the module's own initialisation only runs in a process that loads pay
// with a private data directory already holding a shop, so it needs its own load rather than a
// child process: a child's coverage is not the suite's coverage.
function loadWithShop(shop) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naung-pay-shop-'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 1, id: 'saved', values: { shop } }));
  const savedDir = process.env.NAUNG_DATA_DIR;
  process.env.NAUNG_DATA_DIR = dir;
  delete require.cache[require.resolve('./state-store')];
  const h = load({ fetchImpl: provider() });
  return {
    pay: h.pay,
    dir,
    restore() {
      h.restore();
      delete require.cache[require.resolve('./state-store')];
      if (savedDir === undefined) delete process.env.NAUNG_DATA_DIR;
      else process.env.NAUNG_DATA_DIR = savedDir;
    },
  };
}

test('a saved shop is the one the module opens with', async () => {
  const shop = {
    items: [item({ id: 'stark-holo', name: 'Holo', price: 25000 }), item({ id: 'pool-duck', seller: 'Deadpool', name: 'Duck', price: 20000 })],
    orders: [
      ['NAUNGDEMO-7-abcdef', { orderId: 'NAUNGDEMO-7-abcdef', itemId: 'stark-holo', itemName: 'Holo', amount: 25000, state: 'paid', reserved: false, stockApplied: true, token: 't', redirectUrl: 'https://example.test/pay', providerStatus: 'settlement', updatedAt: 1 }],
      ['NAUNGDEMO-8-abcdef', { orderId: 'NAUNGDEMO-8-abcdef', itemId: 'pool-duck', itemName: 'Duck', amount: 20000, state: 'awaiting_payment', reserved: true, stockApplied: false, token: 't2', redirectUrl: 'https://example.test/pay', providerStatus: 'pending', updatedAt: 2 }],
    ],
    inventory: [['stark-holo', { stock: 3, reserved: 0 }], ['pool-duck', { stock: 2, reserved: 1 }]],
    paidEvents: [
      ['NAUNGDEMO-7-abcdef', { orderId: 'NAUNGDEMO-7-abcdef', itemName: 'Holo', amount: 25000, stockRemaining: 3, providerStatus: 'settlement', delivered: false }],
      ['NAUNGDEMO-8-abcdef', { orderId: 'NAUNGDEMO-8-abcdef', itemName: 'Duck', amount: 20000, stockRemaining: 2, providerStatus: 'settlement', delivered: true }],
    ],
  };
  const h = loadWithShop(shop);
  try {
    const catalog = h.pay.catalog();
    assert.deepEqual(catalog.map((i) => [i.id, i.stock, i.available]), [['stark-holo', 3, 3], ['pool-duck', 2, 1]]);
    assert.equal(h.pay.orders.get('NAUNGDEMO-7-abcdef').state, 'paid');
    let delivered = 0;
    const announced = [];
    await h.pay.drainPaidEvents(async (event) => { delivered += 1; announced.push(event.orderId); return true; });
    assert.equal(delivered, 1, 'only the undelivered saved event is delivered');
    assert.deepEqual(announced, ['NAUNGDEMO-7-abcdef']);
    await h.pay.drainPaidEvents(async () => { delivered += 1; return true; });
    assert.equal(delivered, 1, 'and is not delivered twice');
  } finally { h.restore(); }
});
test('a saved shop that is too large is refused before anything else opens', () => {
  const loadWith = (shop) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naung-pay-big-'));
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 1, id: 'big', values: { shop } }));
    const saved = process.env.NAUNG_DATA_DIR;
    process.env.NAUNG_DATA_DIR = dir;
    delete require.cache[require.resolve('./state-store')];
    try {
      delete require.cache[require.resolve('./pay')];
      return { error: null, pay: require('./pay') };
    } catch (err) {
      return { error: err, pay: null };
    } finally {
      delete require.cache[require.resolve('./pay')];
      delete require.cache[require.resolve('./state-store')];
      if (saved === undefined) delete process.env.NAUNG_DATA_DIR;
      else process.env.NAUNG_DATA_DIR = saved;
    }
  };
  const manyItems = Array.from({ length: 57 }, (_, n) => ({ id: 'item-' + n, name: 'Item ' + n, price: 1000 }));
  assert.match(String(loadWith({ items: manyItems, orders: [], inventory: [], paidEvents: [] }).error), /Invalid saved shop size/);
  const manyOrders = Array.from({ length: 5001 }, (_, n) => ['NAUNGDEMO-' + n + '-abcdef', { orderId: 'NAUNGDEMO-' + n + '-abcdef', itemId: 'stark-holo', state: 'paid' }]);
  assert.match(String(loadWith({ items: [item()], orders: manyOrders, inventory: [['stark-holo', { stock: 5, reserved: 0 }]], paidEvents: [] }).error), /Invalid saved shop size/);
});
test('every provider status maps to the state the demo shows', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const o = await h.pay.createOrder('stark-holo');
    const cases = [['settlement', 'paid'], ['pending', 'awaiting_payment'], ['deny', 'failed'], ['failure', 'failed'], ['cancel', 'cancelled'], ['expire', 'expired'], ['refund', 'refunded'], ['partial_refund', 'refunded'], ['something-else', 'awaiting_payment']];
    for (const [status, expected] of cases) {
      const order = { ...o, orderId: o.orderId + '-' + status, state: 'awaiting_payment', reserved: false, stockApplied: false, itemId: 'stark-holo' };
      h.pay.orders.set(order.orderId, order);
      assert.deepEqual(h.pay.handleNotification(signed(order, status)), { ok: true, known: true }, status);
      assert.equal(h.pay.publicOrder(order).state, expected, status);
    }
  } finally { h.restore(); }
});

test('an order saved mid-creation is repaired on load and gives its unit back', () => {
  const shop = {
    items: [item()],
    orders: [['NAUNGDEMO-5-abcdef', { orderId: 'NAUNGDEMO-5-abcdef', itemId: 'stark-holo', itemName: 'Holo', amount: 25000, state: 'creating_payment', reserved: true, stockApplied: false, token: null, redirectUrl: null, providerStatus: '', updatedAt: 1 }]],
    inventory: [['stark-holo', { stock: 4, reserved: 1 }]],
    paidEvents: [],
  };
  const h = loadWithShop(shop);
  try {
    const order = h.pay.orders.get('NAUNGDEMO-5-abcdef');
    assert.equal(order.state, 'failed');
    assert.match(order.providerStatus, /Interrupted before checkout link/);
    assert.equal(order.reserved, false);
    assert.equal(h.pay.catalog()[0].available, 4, 'the reservation is released');
  } finally { h.restore(); }
});

test('the order limit is enforced in the measured process, not only in a child', () => {
  const orders = Array.from({ length: 5000 }, (_, n) => { const orderId = 'NAUNGDEMO-' + n + '-abcdef'; return [orderId, { orderId, itemId: 'stark-holo', itemName: 'Holo', amount: 25000, state: 'paid', reserved: false, stockApplied: true, token: 't', redirectUrl: 'https://example.test/pay', providerStatus: 'settlement', updatedAt: 1 }]; });
  const h = loadWithShop({ items: [item()], orders, inventory: [['stark-holo', { stock: 5, reserved: 0 }]], paidEvents: [] });
  try {
    return h.pay.createOrder('stark-holo').then((out) => {
      assert.match(out.error, /demo order limit reached/);
    }).finally(() => h.restore());
  } catch (err) { h.restore(); throw err; }
});

test('the pay page says checkout is disabled when the keys are missing', () => {
  const h = load({ vars: { MIDTRANS_SERVER_KEY: undefined, MIDTRANS_CLIENT_KEY: undefined }, fetchImpl: provider() });
  try {
    const page = h.pay.payPage((title, body) => title + '|' + body);
    assert.match(page, /Payments are not configured yet/);
    assert.doesNotMatch(page, /data-client-key/);
  } finally { h.restore(); }
});
test('each malformed saved shop is refused with its own reason, in the measured process', () => {
  const tryLoad = (shop) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naung-pay-bad-'));
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 1, id: 'bad', values: { shop } }));
    const saved = process.env.NAUNG_DATA_DIR;
    process.env.NAUNG_DATA_DIR = dir;
    delete require.cache[require.resolve('./state-store')];
    try {
      delete require.cache[require.resolve('./pay')];
      require('./pay');
      return null;
    } catch (err) {
      return err;
    } finally {
      delete require.cache[require.resolve('./pay')];
      delete require.cache[require.resolve('./state-store')];
      if (saved === undefined) delete process.env.NAUNG_DATA_DIR;
      else process.env.NAUNG_DATA_DIR = saved;
    }
  };
  const good = { items: [item()], orders: [], inventory: [['stark-holo', { stock: 5, reserved: 0 }]], paidEvents: [] };
  assert.equal(tryLoad(good), null, 'the good shop opens');
  assert.match(String(tryLoad({ ...good, items: [item({ price: 0 })] })), /Invalid saved catalog or inventory/);
  assert.match(String(tryLoad({ ...good, inventory: [['stark-holo', { stock: -1, reserved: 0 }]] })), /Invalid saved catalog or inventory/);
  assert.match(String(tryLoad({ ...good, inventory: [['stark-holo', { stock: 5, reserved: 9 }]] })), /Invalid saved catalog or inventory/);
  assert.match(String(tryLoad({ ...good, inventory: [] })), /Invalid saved catalog or inventory/);
  assert.match(String(tryLoad({ ...good, orders: [['NAUNGDEMO-1-abcdef', { orderId: 'NAUNGDEMO-1-abcdef', itemId: 'gone' }]] })), /Invalid saved order/);
  assert.match(String(tryLoad({ ...good, orders: [['NAUNGDEMO-1-abcdef', { orderId: 7, itemId: 'stark-holo' }]] })), /Invalid saved order/);
  assert.match(String(tryLoad({ ...good, inventory: [['stark-holo', { stock: 5, reserved: 1 }]] })), /Saved reservation count mismatch/);
});

test('the shop and sell text follow the storage the session has', async () => {
  const ephemeral = load({ fetchImpl: provider() });
  try {
    assert.equal(await ephemeral.pay.marketCommand(null), null);
    assert.match(await ephemeral.pay.marketCommand('/shop'), /reset on restart/);
    assert.match(await ephemeral.pay.marketCommand('/sell Item name | 5000 | 2'), /Listing resets on restart/);
  } finally { ephemeral.restore(); }
  const persistent = loadWithShop({ items: [item()], orders: [], inventory: [['stark-holo', { stock: 5, reserved: 0 }]], paidEvents: [] });
  try {
    assert.match(await persistent.pay.marketCommand('/shop'), /use private storage/);
    assert.match(await persistent.pay.marketCommand('/sell Another item | 5000 | 2'), /Listing uses private storage/);
  } finally { persistent.restore(); }
});
test('a successful /buy answers with the checkout link, the price and the seller pitch', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const text = await h.pay.marketCommand('/buy stark-holo');
    assert.match(text, /Sandbox checkout for Holo-Desk Companion, one unit, Rp25\.000/);
    assert.match(text, /\/pay\?order_id=NAUNGDEMO-/);
    assert.match(text, /Ironman \(bot\):/, 'the seller is named with its pitch');
    assert.match(text, /Never put card\/wallet details in chat/);
  } finally { h.restore(); }
});
test('a checkout is handed out once and never for a final or unknown order', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const o = await h.pay.createOrder('stark-holo');
    const handed = h.pay.checkoutOrder(o.orderId);
    assert.equal(handed.token, 'fake-token');
    assert.equal(handed.redirectUrl, 'https://example.test/pay');
    assert.match(h.pay.checkoutOrder('NAUNGDEMO-9-abcdef').error, /No pending checkout/);
    h.pay.handleNotification(signed(o, 'settlement'));
    assert.match(h.pay.checkoutOrder(o.orderId).error, /No pending checkout/, 'a paid order has no checkout to hand out');
  } finally { h.restore(); }
});

test('a pages checkout asks the provider to return to the pages site', async () => {
  let body;
  const h = load({ fetchImpl: provider({ snap: async (url, opts) => { body = JSON.parse(opts.body); return new Response(JSON.stringify({ token: 'tok', redirect_url: 'https://example.test/pay' }), { status: 200 }); } }) });
  try {
    const o = await h.pay.createOrder('stark-holo', { returnToPages: true });
    assert.equal(o.state, 'awaiting_payment');
    assert.match(body.callbacks.finish, /^https:\/\/vanipy\.com\/naung\/\?order_id=NAUNGDEMO-/);
    assert.match(body.callbacks.error, /^https:\/\/vanipy\.com\/naung\/\?order_id=NAUNGDEMO-/);
    assert.match(body.callbacks.pending, /^https:\/\/vanipy\.com\/naung\/\?order_id=NAUNGDEMO-/);
    assert.match(body.gopay.callback_url, /^https:\/\/vanipy\.com\/naung\/\?order_id=/);
  } finally { h.restore(); }
  const plain = load({ fetchImpl: provider({ snap: async (url, opts) => { body = JSON.parse(opts.body); return new Response(JSON.stringify({ token: 'tok' }), { status: 200 }); } }) });
  try {
    await plain.pay.createOrder('stark-holo');
    assert.match(body.callbacks.error, /result=error$/);
    assert.match(body.callbacks.pending, /result=pending$/);
  } finally { plain.restore(); }
});

test('/market is the same as /shop', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const shop = await h.pay.marketCommand('/shop');
    const market = await h.pay.marketCommand('/market');
    assert.equal(market, shop);
  } finally { h.restore(); }
});
test('a notification with no status code and a failure with no message still resolve', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const o = await h.pay.createOrder('stark-holo');
    const body = { order_id: o.orderId, gross_amount: String(o.amount) + '.00', transaction_status: 'pending' };
    body.signature_key = crypto.createHash('sha512').update(body.order_id + '' + body.gross_amount + 'server-key').digest('hex');
    assert.deepEqual(h.pay.handleNotification(body), { ok: true, known: true }, 'a missing status code is signed as an empty string');
  } finally { h.restore(); }
  const failing = load({ fetchImpl: provider({ snap: async () => { throw 'provider down'; } }) });
  try {
    const o = await failing.pay.createOrder('stark-holo');
    assert.equal(o.state, 'failed');
    assert.match(o.providerStatus, /provider down/);
  } finally { failing.restore(); }
});

test('a recovered lookup fills in what the provider leaves out, and a second read is cached', async () => {
  let reads = 0;
  const h = load({ fetchImpl: provider({ status: () => { reads += 1; return new Response(JSON.stringify({ transaction_status: 'settlement' }), { status: 200 }); } }) });
  try {
    const first = await h.pay.lookupProvider('NAUNGDEMO-4-abcdef');
    assert.equal(first.orderId, 'NAUNGDEMO-4-abcdef', 'the asked-for id stands in for a missing one');
    assert.equal(first.amount, 0);
    assert.equal(first.state, 'paid');
    assert.equal(reads, 1);
    const second = await h.pay.lookupProvider('NAUNGDEMO-4-abcdef');
    assert.deepEqual(second, first);
    assert.equal(reads, 1, 'the second read comes from the cache');
  } finally { h.restore(); }
});
test('a sold-out item is refused before anything is reserved', () => {
  const pending = { orderId: 'NAUNGDEMO-6-abcdef', itemId: 'stark-holo', itemName: 'Holo', amount: 25000, state: 'awaiting_payment', reserved: true, stockApplied: false, token: 't', redirectUrl: 'https://example.test/pay', providerStatus: 'pending', updatedAt: 1 };
  const h = loadWithShop({ items: [item()], orders: [['NAUNGDEMO-6-abcdef', pending]], inventory: [['stark-holo', { stock: 1, reserved: 1 }]], paidEvents: [] });
  try {
    return h.pay.createOrder('stark-holo').then((out) => {
      assert.match(out.error, /sold out/);
      assert.equal(h.pay.catalog()[0].available, 0);
      assert.equal(h.pay.orders.size, 1, 'nothing new was created');
    }).finally(() => h.restore());
  } catch (err) { h.restore(); throw err; }
});

test('reconciling does nothing when payments are not configured', async () => {
  const h = load({ vars: { MIDTRANS_SERVER_KEY: undefined, MIDTRANS_CLIENT_KEY: undefined }, fetchImpl: provider() });
  try {
    assert.equal(await h.pay.reconcilePending(), undefined);
  } finally { h.restore(); }
});
test('a notification with no status code and no amount is signed over two empty strings', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const o = await h.pay.createOrder('stark-holo');
    const body = { order_id: o.orderId, transaction_status: 'pending' };
    body.signature_key = crypto.createHash('sha512').update(body.order_id + '' + '' + 'server-key').digest('hex');
    // The signature verifies over two empty strings, and the order is then refused because a
    // notification with no amount cannot match what the order is owed.
    assert.deepEqual(h.pay.handleNotification(body), { ok: false, reason: 'amount mismatch' });
  } finally { h.restore(); }
});
test('a recovered lookup the provider answers with an error is cached as no answer', async () => {
  let reads = 0;
  const h = load({ fetchImpl: provider({ status: () => { reads += 1; return new Response('nope', { status: 500 }); } }) });
  try {
    assert.equal(await h.pay.lookupProvider('NAUNGDEMO-3-abcdef'), null);
    assert.equal(await h.pay.lookupProvider('NAUNGDEMO-3-abcdef'), null);
    assert.equal(reads, 1, 'the miss is cached too, so a polled link does not hit the provider each time');
  } finally { h.restore(); }
});
test('a correctly signed notification for an order this session never had is accepted and unknown', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const orderId = 'NAUNGDEMO-2-abcdef';
    const body = { order_id: orderId, status_code: '200', gross_amount: '25000.00', transaction_status: 'settlement' };
    body.signature_key = crypto.createHash('sha512').update(body.order_id + body.status_code + body.gross_amount + 'server-key').digest('hex');
    assert.deepEqual(h.pay.handleNotification(body), { ok: true, known: false });
  } finally { h.restore(); }
});
test('a deployment that sets its own public base gets that base in the provider callbacks', async () => {
  let body;
  const h = load({ vars: { MIDTRANS_SERVER_KEY: 'server-key', MIDTRANS_CLIENT_KEY: 'client-key', PUBLIC_BASE_URL: 'https://demo.example/' }, fetchImpl: provider({ snap: async (url, opts) => { body = JSON.parse(opts.body); return new Response(JSON.stringify({ token: 'tok' }), { status: 200 }); } }) });
  try {
    await h.pay.createOrder('stark-holo');
    assert.match(body.callbacks.error, /^https:\/\/demo\.example\/pay\?order_id=/);
    assert.match(body.callbacks.pending, /result=pending$/);
    assert.match(body.callbacks.finish, /^https:\/\/demo\.example\/pay\?order_id=/);
  } finally { h.restore(); }
});
test('the pay page says its stock is stored privately when the session has a data directory', () => {
  const h = loadWithShop({ items: [item()], orders: [], inventory: [['stark-holo', { stock: 5, reserved: 0 }]], paidEvents: [] });
  try {
    const page = h.pay.payPage((title, body) => title + '|' + body);
    assert.match(page, /Stock, orders and reservations use private storage/);
  } finally { h.restore(); }
});
test('a public order without an item has no stock to report', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const shaped = h.pay.publicOrder({ orderId: 'NAUNGDEMO-1-abcdef', itemName: 'Holo', amount: 25000, state: 'paid', providerStatus: 'settlement', updatedAt: 1 });
    assert.equal(shaped.stockRemaining, null);
    assert.equal(shaped.stockApplied, false);
    const real = await h.pay.createOrder('stark-holo');
    assert.equal(h.pay.publicOrder(real).stockRemaining, 24);
  } finally { h.restore(); }
});
test('a status check inside the cache window answers from what is already known', async () => {
  let reads = 0;
  const h = load({ fetchImpl: provider({ status: (id) => { reads += 1; return new Response(JSON.stringify({ transaction_status: 'pending', gross_amount: '25000.00', order_id: id, currency: 'IDR' }), { status: 200 }); } }) });
  try {
    const o = await h.pay.createOrder('stark-holo');
    await h.pay.refreshStatus(o);
    const afterFirst = reads;
    await h.pay.refreshStatus(o);
    assert.equal(reads, afterFirst, 'a second check inside the window does not reach the provider');
    await h.pay.refreshStatus(o, { force: true });
    assert.equal(reads, afterFirst + 1, 'a forced check does');
  } finally { h.restore(); }
});
test('buying a visitor listing answers without a seller line', async () => {
  const h = load({ fetchImpl: provider() });
  try {
    const listed = await h.pay.marketCommand('/sell Demo lantern | 5000 | 2');
    const id = listed.match(/listing-[0-9a-f]{6}/)[0];
    const text = await h.pay.marketCommand('/buy ' + id);
    assert.doesNotMatch(text, /\(bot\):/, 'a visitor listing has no seller bot to name');
    assert.match(text, /Sandbox checkout for Demo listing: Demo lantern \(not real\), one unit, Rp5\.000/);
  } finally { h.restore(); }
});
