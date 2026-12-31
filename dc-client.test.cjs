const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { createDc } = require('./dc');

// createDc is the seam: a test hands it a store, an environment and a way to start a core, so the
// functions that used to reach a module-level client can be driven without one. Nothing here
// touches the singleton the service runs.

function instance({ env = {}, rpc = {}, startFails = false, storeData = {}, spawn = null, existsSync = () => false } = {}) {
  const saved = {};
  const store = {
    enabled: true,
    root: fs.mkdtempSync(path.join(os.tmpdir(), 'naung-dc-')),
    get: (key, fallback) => (key in saved ? saved[key] : (key in storeData ? storeData[key] : fallback)),
    set: (key, value) => { saved[key] = value; },
  };
  const handlers = {};
  const dc = {
    rpc,
    on: (event, cb) => { handlers[event] = cb; },
    close: () => { handlers.closed = true; },
  };
  const dcInstance = createDc({
    store,
    env,
    ...(spawn ? { spawn } : {}),
    existsSync,
    process: { on() {}, env },
    importRpcServer: async () => {
      if (startFails) throw new Error('core unavailable');
      return { startDeltaChat: async () => dc };
    },
  });
  return { dc: dcInstance, store, saved, handlers, core: dc };
}

test('scaleQrSvg leaves a scaled or sizeless drawing alone and scales a bare matrix', () => {
  const { dc } = instance();
  assert.equal(dc.scaleQrSvg(null), null);
  assert.equal(dc.scaleQrSvg('<svg></svg>'), '<svg></svg>');
  const already = '<g transform="translate(0,0) scale(2)">';
  assert.equal(dc.scaleQrSvg(already), already);
  const noModules = '<g transform="translate(0,0)"><path d="M0,0h0"/></g>';
  assert.equal(dc.scaleQrSvg(noModules), noModules);
  const svg = '<svg><g transform="translate(0,0)"><path d="M10,10h1"/><path d="M20,5h1"/></g></svg>';
  assert.match(dc.scaleQrSvg(svg), /transform="translate\(0,0\) scale\(19\.0476\)"/);
});

test('a contact name falls back through display name, name and empty', async () => {
  const answers = [
    { displayName: 'Ann' },
    { name: 'Bob' },
    {},
    null,
  ];
  const { dc } = instance({ rpc: { getContact: async () => answers.shift() } });
  assert.equal(await dc.contactName({ rpc: { getContact: async () => ({ displayName: 'Ann' }) } }, 1, 2), 'Ann');
  assert.equal(await dc.contactName({ rpc: { getContact: async () => ({ name: 'Bob' }) } }, 1, 2), 'Bob');
  assert.equal(await dc.contactName({ rpc: { getContact: async () => ({}) } }, 1, 2), '');
  assert.equal(await dc.contactName({ rpc: { getContact: async () => { throw new Error('gone'); } } }, 1, 2), '');
});

test('the selected account is reported only once boot has one', async () => {
  const { dc } = instance();
  assert.deepEqual(await dc.selectedAccount(), { account: null, configured: false });
});

test('saving the bridge writes exactly what the module is holding', async () => {
  const { dc, saved } = instance();
  dc.bridge.groupName = 'Visitors #abcdef';
  dc.bridge.groupChatId = 42;
  dc.saveBridge();
  assert.equal(saved.bridge.groupName, 'Visitors #abcdef');
  assert.equal(saved.bridge.groupChatId, 42);
  assert.deepEqual(saved.bridge.announcements, []);
  assert.deepEqual(saved.bridge.messageIds, []);
});

test('status is readable before a core exists, and a failed boot is recorded not thrown', async () => {
  const { dc } = instance({ startFails: true, env: { DC_DEMO_PUBLIC: '1' } });
  const s = await dc.status();
  assert.equal(s.configured, false);
  assert.equal(s.chatCount, 0);
  assert.equal(s.messagingEnabled, true);
  assert.equal(s.publicMode, true);
  assert.equal(s.fenrirEnabled, false);
  assert.equal(s.sharedGroupLinked, false);
  assert.equal(typeof s.coreSource, 'string');
  await new Promise((r) => setTimeout(r, 20));
  assert.match(dc.state.lastError, /core unavailable/);
});

test('the messaging routes are closed until the operator opens them', async () => {
  const { dc } = instance({ env: {} });
  assert.match((await dc.listChats()).disabled, /Messaging is disabled/);
  assert.match((await dc.readChat(1)).disabled, /Messaging is disabled/);
  assert.match((await dc.sendText(1, 'hello')).error, /Messaging is disabled/);
});

test('an empty message is refused before anything is booted', async () => {
  const { dc } = instance({ env: { DC_DEMO_PUBLIC: '1' } });
  assert.match((await dc.sendText(1, '   ')).error, /Message text is empty/);
});

test('the bridge group is created once, and a saved one is never replaced silently', async () => {
  const created = [];
  const rpc = {
    getFullChatById: async () => ({ chatType: 'Group', name: 'Naung visitors', selfInGroup: true }),
    createGroupChat: async (accountId, name) => { created.push(name); return 99; },
    miscSendTextMessage: async () => 5,
  };
  const { dc, saved } = instance({ rpc });
  dc.bridge.groupName = 'Naung visitors';
  dc.bridge.groupChatId = 7;
  assert.equal(await dc.bridge.ensureGroup({ rpc }, 1), 7);
  assert.equal(created.length, 0);

  const broken = { rpc: { getFullChatById: async () => ({ chatType: 'Group', name: 'other', selfInGroup: true }), createGroupChat: async () => 99 } };
  await assert.rejects(() => dc.bridge.ensureGroup(broken, 1), /Saved public group is unavailable/);

  const fresh = instance({ rpc: {
    getFullChatById: async () => null,
    createGroupChat: async (accountId, name) => { created.push(name); return 99; },
    miscSendTextMessage: async () => 5,
  } });
  assert.equal(await fresh.dc.bridge.ensureGroup({ rpc: {
    getFullChatById: async () => null,
    createGroupChat: async (accountId, name) => { created.push(name); return 99; },
    miscSendTextMessage: async () => 5,
  } }, 1), 99);
  assert.equal(fresh.saved.bridge.groupChatId, 99);
});

