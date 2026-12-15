const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');

function pdf() {
  const page = (stream) =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents ${stream} 0 R >>`;
  const stream = (value) => {
    const text = `BT /F1 12 Tf 60 720 Td (${value}) Tj ET`;
    return `<< /Length ${text.length} >>\nstream\n${text}\nendstream`;
  };
  const blocks = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    page(6),
    page(7),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream('Product overview.'),
    stream('Warranty lasts 18 months.'),
  ];
  let file = '%PDF-1.4\n';
  const offsets = blocks.map((block, index) => {
    const offset = String(file.length).padStart(10, '0');
    file += `${index + 1} 0 obj\n${block}\nendobj\n`;
    return `${offset} 00000 n \n`;
  });
  const xref = file.length;
  return Buffer.from(`${file}xref\n0 8\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

test('cloud RAG processes Telegram PDFs, isolates readers and rooms, and replaces and deletes sources', {
  skip: !process.env.RAG_TEST_DATABASE_URL && 'Set RAG_TEST_DATABASE_URL to a disposable PostgreSQL database.',
}, async (t) => {
  Object.assign(process.env, {
    RAG_ENABLED: 'true',
    RAG_NAMESPACE: randomUUID(),
    RAG_DATABASE_URL: process.env.RAG_TEST_DATABASE_URL,
    RAG_SUPABASE_URL: 'https://rag-storage.example.invalid',
    RAG_SUPABASE_SECRET_KEY: 'test-only',
    RAG_STORAGE_BUCKET: 'rag-files',
    RAG_EMBEDDING_BASE_URL: 'https://rag-embeddings.example.invalid/v1',
    RAG_EMBEDDING_MODEL: 'mock-embed',
    TELEGRAM_BOT_TOKEN: '123:fake-token',
    TELEGRAM_POLLING: 'false',
    TELEGRAM_WEBHOOK_SECRET: 'fake-webhook-secret',
    TELEGRAM_ALLOWED_CHAT_IDS: '',
    FB_APP_SECRET: '',
    ADMIN_API_KEY: 'fake-admin-key',
    AI_ENABLED: 'true',
    AI_API_KEY: 'fake-ai-key',
    AI_BASE_URL: 'https://rag-deepseek.example.invalid/v1',
  });

  const files = new Map();
  let failEmbedding = false;
  let invalidCitation = false;
  const observed = [];
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    if (target.hostname === 'rag-storage.example.invalid') {
      const headers = new Headers(options.headers);
      assert.equal(headers.get('apikey'), 'test-only');
      assert.equal(headers.has('authorization'), false);
      const key = target.pathname.split('/').at(-1);
      if (target.pathname.includes('/bucket/')) return Response.json({ id: key, public: false });
      if (options.method === 'POST') {
        files.set(key, Buffer.from(options.body));
        return Response.json({ Key: `rag-files/${key}` });
      }
      if (options.method === 'DELETE') {
        for (const id of JSON.parse(options.body).prefixes) files.delete(id);
        return Response.json([]);
      }
      return files.has(key) ? new Response(files.get(key)) : new Response(null, { status: 404 });
    }
    if (target.hostname === 'rag-embeddings.example.invalid') {
      if (failEmbedding) return new Response(null, { status: 503 });
      const { input } = JSON.parse(options.body);
      return Response.json({ data: input.map((value, index) => ({
        index,
        embedding: /warranty|sửa chữa/i.test(value) ? [1, 0, 0] : /hotline/i.test(value) ? [0, 1, 0] : [0, 0, 1],
      })) });
    }
    if (target.hostname === 'rag-deepseek.example.invalid') {
      const { messages } = JSON.parse(options.body);
      const modelInput = JSON.parse(messages.at(-1).content);
      observed.push(modelInput);
      const index = modelInput.excerpts.findIndex(({ text }) => text.includes('18 months'));
      const result = index >= 0 ? {
        handled: true, kind: 'document', reply: '18 tháng.', sources: [invalidCitation ? 99 : index + 1],
      } : { handled: false };
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
    }
    if (target.hostname === 'api.telegram.org') {
      if (target.pathname.endsWith('/getFile')) return Response.json({ ok: true, result: { file_path: 'demo.pdf' } });
      if (target.pathname.includes('/file/')) return new Response(pdf());
    }
    assert.equal(target.hostname, '127.0.0.1');
    return nativeFetch(url, options);
  });

  const { migrate } = require('../scripts/rag-migrate');
  await migrate(process.env.RAG_DATABASE_URL);
  await migrate(process.env.RAG_DATABASE_URL);
  const { app } = require('../index');
  const db = require('../src/knowledge/rag/db');
  const store = require('../src/knowledge/rag/store');
  const worker = require('../src/knowledge/rag/worker');
  const telegram = require('../src/platforms/telegram');
  const mapping = require('../src/core/mapping');
  const rc = require('../src/rocketchat/rocketchat');
  t.after(() => db.close());
  await worker.assertReady();
  const sent = [];
  const roomMessages = [];
  const entries = new Map();
  let reopenTo;
  t.mock.method(telegram, 'sendMessage', async (chat, message) => sent.push({ chat, message }));
  t.mock.method(rc, 'getOrCreateVisitor', async (id) => id);
  t.mock.method(rc, 'getOrCreateRoom', async (id) => entries.get(id).roomId || 'closed-room');
  t.mock.method(rc, 'uploadLivechatFile', async (id) => {
    entries.get(id).roomId = 'upload-room';
    return { roomId: 'upload-room' };
  });
  t.mock.method(rc, 'sendMessageToRocketChat', async (id, roomId, message) => {
    if (reopenTo) {
      roomId = reopenTo;
      Object.assign(entries.get(id), { roomId, agentActiveAt: 0 });
      reopenTo = null;
    }
    roomMessages.push({ roomId, message });
    return { roomId };
  });
  t.mock.method(mapping, 'findByPlatformUser', (_platform, id) => entries.get(id));
  t.mock.method(mapping, 'getOrCreate', (_platform, id) => {
    if (!entries.has(id)) entries.set(id, {});
    return entries.get(id);
  });
  t.mock.method(mapping, 'update', Object.assign);

  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const event = (chatId, fields, secret = 'fake-webhook-secret') => fetch(`${base}/webhook/telegram`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify({ message: { chat: { id: chatId, type: 'private' }, ...fields } }),
  });
  const question = 'Thời hạn sửa chữa là bao lâu?';
  const owner = store.telegramOwner(101);
  const second = store.telegramOwner(102);
  assert.equal((await event(101, { text: question }, 'forged')).status, 401);
  assert.equal((await event(101, { document: { file_id: 'pdf-demo', file_name: 'Bảo hành.pdf' } })).status, 200);
  assert.match(sent.at(-1).message, /đang xử lý/u);
  const [privateDoc] = await store.list(owner);
  assert.equal(privateDoc.status, 'queued');
  assert.deepEqual(await store.retrieve(owner, question), []);
  const followUp = 'Trang 2 nói gì?';
  assert.equal((await event(101, { text: followUp })).status, 200);
  assert.match(sent.at(-1).message, /đang xử lý/u);
  await assert.rejects(db.query(`
    INSERT INTO rag.document_focus (namespace, owner_key, room_id, document_id) VALUES ($1, $2, $3, $4)
  `, [randomUUID(), owner, 'upload-room', privateDoc.id]), { code: '23503' });

  assert.equal(await worker.processNext(), true);
  assert.equal((await store.list(owner))[0].status, 'ready');
  assert.equal((await store.retrieve(owner, question))[0].page, 2);
  const selected = await store.currentDocument(owner, 'Tóm tắt Bảo hành.pdf');
  assert.equal(selected.id, privateDoc.id);
  assert.deepEqual((await store.retrieve(owner, 'trang 2 nói gì?', selected)).map(({ page }) => page), [2]);
  assert.deepEqual(await store.retrieve(second, question), []);
  assert.deepEqual(await store.retrieve('telegram:456:101', question), []);
  assert.equal(await store.currentDocument(second, 'Tóm tắt Bảo hành.pdf'), null);
  assert.equal((await event(101, { text: followUp })).status, 200);
  assert.match(sent.at(-1).message, /18 tháng.*Bảo hành\.pdf, p\. 2/su);
  assert.ok(roomMessages.some(({ roomId, message }) => roomId === 'upload-room' && message.includes('Bảo hành.pdf, p. 2')));
  assert.equal(await store.currentDocument(second, followUp, { roomId: 'upload-room' }), null);

  entries.get(101).agentActiveAt = Date.now();
  reopenTo = 'next-room';
  const callsBeforeReopen = observed.length;
  assert.equal((await event(101, { text: followUp })).status, 200);
  assert.equal(observed.length, callsBeforeReopen);
  assert.match(sent.at(-1).message, /cho mình tên file/u);
  assert.equal(roomMessages.at(-1).roomId, 'next-room');
  assert.equal((await event(101, { text: 'Tóm tắt Bảo hành.pdf' })).status, 200);
  assert.match(sent.at(-1).message, /Bảo hành\.pdf/u);
  assert.equal((await store.currentDocument(owner, followUp, { roomId: 'next-room' })).id, privateDoc.id);
  assert.equal((await event(102, { text: question })).status, 200);
  assert.deepEqual(observed.at(-1).excerpts, []);
  invalidCitation = true;
  assert.equal((await event(101, { text: question })).status, 200);
  assert.doesNotMatch(sent.at(-1).message, /Bảo hành\.pdf/u);

  const admin = { Authorization: 'Bearer fake-admin-key' };
  const upload = (name, content, replaces) => fetch(
    `${base}/documents/upload/file?scope=shared&filename=${name}${replaces ? `&replaces=${replaces}` : ''}`, {
      method: 'POST',
      headers: { ...admin, 'Content-Type': 'application/octet-stream' },
      body: content,
    }
  );
  assert.equal((await fetch(`${base}/documents?scope=shared`)).status, 401);
  const old = await upload('contact.txt', 'Hotline 0123.');
  assert.equal(old.status, 202);
  const oldId = (await old.json()).document.id;
  await worker.processNext();
  const newer = await upload('new-contact.txt', 'Hotline 9876.', oldId);
  assert.equal(newer.status, 202);
  const newId = (await newer.json()).document.id;
  assert.match((await store.retrieve(second, 'hotline'))[0].text, /0123/);
  assert.match((await store.retrieve(null, 'hotline'))[0].text, /0123/);
  await worker.processNext();
  failEmbedding = true;
  const search = await store.retrieve(second, 'hotline');
  assert.deepEqual(search.map(({ text }) => text), ['Hotline 9876.']);
  await store.currentDocument(second, 'Tóm tắt new-contact.txt', { roomId: 'room-102' });
  await worker.processNext();
  assert.equal(files.has(oldId), false);
  assert.equal((await fetch(`${base}/documents/${newId}`, { method: 'DELETE', headers: admin })).status, 202);
  assert.deepEqual(await store.retrieve(second, 'hotline'), []);
  await worker.processNext();
  assert.equal(files.has(newId), false);
  assert.equal((await db.query('SELECT 1 FROM rag.document_focus WHERE document_id = $1', [newId])).rowCount, 0);
});
