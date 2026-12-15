// Customer -> Rocket.Chat while Rocket.Chat is unavailable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mappingFile = path.join(os.tmpdir(), `inbound-mapping-${process.pid}.json`);
const offsetFile = `${mappingFile}.tgoffset`;
for (const file of [mappingFile, offsetFile]) fs.rmSync(file, { force: true });
Object.assign(process.env, {
  MAPPING_FILE: mappingFile,
  ROCKETCHAT_URL: 'http://rc.test',
  ROCKETCHAT_AUTH_TOKEN: 'agent-token',
  ROCKETCHAT_USER_ID: 'agent-id',
  TELEGRAM_BOT_TOKEN: '1:test',
  FB_PAGE_ACCESS_TOKEN: 'page-token',
  // Nothing listens here: name lookups fail at once instead of leaving the machine.
  FB_GRAPH_BASE_URL: 'http://127.0.0.1:9',
  TELEGRAM_API_BASE_URL: 'http://127.0.0.1:9',
  AI_ENABLED: 'true',
  RAG_ENABLED: 'false',
  AI_API_KEY: 'key',
  AI_BASE_URL: 'http://ai.test/v1',
  RATE_LIMIT_PER_MINUTE: '5',
});

const mapping = require('../src/core/mapping');
const rocketchat = require('../src/rocketchat/rocketchat');
const telegram = require('../src/platforms/telegram');
const facebook = require('../src/platforms/facebook');
const ai = require('../src/knowledge/ai');
const documents = require('../src/knowledge/documents');
const telegramFiles = require('../src/media/telegramFiles');
// Replaced before the inbound module copies the reference.
telegramFiles.downloadTelegramFile = async () => ({ buffer: Buffer.from('x') });
const inbound = require('../src/core/inboundRetries');
const { facebookQueue } = require('../src/runtime');
const { enqueueInboundTask } = require('../src/inbound/queue');
const { forwardToRocketChat } = require('../src/inbound/forwardToRocketChat');
const { handleTelegramDocument } = require('../src/inbound/telegram');
const { MESSAGES } = require('../src/constants/messages');

const failure = (status) => Object.assign(new Error(`status ${status}`), { status });
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition) {
  for (let i = 0; i < 1000 && !condition(); i += 1) await tick();
  assert.ok(condition(), 'timed out');
}

function stub(t, target, replacements) {
  const saved = Object.fromEntries(Object.keys(replacements).map((key) => [key, target[key]]));
  Object.assign(target, replacements);
  t.after(() => Object.assign(target, saved));
}

function retrySettings(t, { base = '0', window = '600000' } = {}) {
  process.env.ROCKETCHAT_RETRY_BASE_MS = base;
  process.env.ROCKETCHAT_RETRY_WINDOW_MS = window;
  t.after(() => {
    delete process.env.ROCKETCHAT_RETRY_BASE_MS;
    delete process.env.ROCKETCHAT_RETRY_WINDOW_MS;
  });
}

/** Rocket.Chat and the platforms, with a switch that takes Rocket.Chat down. */
function world(t, { down = () => failure(503), aiEnabled = false, askAI } = {}) {
  const state = { down: true, posted: [], notices: [], uploads: [], aiCalls: 0 };
  const check = (id) => {
    const error = state.down === true || state.down === id ? down() : null;
    if (error) throw error;
  };
  stub(t, rocketchat, {
    getOrCreateVisitor: async (id) => `visitor_${id}`,
    getOrCreateRoom: async (token) => token.replace('visitor_', 'room-'),
    sendMessageToRocketChat: async (token, room, text) => {
      check(room.replace('room-', ''));
      state.posted.push([room.replace('room-', ''), text]);
    },
    uploadLivechatFile: async (token, room, file) => {
      check(room.replace('room-', ''));
      state.uploads.push(file.filename);
    },
  });
  const notice = async (id, text) => { state.notices.push([String(id), text]); };
  stub(t, telegram, { sendMessage: notice });
  stub(t, facebook, { sendMessage: notice });
  stub(t, ai, {
    isEnabled: () => aiEnabled,
    askAI: async (...args) => { state.aiCalls += 1; return askAI(...args); },
  });
  return state;
}

/** getUpdates that behaves like Telegram: everything from the offset on. */
function telegramServer(t, updates) {
  const offsets = [];
  stub(t, global, {
    fetch: async (url) => {
      const offset = Number(new URL(String(url)).searchParams.get('offset') || 0);
      offsets.push(offset);
      return new Response(JSON.stringify({ ok: true, result: updates.filter((u) => u.update_id >= offset) }));
    },
  });
  return offsets;
}