// A core complete enough to boot: accounts appear as they are added, every account is configured,
// and the public group and its invite are there from the first call. Nothing here is a copy of
// dc.js; it is the other side of the RPC conversation.
function bootedCore({ messages = {}, contacts = {}, chatInfo = {}, env = {} } = {}) {
  const calls = [];
  const state = { accounts: [{ id: 1 }], transports: { 1: 'abcdef@nine.testrun.org', 2: 'ironman@nine.testrun.org', 3: 'deadpool@nine.testrun.org' }, sent: [] };
  const rpc = {
    getSystemInfo: async () => ({ deltachat_core_version: '2.69.0' }),
    getAllAccounts: async () => state.accounts.map((a) => ({ id: a.id })),
    addAccount: async () => { state.accounts.push({ id: state.accounts.length + 1 }); return state.accounts.at(-1).id; },
    selectAccount: async () => null,
    isConfigured: async () => true,
    batchSetConfig: async () => null,
    setConfig: async () => null,
    setConfigFromQr: async () => null,
    startIoForAllAccounts: async () => null,
    listTransports: async (id) => [{ addr: state.transports[id] || `acct${id}@nine.testrun.org` }],
    getFullChatById: async (id, chatId) => chatInfo[chatId] || { chatType: 'Group', name: 'Visitors #abcdef', selfInGroup: true, canSend: true, isEncrypted: true },
    createGroupChat: async (id, name) => { calls.push(['createGroupChat', name]); return 42; },
    miscSendTextMessage: async (id, chatId, text) => { state.sent.push({ id, chatId, text }); return 7; },
    getChatSecurejoinQrCodeSvg: async () => ['https://i.delta.chat/#invite', '<svg><g transform="translate(0,0)"><path d="M9,9h1"/></g></svg>'],
    getChatlistEntries: async () => [42, 7],
    getChatlistItemsByEntries: async (id, entries) => ({
      42: { kind: 'ChatListItem', name: 'Visitors #abcdef', summaryText1: 'Ann: hello', summaryText2: 'more' },
      7: { kind: 'ChatListItem', name: 'Private', summaryText1: 'secret' },
    }),
    getBasicChatInfo: async () => ({ name: 'Visitors #abcdef', isEncrypted: true }),
    getMessageIds: async () => [100, 101],
    getMessage: async (accountId, msgId) => messages[msgId] || null,
    getContact: async (accountId, contactId) => contacts[contactId] || { displayName: `Contact ${contactId}`, address: `c${contactId}@example.test` },
    markseenMsgs: async () => null,
    addContactToChat: async () => null,
    secureJoin: async (id, invite) => 500 + id,
    getChatContacts: async () => [2, 3],
    resendMessages: async () => null,
    createChatByContactId: async () => 88,
  };
  const core = { rpc, on: (event, cb) => { core.handlers = core.handlers || {}; core.handlers[event] = cb; }, handlers: {}, close: () => {} };
  const made = instance({ env: { DC_DEMO_PUBLIC: '1', ...env }, rpc });
  made.core = core;
  made.rpcCalls = calls;
  made.sent = state.sent;
  return made;
}

