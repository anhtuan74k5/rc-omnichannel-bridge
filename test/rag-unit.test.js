const test = require('node:test');
const assert = require('node:assert/strict');

process.env.RAG_ENABLED = 'false';
process.env.RAG_DATABASE_URL = '';
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '987654:unit-test-token';

const ragAnswers = require('../src/knowledge/rag/answers');
const ragStore = require('../src/knowledge/rag/store');
const ragDb = require('../src/knowledge/rag/db');
const conversationMemory = require('../src/knowledge/conversationMemory');
const documents = require('../src/knowledge/documents');
const demoCheck = require('../scripts/demo-check');

test('rag store helpers: owner scoping, file extensions and file reference detection', () => {
  const botId = process.env.TELEGRAM_BOT_TOKEN.split(':')[0];
  assert.equal(ragStore.telegramOwner(12345), `telegram:${botId}:12345`);
  assert.equal(ragStore.telegramOwner('0'), null);
  assert.equal(ragStore.telegramOwner('-100999'), null);
  assert.equal(ragStore.notificationChat(`telegram:${botId}:12345`), '12345');
  assert.equal(ragStore.notificationChat('telegram:000000:12345'), null);
  assert.equal(ragStore.notificationChat('shared'), null);

  for (const name of ['policy.pdf', 'GUIDE.DOCX', 'notes.md', 'data.csv', 'a.tsv', 'faq.txt', 'cfg.json']) {
    assert.equal(ragStore.supports(name), true, name);
  }
  for (const name of ['archive.zip', 'photo.jpg', 'script.exe', 'noext']) {
    assert.equal(ragStore.supports(name), false, name);
  }

  for (const q of [
    'Tóm tắt file này',
    'summarize',
    'Trang 2 nói gì?',
    'Cho mình xem trang 2',
    'Nội dung ở page 12 là gì?',
    'page 5 details',
    'file tôi vừa gửi',
  ]) {
    assert.equal(ragStore.refersToFile(q), true, q);
  }
  for (const q of ['Xin chào shop', 'Giờ mở cửa mấy giờ?']) {
    assert.equal(ragStore.refersToFile(q), false, q);
  }

  assert.equal(ragStore.extractRequestedPage('Trang 2 nói gì?'), 2);
  assert.equal(ragStore.extractRequestedPage('Cho mình xem trang 2'), 2);
  assert.equal(ragStore.extractRequestedPage('Nội dung ở page 12 là gì?'), 12);
  assert.equal(ragStore.extractRequestedPage('Xin chào shop'), null);
});

test('rag store: maxSemanticDistance defaults to 0.62 and validates RAG_MAX_DISTANCE bounds', (t) => {
  const prev = process.env.RAG_MAX_DISTANCE;
  t.after(() => {
    if (prev === undefined) delete process.env.RAG_MAX_DISTANCE;
    else process.env.RAG_MAX_DISTANCE = prev;
  });

  delete process.env.RAG_MAX_DISTANCE;
  assert.equal(ragStore.maxSemanticDistance(), 0.62);

  process.env.RAG_MAX_DISTANCE = '0.68';
  assert.equal(ragStore.maxSemanticDistance(), 0.68);

  for (const invalid of ['0', '-0.5', '2.5', 'not-a-number', '']) {
    process.env.RAG_MAX_DISTANCE = invalid;
    assert.equal(ragStore.maxSemanticDistance(), 0.62, `invalid value: ${invalid}`);
  }
});