const textUpdate = (id, chat, text) => ({ update_id: id, message: { chat: { id: chat }, text } });
const poll = (tg = telegram) => tg.pollUpdates(
  (chatId, text, meta) => forwardToRocketChat('telegram', chatId, `TG ${chatId}`, text, meta),
  handleTelegramDocument,
);
const savedOffset = () => fs.readFileSync(offsetFile, 'utf8').split(':').slice(1).join(':');

test.before(() => mapping.load());
test.after(() => { for (const file of [mappingFile, offsetFile]) fs.rmSync(file, { force: true }); });

test('only temporary Rocket.Chat failures are retried', () => {
  const temporary = [failure(500), failure(503), failure(429), new TypeError('fetch failed'),
    Object.assign(new Error('aborted'), { name: 'AbortError' })];
  for (const error of temporary) assert.equal(inbound.isTransientRocketChatError(error), true, error.message);
  for (const error of [failure(400), failure(403), new Error('Failed to send message'), new TypeError('x is undefined')]) {
    assert.equal(inbound.isTransientRocketChatError(error), false, error.message);
  }
});

test('webhook queue: two messages sent during an outage arrive in order, with one notice', async (t) => {
  retrySettings(t, { base: '1' });
  const state = world(t);
  const send = (key, text) => enqueueInboundTask('facebook', 'out-1', key,
    () => forwardToRocketChat('facebook', 'out-1', 'FB', text));

  send('m1', 'one');
  send('m2', 'two');
  await until(() => state.notices.length > 0);
  await tick(30);
  assert.deepEqual(state.posted, []);
  assert.deepEqual(state.notices, [['out-1', MESSAGES.routing.delayed]]);
  state.down = false;
  assert.equal(await facebookQueue.idle(5000), true);
  assert.deepEqual(state.posted, [['out-1', 'one'], ['out-1', 'two']]);
  assert.equal(state.notices.length, 1);
});

test('webhook queue: a backlog is not dropped by the rate limit when it is delivered', async (t) => {
  retrySettings(t, { base: '1' });
  const state = world(t);
  const send = (n) => enqueueInboundTask('facebook', 'out-2', `r${n}`,
    () => forwardToRocketChat('facebook', 'out-2', 'FB', `m${n}`));
  send(0);
  await until(() => inbound.isWaiting('facebook:out-2'));
  for (let n = 1; n < 8; n += 1) send(n);
  state.down = false;
  assert.equal(await facebookQueue.idle(5000), true);
  assert.equal(state.posted.length, 5, 'the limit applies to what arrived, retries are free');
  assert.deepEqual(state.notices.map(([, text]) => text), [MESSAGES.routing.delayed, MESSAGES.routing.rateLimited]);
});

test('a permanent error gives one notice and drops the message at once', async (t) => {
  retrySettings(t);
  const state = world(t, { down: () => failure(400) });
  enqueueInboundTask('facebook', 'perm-1', 'p1', () => forwardToRocketChat('facebook', 'perm-1', 'FB', 'no'));
  assert.equal(await facebookQueue.idle(5000), true);
  assert.deepEqual(state.notices, [['perm-1', MESSAGES.routing.failed]]);
});

test('after the retry window the message is dropped with a notice, and the next one is tried', async (t) => {
  retrySettings(t, { base: '1', window: '30' });
  const state = world(t);
  enqueueInboundTask('facebook', 'gone-1', 'g1', () => forwardToRocketChat('facebook', 'gone-1', 'FB', 'lost'));
  enqueueInboundTask('facebook', 'gone-1', 'g2', async () => {
    state.down = false;
    await forwardToRocketChat('facebook', 'gone-1', 'FB', 'later');
  });
  assert.equal(await facebookQueue.idle(5000), true);
  assert.deepEqual(state.notices.map(([, text]) => text), [MESSAGES.routing.delayed, MESSAGES.routing.failed]);
  assert.deepEqual(state.posted, [['gone-1', 'later']]);
});

test('Telegram polling keeps the offset below a waiting update, serves others and keeps the order', async (t) => {
  retrySettings(t);
  const state = world(t);
  state.down = '901';
  const updates = [textUpdate(1000, 901, 'one'), textUpdate(1001, 902, 'other'), textUpdate(1002, 901, 'two')];
  const offsets = telegramServer(t, updates);

  // More passes than TELEGRAM_MAX_UPDATE_RETRIES (3).
  for (let i = 0; i < 6; i += 1) await poll();
  assert.deepEqual(state.posted, [['902', 'other']]);
  assert.deepEqual(state.notices, [['901', MESSAGES.routing.delayed]]);
  assert.ok(offsets.every((offset) => offset <= 1000), 'the offset never passed update 1000');
  assert.equal(savedOffset(), '0:1001');

  state.down = false;
  await poll();
  assert.deepEqual(state.posted, [['902', 'other'], ['901', 'one'], ['901', 'two']]);
  assert.equal(state.notices.length, 1);
  assert.equal(savedOffset(), '1002');
});

