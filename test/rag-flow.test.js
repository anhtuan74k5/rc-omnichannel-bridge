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
const conversationMemory = require('../src/knowledge/conversationMemory');
const liveLookup = require('../src/knowledge/liveLookup');
const ragDb = require('../src/knowledge/rag/db');
const ragStore = require('../src/knowledge/rag/store');
const ragWorker = require('../src/knowledge/rag/worker');
const inbound = require('../src/core/inboundRetries');
const { forwardToRocketChat } = require('../src/inbound/forwardToRocketChat');
const { handleTelegramDocument } = require('../src/inbound/telegram');
const { deliverAgentMessages } = require('../src/outbound/deliverAgentMessages');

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

test('askAI: static replies require slash commands and liveLookup stays disabled by default', async (t) => {
  const prevLive = process.env.AI_LIVE_LOOKUP;
  delete process.env.AI_LIVE_LOOKUP;
  t.after(() => {
    if (prevLive === undefined) delete process.env.AI_LIVE_LOOKUP;
    else process.env.AI_LIVE_LOOKUP = prevLive;
  });

  let fetchCalls = 0;
  let liveLookupCalls = 0;
  t.mock.method(liveLookup, 'getLiveContext', async () => {
    liveLookupCalls += 1;
    return { directReply: 'Open-Meteo weather' };
  });
  t.mock.method(global, 'fetch', async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ handled: true, reply: 'AI response' }) } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  const startRes = await ai.askAI('/start');
  assert.equal(startRes.handled, true);
  assert.match(startRes.reply, /Xin chào/u);

  const helpRes = await ai.askAI('/help@demo_bot');
  assert.equal(helpRes.handled, true);
  assert.match(helpRes.reply, /\/files/);
  assert.match(helpRes.reply, /\/bot/);
  assert.equal(fetchCalls, 0);

  for (const text of ['help', 'start', 'Nhiệt độ bảo quản sản phẩm là bao nhiêu?']) {
    const res = await ai.askAI(text);
    assert.deepEqual(res, { handled: true, reply: 'AI response' });
  }
  assert.equal(fetchCalls, 3);
  assert.equal(liveLookupCalls, 0);
});

test('askAI: non-JSON HTTP error body throws clean HTTP status error instead of SyntaxError', async (t) => {
  t.mock.method(global, 'fetch', async () => new Response('<html>Bad Gateway</html>', {
    status: 502,
    headers: { 'Content-Type': 'text/html' },
  }));

  await assert.rejects(
    () => ai.askAI('Cho mình hỏi giờ mở cửa'),
    (err) => {
      assert.notEqual(err.name, 'SyntaxError');
      assert.match(err.message, /502/);
      return true;
    }
  );
});