test('rag answers: formatDocumentList hides transient rows, marks active file and truncates long lists', () => {
  assert.match(ragAnswers.formatDocumentList([]), /chưa gửi tài liệu nào/u);

  const docs = [
    { id: '1', filename: 'a.pdf', status: 'ready' },
    { id: '2', filename: 'b.docx', status: 'queued' },
    { id: '3', filename: 'c.pdf', status: 'failed' },
    { id: '4', filename: 'd.txt', status: 'uploading' },
    { id: '5', filename: 'e.txt', status: 'deleting' },
  ];
  const out = ragAnswers.formatDocumentList(docs, '1');
  assert.match(out, /✅ a\.pdf — sẵn sàng \(đang chọn\)/u);
  assert.match(out, /⏳ b\.docx — đang xử lý/u);
  assert.match(out, /❌ c\.pdf — lỗi đọc file/u);
  assert.doesNotMatch(out, /d\.txt|e\.txt/);

  const many = Array.from({ length: 23 }, (_, i) => ({ id: String(i), filename: `doc${i}.txt`, status: 'ready' }));
  assert.match(ragAnswers.formatDocumentList(many), /và 3 tài liệu khác/u);
});

test('rag answers: render enforces valid citations, deduplicates sources and respects focus mode', () => {
  const prepared = {
    focused: true,
    excerpts: [
      { filename: 'policy.pdf', page: 2, text: 'Warranty 24 months.' },
      { filename: 'policy.pdf', page: 2, text: 'More details on page 2.' },
      { filename: 'faq.txt', page: null, text: 'Hotline 1900.' },
    ],
  };

  const cited = ragAnswers.render({ handled: true, kind: 'document', reply: 'Bảo hành 24 tháng.', sources: [1, 2, 3] }, prepared);
  assert.equal(cited.handled, true);
  assert.equal(cited.reply, 'Bảo hành 24 tháng.\n\n• policy.pdf, p. 2\n• faq.txt');

  // Out-of-range citation must hand off instead of hallucinating a source.
  assert.deepEqual(
    ragAnswers.render({ handled: true, kind: 'document', reply: 'Answer', sources: [99] }, prepared),
    { handled: false }
  );
  // Missing sources on a document answer must hand off.
  assert.deepEqual(
    ragAnswers.render({ handled: true, kind: 'document', reply: 'Answer', sources: [] }, prepared),
    { handled: false }
  );
  // General answers are forbidden while a specific document is focused, allowed when unfocused.
  assert.deepEqual(
    ragAnswers.render({ handled: true, kind: 'general', reply: 'Hi' }, prepared),
    { handled: false }
  );
  assert.deepEqual(
    ragAnswers.render({ handled: true, kind: 'general', reply: 'Hi' }, { ...prepared, focused: false }),
    { handled: true, reply: 'Hi' }
  );
  // Clarifying questions are allowed even when focused.
  assert.deepEqual(
    ragAnswers.render({ handled: true, kind: 'clarify', reply: 'Bạn hỏi mục nào?' }, prepared),
    { handled: true, reply: 'Bạn hỏi mục nào?' }
  );
});

test('rag answers: prepare differentiates missing-file prompt between Telegram private and Messenger/Zalo', async (t) => {
  const wasEnabled = ragDb.enabled;
  ragDb.enabled = true;
  t.after(() => { ragDb.enabled = wasEnabled; });
  t.mock.method(ragStore, 'currentDocument', async () => null);

  const tgReply = await ragAnswers.prepare('tóm tắt file này', {
    platform: 'telegram', platformUserId: 101, privateChat: true, roomId: 'r1',
  });
  assert.match(tgReply.directReply, /Bạn gửi file hoặc cho mình tên file/u);

  const fbReply = await ragAnswers.prepare('tóm tắt', {
    platform: 'facebook', platformUserId: 'psid-1',
  });
  assert.doesNotMatch(fbReply.directReply, /gửi file/u);
  assert.match(fbReply.directReply, /tên tài liệu/u);
});

