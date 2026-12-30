const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { replayPublicOriginals } = require('./public-replay');
const { messageView, historyTurns, cleanReply } = require('./chat-identity');
const { clientKey, createRateLimiter, sweepExpired, checkoutCorsHeaders, publicReadCorsHeaders, allowedPagesOrigin } = require('./public-api');
const { CharacterTeam } = require('./character-team');

function rpcWith(messages, byChat = {}) {
  return {
    getMessageIds: async (accountId, chatId) => byChat[chatId] || Object.keys(messages).map(Number),
    getMessage: async (accountId, id) => messages[id] || null,
    resendMessages: async () => null,
  };
}

test('only self-authored, delivered messages in the supplied public chats are replayed', async () => {
  const messages = {
    1: { id: 1, fromId: 1, text: 'mine, delivered', state: 26, sortTimestamp: 5 },
    2: { id: 2, fromId: 1, text: 'mine, read', state: 28, sortTimestamp: 4 },
    3: { id: 3, fromId: 2, text: 'someone else', state: 26, sortTimestamp: 3 },
    4: { id: 4, fromId: 1, text: 'still pending', state: 20, sortTimestamp: 2 },
    5: { id: 5, fromId: 1, text: 'failed', state: 30, sortTimestamp: 1 },
    6: { id: 6, fromId: 1, text: '   ', state: 26, sortTimestamp: 6 },
    7: { id: 7, fromId: 1, text: 'info', state: 26, isInfo: true, sortTimestamp: 7 },
    8: { id: 8, fromId: 1, text: 'no timestamp', state: 26 },
  };
  const resent = [];
  const rpc = { ...rpcWith(messages), resendMessages: async (accountId, ids) => { resent.push({ accountId, ids }); } };
  const ok = await replayPublicOriginals(rpc, [{ accountId: 1, chatId: 42 }, { accountId: 2, chatId: 0 }, {}]);
  assert.equal(ok, false, 'a pending original means there is more to do next tick');
  const ids = resent.flatMap((r) => r.ids);
  assert.deepEqual(ids.sort((a, b) => a - b), [1, 2, 8], 'only the self-authored delivered ones');
});

test('nothing to replay means nothing is resent, and nothing is left pending', async () => {
  let resent = 0;
  const rpc = { ...rpcWith({}), resendMessages: async () => { resent += 1; } };
  assert.equal(await replayPublicOriginals(rpc, [{ accountId: 1, chatId: 42 }]), true);
  assert.equal(await replayPublicOriginals(rpc, []), true);
  assert.equal(resent, 0);
});

test('a message with a timestamp is shown in Jakarta time, and a legacy HH:MM is converted', () => {
  assert.equal(messageView({ time: '10:00', timestamp: '2026-11-22T03:00:00Z' }).time, '10:00 WIB');
  assert.equal(messageView({ time: '23:30', text: 'legacy' }).time, '06:30 WIB');
  assert.equal(messageView({ time: 'not a time' }).time, 'not a time', 'anything else is left alone');
  assert.equal(messageView({}).time, undefined);
});

test('the room history keeps the active speaker as the assistant and quotes everyone else', () => {
  const turns = historyTurns([
    { origin: 'bot', speaker: 'Ironman', text: 'Ironman: an answer' },
    { origin: 'human', from: 'Ann', text: 'a question' },
    { origin: 'human', from: 'Bob', text: '   ' },
    null,
  ], 'Ironman');
  assert.equal(turns.length, 2, 'blank and missing entries are dropped');
  assert.equal(turns[0].role, 'assistant');
  assert.equal(turns[0].content, 'an answer');
  assert.equal(turns[1].role, 'user');
  assert.match(turns[1].content, /"speaker":"Ann"/);
  assert.equal(cleanReply('[Ironman]: [bot] hello'), 'hello');
});

test('a forwarded client address is only used when the caller opts in', () => {
  const req = { headers: { 'x-forwarded-for': ' 203.0.113.9 , 10.0.0.1' }, socket: { remoteAddress: '10.0.0.2' } };
  assert.equal(clientKey(req, true), '203.0.113.9');
  assert.equal(clientKey(req, false), '10.0.0.2');
  assert.equal(clientKey({ headers: {}, socket: {} }, true), 'unknown');
  assert.equal(clientKey({ headers: { 'x-forwarded-for': 42 }, socket: { remoteAddress: '10.0.0.3' } }, true), '10.0.0.3');
});

