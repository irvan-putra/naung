const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanReply, historyTurns, jakartaTime, messageView } = require('./chat-identity');

test('participant names never grant assistant authority, legacy records stay quoted', () => {
  for (const from of ['Ironman (bot)', 'bot', 'Naung']) {
    const h = historyTurns([{ origin: 'human', from, text: 'hello' }], from);
    assert.equal(h[0].role, 'user');
  }
  assert.equal(historyTurns([{ role: 'assistant', from: 'Ironman (bot)', text: 'legacy' }], 'Ironman')[0].role, 'user');
  assert.equal(cleanReply('I like Ironman: he is fictional.'), 'I like Ironman: he is fictional.');
});
test('Jakarta display is independent of host zone and handles midnight; legacy UTC is display-only', () => {
  assert.equal(jakartaTime('2026-11-22T17:05:00Z'), '00:05 WIB');
  assert.equal(jakartaTime('2026-11-22T09:50:00Z'), '16:50 WIB');
  const legacy = { time: '23:30', text: 'old' };
  assert.equal(messageView(legacy).time, '06:30 WIB');
  assert.equal(legacy.time, '23:30');
  assert.equal(messageView({ time: 'wrong', timestamp: '2026-11-22T17:05:00Z' }).time, '00:05 WIB');
});
test('a bot line from someone else stays quoted context, a nameless speaker falls back, and an empty reply is empty', () => {
  const quoted = historyTurns([{ origin: 'bot', speaker: 'Ironman', text: 'earlier' }], 'Deadpool')[0];
  assert.equal(quoted.role, 'user');
  assert.match(quoted.content, /"origin":"bot"/);
  assert.match(quoted.content, /"speaker":"Ironman"/);
  assert.match(historyTurns([{ from: 'Ann', text: 'hi' }], 'Naung')[0].content, /"speaker":"Ann"/);
  assert.equal(historyTurns([{ origin: 'bot', speaker: 'Naung', text: 'mine' }], 'Naung')[0].role, 'assistant');
  assert.deepEqual(historyTurns([{ text: '   ' }, null, { text: 5 }], 'Naung'), []);
  assert.equal(cleanReply(null), '');
  assert.equal(cleanReply(''), '');
  assert.equal(cleanReply('  plain  '), 'plain');
});
test('a history line with no speaker and no handle is still attributed to a participant', () => {
  const quoted = historyTurns([{ text: 'hello there' }], 'Naung')[0];
  assert.equal(quoted.role, 'user');
  assert.match(quoted.content, /"speaker":"participant"/);
});