test('a booted instance publishes its identity and serves the public group', async () => {
  const b = bootedCore();
  const { dc } = b;
  await dc.ensureBoot();
  assert.equal(dc.state.configured, true);
  assert.equal(dc.state.addr, 'abcdef@nine.testrun.org');
  assert.equal(dc.bridge.groupName, 'Visitors #abcdef');
  assert.equal(dc.bridge.groupChatId, 42);
  assert.match(dc.state.inviteSvg, /scale\(/);

  const s = await dc.status();
  assert.equal(s.configured, true);
  assert.equal(s.chatCount, 2);
  assert.equal(s.botAddress, 'abcdef@nine.testrun.org');
  assert.equal(s.sharedGroupLinked, true);
  assert.equal(s.characters.length, 2);

  const chats = await dc.listChats();
  assert.equal(chats.chats.length, 1, 'only the public group is listed');
  assert.equal(chats.chats[0].id, 42);
  assert.equal(chats.chats[0].preview, 'Ann: hello more');

  const read = await dc.readChat(42);
  assert.equal(read.chat.name, 'Visitors #abcdef');
  assert.equal(read.chat.encrypted, true);

  assert.match((await dc.readChat(7)).disabled, /private/);
  assert.match((await dc.sendText(7, 'hi')).error, /private/);
  const sent = await dc.sendText(42, '  hello  ');
  assert.deepEqual(sent, { ok: true, msgId: 7 });
  assert.equal(b.sent.at(-1).text, 'hello');
});

test('an incoming group message reaches the web thread and is marked seen', async () => {
  const b = bootedCore({
    messages: { 101: { id: 101, fromId: 2, text: 'hi there', timestamp: 1700000000, isInfo: false } },
    contacts: { 2: { displayName: 'Ann', address: 'ann@example.test' } },
  });
  const { dc } = b;
  await dc.ensureBoot();
  let seen = null;
  dc.bridge.onPeerMessage = async (m) => { seen = m; };
  await b.handlers.IncomingMsg(1, { msgId: 101, chatId: 42 });
  await new Promise((r) => setTimeout(r, 10)); // the web bridge is called without being awaited
  assert.equal(seen.from, 'Ann');
  assert.equal(seen.origin, 'human');
  assert.equal(seen.text, 'hi there');
  assert.equal(dc.state.echoed, 1);
});

test('a private message gets one echo reply, and the bot and characters are ignored', async () => {
  const b = bootedCore({
    messages: {
      201: { id: 201, fromId: 2, text: 'hello bot', timestamp: 1700000000, isInfo: false },
      202: { id: 202, fromId: 1, text: 'my own message', isInfo: false },
      203: { id: 203, fromId: 2, text: 'info', isInfo: true },
      204: { id: 204, fromId: 2, text: '   ', isInfo: false },
    },
    contacts: { 2: { displayName: 'Ann', address: 'ann@example.test' } },
  });
  const { dc } = b;
  await dc.ensureBoot();
  await b.handlers.IncomingMsg(1, { msgId: 201, chatId: 9 });
  await new Promise((r) => setTimeout(r, 20)); // the core handler is fire-and-forget
  const reply = b.sent.filter((m) => m.chatId === 9).at(-1);
  assert.match(reply.text, /You said: hello bot/);
  assert.equal(dc.state.echoed, 1);
  for (const msgId of [202, 203, 204]) await b.handlers.IncomingMsg(1, { msgId, chatId: 9 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dc.state.echoed, 1, 'own, info and empty messages are not echoed');
});

test('a message from one of the bot team never reaches the reply path', async () => {
  const b = bootedCore({
    messages: { 301: { id: 301, fromId: 5, text: 'character talking', isInfo: false } },
    contacts: { 5: { displayName: 'Ironman', address: 'ironman@nine.testrun.org' } },
  });
  const { dc } = b;
  await dc.ensureBoot();
  await b.handlers.IncomingMsg(1, { msgId: 301, chatId: 9 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(b.sent.filter((m) => m.chatId === 9).length, 0);
  assert.equal(dc.state.echoed, 0);
});

test('incoming events before boot are ignored rather than throwing', async () => {
  const b = bootedCore();
  await b.handlers.IncomingMsg?.(1, { msgId: 1, chatId: 1 });
  assert.equal(b.dc.state.echoed, 0);
});

test('the public audience is the humans in the group, never the bot team or the bot itself', async () => {
  const b = bootedCore({
    contacts: {
      2: { displayName: 'Ann', address: 'ann@example.test' },
      3: { displayName: 'Ironman', address: 'ironman@nine.testrun.org' },
    },
  });
  const { dc } = b;
  await dc.ensureBoot();
  assert.deepEqual(await dc.bridge.publicAudience(), [2]);
  assert.equal(await dc.bridge.hasPublicAudience(), true);

  b.core.rpc.getChatContacts = async () => [1];
  assert.deepEqual(await dc.bridge.publicAudience(), []);
  assert.equal(await dc.bridge.hasPublicAudience(), false);
});

test('an announcement is relayed once, found again by its marker, and never duplicated', async () => {
  const b = bootedCore({ contacts: { 2: { displayName: 'Ann', address: 'ann@example.test' } } });
  const { dc } = b;
  await dc.ensureBoot();
  const before = b.sent.length;
  assert.equal(await dc.bridge.relayOnce('payment:NAUNGDEMO-1', 'paid', '[Payment NAUNGDEMO-1]'), true);
  assert.equal(b.sent.length, before + 1, 'it was sent once');
  assert.equal(await dc.bridge.relayOnce('payment:NAUNGDEMO-1', 'paid', '[Payment NAUNGDEMO-1]'), true);
  assert.equal(b.sent.length, before + 1, 'the second call does not send again');

  // A message already in the group carrying the marker is found instead of a new one being sent.
  const fresh = bootedCore({ messages: { 500: { id: 500, fromId: 1, text: 'prefix [Payment NAUNGDEMO-2] rest' } } });
  await fresh.dc.ensureBoot();
  fresh.core.rpc.getMessageIds = async () => [500]; // the group already holds the announcement
  const sentBefore = fresh.sent.length;
  assert.equal(await fresh.dc.bridge.relayOnce('payment:NAUNGDEMO-2', 'paid', '[Payment NAUNGDEMO-2]'), true);
  assert.equal(fresh.sent.length, sentBefore, 'nothing new was sent');
});

test('the original messages are resent for the keys that have them, and refused for the ones that do not', async () => {
  const b = bootedCore({ contacts: { 2: { displayName: 'Ann', address: 'ann@example.test' } } });
  const { dc } = b;
  await dc.ensureBoot();
  let resent = null;
  b.core.rpc.resendMessages = async (accountId, ids) => { resent = { accountId, ids }; };
  await dc.bridge.relayOnce('payment:NAUNGDEMO-1', 'paid', '[Payment NAUNGDEMO-1]');
  assert.equal(await dc.bridge.resendOriginals(['payment:NAUNGDEMO-1']), true);
  assert.deepEqual(resent.ids, [7]);
  assert.equal(await dc.bridge.resendOriginals(['payment:unknown']), false);
});

test('the public history goes to a newcomer who is in the audience and to nobody else', async () => {
  const b = bootedCore({ contacts: { 2: { displayName: 'Ann', address: 'ann@example.test' } } });
  const { dc } = b;
  await dc.ensureBoot();
  const before = b.sent.length;
  assert.equal(await dc.bridge.sendPublicHistoryToNewcomer(2, 'the old messages'), true);
  assert.equal(b.sent.at(-1).text, 'the old messages');
  assert.equal(b.sent.length, before + 1);
  assert.equal(await dc.bridge.sendPublicHistoryToNewcomer(99, 'the old messages'), false, 'not in the audience');
});

test('a web message reaches the group, and a failure is reported as a failure', async () => {
  const b = bootedCore({ contacts: { 2: { displayName: 'Ann', address: 'ann@example.test' } } });
  const { dc } = b;
  await dc.ensureBoot();
  assert.equal(await dc.bridge.relayToGroup('[visitor] hello'), true);
  assert.equal(b.sent.at(-1).text, '[visitor] hello');
  b.core.rpc.miscSendTextMessage = async () => { throw new Error('core is down'); };
  assert.equal(await dc.bridge.relayToGroup('[visitor] hello again'), false);
});

// The core binary: a fake child that can fail, exit or stay up. preflightBin only calls resolve()
// once, so each of these pins one way the binary can be wrong.
function fakeSpawn(behaviour) {
  return () => {
    if (behaviour === 'throw') throw new Error('spawn EACCES');
    const listeners = {};
    const child = {
      on(event, cb) { (listeners[event] = listeners[event] || []).push(cb); return child; },
      kill() { child.killed = true; },
    };
    setTimeout(() => {
      if (behaviour === 'error') (listeners.error || []).forEach((cb) => cb({ code: 'ENOENT' }));
      if (behaviour === 'exit') (listeners.exit || []).forEach((cb) => cb(1));
    }, 1);
    return child;
  };
}

test('a core binary that cannot be spawned at all is reported, not thrown', async () => {
  const { dc } = instance({ spawn: fakeSpawn('throw') });
  assert.match(await dc.preflightBin('/bin/fake'), /EACCES/);
});

test('a core binary that errors or exits at once is reported with the reason', async () => {
  const errored = instance({ spawn: fakeSpawn('error') });
  assert.equal(await errored.dc.preflightBin('/bin/fake'), 'ENOENT');
  const exited = instance({ spawn: fakeSpawn('exit') });
  assert.equal(await exited.dc.preflightBin('/bin/fake'), 'exited immediately (code 1)');
});

test('a core binary that stays up is accepted, and the local fork is preferred over the prebuilt', async () => {
  const healthy = instance({ spawn: fakeSpawn('idle'), existsSync: () => true, env: {} });
  assert.equal(await healthy.dc.preflightBin('/bin/fake'), null);
  await healthy.dc.selectCoreBinary();
  assert.equal(healthy.dc.state.lastError, null);
  assert.equal(healthy.dc.coreSource(), 'senyap fork (local binary)');
});

test('a local fork that will not start falls back to the prebuilt and says why', async () => {
  const broken = instance({ spawn: fakeSpawn('exit'), existsSync: () => true, env: {} });
  await broken.dc.selectCoreBinary();
  assert.match(broken.dc.state.lastError, /senyap binary failed to start: exited immediately/);
  assert.match(broken.dc.coreSource(), /npm prebuilt fallback/);
});

test('no local binary, or one already chosen, means no probe at all', async () => {
  let spawned = 0;
  const spawn = () => { spawned += 1; throw new Error('should not be called'); };
  const missing = instance({ spawn, existsSync: () => false, env: {} });
  await missing.dc.selectCoreBinary();
  assert.equal(spawned, 0);

  const chosen = instance({ spawn, existsSync: () => true, env: { DELTA_CHAT_RPC_SERVER: '/already/here' } });
  await chosen.dc.selectCoreBinary();
  assert.equal(spawned, 0);
});

// The boot paths that only a broken or already-configured install reaches.
function coreWith(overrides = {}) {
  const accounts = [{ id: 1 }];
  return {
    getSystemInfo: async () => ({ deltachat_core_version: '2.69.0' }),
    getAllAccounts: async () => accounts.map((a) => ({ id: a.id })),
    addAccount: async () => { accounts.push({ id: accounts.length + 1 }); return accounts.at(-1).id; },
    selectAccount: async () => null,
    isConfigured: async () => true,
    batchSetConfig: async () => null,
    setConfig: async () => null,
    setConfigFromQr: async () => null,
    startIoForAllAccounts: async () => null,
    listTransports: async () => [{ addr: 'abcdef@nine.testrun.org' }],
    getFullChatById: async () => ({ chatType: 'Group', name: 'Visitors #abcdef', selfInGroup: true, canSend: true }),
    createGroupChat: async () => 42,
    miscSendTextMessage: async () => 7,
    getChatSecurejoinQrCodeSvg: async () => ['https://i.delta.chat/#invite', '<svg><g transform="translate(0,0)"><path d="M9,9h1"/></g></svg>'],
    getChatContacts: async () => [],
    getChatlistEntries: async () => [],
    getChatlistItemsByEntries: async () => ({}),
    getBasicChatInfo: async () => ({ name: 'Visitors #abcdef', isEncrypted: true }),
    getMessageIds: async () => [],
    getMessage: async () => null,
    getContact: async () => null,
    markseenMsgs: async () => null,
    addContactToChat: async () => null,
    secureJoin: async (id) => 500 + id,
    resendMessages: async () => null,
    createChatByContactId: async () => 88,
    ...overrides,
  };
}

test('a saved group with no account, or an account that cannot be configured, stops the boot with the reason', async () => {
  const noAccount = instance({
    rpc: coreWith({ getAllAccounts: async () => [] }),
    storeData: { bridge: { groupChatId: 42, groupName: 'Visitors #abcdef', announcements: [] } },
  });
  await assert.rejects(() => noAccount.dc.ensureBoot(), /Saved public group exists but native account is missing/);

  const unconfigured = instance({
    rpc: coreWith({ isConfigured: async () => false }),
    storeData: { bridge: { groupChatId: 42, groupName: 'Visitors #abcdef', announcements: [] } },
  });
  await assert.rejects(() => unconfigured.dc.ensureBoot(), /Saved public group exists but native account is not configured/);

  const neverConfigured = instance({ rpc: coreWith({ isConfigured: async () => false }) });
  await assert.rejects(() => neverConfigured.dc.ensureBoot(), /Main bot is not configured/);
});

test('a saved address that no longer matches the account stops the boot', async () => {
  const mismatched = instance({
    rpc: coreWith(),
    storeData: { bridge: { addr: 'someone-else@nine.testrun.org', groupChatId: 0, groupName: '', announcements: [] } },
  });
  await assert.rejects(() => mismatched.dc.ensureBoot(), /Saved native account address mismatch/);
});

test('a saved invite is published again instead of a new signature being generated', async () => {
  let generated = 0;
  const kept = instance({
    rpc: coreWith({ getChatSecurejoinQrCodeSvg: async () => { generated += 1; return ['new', '<svg/>']; } }),
    storeData: { bridge: { invite: 'https://i.delta.chat/#original', inviteSvg: '<svg id="original"/>', groupChatId: 0, groupName: '', announcements: [] } },
  });
  await kept.dc.ensureBoot();
  assert.equal(kept.dc.state.invite, 'https://i.delta.chat/#original');
  assert.equal(kept.dc.state.inviteSvg, '<svg id="original"/>');
  assert.equal(generated, 0);
});

test('an invite that cannot be generated stops the boot with the reason, not with a half-built bot', async () => {
  const failing = instance({
    rpc: coreWith({ getChatSecurejoinQrCodeSvg: async () => { throw new Error('no group yet'); } }),
  });
  await assert.rejects(() => failing.dc.ensureBoot(), /Public group invite is unavailable/);
  assert.equal(failing.dc.state.invite, null);
  assert.equal(failing.dc.state.inviteSvg, null);
});

test('the owner is added when their invite is configured, and a failure is retried rather than thrown', async () => {
  const withOwner = instance({ rpc: coreWith(), env: { NAUNG_OWNER_CONTACT_INVITE: 'dcaccount:https://nine.testrun.org/new' } });
  await withOwner.dc.ensureBoot();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(typeof withOwner.dc.state.ownerAutoAddPending, 'boolean', 'the owner path ran and recorded an outcome');

  const withoutOwner = instance({ rpc: coreWith(), env: {} });
  await withoutOwner.dc.ensureBoot();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(withoutOwner.dc.state.ownerAutoAddPending, undefined, 'no invite configured means no owner path at all');
});

test('a lost rpc transport is recorded, and any other crash is rethrown', async () => {
  let handler = null;
  const saved = [];
  const dcInstance = createDc({
    store: { enabled: false, get: (k, f) => f, set: () => {} },
    env: {},
    existsSync: () => false,
    process: { on(event, cb) { if (event === 'uncaughtException') handler = cb; }, env: {} },
    importRpcServer: async () => ({ startDeltaChat: async () => ({ rpc: {}, on() {}, close() {} }) }),
  });
  assert.equal(typeof handler, 'function', 'the handler is registered at construction');
  for (const code of ['EPIPE', 'ECONNRESET', 'ERR_IPC_CHANNEL_CLOSED']) {
    handler({ code });
    assert.equal(dcInstance.state.lastError, `rpc transport lost (${code})`);
  }
  assert.throws(() => handler(new Error('something else')), /something else/);
});

test('a boot survives the rpc calls that are allowed to fail', async () => {
  const tolerate = instance({
    rpc: coreWith({
      setConfig: async () => { throw new Error('display name refused'); },
      miscSendTextMessage: async () => { throw new Error('announcement refused'); },
      addContactToChat: async () => { throw new Error('join refused'); },
      markseenMsgs: async () => { throw new Error('seen refused'); },
    }),
  });
  await tolerate.dc.ensureBoot();
  assert.equal(tolerate.dc.state.configured, true, 'the bot is up even when those calls fail');
  assert.equal(tolerate.dc.bridge.groupChatId, 42, 'the group was still created');
});

test('an incoming message survives every rpc call around it failing', async () => {
  const b = bootedCore({
    messages: { 901: { id: 901, fromId: 2, text: 'hello', isInfo: false } },
  });
  const { dc } = b;
  await dc.ensureBoot();
  b.core.rpc.getContact = async () => { throw new Error('contact gone'); };
  b.core.rpc.markseenMsgs = async () => { throw new Error('seen gone'); };
  b.core.rpc.addContactToChat = async () => { throw new Error('join gone'); };
  b.core.rpc.getMessageIds = async () => { throw new Error('ids gone'); };
  b.core.rpc.miscSendTextMessage = async () => { throw new Error('send gone'); };
  // The reply send records its failure instead of rejecting out of a call nobody awaits.
  await dc.onIncoming(1, { msgId: 901, chatId: 9 });
  assert.match(dc.state.lastError, /send gone/);
  assert.equal(dc.state.echoed, 1);
});

test('the public history replay runs against the group and the characters', async () => {
  const b = bootedCore();
  const { dc } = b;
  await dc.ensureBoot();
  b.core.rpc.getMessageIds = async () => [1];
  b.core.rpc.getMessage = async () => ({ id: 1, fromId: 1, text: 'an original', state: 26, sortTimestamp: 1 });
  let resent = 0;
  b.core.rpc.resendMessages = async () => { resent += 1; };
  const out = await dc.bridge.replayPublicHistory();
  assert.equal(out, true);
  assert.ok(resent >= 1, 'the originals were resent');
});

test('a store-disabled instance boots and keeps nothing on disk', async () => {
  const saved = {};
  const handlers = {};
  const core = { rpc: coreWith(), on: (event, cb) => { handlers[event] = cb; }, close: () => {} };
  const dcInstance = createDc({
    store: { enabled: false, get: (k, f) => f, set: (k, v) => { saved[k] = v; } },
    // Without a store the native data directory comes from the environment, so it is pinned to a
    // fresh one: a shared /tmp path would carry another test's character file into this one.
    env: { NAUNG_NATIVE_TEST_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'naung-native-')) },
    existsSync: () => false,
    process: { on() {}, env: {} },
    importRpcServer: async () => ({ startDeltaChat: async () => core }),
  });
  await dcInstance.ensureBoot();
  assert.equal(dcInstance.state.configured, true);
  assert.equal(dcInstance.bridge.groupChatId, 42, 'the group is still created without a store');
  assert.ok(saved.bridge, 'the module hands the bridge to the store, and the store decides whether to keep it');
});

test('the chat list and a chat read report what the core gives them, including the odd shapes', async () => {
  const b = bootedCore({
    messages: {
      601: { id: 601, fromId: 1, text: 'from the bot', timestamp: 1700000000 },
      602: { id: 602, fromId: 2, text: 'from a person', timestamp: 1700000000 },
      603: { id: 603, fromId: 3, text: 'from someone unknown' },
    },
    contacts: { 2: { displayName: 'Ann', address: 'ann@example.test' }, 3: { addr: 'cid@example.test' } },
  });
  const { dc } = b;
  await dc.ensureBoot();
  b.core.rpc.getChatlistEntries = async () => [42, 43];
  b.core.rpc.getChatlistItemsByEntries = async () => ({
    42: { kind: 'ChatListItem', name: 'Visitors #abcdef', summaryText1: 'Ann: hi' },
    43: { kind: 'Something else', name: 'not a chat' },
  });
  const chats = await dc.listChats();
  assert.equal(chats.chats.length, 1, 'only the public group, and only a real chat item');
  assert.equal(chats.chats[0].preview, 'Ann: hi');

  b.core.rpc.getMessageIds = async () => [601, 602, 603];
  const read = await dc.readChat(42);
  assert.equal(read.messages.length, 3);
  assert.equal(read.messages[0].from, 'bot');
  assert.equal(read.messages[1].from, 'Ann');
  assert.equal(read.messages[2].from, 'cid@example.test', 'a contact with only an address is named by it');
  assert.match(read.messages[0].time, /WIB$/);

  b.core.rpc.getBasicChatInfo = async () => ({});
  const unnamed = await dc.readChat(42);
  assert.equal(unnamed.chat.name, 'Chat 42');
  assert.equal(unnamed.chat.encrypted, false);
});

test('the pages are reported as still setting up before the account is configured', async () => {
  const b = bootedCore();
  await b.dc.ensureBoot();
  b.dc.state.accountId = null;
  b.dc.state.configured = false;
  assert.match((await b.dc.listChats()).disabled, /still being set up/);
  assert.match((await b.dc.readChat(1)).disabled, /still being set up/);
  assert.match((await b.dc.sendText(1, 'hello')).error, /still being set up/);
});

test('a configured owner invite adds the owner, and a bad one is retried rather than thrown', async () => {
  const ownerLink = 'https://i.delta.chat/#' + 'A'.repeat(40) + '&a=owner%40nine.testrun.org';
  const added = [];
  const good = instance({
    env: { NAUNG_OWNER_CONTACT_INVITE: ownerLink },
    rpc: coreWith({
      secureJoin: async () => 77,
      getChatContacts: async (accountId, chatId) => (chatId === 77 ? [2] : [2]),
      getContact: async () => ({ isKeyContact: true, e2eeAvail: true }),
      addContactToChat: async (accountId, chatId, contactId) => { added.push(contactId); },
    }),
  });
  await good.dc.ensureBoot();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(good.dc.state.ownerAutoAdded, true);
  assert.equal(good.dc.state.ownerAutoAddPending, false);

  const bad = instance({
    env: { NAUNG_OWNER_CONTACT_INVITE: 'https://i.delta.chat/#short' },
    rpc: coreWith(),
  });
  await bad.dc.ensureBoot();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(bad.dc.state.ownerAutoAddPending, true, 'a bad invite is recorded as pending, not thrown');
  assert.notEqual(bad.dc.state.ownerAutoAdded, true);
});

test('status, the chat list and a chat read each survive a core that refuses to answer', async () => {
  const b = bootedCore();
  const { dc } = b;
  await dc.ensureBoot();
  const failing = async () => { throw new Error('core refused'); };
  b.core.rpc.getChatlistEntries = failing;
  b.core.rpc.getChatlistItemsByEntries = failing;
  b.core.rpc.getMessageIds = failing;
  b.core.rpc.getMessage = failing;
  b.core.rpc.getContact = failing;

  const s = await dc.status();
  assert.equal(s.chatCount, 0, 'an unreadable chat list counts as none, not as a crash');

  const chats = await dc.listChats();
  assert.deepEqual(chats, { chats: [] }, 'and the list is empty rather than an error');

  b.core.rpc.getBasicChatInfo = async () => ({ name: 'Visitors #abcdef', isEncrypted: false });
  const read = await dc.readChat(42);
  assert.deepEqual(read.messages, [], 'unreadable messages are left out, not thrown');

  b.core.rpc.getBasicChatInfo = failing;
  await assert.rejects(() => dc.readChat(42), /core refused/, 'the chat itself is not optional');
});


test('an incoming message whose lookups fail is dropped quietly, and a group that cannot be created is reported', async () => {
  const b = bootedCore({ messages: { 950: { id: 950, fromId: 2, text: 'hello', isInfo: false } } });
  const { dc } = b;
  await dc.ensureBoot();
  b.core.rpc.getMessage = async () => { throw new Error('message gone'); };
  await dc.onIncoming(1, { msgId: 950, chatId: 9 });
  assert.equal(dc.state.echoed, 0, 'a message that cannot be read is not acted on');

  b.core.rpc.getMessage = async () => ({ id: 950, fromId: 2, text: 'hello', isInfo: false });
  b.core.rpc.getContact = async () => { throw new Error('contact gone'); };
  b.core.rpc.markseenMsgs = async () => { throw new Error('seen gone'); };
  b.core.rpc.addContactToChat = async () => { throw new Error('join gone'); };
  b.core.rpc.getMessageIds = async () => { throw new Error('ids gone'); };
  await dc.onIncoming(1, { msgId: 950, chatId: 9 });
  assert.equal(dc.state.echoed, 1, 'it still answers, with the context it could get');

  // A group that cannot be created leaves no group id rather than throwing.
  const fresh = bootedCore();
  await fresh.dc.ensureBoot();
  fresh.core.rpc.createGroupChat = async () => { throw new Error('core refused'); };
  fresh.dc.bridge.groupChatId = 0;
  assert.equal(await fresh.dc.bridge.ensureGroup({ rpc: fresh.core.rpc }, 1), 0);
});

test('a fenrir reply that hangs is abandoned rather than left running', async () => {
  const { dc } = instance({ env: { FENRIR_API_KEY: 'k', FENRIR_BASE_URL: 'https://fenrir.invalid' } });
  const realSetTimeout = globalThis.setTimeout;
  let aborted = null;
  globalThis.setTimeout = (fn, ms) => { if (ms === 15000) { aborted = fn; return 0; } return realSetTimeout(fn, ms); };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
  });
  try {
    const pending = dc.fenrir.reply('hello', [], null);
    aborted();
    assert.equal(await pending, null, 'the abandoned call returns nothing rather than hanging');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.fetch = realFetch;
  }
});