test('rag answers: prepare injects runtimeContext as system message while keeping JSON user payload last', async (t) => {
  const wasEnabled = ragDb.enabled;
  ragDb.enabled = true;
  t.after(() => { ragDb.enabled = wasEnabled; });
  t.mock.method(ragStore, 'currentDocument', async () => undefined);
  t.mock.method(ragStore, 'retrieve', async () => [{ filename: 'faq.txt', page: null, text: 'Hotline 1900.' }]);

  const prepared = await ragAnswers.prepare('Hôm nay là thứ mấy?', {
    platform: 'telegram',
    platformUserId: 101,
    privateChat: true,
    roomId: 'r1',
    runtimeContext: 'Current server date and time: Thứ Sáu\nServer timezone: Asia/Ho_Chi_Minh',
  });

  assert.equal(prepared.messages.length, 3);
  assert.deepEqual(prepared.messages[1], {
    role: 'system',
    content: 'Current server date and time: Thứ Sáu\nServer timezone: Asia/Ho_Chi_Minh',
  });
  const payload = JSON.parse(prepared.messages.at(-1).content);
  assert.equal(payload.question, 'Hôm nay là thứ mấy?');
  assert.equal(payload.selectedDocument, null);
  assert.equal(payload.excerpts.length, 1);
  assert.equal(payload.excerpts[0].filename, 'faq.txt');
});

test('demo-check evaluateRag validates configuration, Ollama container and model availability', () => {
  assert.equal(demoCheck.evaluateRag({ RAG_ENABLED: 'false' }).level, 'ok');
  assert.equal(demoCheck.evaluateRag({ RAG_ENABLED: 'true' }).level, 'fail');

  const baseEnv = {
    RAG_ENABLED: 'true',
    RAG_NAMESPACE: 'dev',
    RAG_DATABASE_URL: 'postgresql://user:pass@db.example/postgres',
    RAG_SUPABASE_URL: 'https://proj.supabase.co',
    RAG_SUPABASE_SECRET_KEY: 'secret-key',
    RAG_EMBEDDING_BASE_URL: 'http://ollama:11434/v1',
    RAG_EMBEDDING_MODEL: 'bge-m3',
  };
  assert.equal(demoCheck.evaluateRag(baseEnv, { containers: [] }).level, 'fail');
  assert.equal(demoCheck.evaluateRag(baseEnv, {
    containers: [{ name: 'rc-omnichannel-ollama-1', image: 'docker.io/ollama/ollama:latest', state: 'running' }],
  }).level, 'ok');

  assert.equal(demoCheck.evaluateRag({
    ...baseEnv,
    RAG_EMBEDDING_BASE_URL: 'http://public.example.com/v1',
  }).level, 'fail');

  const localEnv = { ...baseEnv, RAG_EMBEDDING_BASE_URL: 'http://127.0.0.1:11434/v1' };
  assert.equal(demoCheck.evaluateRag(localEnv, { modelsResponse: null }).level, 'warn');
  assert.equal(demoCheck.evaluateRag(localEnv, { modelsResponse: { status: 401, body: {} } }).level, 'fail');
  assert.equal(demoCheck.evaluateRag(localEnv, {
    modelsResponse: { status: 200, body: { data: [{ id: 'nomic-embed-text:latest' }] } },
  }).level, 'warn');
  assert.equal(demoCheck.evaluateRag(localEnv, {
    modelsResponse: { status: 200, body: { data: [{ id: 'bge-m3:latest' }] } },
  }).level, 'ok');
});

