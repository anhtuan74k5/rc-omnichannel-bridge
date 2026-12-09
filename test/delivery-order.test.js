const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mappingFile = path.join(os.tmpdir(), `order-mapping-${process.pid}.json`);
fs.rmSync(mappingFile, { force: true });
Object.assign(process.env, {
  MAPPING_FILE: mappingFile,
  ROCKETCHAT_URL: 'http://rc.test',
  ROCKETCHAT_AUTH_TOKEN: 'agent-token',
  ROCKETCHAT_USER_ID: 'agent-id',
  TELEGRAM_BOT_TOKEN: '1:test',
  FB_PAGE_ACCESS_TOKEN: 'page-token',
  ZALO_ACCESS_TOKEN: 'zalo-token',
  AI_ENABLED: 'false',
  ROCKETCHAT_RETRY_BASE_MS: '0',
  FB_GRAPH_BASE_URL: 'http://graph.test',
});

const mapping = require('../src/core/mapping');
const rocketchat = require('../src/rocketchat/rocketchat');
const telegram = require('../src/platforms/telegram');
const facebook = require('../src/platforms/facebook');
const zalo = require('../src/platforms/zalo');
const files = require('../src/media/rocketchatFiles');
const { createPollScheduler } = require('../src/rocketchat/pollScheduler');
files.downloadRocketChatFile = async () => ({ buffer: Buffer.from('x'), filename: 'a.pdf' });
const { deliverAgentMessages } = require('../src/outbound/deliverAgentMessages');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const temporary = () => Object.assign(new Error('Bad gateway'), { status: 502 });

function stub(t, target, replacements) {
  const saved = Object.fromEntries(Object.keys(replacements).map((key) => [key, target[key]]));
  Object.assign(target, replacements);
  t.after(() => Object.assign(target, saved));
}

test.before(() => mapping.load());
test.after(() => fs.rmSync(mappingFile, { force: true }));

function customer(id, fields = {}, platform = 'telegram') {
  const entry = mapping.getOrCreate(platform, id);
  mapping.update(entry, { visitorToken: `visitor_o${id}`, roomId: `room-${id}`, ...fields });
  return entry;
}

const at = (second) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const message = (id, second, msg = id, extra = {}) => ({ _id: id, ts: at(second), msg, ...extra });
const file = (id, second, msg = '') => message(id, second, msg, {
  attachments: [{ title: 'a.pdf', title_link: `/file-upload/${id}/a.pdf` }],
});
const polled = (list, fields = {}) => Object.assign([...list], fields);
const poll = (entry, list, options = {}) => deliverAgentMessages(entry, list, Boolean(list.closed), { complete: true, ...options });

/** Telegram stub recording what arrived; `broken` makes sends fail. */
function inbox(t) {
  const state = { sent: [], notices: [], broken: new Set() };
  stub(t, telegram, {
    sendMessage: async (id, text) => {
      if (state.broken.has(text)) throw temporary();
      state.sent.push(text);
    },
    sendMedia: async (id, descriptor, caption) => {
      if (state.broken.has('file')) throw temporary();
      state.sent.push(`file:${caption}`);
    },
  });
  stub(t, rocketchat, { sendMessageToRocketChat: async (token, roomId, text) => state.notices.push([roomId, text]) });
  return state;
}

test('a message after a failing file waits for it', async (t) => {
  const entry = customer('1');
  const state = inbox(t);
  const batch = polled([file('f', 1), message('after', 2)], { closed: true });
  state.broken.add('file');
  assert.equal((await poll(entry, batch)).pending, true);
  assert.deepEqual(state.sent, []);
  assert.equal(entry.roomId, 'room-1', 'a pending file keeps the room open');
  assert.equal(entry.lastMessageTimestamp, 0);
  state.broken.clear();
  await poll(entry, batch);
  assert.deepEqual(state.sent.slice(0, 2), ['file:', 'after']);
});

test('a pushed message does not move the polling cursor', async (t) => {
  const entry = customer('2');
  inbox(t);
  await deliverAgentMessages(entry, [message('b', 20)]);
  assert.equal(entry.lastMessageTimestamp, 0);
  await poll(entry, polled([message('a', 10)]));
  assert.equal(entry.lastMessageTimestamp, Date.parse(at(10)));
});

test('a poll requested before the failure does not forget the waiting message', async (t) => {
  const entry = customer('3');
  const state = inbox(t);
  const requestedAt = Date.now() - 1000;
  state.broken.add('a');
  await deliverAgentMessages(entry, [message('a', 1)]);
  assert.equal((await poll(entry, polled([]), { fetchedAt: requestedAt })).pending, true);
  assert.equal((await deliverAgentMessages(entry, [message('c', 3)])).pending, true);
  assert.deepEqual(state.sent, []);
});

test('a close reported by an older room leaves the new room open', async (t) => {
  const entry = customer('4', { roomId: 'new-room' });
  const state = inbox(t);
  await poll(entry, polled([message('old', 1)], { closed: true }), { roomId: 'old-room' });
  assert.equal(entry.roomId, 'new-room');
  assert.equal(entry.lastMessageTimestamp, 0);
  assert.deepEqual(state.sent, ['old']);
});

