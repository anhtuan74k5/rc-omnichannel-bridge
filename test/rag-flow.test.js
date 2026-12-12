const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mappingFile = path.join(os.tmpdir(), `rag-flow-mapping-${process.pid}.json`);
Object.assign(process.env, {
  MAPPING_FILE: mappingFile,
  ADMIN_API_KEY: 'unit-admin-key',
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
const facebook = require('../src/platforms/facebook');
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
const { notifyExpiredHumanSessions } = require('../src/outbound/pollAgentMessages');
const { startTypingIndicator } = require('../src/outbound/sendReply');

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
  assert.match(html, /\/documents\/query/);
  assert.match(html, /replaces=/);
  assert.doesNotMatch(html, /fake-ai-key|unit-admin-key/);
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(scriptMatch, 'admin UI must include inline script');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'served admin UI inline script must be valid JS');

  const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');
  assert.equal(typeof health.ai.handled, 'number');
  assert.equal(typeof health.ai.handoff, 'number');
  assert.equal(typeof health.ai.errors, 'number');

  // POST /documents/query enforces Bearer auth, validates input, and runs shared-only retrieval + optional AI preview.
  const unauthRes = await fetch(`http://127.0.0.1:${port}/documents/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'Bảo hành bao lâu?' }),
  });
  assert.equal(unauthRes.status, 401);

  const badRes = await fetch(`http://127.0.0.1:${port}/documents/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer unit-admin-key' },
    body: JSON.stringify({ question: '   ' }),
  });
  assert.equal(badRes.status, 400);

  const retrieveOwners = [];
  t.mock.method(ragStore, 'currentDocument', async () => undefined);
  t.mock.method(ragStore, 'retrieve', async (owner) => {
    retrieveOwners.push(owner);
    return [{ filename: 'policy.pdf', page: 1, text: 'Bảo hành 24 tháng.' }];
  });
  t.mock.method(ai, 'askAI', async () => ({ handled: true, reply: 'Bảo hành 24 tháng.\n\n• policy.pdf, p. 1' }));

  const okRes = await fetch(`http://127.0.0.1:${port}/documents/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer unit-admin-key' },
    body: JSON.stringify({ question: 'Bảo hành bao lâu?', askAi: true }),
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.success, true);
  assert.deepEqual(retrieveOwners, [null]);
  assert.equal(okBody.excerpts.length, 1);
  assert.equal(okBody.ai.handled, true);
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
    assert.deepEqual(await ai.askAI(text), { handled: false, reason: 'human_requested' }, text);
  }
  assert.equal(fetchCalls, 0);

  // Explicit human request through forwardToRocketChat sends the direct handoffRequested copy (not "chưa đủ thông tin").
  const sent = [];
  const entry = mapping.getOrCreate('telegram', '705');
  mapping.update(entry, { visitorToken: 'visitor_705', roomId: 'room-705', agentActiveAt: 0, aiHandoffAt: 0 });
  t.mock.method(telegram, 'sendMessage', async (chatId, text) => sent.push({ chatId, text }));
  t.mock.method(telegram, 'sendChatAction', async () => {});
  t.mock.method(rocketchat, 'getOrCreateVisitor', async () => 'visitor_705');
  t.mock.method(rocketchat, 'getOrCreateRoom', async () => 'room-705');
  t.mock.method(rocketchat, 'sendMessageToRocketChat', async () => ({ success: true, roomId: 'room-705' }));
  await forwardToRocketChat('telegram', '705', 'TG 705', 'Cho gặp nhân viên hỗ trợ nhé', { privateChat: true });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].text, /chưa có đủ thông tin/u);
  assert.match(sent[0].text, /chuyển cuộc trò chuyện.*nhân viên hỗ trợ/u);

  // /bot@mybot also resumes AI cleanly.
  await forwardToRocketChat('telegram', '705', 'TG 705', '/bot@demo_bot', { privateChat: true });
  assert.equal(entry.aiHandoffAt, 0);

  // HR/policy questions mentioning "nhân viên" must NOT falsely trigger handoff.
  assert.equal(ai.requestsHumanAgent('Chính sách nghỉ phép của nhân viên là bao nhiêu ngày?'), false);
  const policyRes = await ai.askAI('Chính sách nghỉ phép của nhân viên là bao nhiêu ngày?');
  assert.equal(policyRes.handled, true);
  assert.equal(fetchCalls, 1);
});

test('/delete in Telegram private chat removes only the user own document and guards ambiguous names', async (t) => {
  const sent = [];
  const removedIds = [];
  let aiCalls = 0;

  t.mock.method(telegram, 'sendMessage', async (chatId, text) => sent.push({ chatId, text }));
  t.mock.method(ai, 'askAI', async () => { aiCalls += 1; return { handled: false }; });
  t.mock.method(ragStore, 'list', async (owner) => {
    assert.equal(owner, 'telegram:123456:703');
    return [
      { id: '11111111-1111-1111-1111-111111111111', filename: 'guide-a.pdf', status: 'ready' },
      { id: '22222222-2222-2222-2222-222222222222', filename: 'guide-b.pdf', status: 'ready' },
    ];
  });
  t.mock.method(ragStore, 'remove', async (id) => {
    removedIds.push(id);
    return true;
  });

  await forwardToRocketChat('telegram', '703', 'TG 703', '/delete', { privateChat: true });
  assert.match(sent.at(-1).text, /Vui lòng nhập tên tài liệu/u);

  await forwardToRocketChat('telegram', '703', 'TG 703', '/delete guide', { privateChat: true });
  assert.match(sent.at(-1).text, /Có nhiều tài liệu khớp/u);
  assert.deepEqual(removedIds, []);

  await forwardToRocketChat('telegram', '703', 'TG 703', '/delete missing.pdf', { privateChat: true });
  assert.match(sent.at(-1).text, /Không tìm thấy/u);
  assert.deepEqual(removedIds, []);

  await forwardToRocketChat('telegram', '703', 'TG 703', '/delete guide-a.pdf', { privateChat: true });
  assert.match(sent.at(-1).text, /Đã xóa tài liệu “guide-a\.pdf”/u);
  assert.deepEqual(removedIds, ['11111111-1111-1111-1111-111111111111']);
  assert.equal(aiCalls, 0);
});

test('Messenger typing indicator sends typing_on/typing_off and room close clears conversationMemory', async (t) => {
  const actions = [];
  t.mock.method(facebook, 'sendSenderAction', async (psid, action) => actions.push({ psid, action }));

  const stop = startTypingIndicator('facebook', 'psid-99');
  stop();
  stop();
  assert.deepEqual(actions, [
    { psid: 'psid-99', action: 'typing_on' },
    { psid: 'psid-99', action: 'typing_off' },
  ]);

  conversationMemory.clearAll();
  const entry = mapping.getOrCreate('telegram', '704');
  mapping.update(entry, { visitorToken: 'visitor_704', roomId: 'room-704' });
  t.mock.method(telegram, 'sendMessage', async () => {});
  conversationMemory.recordTurn('telegram', '704', 'Câu cũ', 'Đáp cũ');
  assert.equal(conversationMemory.getHistory('telegram', '704').length, 2);

  await deliverAgentMessages(entry, [], true, { complete: true, roomId: 'room-704' });
  assert.deepEqual(conversationMemory.getHistory('telegram', '704'), []);
});

test('notifyExpiredHumanSessions sends conversation-closed notice once after AI_RESUME_AFTER_MINUTES', async (t) => {
  const { ENV } = require('../src/constants/config');
  const { MESSAGES } = require('../src/constants/messages');
  const sent = [];
  t.mock.method(telegram, 'sendMessage', async (chatId, text) => sent.push({ chatId, text }));

  const now = Date.now();
  const activeEntry = mapping.getOrCreate('telegram', '706');
  mapping.update(activeEntry, { visitorToken: 'v_706', roomId: 'r_706', agentActiveAt: now - 5000, aiHandoffAt: 0 });

  const expiredEntry = mapping.getOrCreate('telegram', '707');
  mapping.update(expiredEntry, { visitorToken: 'v_707', roomId: 'r_707', aiHandoffAt: now - ENV.aiResumeAfterMs - 1000, agentActiveAt: 0 });
  conversationMemory.recordTurn('telegram', '707', 'Cũ', 'Đáp cũ');

  const count1 = await notifyExpiredHumanSessions(now);
  assert.equal(count1, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, '707');
  assert.equal(sent[0].text, MESSAGES.bridge.conversationClosed);
  assert.equal(expiredEntry.aiHandoffAt, 0);
  assert.equal(expiredEntry.agentActiveAt, 0);
  assert.deepEqual(conversationMemory.getHistory('telegram', '707'), []);
  assert.ok(activeEntry.agentActiveAt > 0, 'non-expired session must stay untouched');

  // Second tick must not send a duplicate notice.
  const count2 = await notifyExpiredHumanSessions(now + 10000);
  assert.equal(count2, 0);
  assert.equal(sent.length, 1);

  // Clean up test entry so later ticks do not see it.
  mapping.update(activeEntry, { agentActiveAt: 0 });
});

test('GET /admin/documents uses validated RC_ROOT_URL and POST /documents/query retrieves only once when askAi=true', async (t) => {
  const { app } = require('../src/app');
  const adminDocuments = require('../src/routes/adminDocuments');
  const savedRcRoot = process.env.RC_ROOT_URL;
  t.after(() => {
    if (savedRcRoot === undefined) delete process.env.RC_ROOT_URL;
    else process.env.RC_ROOT_URL = savedRcRoot;
  });

  // URL validator rejects unsafe protocols and internal Docker service hostnames.
  assert.equal(adminDocuments.resolveRocketChatUrl('https://chat.company.example/'), 'https://chat.company.example');
  assert.equal(adminDocuments.resolveRocketChatUrl('http://rocketchat:3000'), 'http://localhost:3000');
  assert.equal(adminDocuments.resolveRocketChatUrl('javascript:alert(1)'), 'http://localhost:3000');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  process.env.RC_ROOT_URL = 'https://chat.company.example/';
  const uiRes = await fetch(`http://127.0.0.1:${port}/admin/documents`);
  assert.equal(uiRes.status, 200);
  const html = await uiRes.text();
  assert.match(html, /id="openRcLink"[^>]*href="https:\/\/chat\.company\.example"/);

  // POST /documents/query with real ai.askAI must call ragStore.retrieve exactly once (no double retrieval).
  let currentDocCalls = 0;
  let retrieveCalls = 0;
  t.mock.method(ragStore, 'currentDocument', async () => {
    currentDocCalls += 1;
    return undefined;
  });
  t.mock.method(ragStore, 'retrieve', async (owner) => {
    retrieveCalls += 1;
    assert.equal(owner, null);
    return [{ filename: 'policy.md', page: null, text: 'Bảo hành 24 tháng cho máy tiêu chuẩn.' }];
  });
  const realFetch = global.fetch;
  t.mock.method(global, 'fetch', async (url, init) => {
    if (String(url).includes('/chat/completions')) {
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              handled: true,
              kind: 'document',
              reply: 'Sản phẩm được bảo hành 24 tháng bạn nhé.',
              sources: [1],
            }),
          },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return realFetch(url, init);
  });

  const queryRes = await fetch(`http://127.0.0.1:${port}/documents/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer unit-admin-key' },
    body: JSON.stringify({ question: 'Bảo hành bao lâu?', askAi: true }),
  });
  assert.equal(queryRes.status, 200);
  const queryBody = await queryRes.json();
  assert.equal(queryBody.success, true);
  assert.equal(currentDocCalls, 1, 'currentDocument must run once, not twice');
  assert.equal(retrieveCalls, 1, 'retrieve must run once, not twice');
  assert.equal(queryBody.excerpts.length, 1);
  assert.equal(queryBody.ai.handled, true);
  assert.match(queryBody.ai.reply, /24 tháng/);
});

test('POST /documents/query matches live customer edge cases (handoff, missing file, chitchat) and server startup retries transient Rocket.Chat failures', async (t) => {
  const { app } = require('../src/app');
  const { loginAgentWithRetry } = require('../src/server');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  // Admin UI includes duplicate-file replace modal and valid JS.
  const uiHtml = await (await fetch(`http://127.0.0.1:${port}/admin/documents`)).text();
  assert.match(uiHtml, /id="duplicateModal"/);
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(uiHtml);
  assert.ok(scriptMatch);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  let retrieveCalls = 0;
  let llmCalls = 0;
  let focusMode = undefined;
  t.mock.method(ragStore, 'currentDocument', async () => focusMode);
  t.mock.method(ragStore, 'retrieve', async () => {
    retrieveCalls += 1;
    return [{ filename: 'policy.md', page: null, text: 'Some chunk' }];
  });
  const realFetch = global.fetch;
  t.mock.method(global, 'fetch', async (url, init) => {
    if (String(url).includes('/chat/completions')) {
      llmCalls += 1;
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ handled: true, kind: 'general', reply: 'Chào bạn!' }) } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return realFetch(url, init);
  });

  const postQuery = (body) => realFetch(`http://127.0.0.1:${port}/documents/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer unit-admin-key' },
    body: JSON.stringify(body),
  }).then((r) => r.json());

  // 1. Explicit human handoff skips retrieval and LLM.
  const handoff = await postQuery({ question: 'Cho gặp nhân viên hỗ trợ nhé', askAi: true });
  assert.equal(handoff.success, true);
  assert.deepEqual(handoff.excerpts, []);
  assert.deepEqual(handoff.ai, { handled: false, reason: 'human_requested' });
  assert.equal(retrieveCalls, 0);
  assert.equal(llmCalls, 0);

  // 2. Missing named file (focused === null) skips retrieval and LLM with polite Vietnamese notice.
  focusMode = null;
  const missing = await postQuery({ question: 'Tóm tắt file khong-ton-tai.pdf', askAi: true });
  assert.equal(missing.success, true);
  assert.deepEqual(missing.excerpts, []);
  assert.equal(missing.ai.handled, true);
  assert.match(missing.ai.reply, /chưa biết bạn đang nhắc tới tài liệu nào/u);
  assert.equal(retrieveCalls, 0);
  assert.equal(llmCalls, 0);

  // 3. Pure chitchat skips retrieval (0 excerpts) while still asking LLM for warm reply.
  focusMode = undefined;
  const chitchat = await postQuery({ question: 'xin chào shop', askAi: true });
  assert.equal(chitchat.success, true);
  assert.deepEqual(chitchat.excerpts, []);
  assert.equal(chitchat.ai.handled, true);
  assert.equal(retrieveCalls, 0);
  assert.equal(llmCalls, 1);

  // 4. loginAgentWithRetry retries transient network errors and fails fast on 401.
  let bootAttempts = 0;
  const token = await loginAgentWithRetry({
    maxAttempts: 4,
    delayMs: 5,
    login: async () => {
      bootAttempts += 1;
      if (bootAttempts < 3) throw new TypeError('fetch failed');
      return { authToken: 'ok' };
    },
  });
  assert.deepEqual(token, { authToken: 'ok' });
  assert.equal(bootAttempts, 3);

  let authAttempts = 0;
  await assert.rejects(
    loginAgentWithRetry({
      maxAttempts: 4,
      delayMs: 5,
      login: async () => {
        authAttempts += 1;
        const err = new Error('Unauthorized');
        err.status = 401;
        throw err;
      },
    }),
    /Unauthorized/
  );
  assert.equal(authAttempts, 1, '401 auth errors must not waste retries');
});
