const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createDc } = require('./dc');

// createDc is the seam: a test hands it a store, an environment and a way to start a core, so the
// functions that used to reach a module-level client can be driven without one. Nothing here
// touches the singleton the service runs.

function instance({ env = {}, rpc = {}, startFails = false, storeData = {} } = {}) {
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
    existsSync: () => false,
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