test('conversationMemory: trims turns, strips RAG citation footer, expires by TTL and isolates customers', (t) => {
  const prevMax = process.env.AI_HISTORY_MAX_TURNS;
  const prevTtl = process.env.AI_HISTORY_TTL_MINUTES;
  conversationMemory.clearAll();
  t.after(() => {
    conversationMemory.clearAll();
    if (prevMax === undefined) delete process.env.AI_HISTORY_MAX_TURNS;
    else process.env.AI_HISTORY_MAX_TURNS = prevMax;
    if (prevTtl === undefined) delete process.env.AI_HISTORY_TTL_MINUTES;
    else process.env.AI_HISTORY_TTL_MINUTES = prevTtl;
  });

  process.env.AI_HISTORY_MAX_TURNS = '4';
  process.env.AI_HISTORY_TTL_MINUTES = '10';

  const t0 = 1_700_000_000_000;
  conversationMemory.recordTurn('telegram', '101', 'Bảo hành bao lâu?', '24 tháng.\n\n• policy.pdf, p. 2', t0);
  conversationMemory.recordTurn('telegram', '101', 'Còn phí ship?', 'Miễn phí nội thành.', t0 + 1000);
  conversationMemory.recordTurn('telegram', '101', 'Đổi trả thế nào?', 'Trong 30 ngày.', t0 + 2000);
  conversationMemory.recordTurn('telegram', '202', 'Xin chào', 'Chào bạn!', t0 + 2000);

  const h101 = conversationMemory.getHistory('telegram', '101', t0 + 3000);
  assert.equal(h101.length, 4);
  assert.equal(h101[0].content, 'Còn phí ship?');
  assert.equal(h101[3].content, 'Trong 30 ngày.');

  // Verify citation footer stripping directly.
  assert.equal(
    conversationMemory.stripSourceFooter('Trả lời mẫu.\n\n• a.pdf, p. 1\n• b.txt'),
    'Trả lời mẫu.'
  );

  // TTL expiry clears stale turns.
  assert.deepEqual(conversationMemory.getHistory('telegram', '101', t0 + 11 * 60 * 1000), []);
  // Other customer still intact before expiry.
  assert.equal(conversationMemory.getHistory('telegram', '202', t0 + 3000).length, 2);

  // AI_HISTORY_MAX_TURNS=0 disables history cleanly, and unset defaults to 20.
  process.env.AI_HISTORY_MAX_TURNS = '0';
  assert.deepEqual(conversationMemory.getHistory('telegram', '202', t0 + 3000), []);
  delete process.env.AI_HISTORY_MAX_TURNS;
  const { ENV } = require('../src/constants/config');
  assert.equal(ENV.aiHistoryMaxTurns, 20);
});

test('rag answers: buildRetrievalQuery enriches follow-ups and prepare injects history before JSON payload', async (t) => {
  const history = [
    { role: 'user', content: 'Chính sách bảo hành máy lọc không khí Pro là gì?' },
    { role: 'assistant', content: 'Máy lọc không khí Pro được bảo hành 24 tháng.' },
  ];

  // Follow-up questions get enriched with previous user question.
  assert.match(
    ragAnswers.buildRetrievalQuery('Còn phí thay lõi lọc thì sao?', history),
    /Chính sách bảo hành máy lọc không khí Pro.*\nCòn phí thay lõi lọc thì sao\?/
  );
  assert.match(
    ragAnswers.buildRetrievalQuery('Giá bao nhiêu?', history),
    /Chính sách bảo hành máy lọc không khí Pro.*\nGiá bao nhiêu\?/
  );

  // Explicit page/file queries and long standalone queries stay untouched.
  assert.equal(ragAnswers.buildRetrievalQuery('Cho mình xem trang 2', history), 'Cho mình xem trang 2');
  assert.equal(ragAnswers.buildRetrievalQuery('Tóm tắt policy.pdf giúp mình', history), 'Tóm tắt policy.pdf giúp mình');
  const standalone = 'Địa chỉ toàn bộ các cửa hàng bảo hành chính hãng tại khu vực miền Trung';
  assert.equal(ragAnswers.buildRetrievalQuery(standalone, history), standalone);

  const wasEnabled = ragDb.enabled;
  ragDb.enabled = true;
  t.after(() => { ragDb.enabled = wasEnabled; });

  const retrieveQueries = [];
  t.mock.method(ragStore, 'currentDocument', async () => undefined);
  t.mock.method(ragStore, 'retrieve', async (_owner, query) => {
    retrieveQueries.push(query);
    return [{ filename: 'warranty.pdf', page: 1, text: 'Phí thay lõi lọc 350.000đ.' }];
  });

  const prepared = await ragAnswers.prepare('Còn phí thay lõi thì sao?', {
    platform: 'telegram',
    platformUserId: 101,
    privateChat: true,
    roomId: 'r1',
    runtimeContext: 'Current server date and time: Thứ Năm',
    history,
  });

  assert.equal(retrieveQueries.length, 1);
  assert.match(retrieveQueries[0], /máy lọc không khí Pro/);
  assert.equal(prepared.messages.length, 4);
  assert.equal(prepared.messages[1].role, 'system');
  assert.equal(prepared.messages[2].role, 'system');
  assert.match(prepared.messages[2].content, /Customer: Chính sách bảo hành máy lọc không khí Pro/);
  assert.match(prepared.messages[2].content, /Assistant: Máy lọc không khí Pro được bảo hành 24 tháng/);
  const payload = JSON.parse(prepared.messages.at(-1).content);
  assert.equal(payload.question, 'Còn phí thay lõi thì sao?');
});