test('the rate limiter enforces the gap, the window, the cleanup and the entry cap', () => {
  const limiter = createRateLimiter({ maxRequests: 2, windowMs: 1000, minIntervalMs: 100 });
  assert.equal(limiter('a', 1000).allowed, true);
  const tooSoon = limiter('a', 1050);
  assert.equal(tooSoon.allowed, false);
  assert.equal(tooSoon.retryAfter, 1);
  assert.equal(limiter('a', 1200).allowed, true);
  const overLimit = limiter('a', 1300);
  assert.equal(overLimit.allowed, false);
  assert.ok(overLimit.retryAfter >= 1);
  assert.equal(limiter('a', 2500).allowed, true, 'a new window starts');

  const evicting = createRateLimiter({ maxRequests: 5, windowMs: 60_000, maxEntries: 2 });
  assert.equal(evicting('a', 10).allowed, true);
  assert.equal(evicting('b', 20).allowed, true);
  assert.equal(evicting('c', 30).allowed, true, 'the oldest entry is evicted rather than growing without bound');

  // The sweep is the other half of staying bounded: once a minute the limiter drops the records
  // whose window has expired. It runs on the first call after the minute, and the request that
  // triggered it is answered normally.
  const swept = createRateLimiter({ maxRequests: 1, windowMs: 1000 });
  assert.equal(swept('a', 1000).allowed, true);
  assert.equal(swept('a', 62_000).allowed, true, 'the sweep runs and an expired record starts a new window');
  assert.equal(swept('a', 62_500).allowed, false, 'the window that started after the sweep still counts');
});

test('the sweep drops the records whose window has expired and keeps the live ones', () => {
  const records = new Map([
    ['expired', { windowStart: 1000, count: 1, lastAt: 1000 }],
    ['boundary', { windowStart: 61_000, count: 1, lastAt: 61_000 }],
    ['fresh', { windowStart: 61_500, count: 1, lastAt: 61_500 }],
  ]);
  // 62_000 with a 1000ms window: a record whose window started at or before 61_000 is over, and
  // one that started at 61_500 has half its window left. The live record is in the same map as the
  // expired ones on purpose: the ids this returns are only meaningful if they leave it out, and a
  // comparison that dropped everything would still return a plausible-looking list.
  assert.deepEqual(sweepExpired(records, 62_000, 1000), ['expired', 'boundary']);
  assert.deepEqual(
    [...records.keys()],
    ['fresh'],
    'every expired record is gone, not just the first, and the live one is still there'
  );

  const kept = new Map([['fresh', { windowStart: 61_500, count: 1, lastAt: 61_500 }]]);
  assert.deepEqual(sweepExpired(kept, 62_000, 1000), []);
  assert.equal(kept.size, 1, 'a record still inside its window is left alone');
});

test('the cors helpers answer only for the published origin', () => {
  const allowed = 'https://vanipy.com';
  assert.equal(allowedPagesOrigin(allowed), true);
  assert.equal(allowedPagesOrigin('https://evil.example'), false);
  assert.equal(checkoutCorsHeaders('https://evil.example'), null);
  assert.equal(checkoutCorsHeaders(allowed, 'POST')['access-control-allow-headers'], 'Content-Type');
  assert.equal(checkoutCorsHeaders(allowed, 'GET')['access-control-allow-methods'], 'GET, OPTIONS');
  assert.equal(publicReadCorsHeaders('https://evil.example'), null);
  assert.equal(publicReadCorsHeaders(allowed)['access-control-allow-methods'], 'GET, OPTIONS');
});