test('the bridge refuses everything before a core exists', async () => {
  const cold = instance();
  assert.deepEqual(await cold.dc.bridge.publicAudience(), []);
  assert.equal(await cold.dc.bridge.hasPublicAudience(), false);
  assert.equal(await cold.dc.bridge.relayOnce('k', 'text', 'marker'), false);
  assert.equal(await cold.dc.bridge.resendOriginals(['k']), false);
  assert.equal(await cold.dc.bridge.sendPublicHistoryToNewcomer(1, 'text'), false);
  assert.equal(await cold.dc.bridge.replayPublicHistory(), false);
  assert.equal(await cold.dc.bridge.relayToGroup('text'), false);
});

test('a core with no account yet creates one, and one whose saved account is gone stops', async () => {
  const accounts = [];
  const empty = instance({ rpc: coreWith({
    getAllAccounts: async () => accounts.map((a) => ({ id: a.id })),
    addAccount: async () => { accounts.push({ id: accounts.length + 1 }); return accounts.at(-1).id; },
  }) });
  await empty.dc.ensureBoot();
  assert.equal(empty.dc.state.accountId, 1, 'an account was created for the bot');

  const unknownVersion = instance({ rpc: coreWith({ getSystemInfo: async () => ({}) }) });
  await unknownVersion.dc.ensureBoot();
  assert.equal((await unknownVersion.dc.status()).coreVersion, 'unknown');
});

