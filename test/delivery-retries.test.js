const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mappingFile = path.join(os.tmpdir(), `retries-mapping-${process.pid}.json`);
fs.rmSync(mappingFile, { force: true });
Object.assign(process.env, {
  MAPPING_FILE: mappingFile,
  ROCKETCHAT_URL: 'http://rc.test',
  ROCKETCHAT_AUTH_TOKEN: 'agent-token',
  ROCKETCHAT_USER_ID: 'agent-id',
  TELEGRAM_BOT_TOKEN: '1:test',
  AI_ENABLED: 'true',
  RAG_ENABLED: 'false',
  AI_API_KEY: 'key',
  AI_BASE_URL: 'http://ai.test/v1',
});

const mapping = require('../src/core/mapping');
const rocketchat = require('../src/rocketchat/rocketchat');
const telegram = require('../src/platforms/telegram');
const ai = require('../src/knowledge/ai');
const files = require('../src/media/rocketchatFiles');
const { createDeliveryRetries } = require('../src/core/deliveryRetries');
const { stripQuoteLinks } = require('../src/core/textFormat');
// Replaced before the delivery module copies the reference.
const download = async () => ({ buffer: Buffer.from('x'), filename: 'a.pdf' });
files.downloadRocketChatFile = (...args) => download(...args);
const { deliverAgentMessages } = require('../src/outbound/deliverAgentMessages');
const { forwardToRocketChat } = require('../src/inbound/forwardToRocketChat');
const { relayMediaToRocketChat } = require('../src/inbound/mediaPipeline');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const temporary = () => Object.assign(new Error('Bad gateway'), { status: 502 });

function stub(t, target, replacements) {
  const saved = Object.fromEntries(Object.keys(replacements).map((key) => [key, target[key]]));
  Object.assign(target, replacements);
  t.after(() => Object.assign(target, saved));
}

test.before(() => mapping.load());
test.after(() => fs.rmSync(mappingFile, { force: true }));

function customer(id, fields = {}) {
  const entry = mapping.getOrCreate('telegram', id);
  mapping.update(entry, { visitorToken: `visitor_t${id}`, roomId: `room-${id}`, ...fields });
  return entry;
}

const agentMessage = (id, msg, second = 0) => ({ _id: id, msg, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString() });

test('retries are spaced out and a message survives until the window has passed', () => {
  process.env.ROCKETCHAT_RETRY_BASE_MS = '1000';
  process.env.ROCKETCHAT_RETRY_WINDOW_MS = '60000';
  let time = 0;
  const retries = createDeliveryRetries({ now: () => time });
  const what = { key: 'k', messageId: 'm', roomId: 'r' };

  assert.equal(retries.fail('c', what).giveUp, false);
  assert.equal(retries.isTooEarly('c', 'm'), true);
  time = 1000;
  assert.equal(retries.isTooEarly('c', 'm'), false);
  for (const at of [1000, 3000, 7000, 15000]) {
    time = at;
    assert.equal(retries.fail('c', what).giveUp, false, `still trying at ${at}`);
  }
  time = 61000;
  assert.equal(retries.fail('c', what).giveUp, true);
  assert.equal(retries.get('c'), undefined);
  delete process.env.ROCKETCHAT_RETRY_BASE_MS;
  delete process.env.ROCKETCHAT_RETRY_WINDOW_MS;
});

test('a pushed message never overtakes one that is waiting; polling sends both in order', async (t) => {
  process.env.ROCKETCHAT_RETRY_BASE_MS = '0';
  const sent = [];
  let failing = true;
  stub(t, telegram, {
    sendMessage: async (id, text) => {
      if (failing) throw temporary();
      sent.push(text);
    },
  });
  const entry = customer('500');
  const first = agentMessage('a', 'first', 1);
  const second = agentMessage('b', 'second', 2);

  assert.equal((await deliverAgentMessages(entry, [first])).pending, true);
  failing = false;
  assert.equal((await deliverAgentMessages(entry, [second], false)).pending, true, 'push is held back');
  assert.deepEqual(sent, []);
  await deliverAgentMessages(entry, [first, second], false, { complete: true });
  assert.deepEqual(sent, ['first', 'second']);
  delete process.env.ROCKETCHAT_RETRY_BASE_MS;
});

test('a waiting message that was deleted does not block the conversation', async (t) => {
  process.env.ROCKETCHAT_RETRY_BASE_MS = '0';
  const sent = [];
  let failing = true;
  stub(t, telegram, { sendMessage: async (id, text) => { if (failing) throw temporary(); sent.push(text); } });
  const entry = customer('501');
  await deliverAgentMessages(entry, [agentMessage('gone', 'deleted later', 1)]);
  failing = false;
  await deliverAgentMessages(entry, [agentMessage('next', 'next', 2)], false, { complete: true });
  assert.deepEqual(sent, ['next']);
  delete process.env.ROCKETCHAT_RETRY_BASE_MS;
});

test('a file that fails for a while produces no notice to the customer', async (t) => {
  process.env.ROCKETCHAT_RETRY_BASE_MS = '0';
  const notices = [];
  let failures = 2;
  stub(t, telegram, {
    sendMessage: async (id, text) => notices.push(text),
    sendMedia: async () => { if (failures-- > 0) throw temporary(); },
  });
  const entry = customer('502');
  const message = { ...agentMessage('f', ''), attachments: [{ title: 'a.pdf', title_link: '/file-upload/1/a.pdf' }] };
  for (let i = 0; i < 3; i += 1) await deliverAgentMessages(entry, [message], false, { complete: true });
  assert.deepEqual(notices, []);
  assert.ok(entry.processedMessageIds.includes('f'));
  delete process.env.ROCKETCHAT_RETRY_BASE_MS;
});