test('the character team refuses an invalid state file and a missing character account', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naung-team-'));
  fs.writeFileSync(path.join(dir, 'naung-character-roles.json'), JSON.stringify({ version: 9 }));
  assert.throws(() => new CharacterTeam(dir), /Invalid character-role state/);

  const duplicate = fs.mkdtempSync(path.join(os.tmpdir(), 'naung-team-'));
  fs.writeFileSync(path.join(duplicate, 'naung-character-roles.json'), JSON.stringify({ version: 1, mainAccountId: 1, roles: { Ironman: 1, Deadpool: 1 } }));
  assert.throws(() => new CharacterTeam(duplicate), /Invalid character-role identities/);

  const fresh = new CharacterTeam(fs.mkdtempSync(path.join(os.tmpdir(), 'naung-team-')));
  const rpc = {
    getAllAccounts: async () => [{ id: 1 }],
    addAccount: async () => 2,
    batchSetConfig: async () => null,
    isConfigured: async () => true,
    setConfigFromQr: async () => null,
    listTransports: async () => [{ addr: 'x@nine.testrun.org' }],
    startIoForAllAccounts: async () => null,
    secureJoin: async () => 500,
    getFullChatById: async () => ({ chatType: 'Group', canSend: true }),
  };
  await assert.rejects(() => fresh.setup({ rpc }, 1, 'invite'), /Character account was not created/);
});

test('the character team waits for the group join instead of assuming it', async () => {
  const team = new CharacterTeam(fs.mkdtempSync(path.join(os.tmpdir(), 'naung-team-')));
  let lookups = 0;
  const accounts = [{ id: 1 }];
  const rpc = {
    getAllAccounts: async () => accounts.map((a) => ({ id: a.id })),
    addAccount: async () => { accounts.push({ id: accounts.length + 1 }); return accounts.at(-1).id; },
    batchSetConfig: async () => null,
    isConfigured: async () => true,
    setConfigFromQr: async () => null,
    listTransports: async () => [{ addr: 'x@nine.testrun.org' }],
    startIoForAllAccounts: async () => null,
    secureJoin: async () => 500,
    getFullChatById: async () => {
      lookups += 1;
      return lookups < 3 ? { chatType: 'Contact', canSend: false } : { chatType: 'Group', canSend: true };
    },
  };
  await team.setup({ rpc }, 1, 'invite');
  assert.equal(team.ready, true);
  assert.ok(lookups >= 3, 'it polled until the group could be sent to');
  assert.equal(team.publicStatus().length, 2);
  assert.equal(team.ownsAddress('x@nine.testrun.org'), true);
  assert.equal(team.ownsAddress('someone@else.test'), false);
  assert.equal(team.forAccount(2).name, 'Ironman');
  assert.equal(team.forAccount(3).name, 'Deadpool');
  assert.equal(team.forAccount(999), null);
});

test('the owner add waits for the key exchange and gives up with a reason', async () => {
  const { addConfiguredOwner } = require('./owner-group');
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { fn(); return 0; };
  const link = 'https://i.delta.chat/#' + 'B'.repeat(40) + '&a=owner%40nine.testrun.org';
  assert.equal(await addConfiguredOwner({}, 1, 42, ''), false, 'no invite means nothing to do');
  await assert.rejects(
    () => addConfiguredOwner({ secureJoin: async () => 7, getChatContacts: async () => [1] }, 1, 42, link),
    /did not resolve to one private contact/,
  );
  await assert.rejects(
    () => addConfiguredOwner({ secureJoin: async () => 7, getChatContacts: async () => [2, 3] }, 1, 42, link),
    /did not resolve to one private contact/,
  );
  await assert.rejects(
    () => addConfiguredOwner({ secureJoin: async () => 7, getChatContacts: async () => [2], getContact: async () => ({ isKeyContact: false }) }, 1, 42, link),
    /key exchange is still pending/,
  );
  await assert.rejects(
    () => addConfiguredOwner({
      secureJoin: async () => 7,
      getChatContacts: async (accountId, chatId) => (chatId === 42 ? [] : [2]),
      getContact: async () => ({ isKeyContact: true, e2eeAvail: true }),
      addContactToChat: async () => null,
    }, 1, 42, link),
    /did not take effect/,
  );
  const done = await addConfiguredOwner({
      secureJoin: async () => 7,
      getChatContacts: async (accountId, chatId) => (chatId === 42 ? [2] : [2]),
      getContact: async () => ({ isKeyContact: true, e2eeAvail: true }),
      addContactToChat: async () => null,
    }, 1, 42, link);
  globalThis.setTimeout = realSetTimeout;
  assert.equal(done, true);
});