test('documents chunking: respects word/sentence boundaries, overlaps paragraphs and repeats CSV headers', async () => {
  // 1. Long sentence block should split cleanly without slicing words in half.
  const sentences = Array.from({ length: 12 }, (_, i) => `Dieu khoan ${i + 1}: Thoi gian bao hanh chuan la 24 thang.`).join(' ');
  const chunks = documents.chunkText(sentences, { size: 140, overlap: 30 });
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 140, `chunk exceeded size: ${chunk.length}`);
    assert.match(chunk, /\.$/, `chunk did not end at sentence boundary: ${chunk}`);
    const idx = sentences.indexOf(chunk);
    assert.ok(idx === 0 || sentences[idx - 1] === ' ', `chunk started mid-word: ${chunk}`);
  }

  // 2. Paragraph boundaries carry overlap context into the next chunk.
  const p1 = '## Muc 1: Chinh sach doi tra.\nAp dung cho tat ca don hang mua online.';
  const p2 = 'Khach hang can giu nguyen tem mac va hoa don goc trong vong 30 ngay ke tu ngay nhan.';
  const paraChunks = documents.chunkText(`${p1}\n\n${p2}`, { size: 120, overlap: 35 });
  assert.equal(paraChunks.length, 2);
  assert.match(paraChunks[1], /online\./);
  assert.match(paraChunks[1], /Khach hang/);

  // 3. Multi-chunk CSV repeats the header row on every subsequent chunk.
  const header = 'ma_sp,ten_san_pham,gia_vnd,bao_hanh_thang';
  const rows = Array.from({ length: 80 }, (_, i) => `SP${String(i + 1).padStart(3, '0')},San pham cao cap mau ${i + 1},${(i + 1) * 100000},24`);
  const csvBuffer = Buffer.from([header, ...rows].join('\n'), 'utf8');
  const csvChunks = await documents.extractChunks('bang-gia.csv', csvBuffer);
  assert.ok(csvChunks.length >= 2, 'expected CSV to span multiple chunks');
  for (const chunk of csvChunks) {
    assert.ok(chunk.content.startsWith(`${header}\n`), 'every CSV chunk should start with the header row');
  }
});

test('rag answers: pure greetings/thanks skip RAG retrieval when no document is focused', async (t) => {
  for (const text of ['Xin chào', 'Xin chào shop', 'hello', 'Cảm ơn shop nhiều', 'Ok bạn', 'Dạ', 'Tạm biệt']) {
    assert.equal(ragAnswers.isChitchatWithoutDocIntent(text), true, text);
  }
  for (const text of ['Chào shop, giá sản phẩm bao nhiêu?', 'Chính sách đổi trả thế nào?', 'Cho mình xem trang 2']) {
    assert.equal(ragAnswers.isChitchatWithoutDocIntent(text), false, text);
  }

  const wasEnabled = ragDb.enabled;
  ragDb.enabled = true;
  t.after(() => { ragDb.enabled = wasEnabled; });

  let retrieveCalls = 0;
  t.mock.method(ragStore, 'currentDocument', async () => undefined);
  t.mock.method(ragStore, 'retrieve', async () => {
    retrieveCalls += 1;
    return [];
  });

  const greetingPrepared = await ragAnswers.prepare('Xin chào shop', {
    platform: 'telegram', platformUserId: 101, privateChat: true, roomId: 'r1',
  });
  assert.equal(retrieveCalls, 0);
  assert.deepEqual(greetingPrepared.excerpts, []);

  await ragAnswers.prepare('Chính sách bảo hành như thế nào?', {
    platform: 'telegram', platformUserId: 101, privateChat: true, roomId: 'r1',
  });
  assert.equal(retrieveCalls, 1);
});