test('a quoted reply reaches the customer without the internal link', async (t) => {
  assert.equal(stripQuoteLinks('[ ](http://localhost:3000/live/x?msg=abc) da nhan'), 'da nhan');
  assert.equal(stripQuoteLinks('[tai lieu](https://example.com/?msg=1) xem nhe'), '[tai lieu](https://example.com/?msg=1) xem nhe');
  const sent = [];
  stub(t, telegram, { sendMessage: async (id, text) => sent.push(text) });
  await deliverAgentMessages(customer('503'), [agentMessage('q', '[ ](https://c.example/live/x?msg=abc) vang a')]);
  assert.deepEqual(sent, ['vang a']);
});

test('polling asks for more than the default 20 messages', async (t) => {
  let asked;
  stub(t, global, { fetch: async (url) => { asked = String(url); return json({ messages: [] }); } });
  await rocketchat.pollNewAgentMessages('room', 'visitor_x', 0, []);
  assert.match(asked, /limit=100$/);
});

/** A Rocket.Chat that only knows the visitors registered with it. */
function freshRocketChat(t) {
  const state = { visitors: new Set(), posted: [] };
  stub(t, global, {
    fetch: async (url, options = {}) => {
      const target = new URL(String(url));
      const body = typeof options.body === 'string' ? JSON.parse(options.body) : null;
      if (target.pathname.endsWith('/livechat/visitor')) {
        state.visitors.add(body.visitor.token);
        return json({ success: true });
      }
      const token = body ? body.token : target.searchParams.get('token');
      if (!state.visitors.has(token)) return json({ success: false, error: 'invalid-token' }, 400);
      if (target.pathname.endsWith('/livechat/room')) return json({ room: { _id: 'fresh-room' } });
      if (target.pathname.endsWith('/livechat/message')) {
        state.posted.push([body.rid, body.msg]);
        return json({ success: true });
      }
      throw new Error(`unexpected ${target.pathname}`);
    },
  });
  return state;
}

for (const [name, id, fields] of [['with an open room', '600', {}], ['after the room closed', '601', { roomId: null }]]) {
  test(`a visitor Rocket.Chat no longer knows is created again (${name})`, async (t) => {
    stub(t, ai, { isEnabled: () => false });
    const state = freshRocketChat(t);
    const entry = customer(id, fields);
    await forwardToRocketChat('telegram', id, 'TG', 'toi quay lai');
    assert.deepEqual(state.posted, [['fresh-room', 'toi quay lai']]);
    assert.ok(state.visitors.has(entry.visitorToken));
    assert.equal(entry.roomId, 'fresh-room');
  });
}

test('while the AI is down the customer is told once, and again after it recovers', async (t) => {
  const toCustomer = [];
  let down = true;
  stub(t, ai, {
    isEnabled: () => true,
    askAI: async () => {
      if (down) throw new Error('AI down');
      return { handled: true, reply: 'answer' };
    },
  });
  stub(t, telegram, { sendMessage: async (id, text) => toCustomer.push(text) });
  stub(t, rocketchat, {
    getOrCreateVisitor: async () => 'visitor_ai',
    getOrCreateRoom: async () => 'room-ai',
    sendMessageToRocketChat: async () => ({}),
  });
  for (const text of ['one', 'two', 'three']) await forwardToRocketChat('telegram', '700', 'TG', text);
  assert.equal(toCustomer.length, 1);
  down = false;
  await forwardToRocketChat('telegram', '700', 'TG', 'four');
  down = true;
  await forwardToRocketChat('telegram', '700', 'TG', 'five');
  assert.equal(toCustomer.length, 3);
});

test('a redelivered Telegram update is handled once, a failed one again', async () => {
  let handled = 0;
  let fail = true;
  const update = { update_id: 77, message: { chat: { id: 9 }, text: 'hi' } };
  const onMessage = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (fail) throw new Error('Rocket.Chat down');
    handled += 1;
  };
  const both = [telegram.handleWebhookUpdate(update, onMessage), telegram.handleWebhookUpdate(update, onMessage)];
  for (const result of await Promise.allSettled(both)) assert.equal(result.status, 'rejected');
  fail = false;
  await Promise.all([telegram.handleWebhookUpdate(update, onMessage), telegram.handleWebhookUpdate(update, onMessage)]);
  await telegram.handleWebhookUpdate(update, onMessage);
  assert.equal(handled, 1);
});

test('files count against the per-customer rate limit', async (t) => {
  let uploads = 0;
  const notices = [];
  stub(t, rocketchat, {
    getOrCreateVisitor: async () => 'visitor_rl',
    getOrCreateRoom: async () => 'room-rl',
    uploadLivechatFile: async () => { uploads += 1; },
  });
  for (let i = 0; i < 30; i += 1) {
    await relayMediaToRocketChat({
      platform: 'telegram', userId: '800', roomName: 'TG', type: 'photo', origin: 'test', filename: 'a.jpg',
      download: async () => ({ buffer: Buffer.from('x') }),
      isTooLarge: () => false,
      sendNotice: async (text) => notices.push(text),
      notices: { tooLarge: 'big', failed: 'failed' },
      statusMessage: () => 'status',
    });
  }
  assert.equal(uploads, 20);
  assert.equal(notices.length, 1);
});