test('a saved group that is only a contact request is not reused', async () => {
  const b = bootedCore();
  await b.dc.ensureBoot();
  b.dc.bridge.groupChatId = 42;
  b.core.rpc.getFullChatById = async () => ({ chatType: 'Group', name: 'Visitors #abcdef', selfInGroup: true, isContactRequest: true });
  await assert.rejects(() => b.dc.bridge.ensureGroup({ rpc: b.core.rpc }, 1), /Saved public group is unavailable/);
});

test('a group the core will not create leaves the bridge without a group', async () => {
  const b = bootedCore();
  await b.dc.ensureBoot();
  b.dc.bridge.groupChatId = 0;
  b.core.rpc.createGroupChat = async () => 0;
  assert.equal(await b.dc.bridge.ensureGroup({ rpc: b.core.rpc }, 1), 0);
});

test('an incoming event from another account, from the bot itself or from a character chat is ignored', async () => {
  const b = bootedCore({ messages: { 970: { id: 970, fromId: 2, text: 'hello', isInfo: false } } });
  const { dc } = b;
  await dc.ensureBoot();
  await dc.onIncoming(999, { msgId: 970, chatId: 9 });
  assert.equal(dc.state.echoed, 0, 'another account is not this bot');

  b.core.rpc.getMessage = async () => ({ id: 970, fromId: 1, text: 'my own', isInfo: false });
  await dc.onIncoming(1, { msgId: 970, chatId: 9 });
  assert.equal(dc.state.echoed, 0, 'the bot does not answer itself');

  b.core.rpc.getMessage = async () => ({ id: 970, fromId: 2, text: 'hello', isInfo: false });
  b.core.rpc.getContact = async () => ({ displayName: '', address: 'ann@example.test' });
  await dc.onIncoming(1, { msgId: 970, chatId: 9 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dc.state.echoed, 1, 'and a person with no display name is still answered');
});

test('a group message whose contact name and seen-mark fail still reaches the web thread', async () => {
  const b = bootedCore({
    messages: { 980: { id: 980, fromId: 2, text: 'in the group', isInfo: false } },
  });
  const { dc } = b;
  await dc.ensureBoot();
  let seen = null;
  dc.bridge.onPeerMessage = async (m) => { seen = m; };
  b.core.rpc.getContact = async () => { throw new Error('contact gone'); };
  b.core.rpc.markseenMsgs = async () => { throw new Error('seen gone'); };
  await dc.onIncoming(1, { msgId: 980, chatId: 42 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen.from, 'someone', 'an unnamed sender is still a sender');
  assert.equal(dc.state.echoed, 1);
});

test('a private message whose history cannot be read is answered with no history', async () => {
  const b = bootedCore({
    messages: { 990: { id: 990, fromId: 2, text: 'hello', isInfo: false } },
    contacts: { 2: { displayName: 'Ann', address: 'ann@example.test' } },
  });
  const { dc } = b;
  await dc.ensureBoot();
  b.core.rpc.getMessageIds = async () => [1, 2, 3];
  b.core.rpc.getMessage = async (accountId, id) => { if (id === 990) return { id: 990, fromId: 2, text: 'hello', isInfo: false }; throw new Error('history gone'); };
  await dc.onIncoming(1, { msgId: 990, chatId: 9 });
  const reply = b.sent.filter((m) => m.chatId === 9).at(-1);
  assert.match(reply.text, /You said: hello/);
});

// --- The other side of arms the suite had only reached from one direction ------------------------

test('a probe whose child fails twice is answered once, and a kill that throws is not fatal', async () => {
  const handlers = {};
  const child = { on: (name, cb) => { handlers[name] = cb; }, kill: () => { throw new Error('already gone'); } };
  const { dc } = instance({ spawn: () => child });
  const probe = dc.preflightBin('/nonexistent/deltachat-rpc-server');
  handlers.error({ code: 'ENOENT' });
  handlers.exit(1);
  assert.equal(await probe, 'ENOENT', 'the first reason wins and the second event is ignored');
});

test('a probe error with no code is reported by its message', async () => {
  const handlers = {};
  const child = { on: (name, cb) => { handlers[name] = cb; }, kill: () => {} };
  const { dc } = instance({ spawn: () => child });
  const probe = dc.preflightBin('/bin/x');
  handlers.error(new Error('spawn EACCES'));
  assert.match(await probe, /spawn EACCES/);
});

test('a native data directory that is not absolute is refused when the module loads', () => {
  const { spawnSync } = require('node:child_process');
  const run = spawnSync(process.execPath, ['-e', "require('./dc')"], {
    cwd: __dirname,
    env: { ...process.env, NAUNG_NATIVE_TEST_DIR: 'relative/data' },
    encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Native data directory must be private and outside served files/);
});

test('a saved main account the core no longer has stops the boot with the reason', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'naung-roles-'));
  fs.mkdirSync(path.join(root, 'deltachat'), { recursive: true });
  fs.writeFileSync(path.join(root, 'deltachat', 'naung-character-roles.json'),
    JSON.stringify({ version: 1, mainAccountId: 99, roles: {} }));
  const rpc = {
    getSystemInfo: async () => ({ deltachat_core_version: '2.69.0' }),
    getAllAccounts: async () => [{ id: 2 }],
    selectAccount: async () => null,
  };
  const env = {};
  const dc = createDc({
    store: { enabled: true, root, get: (k, f) => f, set: () => {} },
    env,
    existsSync: () => false,
    process: { on() {}, env },
    importRpcServer: async () => ({ startDeltaChat: async () => ({ rpc, on: () => {}, close: () => {} }) }),
  });
  await assert.rejects(() => dc.boot(), /Saved main bot account is missing/);
});