test('rag answers: findDocumentByName handles exact, partial, ambiguous and transient docs', () => {
  const docs = [
    { id: '1', filename: 'Policy-2025.pdf', status: 'ready' },
    { id: '2', filename: 'policy-2026.pdf', status: 'ready' },
    { id: '3', filename: 'User-Manual.docx', status: 'failed' },
    { id: '4', filename: 'temp.txt', status: 'uploading' },
    { id: '5', filename: 'old.txt', status: 'deleting' },
  ];

  assert.equal(ragAnswers.findDocumentByName(docs, 'policy-2025.pdf').match?.id, '1');
  assert.equal(ragAnswers.findDocumentByName(docs, 'manual').match?.id, '3');

  const amb = ragAnswers.findDocumentByName(docs, 'policy');
  assert.equal(amb.match, null);
  assert.equal(amb.ambiguous.length, 2);

  assert.equal(ragAnswers.findDocumentByName(docs, 'temp.txt').match, null);
  assert.equal(ragAnswers.findDocumentByName(docs, 'old.txt').match, null);
  assert.equal(ragAnswers.findDocumentByName(docs, '').match, null);
});

test('rag answers: RAG_SHOW_SOURCES hides internal shared filenames by default and defangs .md TLD links', (t) => {
  const prev = process.env.RAG_SHOW_SOURCES;
  t.after(() => {
    if (prev === undefined) delete process.env.RAG_SHOW_SOURCES;
    else process.env.RAG_SHOW_SOURCES = prev;
  });

  const sharedPrepared = {
    focused: false,
    showSources: false,
    excerpts: [
      { filename: 'chinh-sach-bao-hanh.md', page: null, text: 'Bảo hành 24 tháng.' },
      { filename: 'bang-gia.csv', page: null, text: 'AirPure Pro 5490000' },
    ],
  };
  const decision = { handled: true, kind: 'document', reply: 'Bảo hành 24 tháng.', sources: [1, 2] };

  // Default ('focused'): unfocused shared KB replies omit raw filenames while still validating sources.
  delete process.env.RAG_SHOW_SOURCES;
  assert.deepEqual(ragAnswers.render(decision, sharedPrepared), { handled: true, reply: 'Bảo hành 24 tháng.' });
  assert.deepEqual(ragAnswers.render({ ...decision, sources: [99] }, sharedPrepared), { handled: false });

  // Admin preview override (`showSources: true`) or `RAG_SHOW_SOURCES=all` shows sources and defangs .md TLD.
  const preview = ragAnswers.render(decision, { ...sharedPrepared, showSources: true });
  assert.equal(preview.handled, true);
  assert.match(preview.reply, /chinh-sach-bao-hanh\.\u2060md/);
  assert.match(preview.reply, /bang-gia\.csv/);

  // `RAG_SHOW_SOURCES=none` hides citations even when focused.
  process.env.RAG_SHOW_SOURCES = 'none';
  assert.deepEqual(
    ragAnswers.render(decision, { ...sharedPrepared, focused: true }),
    { handled: true, reply: 'Bảo hành 24 tháng.' }
  );

  // TLD defanging only touches TLD-colliding extensions like .md/.io, not .pdf/.csv/.txt.
  assert.equal(ragAnswers.defangFilenameTld('policy.md'), 'policy.\u2060md');
  assert.equal(ragAnswers.defangFilenameTld('policy.pdf'), 'policy.pdf');
  assert.equal(ragAnswers.defangFilenameTld('prices.csv'), 'prices.csv');
  assert.match(ragAnswers.statusMessage('ready', 'policy.md'), /policy\.\u2060md/);
});
