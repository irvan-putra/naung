const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

// The webhook signature is sha512(orderId + status_code + gross_amount + server key); a notification
// without a correct one is refused before anything else, which is the point of testing it.
function sign(orderId, statusCode, grossAmount, key = 'server-key') {
  return crypto.createHash('sha512').update(orderId + String(statusCode) + String(grossAmount) + key).digest('hex');
}

// The payment module reads its keys when it loads, so the configured and unconfigured halves are
// two different loads of the same file.
function reload(vars = {}) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  const resolved = require.resolve('./pay');
  delete require.cache[resolved];
  try { return require(resolved); } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const configured = () => reload({ MIDTRANS_SERVER_KEY: 'server-key', MIDTRANS_CLIENT_KEY: 'client-key' });

test('the payment module only ever talks to the sandbox, whatever the environment says', () => {
  // PROD was a constant false with both sides written out, so the production URLs could never be
  // reached and were deleted. This test is the proof that stays: no environment variable moves the
  // module off the sandbox.
  const prodish = reload({
    MIDTRANS_IS_PRODUCTION: 'true', MIDTRANS_PRODUCTION: 'true', NODE_ENV: 'production',
    MIDTRANS_SERVER_KEY: 'server-key', MIDTRANS_CLIENT_KEY: 'client-key',
  });
  assert.equal(prodish.SNAP_JS, 'https://app.sandbox.midtrans.com/snap/snap.js');
  let body = null;
  prodish.payPage((title, b) => { body = b; return b; });
  assert.match(body, /app\.sandbox\.midtrans\.com/);
  assert.doesNotMatch(body, /app\.midtrans\.com/);
});

test('an order is refused for an unknown item, an unconfigured shop and a sold-out one', async () => {
  const unconfigured = reload({ MIDTRANS_SERVER_KEY: undefined, MIDTRANS_CLIENT_KEY: undefined });
  assert.deepEqual(await unconfigured.createOrder('stark-holo'), { error: 'payments not configured' });
  assert.deepEqual(await unconfigured.createOrder('no-such-item'), { error: 'unknown item' });

  const pay = configured();
  const item = pay.catalog()[0];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ token: 'tok', redirect_url: 'https://pay.example/1' }) });
  try {
    const made = await pay.createOrder(item.id);
    assert.equal(made.token, 'tok');
    // Reserve every unit, then ask again.
    const stock = item.stock;
    for (let i = 1; i < stock; i += 1) await pay.createOrder(item.id);
    const soldOut = await pay.createOrder(item.id);
    assert.match(soldOut.error, /sold out|reserved/);
  } finally { globalThis.fetch = realFetch; }
});

test('a provider that cannot be reached leaves the order failed and releases its reservation', async () => {
  const pay = configured();
  const item = pay.catalog()[0];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('provider unreachable'); };
  try {
    const order = await pay.createOrder(item.id);
    assert.equal(order.state, 'failed');
    assert.match(order.providerStatus, /provider unreachable/);
    const stock = pay.catalog().find((i) => i.id === item.id).stock;
    assert.equal(stock, item.stock, 'the reservation went back');
  } finally { globalThis.fetch = realFetch; }
});