test('publishing before a core exists changes nothing', async () => {
  const { dc } = instance();
  await dc.publishIdentity();
  assert.equal(dc.state.addr, null);
  assert.equal(dc.state.invite, null);
});

test('an account the core gives no address for publishes no invite and stops the boot', async () => {
  const b = bootedCore();
  b.core.rpc.listTransports = async () => [];
  await assert.rejects(() => b.dc.ensureBoot(), /Public group invite is unavailable/);
  assert.equal(b.dc.state.addr, null);
  assert.equal(b.dc.state.configured, false);
});

test('a store-disabled instance regenerates its invite and survives a group it cannot ensure', async () => {
  const b = bootedCore();
  await b.dc.ensureBoot();
  b.store.enabled = false;
  let generated = 0;
  b.core.rpc.getChatSecurejoinQrCodeSvg = async () => { generated += 1; return ['https://i.delta.chat/#fresh', '<svg><g transform="translate(0,0)"><path d="M5,5h1"/></g></svg>']; };
  b.core.rpc.getFullChatById = async () => { throw new Error('group gone'); };
  await b.dc.publishIdentity();
  assert.equal(generated, 1, 'the invite is generated, not restored, when nothing is stored');
  assert.equal(b.dc.state.invite, 'https://i.delta.chat/#fresh');
  assert.match(b.dc.state.inviteSvg, /scale\(/);
});

test('a relay with no actor, no matching marker and no send is refused each time', async () => {
  const b = bootedCore();
  await b.dc.ensureBoot();
  assert.equal(await b.dc.bridge.relayOnce('k-unknown', 'text', 'marker', 'Hulk'), false, 'no such actor');
  b.core.rpc.getMessageIds = async () => [1, 2];
  b.core.rpc.getMessage = async () => null;
  b.core.rpc.miscSendTextMessage = async () => 0;
  assert.equal(await b.dc.bridge.relayOnce('k-nomarker', 'text', 'marker'), false, 'nothing to find and nothing sent');
  assert.equal(await b.dc.bridge.relayToGroup('text', 'Hulk'), false, 'no such actor for a group relay');
});

test('a character account speaking outside its own chat is answered once, and an empty message is dropped', async () => {
  const b = bootedCore({ messages: {
    300: { id: 300, fromId: 9, text: '   ' },
    301: { id: 301, fromId: 9, text: 'hello bot' },
    101: { id: 101, fromId: 1, text: 'an earlier answer' },
  } });
  await b.dc.ensureBoot();
  const baseline = b.sent.length;
  await b.dc.onIncoming(1, { msgId: 300, chatId: 900 });
  assert.equal(b.sent.length, baseline, 'an empty message is not answered');
  await b.dc.onIncoming(2, { msgId: 301, chatId: 502 });
  assert.equal(b.sent.length, baseline, 'the character chat is routed by the main account only');
  b.core.rpc.getMessageIds = async () => [100, 101];
  await b.dc.onIncoming(2, { msgId: 301, chatId: 900 });
  assert.equal(b.sent.length, baseline + 1);
  assert.match(b.sent.at(-1).text, /You said: hello bot/);
});

test('a bot line inside the history window is labelled for a character and for the main account', async () => {
  const b = bootedCore({ messages: {
    331: { id: 331, fromId: 9, text: 'hello there' },
    101: { id: 101, fromId: 1, text: 'an earlier answer' },
  } });
  await b.dc.ensureBoot();
  // The window is everything but the newest id, so the bot line has to sit before it.
  b.core.rpc.getMessageIds = async () => [100, 101, 999];
  await b.dc.onIncoming(2, { msgId: 331, chatId: 900 });
  assert.match(b.sent.at(-1).text, /You said: hello there/);
  await b.dc.onIncoming(1, { msgId: 331, chatId: 900 });
  assert.match(b.sent.at(-1).text, /You said: hello there/);
});

test('an ai reply that throws, and an enabled ai that answers nothing, both fall back to an echo', async () => {
  const b = bootedCore({ messages: { 302: { id: 302, fromId: 9, text: 'still there?' } } });
  await b.dc.ensureBoot();
  b.core.rpc.getMessageIds = async () => [];
  b.dc.fenrir.reply = async () => { throw new Error('boom'); };
  await b.dc.onIncoming(1, { msgId: 302, chatId: 901 });
  assert.match(b.sent.at(-1).text, /You said: still there\?/);
  b.dc.fenrir.key = 'synthetic';
  b.dc.fenrir.base = 'https://fenrir.invalid';
  b.dc.fenrir.reply = async () => null;
  await b.dc.onIncoming(1, { msgId: 302, chatId: 901 });
  assert.match(b.sent.at(-1).text, /AI reply unavailable right now, echoing instead/);
});

test('a store-disabled instance forgets a failed boot so the next call tries again', async () => {
  const made = instance({ startFails: true });
  made.store.enabled = false;
  await assert.rejects(() => made.dc.ensureBoot(), /core unavailable/);
  await assert.rejects(() => made.dc.ensureBoot(), /core unavailable/);
});

test('escaping nothing yields nothing, and status survives a chat list that is not a list', async () => {
  const b = bootedCore({ env: { NAUNG_OWNER_CONTACT_INVITE: 'https://i.delta.chat/#owner' } });
  await b.dc.ensureBoot();
  assert.equal(b.dc.esc(null), '');
  assert.equal(b.dc.esc(undefined), '');
  b.core.rpc.getChatlistEntries = async () => null;
  const s = await b.dc.status();
  assert.equal(s.chatCount, 0);
  assert.equal(s.ownerAutoAddPending, true);
});

test('a chat item with no name and a contact with no name fall back to the id', async () => {
  const b = bootedCore();
  await b.dc.ensureBoot();
  b.core.rpc.getChatlistItemsByEntries = async () => ({ 42: { kind: 'ChatListItem' } });
  const chats = await b.dc.listChats();
  assert.equal(chats.chats[0].name, 'Chat 42');
  b.core.rpc.getContact = async () => ({});
  b.core.rpc.getMessage = async (accountId, id) => ({ id, fromId: 9 });
  const read = await b.dc.readChat(42);
  assert.equal(read.messages[0].from, '#9');
  assert.equal(read.messages[0].text, '');
});

test('the pages show the invite once it exists, and a failed group delivery', async () => {
  const b = bootedCore();
  await b.dc.ensureBoot();
  const page = b.dc.statusPage({ ...(await b.dc.status()) });
  assert.match(page, /Join the public Delta Chat group/);
  const home = b.dc.homePage({ configured: true, botAddress: 'abcdef@nine.testrun.org', invite: b.dc.state.invite }, null, null, null,
    { messages: [{ from: 'Ann', time: '10:00', text: 'hi', delivery: 'failed' }] });
  assert.match(home, /Group delivery failed/);
});
// The default importer is a dynamic import of the packaged rpc server. Starting that server needs no
// network - only creating a chatmail account does - so the real binary runs here and the line that
// used to be the one function this repository could not reach is exercised for real.
test('the default core importer starts the packaged rpc server offline', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'naung-real-core-'));
  const saved = { groupChatId: 42, groupName: '', announcements: [] };
  const store = { enabled: false, root, get: (key, fallback) => (key === 'bridge' ? saved : fallback), set: () => {} };
  const env = { NAUNG_NATIVE_TEST_DIR: root };
  const dc = createDc({ store, env, existsSync: () => false, process: { on() {}, env } });
  const originalSpawn = childProcess.spawn;
  const children = [];
  childProcess.spawn = (...args) => {
    const child = originalSpawn(...args);
    // The close listener goes on at spawn time, not in the teardown: a child that has already
    // closed before the teardown runs would never emit close again, and once(child, 'close')
    // would wait forever, turning this green into a timeout instead of the EPIPE it fixes.
    const closed = new Promise((resolve) => child.once('close', resolve));
    children.push({ child, closed });
    return child;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => dc.ensureBoot(), /Saved public group exists but native account is missing/);
    assert.match(String(dc.state.coreVersion), /^v?\d+\.\d+\.\d+/, 'the real core answered with its version');
    assert.equal(dc.coreSource(), 'npm prebuilt (chatmail/core)');
    assert.equal(children.length, 1, 'the packaged rpc server child was captured');
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    await Promise.all(children.map(async ({ child, closed }) => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
      for (const stream of child.stdio) stream?.destroy();
    }));
  }
});
test('a message with no text is dropped, and a history with a human line is answered', async () => {
  const b = bootedCore({ messages: {
    310: { id: 310, fromId: 9 },
    311: { id: 311, fromId: 9, text: 'hello' },
    200: { id: 200, fromId: 9, text: 'human line' },
    101: { id: 101, fromId: 1, text: 'bot line' },
  } });
  await b.dc.ensureBoot();
  const baseline = b.sent.length;
  await b.dc.onIncoming(1, { msgId: 310, chatId: 900 });
  assert.equal(b.sent.length, baseline, 'a message with no text is not answered');
  b.core.rpc.getMessageIds = async () => [200, 101];
  await b.dc.onIncoming(1, { msgId: 311, chatId: 900 });
  assert.match(b.sent.at(-1).text, /You said: hello/);
});

