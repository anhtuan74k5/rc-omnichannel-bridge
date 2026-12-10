const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mappingFile = path.join(os.tmpdir(), `rag-flow-mapping-${process.pid}.json`);
Object.assign(process.env, {
  MAPPING_FILE: mappingFile,
  AI_ENABLED: 'true',
  AI_API_KEY: 'fake-ai-key',
  RAG_ENABLED: 'true',
  RAG_DATABASE_URL: '',
  RAG_NAMESPACE: 'unit-flow',
  TELEGRAM_BOT_TOKEN: '123456:fake-bot-token',
  ROCKETCHAT_URL: 'http://rocketchat.invalid',
  ROCKETCHAT_AUTH_TOKEN: 'rc-token',
  ROCKETCHAT_USER_ID: 'rc-user',
  RATE_LIMIT_PER_MINUTE: '0',
});

const mapping = require('../src/core/mapping');
const rocketchat = require('../src/rocketchat/rocketchat');
const telegram = require('../src/platforms/telegram');
const ai = require('../src/knowledge/ai');
const ragStore = require('../src/knowledge/rag/store');
const ragWorker = require('../src/knowledge/rag/worker');
const inbound = require('../src/core/inboundRetries');
const { forwardToRocketChat } = require('../src/inbound/forwardToRocketChat');

test.before(() => mapping.load());
test.after(() => {
  mapping.close();
  try { fs.unlinkSync(mappingFile); } catch { /* gone */ }
});

test('/files in a Telegram private chat lists private documents and highlights the active room selection', async (t) => {
  const sent = [];
  let aiCalls = 0;
  let rcCalls = 0;
  const entry = mapping.getOrCreate('telegram', '501');
  mapping.update(entry, { visitorToken: 'visitor_501', roomId: 'room-501' });

  t.mock.method(telegram, 'sendMessage', async (chatId, text) => sent.push({ chatId, text }));
  t.mock.method(ai, 'askAI', async () => { aiCalls += 1; return { handled: false }; });
  t.mock.method(rocketchat, 'sendMessageToRocketChat', async () => { rcCalls += 1; return { success: true }; });
  t.mock.method(ragStore, 'list', async (owner) => {
    assert.equal(owner, 'telegram:123456:501');
    return [
      { id: 'doc-1', filename: 'manual.pdf', status: 'ready' },
      { id: 'doc-2', filename: 'notes.txt', status: 'queued' },
    ];
  });
  t.mock.method(ragStore, 'focusedDocumentId', async (owner, roomId) => {
    assert.equal(roomId, 'room-501');
    return 'doc-1';
  });

  await forwardToRocketChat('telegram', '501', 'TG 501', '/files', { privateChat: true });
  assert.equal(aiCalls, 0);
  assert.equal(rcCalls, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /✅ manual\.pdf — sẵn sàng \(đang chọn\)/u);
  assert.match(sent[0].text, /⏳ notes\.txt — đang xử lý/u);
});

test('useRoomFocus waits for Rocket.Chat recovery instead of caching an unfocused AI answer on transient 503', async (t) => {
  const sent = [];
  const aiRooms = [];
  const rcMessages = [];
  const entry = mapping.getOrCreate('telegram', '502');
  mapping.update(entry, { visitorToken: 'visitor_502', roomId: 'room-old' });

  let rcAttempt = 0;
  t.mock.method(telegram, 'sendMessage', async (chatId, text) => sent.push({ chatId, text }));
  t.mock.method(rocketchat, 'getOrCreateVisitor', async () => 'visitor_502');
  t.mock.method(rocketchat, 'getOrCreateRoom', async () => 'room-old');
  t.mock.method(rocketchat, 'sendMessageToRocketChat', async (_token, roomId, msg) => {
    rcAttempt += 1;
    if (rcAttempt === 1) {
      const err = new Error('Rocket.Chat 503');
      err.status = 503;
      throw err;
    }
    const targetRoom = roomId === 'room-old' ? 'room-new' : roomId;
    if (targetRoom !== entry.roomId) mapping.update(entry, { roomId: targetRoom });
    rcMessages.push({ roomId: targetRoom, msg });
    return { success: true, roomId: targetRoom };
  });
  t.mock.method(ai, 'askAI', async (_text, ctx) => {
    aiRooms.push(ctx.roomId);
    return { handled: true, reply: `Answered for ${ctx.roomId}` };
  });

  const job = inbound.createJob('telegram:502', 'update-502');
  const waiting1 = await inbound.attempt(job, () =>
    forwardToRocketChat('telegram', '502', 'TG 502', 'Trang 2 nói gì?', { privateChat: true }));
  assert.equal(waiting1, true, 'first attempt waits for Rocket.Chat outage');
  assert.deepEqual(aiRooms, [], 'AI was not called without a roomId during transient outage');

  const waiting2 = await inbound.attempt(job, () =>
    forwardToRocketChat('telegram', '502', 'TG 502', 'Trang 2 nói gì?', { privateChat: true }));
  assert.equal(waiting2, false, 'second attempt completes cleanly');
  assert.deepEqual(aiRooms, ['room-new'], 'AI received the reopened roomId');
  assert.ok(sent.some((m) => m.text === 'Answered for room-new'));
  assert.ok(rcMessages.some((m) => m.roomId === 'room-new' && m.msg.includes('Answered for room-new')));
});

test('ragWorker.start stop() waits for an in-flight job before resolving', async (t) => {
  const ragDb = require('../src/knowledge/rag/db');
  let releaseJob;
  let jobFinished = false;
  t.mock.method(ragDb, 'query', async () => {
    await new Promise((resolve) => { releaseJob = resolve; });
    jobFinished = true;
    return { rows: [] };
  });

  const stop = ragWorker.start(async () => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  const stopPromise = stop(2000);
  assert.equal(jobFinished, false);
  releaseJob();
  const drained = await stopPromise;
  assert.equal(drained, true);
  assert.equal(jobFinished, true);
});