test('handleTelegramDocument suppresses Cloud RAG notify and status notice while a human agent is active', async (t) => {
  const wasEnabled = ragDb.enabled;
  ragDb.enabled = true;
  t.after(() => { ragDb.enabled = wasEnabled; });

  const sent = [];
  const enqueueCalls = [];
  t.mock.method(telegram, 'sendMessage', async (chatId, text) => sent.push({ chatId, text }));
  t.mock.method(rocketchat, 'getOrCreateVisitor', async (_p, uid) => `visitor_${uid}`);
  t.mock.method(rocketchat, 'getOrCreateRoom', async () => 'room-doc');
  t.mock.method(rocketchat, 'uploadLivechatFile', async () => ({ success: true, roomId: 'room-doc' }));
  t.mock.method(ragStore, 'enqueue', async (opts) => {
    enqueueCalls.push(opts);
    return { id: '11111111-1111-1111-1111-111111111111', filename: opts.filename, status: 'queued' };
  });
  t.mock.method(ragStore, 'rememberDocument', async () => {});
  t.mock.method(global, 'fetch', async (url) => {
    if (String(url).includes('/getFile')) {
      return new Response(JSON.stringify({ ok: true, result: { file_path: 'docs/policy.txt', file_size: 12 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(Buffer.from('policy text\n'), { status: 200 });
  });

  // 1. Human agent is active: enqueue silently with notify: false and do not message customer.
  const activeEntry = mapping.getOrCreate('telegram', '601');
  mapping.update(activeEntry, { visitorToken: 'visitor_601', roomId: 'room-doc', agentActiveAt: Date.now() });
  await handleTelegramDocument('601', { file_id: 'f1', file_name: 'policy.txt', mime_type: 'text/plain' }, '', { privateChat: true });
  assert.equal(enqueueCalls.length, 1);
  assert.equal(enqueueCalls[0].notify, false);
  assert.equal(sent.length, 0);

  // 2. AI is available: enqueue with notify: true and send indexing status message.
  const idleEntry = mapping.getOrCreate('telegram', '602');
  mapping.update(idleEntry, { visitorToken: 'visitor_602', roomId: 'room-doc', agentActiveAt: 0 });
  await handleTelegramDocument('602', { file_id: 'f2', file_name: 'policy.txt', mime_type: 'text/plain' }, '', { privateChat: true });
  assert.equal(enqueueCalls.length, 2);
  assert.equal(enqueueCalls[1].notify, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Mình đang xử lý/u);
});

test('multi-turn forwardToRocketChat records history, passes it on follow-up, and clears on /bot and agent reply', async (t) => {
  conversationMemory.clearAll();
  t.after(() => conversationMemory.clearAll());

  const seenHistories = [];
  const sent = [];
  const entry = mapping.getOrCreate('telegram', '701');
  mapping.update(entry, { visitorToken: 'visitor_701', roomId: 'room-701', agentActiveAt: 0, aiHandoffAt: 0 });

  t.mock.method(telegram, 'sendMessage', async (chatId, text) => sent.push({ chatId, text }));
  t.mock.method(rocketchat, 'getOrCreateVisitor', async () => 'visitor_701');
  t.mock.method(rocketchat, 'getOrCreateRoom', async () => 'room-701');
  t.mock.method(rocketchat, 'sendMessageToRocketChat', async () => ({ success: true, roomId: 'room-701' }));
  t.mock.method(ai, 'askAI', async (text, ctx) => {
    seenHistories.push({ text, history: ctx.history });
    if (seenHistories.length === 1) {
      return { handled: true, reply: 'Gói Pro bảo hành 24 tháng.\n\n• policy.pdf, p. 1' };
    }
    return { handled: true, reply: 'Phí đổi mới là 0đ trong 30 ngày đầu.' };
  });

  // Turn 1: no prior history.
  await forwardToRocketChat('telegram', '701', 'TG 701', 'Gói Pro bảo hành bao lâu?', { privateChat: true });
  assert.deepEqual(seenHistories[0].history, []);

  // Turn 2: receives Turn 1 with citation footer stripped.
  await forwardToRocketChat('telegram', '701', 'TG 701', 'Còn phí đổi mới thì sao?', { privateChat: true });
  assert.deepEqual(seenHistories[1].history, [
    { role: 'user', content: 'Gói Pro bảo hành bao lâu?' },
    { role: 'assistant', content: 'Gói Pro bảo hành 24 tháng.' },
  ]);

  // /bot clears conversation memory.
  await forwardToRocketChat('telegram', '701', 'TG 701', '/bot', { privateChat: true });
  assert.deepEqual(conversationMemory.getHistory('telegram', '701'), []);

  // Human agent reply clears conversation memory too.
  conversationMemory.recordTurn('telegram', '701', 'Hỏi lại', 'Trả lời lại');
  assert.equal(conversationMemory.getHistory('telegram', '701').length, 2);
  await deliverAgentMessages(entry, [{ _id: 'agent-msg-1', msg: 'Chào bạn, nhân viên hỗ trợ đây ạ.' }], false, { complete: true });
  assert.deepEqual(conversationMemory.getHistory('telegram', '701'), []);
});

test('/clear resets conversation memory and typing indicator runs only for non-static AI queries', async (t) => {
  conversationMemory.clearAll();
  t.after(() => conversationMemory.clearAll());

  const sent = [];
  const typingCalls = [];
  let aiCalls = 0;
  let rcCalls = 0;
  const entry = mapping.getOrCreate('telegram', '702');
  mapping.update(entry, { visitorToken: 'visitor_702', roomId: 'room-702', agentActiveAt: 0, aiHandoffAt: 0 });

  t.mock.method(telegram, 'sendMessage', async (chatId, text) => sent.push({ chatId, text }));
  t.mock.method(telegram, 'sendChatAction', async (chatId, action) => typingCalls.push({ chatId, action }));
  t.mock.method(rocketchat, 'getOrCreateVisitor', async () => 'visitor_702');
  t.mock.method(rocketchat, 'getOrCreateRoom', async () => 'room-702');
  t.mock.method(rocketchat, 'sendMessageToRocketChat', async () => { rcCalls += 1; return { success: true, roomId: 'room-702' }; });
  t.mock.method(ai, 'askAI', async () => { aiCalls += 1; return { handled: true, reply: 'Trả lời mẫu' }; });

  conversationMemory.recordTurn('telegram', '702', 'Câu 1', 'Đáp 1');
  await forwardToRocketChat('telegram', '702', 'TG 702', '/clear', { privateChat: true });
  assert.deepEqual(conversationMemory.getHistory('telegram', '702'), []);
  assert.equal(aiCalls, 0);
  assert.equal(rcCalls, 0);
  assert.equal(typingCalls.length, 0);
  assert.match(sent[0].text, /Đã xóa ngữ cảnh/u);

  // Static /help should not trigger typing indicator.
  await forwardToRocketChat('telegram', '702', 'TG 702', '/help', { privateChat: true });
  assert.equal(typingCalls.length, 0);

  // Normal question triggers typing indicator while AI runs.
  await forwardToRocketChat('telegram', '702', 'TG 702', 'Cho mình hỏi chính sách đổi trả', { privateChat: true });
  assert.equal(typingCalls.length, 1);
  assert.deepEqual(typingCalls[0], { chatId: '702', action: 'typing' });
});

test('GET /admin/documents serves CSP-protected HTML and GET /health exposes AI/RAG metrics', async (t) => {
  const { app } = require('../src/app');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const uiRes = await fetch(`http://127.0.0.1:${port}/admin/documents`);
  assert.equal(uiRes.status, 200);
  assert.match(uiRes.headers.get('content-type') || '', /text\/html/);
  assert.equal(uiRes.headers.get('cache-control'), 'no-store');
  assert.match(uiRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  const html = await uiRes.text();
  assert.match(html, /Kho Tài Liệu Doanh Nghiệp/u);
  assert.doesNotMatch(html, /fake-ai-key/);

  const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');
  assert.equal(typeof health.ai.handled, 'number');
  assert.equal(typeof health.ai.handoff, 'number');
  assert.equal(typeof health.ai.errors, 'number');
});

test('askAI: explicit human-agent request hands off immediately without calling LLM', async (t) => {
  let fetchCalls = 0;
  t.mock.method(global, 'fetch', async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ handled: true, reply: 'AI reply' }) } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  for (const text of [
    'Cho gặp nhân viên hỗ trợ nhé',
    'Mình muốn khiếu nại đơn hàng bị lỗi, cho gặp nhân viên hỗ trợ nhé',
    'Chuyển sang tư vấn viên giúp mình',
    'Please connect me to a human agent',
  ]) {
    assert.deepEqual(await ai.askAI(text), { handled: false }, text);
  }
  assert.equal(fetchCalls, 0);

  // HR/policy questions mentioning "nhân viên" must NOT falsely trigger handoff.
  assert.equal(ai.requestsHumanAgent('Chính sách nghỉ phép của nhân viên là bao nhiêu ngày?'), false);
  const policyRes = await ai.askAI('Chính sách nghỉ phép của nhân viên là bao nhiêu ngày?');
  assert.equal(policyRes.handled, true);
  assert.equal(fetchCalls, 1);
});
