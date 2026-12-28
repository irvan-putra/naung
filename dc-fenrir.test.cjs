const test = require('node:test');
const assert = require('node:assert/strict');
const { fenrir } = require('./dc');

// The real fenrir object, not a copy sliced out of the source: the point is to cover the code the
// service actually runs. Its key, base and counters are plain properties, so a test can set them,
// and the only thing stubbed is the network, which is not this repository's code.

function withFenrir(settings, body) {
  const saved = { key: fenrir.key, base: fenrir.base, used: fenrir.used, maxRequests: fenrir.maxRequests, fetch: globalThis.fetch, warn: console.warn };
  Object.assign(fenrir, { key: 'synthetic', base: 'https://fenrir.invalid', used: 0, maxRequests: 200, ...settings });
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  return Promise.resolve()
    .then(() => body(warnings))
    .finally(() => {
      Object.assign(fenrir, { key: saved.key, base: saved.base, used: saved.used, maxRequests: saved.maxRequests });
      globalThis.fetch = saved.fetch;
      console.warn = saved.warn;
    });
}

const answer = (content) => async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

test('a reply that cleans down to nothing is no reply at all', () => withFenrir({}, async () => {
  globalThis.fetch = answer('[bot]');
  assert.equal(await fenrir.reply('hello', [], null), null, 'a label-only answer is not an answer');
}));

test('fenrir is off unless it has both a key and a base', () => {
  const saved = { key: fenrir.key, base: fenrir.base };
  try {
    fenrir.key = '';
    fenrir.base = 'https://fenrir.invalid';
    assert.equal(fenrir.enabled(), false);
    fenrir.key = 'k';
    fenrir.base = '';
    assert.equal(fenrir.enabled(), false);
    fenrir.base = 'https://fenrir.invalid';
    assert.equal(fenrir.enabled(), true);
  } finally {
    Object.assign(fenrir, saved);
  }
});

test('a character is only chosen when a human names one', () => {
  assert.equal(fenrir.personaFor('hey DEADPOOL, say something'), 'Deadpool');
  assert.equal(fenrir.personaFor('wade wilson!'), 'Deadpool');
  assert.equal(fenrir.personaFor('Iron Man are you there'), 'Ironman');
  assert.equal(fenrir.personaFor('tony stark?'), 'Ironman');
  assert.equal(fenrir.personaFor('ironman'), 'Ironman');
  assert.equal(fenrir.personaFor('deadpoolish nonsense'), null);
  assert.equal(fenrir.personaFor('just a question'), null);
  assert.equal(fenrir.personaFor(null), null);
  assert.equal(fenrir.personaFor(undefined), null);
});

test('no key means no request at all', () => withFenrir({ key: '' }, async () => {
  let called = false;
  globalThis.fetch = async () => { called = true; return { ok: true, json: async () => ({}) }; };
  assert.equal(await fenrir.reply('hello', [], null), null);
  assert.equal(called, false);
  assert.equal(fenrir.used, 0);
}));

test('the request budget is a hard stop', () => withFenrir({ used: 3, maxRequests: 3 }, async () => {
  let called = false;
  globalThis.fetch = async () => { called = true; return { ok: true, json: async () => ({}) }; };
  assert.equal(await fenrir.reply('hello', [], null), null);
  assert.equal(called, false);
}));

test('a good answer comes back cleaned, and the request carries the room and the speaker', () => withFenrir({}, async () => {
  let sent;
  globalThis.fetch = async (url, opts) => { sent = { url, opts, body: JSON.parse(opts.body) }; return answer('  Naung: the answer  ')(url, opts); };
  const out = await fenrir.reply('what is this?', [{ origin: 'human', from: 'Ann', text: 'hello' }], null);
  assert.equal(out, 'the answer');
  assert.equal(sent.url, 'https://fenrir.invalid/chat/completions');
  assert.equal(sent.opts.headers.authorization, 'Bearer synthetic');
  assert.equal(sent.body.model, fenrir.model);
  assert.equal(sent.body.max_tokens, 300);
  assert.match(sent.body.messages[0].content, /you are Naung, not either character/);
  assert.match(sent.body.messages[0].content, /Dimensional Marvel Stores/);
  assert.ok(sent.body.messages.length >= 3);
  assert.equal(sent.body.messages.at(-1).content, 'what is this?');
  assert.equal(fenrir.used, 1);
}));