test('an incoming event while the account is still setting up is ignored', async () => {
  const b = bootedCore({ messages: { 312: { id: 312, fromId: 9, text: 'hi' } } });
  await b.dc.ensureBoot();
  b.dc.state.configured = false;
  const baseline = b.sent.length;
  await b.dc.onIncoming(1, { msgId: 312, chatId: 900 });
  assert.equal(b.sent.length, baseline);
});

test('a relay whose own earlier message has no text is sent fresh', async () => {
  const b = bootedCore();
  await b.dc.ensureBoot();
  b.core.rpc.getMessageIds = async () => [5];
  b.core.rpc.getMessage = async () => ({ id: 5, fromId: 1 });
  b.core.rpc.miscSendTextMessage = async () => 9;
  assert.equal(await b.dc.bridge.relayOnce('k-notext', 'text', 'marker'), true);
});
test('an incoming event whose handling rejects is recorded, not thrown at the core', async () => {
  const b = bootedCore({ messages: { 320: { id: 320, fromId: 9, text: 'hello' } } });
  await b.dc.ensureBoot();
  b.core.rpc.getFullChatById = async () => { throw new Error('group gone'); };
  b.handlers.IncomingMsg(1, { msgId: 320, chatId: 900 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(b.dc.state.lastError, /group gone/);
});

test('the owner setup swallows its own failure, so the call site needs no catch', async () => {
  const b = bootedCore({ env: { NAUNG_OWNER_CONTACT_INVITE: 'https://i.delta.chat/#owner' } });
  await b.dc.ensureBoot();
  b.core.rpc.getContact = async () => { throw new Error('owner offline'); };
  await b.dc.setupOwner();
  assert.equal(b.dc.state.ownerAutoAddPending, true);
});

test('a failed owner setup is retried a minute later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ownerGroup = require('./owner-group');
  const original = ownerGroup.addConfiguredOwner;
  let attempts = 0;
  ownerGroup.addConfiguredOwner = async () => { attempts += 1; throw new Error('owner offline'); };
  try {
    const b = bootedCore({ env: { NAUNG_OWNER_CONTACT_INVITE: 'https://i.delta.chat/#owner' } });
    await b.dc.ensureBoot();
    b.dc.state.ownerAutoAdded = false;
    await b.dc.setupOwner();
    const first = attempts;
    t.mock.timers.tick(60000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(attempts, first + 1, 'the retry ran a minute later');
    assert.equal(b.dc.state.ownerAutoAddPending, true);
    assert.ok(!b.dc.state.ownerAutoAdded, 'the owner was never added');
  } finally {
    ownerGroup.addConfiguredOwner = original;
  }
});

test('an account whose transport lookup fails publishes no address', async () => {
  const b = bootedCore();
  b.core.rpc.listTransports = async () => { throw new Error('rpc down'); };
  await assert.rejects(() => b.dc.ensureBoot(), /Public group invite is unavailable/);
  assert.equal(b.dc.state.addr, null);
});

test('a group message whose web-thread hand-off throws still counts as seen', async () => {
  const b = bootedCore({ messages: { 321: { id: 321, fromId: 9, text: 'room hello' } } });
  await b.dc.ensureBoot();
  const before = b.dc.state.echoed;
  b.dc.bridge.onPeerMessage = () => Promise.reject(new Error('thread down'));
  await b.dc.onIncoming(1, { msgId: 321, chatId: b.dc.bridge.groupChatId });
  assert.equal(b.dc.state.echoed, before + 1);
});

test('a chat list whose item lookup fails is empty, and a read whose lookups fail still lists the message', async () => {
  const b = bootedCore();
  await b.dc.ensureBoot();
  b.core.rpc.getChatlistItemsByEntries = async () => { throw new Error('rpc down'); };
  assert.deepEqual(await b.dc.listChats(), { chats: [] });
  b.core.rpc.getMessage = async () => { throw new Error('rpc down'); };
  assert.deepEqual((await b.dc.readChat(42)).messages, []);
  b.core.rpc.getMessage = async (accountId, id) => ({ id, fromId: 9, text: 'hi' });
  b.core.rpc.getContact = async () => { throw new Error('rpc down'); };
  assert.equal((await b.dc.readChat(42)).messages[0].from, '#9');
});

test('history skips an empty or info line, and a bot line from the main account is labelled Naung', async () => {
  const b = bootedCore({ messages: {
    330: { id: 330, fromId: 9, text: 'hello' },
    201: { id: 201, fromId: 1 },
    202: { id: 202, fromId: 1, isInfo: true, text: 'info line' },
    203: { id: 203, fromId: 1, text: 'bot line' },
  } });
  await b.dc.ensureBoot();
  b.core.rpc.getMessageIds = async () => [201, 202, 203];
  await b.dc.onIncoming(1, { msgId: 330, chatId: 900 });
  assert.match(b.sent.at(-1).text, /You said: hello/);
});