test('the agent is told when a waiting message belongs to a room the customer left', async (t) => {
  const entry = customer('5');
  const state = inbox(t);
  state.broken.add('a');
  await poll(entry, polled([message('a', 1)]));
  mapping.update(entry, { roomId: 'second-room' });
  await poll(entry, polled([]));
  await poll(entry, polled([]));
  assert.equal(state.notices.length, 1);
  assert.equal(state.notices[0][0], 'second-room');
});

test('the agent is told when a waiting message fell out of the history page', async (t) => {
  const entry = customer('6');
  const state = inbox(t);
  state.broken.add('a');
  await poll(entry, polled([message('a', 1)]));
  await poll(entry, polled([message('later', 50)], { oldestTs: Date.parse(at(20)) }));
  assert.equal(state.notices.length, 1);
  assert.deepEqual(state.sent, ['later']);
});

const LONG = Array.from({ length: 1500 }, (_, i) => `word${i}`).join(' '); // every part differs
for (const [platform, adapter] of [['telegram', telegram], ['facebook', facebook], ['zalo', zalo]]) {
  test(`${platform}: a long message resumes from the part that failed`, async (t) => {
    const delivered = [];
    let calls = 0;
    stub(t, global, {
      fetch: async (url, options) => {
        calls += 1;
        const body = JSON.parse(options.body);
        const text = body.text || (body.message && body.message.text);
        if (calls === 2 || calls === 3) {
          return platform === 'telegram' ? json({ ok: false, description: 'Bad Gateway' }, 502)
            : platform === 'facebook' ? json({ error: { code: 2 } }, 500) : json({}, 502);
        }
        delivered.push(text);
        return json({ ok: true, error: platform === 'zalo' ? 0 : undefined });
      },
    });
    const entry = customer(`long-${platform}`, {}, platform);
    assert.ok(adapter);
    const batch = polled([message(`long-${platform}`, 1, LONG)]);
    for (let i = 0; i < 3; i += 1) await poll(entry, batch);
    assert.ok(delivered.length >= 3);
    assert.equal(new Set(delivered).size, delivered.length, 'no part twice');
    assert.equal(delivered.join('').replace(/\s/g, '').length, LONG.replace(/\s/g, '').length);
  });
}

for (const status of [400, 502]) {
  test(`a failed caption remainder (${status}) never sends the file twice`, async (t) => {
    const routes = [];
    stub(t, global, {
      fetch: async (url) => {
        const route = String(url).split('/').pop();
        routes.push(route);
        return route === 'sendMessage' ? json({ ok: false, description: 'no' }, status) : json({ ok: true });
      },
    });
    const notices = [];
    stub(t, rocketchat, { sendMessageToRocketChat: async (token, roomId, text) => notices.push(text) });
    const entry = customer(`caption-${status}`);
    const photo = message(`cap-${status}`, 1, 'x'.repeat(1500), {
      attachments: [{ title: 'p.jpg', title_link: '/file-upload/p/p.jpg', mimeType: 'image/jpeg' }],
    });
    await poll(entry, polled([photo]));
    await poll(entry, polled([photo]));
    assert.deepEqual(routes, ['sendPhoto', 'sendMessage']);
    assert.equal(notices.length, 1);
  });
}

test('a late stale answer does not forget the replacement conversation', () => {
  const entry = customer('9');
  const stale = Object.assign(new Error('invalid-token'), { status: 400 });
  assert.equal(rocketchat.forgetStaleConversation(entry, stale, { visitorToken: 'visitor_older', roomId: 'x' }), false);
  assert.equal(entry.roomId, 'room-9');
});

test('overlapping calls register one visitor', async (t) => {
  let registered = 0;
  stub(t, global, { fetch: async () => { registered += 1; return json({ success: true }); } });
  const entry = customer('10', { visitorToken: null, roomId: null });
  const tokens = await Promise.all([1, 2].map(() => rocketchat.getOrCreateVisitor('10', 'x', { platform: 'telegram' })));
  assert.equal(registered, 1);
  assert.deepEqual(tokens, [entry.visitorToken, entry.visitorToken]);
});

test('a webhook update that keeps failing is skipped after the retry limit', async () => {
  let handled = 0;
  const update = { update_id: 4242, message: { chat: { id: 1 }, text: 'hi' } };
  const fail = async () => { handled += 1; throw new Error('down'); };
  await assert.rejects(telegram.handleWebhookUpdate(update, fail));
  await assert.rejects(telegram.handleWebhookUpdate(update, fail));
  await telegram.handleWebhookUpdate(update, fail);
  await telegram.handleWebhookUpdate(update, fail);
  assert.equal(handled, 3);
});

test('mistyped retry settings fall back to the defaults', () => {
  const { ENV } = require('../src/constants/config');
  process.env.ROCKETCHAT_RETRY_WINDOW_MS = 'ten minutes';
  assert.equal(ENV.rocketChatRetryWindowMs, 600000);
  delete process.env.ROCKETCHAT_RETRY_WINDOW_MS;
});

test('the customer name lookup uses the configured Graph origin', async (t) => {
  let asked;
  stub(t, global, { fetch: async (url) => { asked = String(url); return json({ name: 'N' }); } });
  await require('../src/platforms/facebookProfile').fetchProfileName('55');
  assert.ok(asked.startsWith('http://graph.test/'));
});

test('a room with only pushed agent messages still counts as active', () => {
  const scheduler = createPollScheduler({ now: () => 1000000 });
  assert.equal(scheduler.isHot({ platform: 'telegram', platformUserId: '1', agentActiveAt: 999000 }), true);
});