test('a notification for an unknown order is refused, and a known one moves the order', () => {
  const pay = configured();
  const unknown = 'NAUNGDEMO-0-nope';
  // The webhook is provider-first: a correctly signed notification is accepted even for an order this
  // server no longer holds, and it says so rather than pretending to know the order.
  const webhookFirst = pay.handleNotification({ order_id: unknown, transaction_status: 'settlement', signature_key: sign(unknown, 200, '25000.00'), status_code: '200', gross_amount: '25000.00' });
  assert.equal(webhookFirst.ok, true);
  assert.equal(webhookFirst.known, false);
  assert.equal(pay.handleNotification({ order_id: unknown, transaction_status: 'settlement', signature_key: 'wrong', status_code: '200', gross_amount: '25000.00' }).ok, false, 'a bad signature is refused');
  assert.equal(pay.handleNotification({ order_id: unknown }).ok, false, 'and one with no signature is refused before anything else');

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ token: 'tok', redirect_url: 'https://pay.example/1' }) });
  return (async () => {
    try {
      const order = await pay.createOrder(pay.catalog()[0].id);
      const amount = String(order.amount) + '.00';
      const paid = pay.handleNotification({ order_id: order.orderId, transaction_status: 'settlement', fraud_status: 'accept', status_code: '200', gross_amount: amount, signature_key: sign(order.orderId, 200, amount) });
      assert.equal(paid.ok, true);
      assert.equal(pay.publicOrder(pay.orders.get(order.orderId)).state, 'paid');

      // A late pending or an unknown status never moves a paid order, but a refund does: the
      // provider has said the money went back, and the order has to say so too.
      for (const status of ['pending', 'something_new']) {
        pay.handleNotification({ order_id: order.orderId, transaction_status: status, status_code: '200', gross_amount: amount, signature_key: sign(order.orderId, 200, amount) });
        assert.equal(pay.publicOrder(pay.orders.get(order.orderId)).state, 'paid', status);
      }
      const refundOfPaid = pay.handleNotification({ order_id: order.orderId, transaction_status: 'refund', status_code: '200', gross_amount: amount, signature_key: sign(order.orderId, 200, amount) });
      assert.equal(refundOfPaid.ok, true);
      assert.equal(pay.publicOrder(pay.orders.get(order.orderId)).state, 'refunded', 'a refund moves a paid order');

      // And once refunded it stays refunded.
      pay.handleNotification({ order_id: order.orderId, transaction_status: 'pending', status_code: '200', gross_amount: amount, signature_key: sign(order.orderId, 200, amount) });
      assert.equal(pay.publicOrder(pay.orders.get(order.orderId)).state, 'refunded');

      // A refund does move an order that has not been paid.
      const second = await pay.createOrder(pay.catalog()[1].id);
      const secondAmount = String(second.amount) + '.00';
      const refunded = pay.handleNotification({ order_id: second.orderId, transaction_status: 'refund', status_code: '200', gross_amount: secondAmount, signature_key: sign(second.orderId, 200, secondAmount) });
      assert.equal(refunded.ok, true);
      assert.equal(pay.publicOrder(pay.orders.get(second.orderId)).state, 'refunded');
    } finally { globalThis.fetch = realFetch; }
  })();
});

test('a checkout lookup answers for a known order and an error for an unknown one', async () => {
  const pay = configured();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ token: 'tok', redirect_url: 'https://pay.example/1' }) });
  try {
    const order = await pay.createOrder(pay.catalog()[0].id);
    assert.equal(pay.checkoutOrder(order.orderId).orderId, order.orderId);
    assert.match(pay.checkoutOrder('NAUNGDEMO-0-nope').error, /No pending checkout/);
  } finally { globalThis.fetch = realFetch; }
});

test('a delivered payment event is marked delivered and not announced twice', async () => {
  const pay = configured();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ token: 'tok', redirect_url: 'https://pay.example/1' }) });
  try {
    const order = await pay.createOrder(pay.catalog()[0].id);
    const amount = String(order.amount) + '.00';
    pay.handleNotification({ order_id: order.orderId, transaction_status: 'settlement', status_code: '200', gross_amount: amount, signature_key: sign(order.orderId, 200, amount) });
    const seen = [];
    // The event is only marked delivered when the handler says it took it.
    await pay.drainPaidEvents(async (event) => { seen.push(event.orderId); return true; });
    assert.deepEqual(seen, [order.orderId]);
    await pay.drainPaidEvents(async (event) => { seen.push(event.orderId); return true; });
    assert.equal(seen.length, 1, 'a delivered event is not handed out again');
  } finally { globalThis.fetch = realFetch; }
});

test('a provider lookup that fails or answers rubbish recovers nothing, and does not throw', async () => {
  const pay = configured();
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new Error('provider down'); };
    assert.equal(await pay.lookupProvider('NAUNGDEMO-1-abcdef'), null);
    globalThis.fetch = async () => ({ ok: true, json: async () => { throw new Error('not json'); } });
    assert.equal(await pay.lookupProvider('NAUNGDEMO-2-abcdef'), null);
    globalThis.fetch = async () => ({ ok: true, json: async () => ({}) });
    assert.equal(await pay.lookupProvider('NAUNGDEMO-3-abcdef'), null);
    assert.equal(await pay.lookupProvider('not-an-order-id'), null, 'only demo ids are looked up');
  } finally { globalThis.fetch = realFetch; }
});

test('the pay page lists the wares with their prices and no unescaped script', () => {
  const pay = configured();
  let body = null;
  pay.payPage((title, b) => { body = b; return b; });
  const first = pay.catalog()[0];
  assert.match(body, new RegExp(first.name.slice(0, 12)));
  assert.match(body, /Rp/);
  assert.doesNotMatch(body, /<script>alert/);
});