test('each character gets its own line and its own catalog', () => withFenrir({}, async () => {
  let body;
  globalThis.fetch = async (url, opts) => { body = JSON.parse(opts.body); return answer('fine')(url, opts); };
  await fenrir.reply('deadpool, a joke please', [], 'Deadpool');
  assert.match(body.messages[0].content, /you are the character Deadpool/);
  assert.doesNotMatch(body.messages[0].content, /you are the character Ironman/);
  await fenrir.reply('ironman, a joke please', [], 'Ironman');
  assert.match(body.messages[0].content, /you are the character Ironman/);
}));

test('a long message is cut to the model limit before it is sent', () => withFenrir({}, async () => {
  let body;
  globalThis.fetch = async (url, opts) => { body = JSON.parse(opts.body); return answer('ok')(url, opts); };
  await fenrir.reply('x'.repeat(1500), [], null);
  assert.equal(body.messages.at(-1).content.length, 1000);
}));

test('an invalid answer from a provider that sent no status code is logged without a code', () => withFenrir({}, async (warnings) => {
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '   ' } }] }) });
  assert.equal(await fenrir.reply('hello', [], null), null);
  assert.match(warnings[0], /"category":"invalid_response"/);
  assert.match(warnings[0], /"status":null/);
}));

test('an http failure is logged without the body and returns nothing', () => withFenrir({}, async (warnings) => {
  globalThis.fetch = async () => ({ ok: false, status: 502, json: async () => ({}) });
  assert.equal(await fenrir.reply('hello', [], null), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[Fenrir\] reply unavailable/);
  assert.match(warnings[0], /"status":502/);
  assert.match(warnings[0], /"category":"http_error"/);
}));

test('a body that is not json is an invalid response', () => withFenrir({}, async (warnings) => {
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } });
  assert.equal(await fenrir.reply('hello', [], null), null);
  assert.match(warnings[0], /"category":"invalid_response"/);
}));

test('an empty answer is no answer', () => withFenrir({}, async (warnings) => {
  for (const content of ['', '   ', null, 42]) {
    globalThis.fetch = answer(content);
    assert.equal(await fenrir.reply('hello', [], null), null);
  }
  assert.equal(warnings.length, 4);
  assert.match(warnings[0], /"category":"invalid_response"/);
}));

test('a timeout is reported as a timeout and a broken call as a request error', () => withFenrir({}, async (warnings) => {
  globalThis.fetch = async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; };
  assert.equal(await fenrir.reply('hello', [], null), null);
  globalThis.fetch = async () => { throw new Error('socket hang up'); };
  assert.equal(await fenrir.reply('hello', [], null), null);
  assert.match(warnings[0], /"category":"timeout"/);
  assert.match(warnings[1], /"category":"request_error"/);
}));

// Ported from chat-identity.test.cjs, which used to slice the fenrir block out of the source and
// run the copy in a vm. The assertions are the same; the difference is that these call the object
// the service actually uses, so a break in the real block fails here.
test('character transcript labels are stripped, and only the active speaker is the assistant', () => withFenrir({}, async () => {
  for (const persona of [null, 'Deadpool', 'Ironman']) {
    let captured;
    globalThis.fetch = async (url, opts) => {
      captured = JSON.parse(opts.body);
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '[Deadpool] Ironman (bot): [bot] Synthetic answer.' } }] }) };
    };
    const out = await fenrir.reply('A synthetic question', [{ origin: 'bot', speaker: 'Ironman', text: 'Ironman (bot): Earlier answer' }], persona);
    assert.equal(out, 'Synthetic answer.');
    const previous = captured.messages[1];
    if (persona === 'Ironman') {
      assert.equal(previous.role, 'assistant');
      assert.equal(previous.content, 'Earlier answer');
    } else {
      assert.equal(previous.role, 'user');
      assert.match(previous.content, /Quoted room context/);
    }
    const prompt = captured.messages[0].content;
    assert.match(prompt, new RegExp(persona ? 'you are the character ' + persona : 'you are Naung'));
    assert.match(prompt, /Never output speaker names/);
  }
}));
test('a provider answer with no numeric status, and an answer that cleans to nothing', () => withFenrir({}, async (warnings) => {
  globalThis.fetch = async () => ({ ok: false, json: async () => ({}) });
  assert.equal(await fenrir.reply('hello', [], null), null);
  assert.match(warnings[0], /"category":"http_error"/);
  assert.match(warnings[0], /"status":null/);
  globalThis.fetch = async () => ({ ok: true, json: async () => { throw new SyntaxError('bad json'); } });
  assert.equal(await fenrir.reply('hello', [], null), null);
  assert.match(warnings[1], /"category":"invalid_response"/);
  assert.match(warnings[1], /"status":null/);
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Naung: ' } }] }) });
  assert.equal(await fenrir.reply('hello', [], null), null, 'a reply that is only a label is no reply');
}));
