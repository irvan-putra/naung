const test = require('node:test');
const assert = require('node:assert/strict');
const { shell, statusPage, chatsPage, chatPage, homePage } = require('./dc');

// The pages are the part of dc.js that needs no Delta Chat core: plain data in, page text out.
// Nothing here stubs a client, because none of these functions touch one.

test('shell escapes its title and only offers the back link when asked', () => {
  const withBack = shell('A & B <c>', '<p>body</p>');
  assert.match(withBack, /<title>A &amp; B &lt;c&gt;<\/title>/);
  assert.match(withBack, /<p>body<\/p><p><a href="\/">&larr; Dimensional chat<\/a><\/p>/);
  const noBack = shell('t', 'b', true);
  assert.doesNotMatch(noBack, /Dimensional chat/);
  assert.match(noBack, /<body><main>b<\/main><\/body>/);
});

test('status page reports a core that failed to start, and nothing else', () => {
  const page = statusPage({}, new Error('spawn failed <bad>'));
  assert.match(page, /core<\/dt><dd>failed to start: Error: spawn failed &lt;bad&gt;/);
  assert.doesNotMatch(page, /Join the public Delta Chat group/);
  assert.match(page, /Message contents are never shown here/);
});

test('status page reports the account state and the messaging gate', () => {
  const base = { coreVersion: '2.69.0', coreSource: 'npm', botAddress: 'bot@nine.testrun.org', chatCount: 3, echoed: 7 };
  const unconfigured = statusPage({ ...base, configured: false, configuring: false, publicMode: false, messagingEnabled: false });
  assert.match(unconfigured, /<dd>not configured<\/dd>/);
  assert.match(unconfigured, /disabled \(messaging UI not enabled\)/);
  assert.match(unconfigured, /<dt>echoed<\/dt><dd>7<\/dd>/);
  const settingUp = statusPage({ ...base, configured: false, configuring: true, publicMode: false, messagingEnabled: true });
  assert.match(settingUp, /setting up its account, refresh in a few seconds/);
  assert.match(settingUp, /password-gated/);
  const live = statusPage({ ...base, configured: true, publicMode: true, messagingEnabled: true, lastError: 'rpc transport lost <EPIPE>' });
  assert.match(live, /<dd>bot@nine.testrun.org<\/dd>/);
  assert.match(live, /public demo \(no password\)/);
  assert.match(live, /last error<\/dt><dd>rpc transport lost &lt;EPIPE&gt;/);
});

test('chats page says why it is disabled, and lists what it was given', () => {
  assert.match(chatsPage({ disabled: 'messaging is off' }), /<p>messaging is off<\/p>/);
  assert.match(chatsPage({ chats: [] }), /<li>No chats yet\.<\/li>/);
  const page = chatsPage({ chats: [{ id: 42, name: 'A & B', preview: 'x'.repeat(200) }] });
  assert.match(page, /href="\/deltachat\/chat\?id=42"/);
  assert.match(page, /A &amp; B/);
  assert.match(page, new RegExp('>' + 'x'.repeat(120) + '<'));
  assert.doesNotMatch(page, new RegExp('x'.repeat(121)));
});

test('chat page renders delivery state, the lock, and the send form', () => {
  assert.match(chatPage({ disabled: 'no password' }), /<p>no password<\/p>/);
  assert.match(chatPage({ chat: { name: 'Empty', id: 7, encrypted: false }, messages: [] }), /<p>No messages yet\.<\/p>/);
  const page = chatPage({
    chat: { name: 'Room <1>', id: 9, encrypted: true },
    messages: [
      { from: 'Ann', time: '10:00', text: 'hello', delivery: 'failed' },
      { from: 'Bob', time: '10:01', text: 'hi', delivery: 'pending' },
      { from: 'Cid', time: '10:02', text: 'plain' },
    ],
  });
  assert.match(page, /Chat: Room &lt;1&gt;/);
  assert.match(page, /<h1>Room &lt;1&gt; &#128274;<\/h1>/);
  assert.match(page, /Group delivery failed/);
  assert.match(page, /Group delivery pending/);
  assert.match(page, /<input type="hidden" name="chat" value="9">/);
  assert.match(page, /plain/);
});

test('home page reports a failed start and no visitor form', () => {
  const page = homePage({}, new Error('boom'));
  assert.match(page, /The demo bot failed to start: Error: boom/);
  assert.doesNotMatch(page, /Web visitor chat/);
  assert.match(page, /Demo store \(Midtrans sandbox checkout\)/);
});

test('home page while the bot is still setting up refreshes itself and disables the form', () => {
  const page = homePage({ configured: false }, null, null, null, { messages: [] });
  assert.match(page, /The bot team is setting up/);
  assert.match(page, /<input type="text" name="text" placeholder="Type a message" autocomplete="off" maxlength="500" disabled>/);
  assert.match(page, /<button type="submit" disabled>Send<\/button>/);
  assert.match(page, /location\.reload\(\)/);
  assert.match(page, /No messages yet\. Be the first\./);
});

test('home page with a configured bot shows the invite and the visitor messages', () => {
  const page = homePage(
    { configured: true, inviteSvg: '<svg id="qr"></svg>', invite: 'https://i.delta.chat/#abc&def', botAddress: 'bot@nine.testrun.org' },
    null,
    null,
    null,
    { messages: [{ from: 'Ann <a>', time: '10:00', text: 'hi & bye', delivery: 'pending' }] },
  );
  assert.match(page, /Join the public Delta Chat group from your app/);
  assert.match(page, /<a href="https:\/\/i\.delta\.chat\/#abc&amp;def">/);
  assert.match(page, /Ann &lt;a&gt; &middot; 10:00 · Group delivery pending/);
  assert.match(page, /hi &amp; bye/);
  assert.doesNotMatch(page, /disabled>/);
});

test('a marketplace pay link becomes the sandbox checkout, and nothing else does', () => {
  const pay = 'Pay here: https://irvan.app.neoapp.id/pay?order_id=NAUNGDEMO-7-a1b2c3&checkout=1 thanks';
  const bot = homePage({ configured: true }, null, null, null, {
    messages: [{ from: 'Marketplace', time: '10:00', text: pay, origin: 'bot', speaker: 'Marketplace' }],
  });
  assert.match(bot, /<a href="https:\/\/vanipy\.com\/naung\/\?order_id=NAUNGDEMO-7-a1b2c3">Open sandbox checkout<\/a>/);
  const human = homePage({ configured: true }, null, null, null, {
    messages: [{ from: 'Ann', time: '10:00', text: pay, origin: 'human' }],
  });
  // The page's own polling script always contains the words; what must be absent is the link.
  assert.doesNotMatch(human, /<a href="https:\/\/vanipy\.com\/naung\/\?order_id=/);
  assert.match(human, /https:\/\/irvan\.app\.neoapp\.id\/pay\?order_id=NAUNGDEMO-7-a1b2c3&amp;checkout=1/);
  const otherBot = homePage({ configured: true }, null, null, null, {
    messages: [{ from: 'Ironman', time: '10:00', text: pay, origin: 'bot', speaker: 'Ironman' }],
  });
  assert.doesNotMatch(otherBot, /<a href="https:\/\/vanipy\.com\/naung\/\?order_id=/);
});