test('after a restart Telegram redelivers the waiting update, not the ones handled behind it', async (t) => {
  retrySettings(t);
  const state = world(t);
  state.down = '903';
  telegramServer(t, [textUpdate(1100, 903, 'held'), textUpdate(1101, 904, 'done')]);
  await poll();
  delete require.cache[require.resolve('../src/platforms/telegram')];
  const restarted = require('../src/platforms/telegram');
  state.down = false;
  await poll(restarted);
  assert.deepEqual(state.posted, [['904', 'done'], ['903', 'held']]);
  assert.equal(savedOffset(), '1101');
});

test('Telegram polling waits for the retry pause', async (t) => {
  retrySettings(t, { base: '60000' });
  let attempts = 0;
  world(t, { down: () => { attempts += 1; return failure(503); } });
  telegramServer(t, [textUpdate(1200, 905, 'x')]);
  await poll();
  await poll();
  assert.equal(attempts, 1);
});

test('Telegram webhook: outage attempts do not use up the update retry limit, and nothing overtakes', async (t) => {
  retrySettings(t);
  const state = world(t);
  const handle = (update) => telegram.handleWebhookUpdate(update,
    (chatId, text) => forwardToRocketChat('telegram', chatId, 'TG', text));
  const first = textUpdate(1300, 906, 'first');
  const second = textUpdate(1301, 906, 'second');
  for (let i = 0; i < 5; i += 1) await assert.rejects(handle(first));
  state.down = false;
  await assert.rejects(handle(second), 'held behind the first');
  await handle(first);
  await handle(second);
  assert.deepEqual(state.posted, [['906', 'first'], ['906', 'second']]);
});

test('an AI answer is sent once, and the conversation reaches the room after the outage', async (t) => {
  retrySettings(t);
  const state = world(t, { aiEnabled: true, askAI: async () => ({ handled: true, reply: 'answer' }) });
  const job = inbound.createJob('telegram:907', 'a1');
  const task = () => forwardToRocketChat('telegram', '907', 'TG', 'question');
  assert.equal(await inbound.attempt(job, task), true);
  assert.equal(await inbound.attempt(job, task), true);
  state.down = false;
  assert.equal(await inbound.attempt(job, task), false);
  assert.equal(state.aiCalls, 1);
  assert.deepEqual(state.notices.map(([, text]) => text), ['answer', MESSAGES.routing.delayed]);
  assert.deepEqual(state.posted, [['907', 'question'], ['907', MESSAGES.bridge.aiReplyForRoom('answer')]]);
});

test('a file and its caption wait for Rocket.Chat; the file is uploaded once', async (t) => {
  retrySettings(t);
  const state = world(t);
  stub(t, rocketchat, {
    sendMessageToRocketChat: async (token, room, text) => {
      if (state.captionDown) throw failure(502);
      state.posted.push([room, text]);
    },
  });
  const job = inbound.createJob('telegram:908', 'f1');
  const task = () => handleTelegramDocument(908, { file_id: 'f', file_name: 'a.pdf' }, 'caption');
  assert.equal(await inbound.attempt(job, task), true);
  state.down = false;
  state.captionDown = true;
  assert.equal(await inbound.attempt(job, task), true);
  state.captionDown = false;
  assert.equal(await inbound.attempt(job, task), false);
  assert.deepEqual(state.uploads, ['a.pdf']);
  assert.deepEqual(state.posted, [['room-908', 'caption']]);
  assert.deepEqual(state.notices.map(([, text]) => text), [MESSAGES.routing.delayed]);
});

test('a document is confirmed in Vietnamese and the AI is offered only while it is available', async (t) => {
  const state = world(t, { aiEnabled: true, askAI: async () => ({ handled: false }) });
  state.down = false;
  stub(t, documents, { uploadDocumentBuffer: async () => ({ filename: 'a.txt', document: { chunks: 1 } }) });
  const entry = mapping.getOrCreate('telegram', '909');
  const upload = () => handleTelegramDocument(909, { file_id: 'f', file_name: 'a.txt' });

  await upload();
  mapping.update(entry, { agentActiveAt: Date.now() });
  await upload();
  mapping.update(entry, { agentActiveAt: 0, aiOutageNoticeAt: Date.now() });
  await upload();
  assert.deepEqual(state.notices.map(([, text]) => text), [
    MESSAGES.telegram.documentUploaded('a.txt'),
    MESSAGES.telegram.documentReceived('a.txt'),
    MESSAGES.telegram.documentReceived('a.txt'),
  ]);
});
