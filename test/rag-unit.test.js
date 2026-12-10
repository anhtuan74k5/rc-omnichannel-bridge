const test = require('node:test');
const assert = require('node:assert/strict');

process.env.RAG_ENABLED = 'false';
process.env.RAG_DATABASE_URL = '';
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '987654:unit-test-token';

const ragAnswers = require('../src/knowledge/rag/answers');
const ragStore = require('../src/knowledge/rag/store');
const ragDb = require('../src/knowledge/rag/db');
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

test('rag store: maxSemanticDistance defaults to 0.55 and validates RAG_MAX_DISTANCE bounds', (t) => {
  const prev = process.env.RAG_MAX_DISTANCE;
  t.after(() => {
    if (prev === undefined) delete process.env.RAG_MAX_DISTANCE;
    else process.env.RAG_MAX_DISTANCE = prev;
  });

  delete process.env.RAG_MAX_DISTANCE;
  assert.equal(ragStore.maxSemanticDistance(), 0.55);

  process.env.RAG_MAX_DISTANCE = '0.68';
  assert.equal(ragStore.maxSemanticDistance(), 0.68);

  for (const invalid of ['0', '-0.5', '2.5', 'not-a-number', '']) {
    process.env.RAG_MAX_DISTANCE = invalid;
    assert.equal(ragStore.maxSemanticDistance(), 0.55, `invalid value: ${invalid}`);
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
