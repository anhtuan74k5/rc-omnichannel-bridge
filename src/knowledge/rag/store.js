const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const db = require('./db');
const storage = require('./storage');
const metrics = require('../../core/metrics');
const { ENV } = require('../../constants/config');
const { normalizeForIntent, tokenize } = require('../documents');
const embeddings = require('./embeddings');

const defaultLimit = 12 * 1024 * 1024;
const configuredLimit = Number(process.env.RAG_MAX_FILE_BYTES || defaultLimit);
const maxFileBytes = Number.isSafeInteger(configuredLimit) && configuredLimit > 0
  ? Math.min(configuredLimit, 25 * 1024 * 1024) : defaultLimit;
const configuredQuota = Number(process.env.RAG_MAX_DOCUMENTS_PER_OWNER || 50);
const maxDocuments = Number.isSafeInteger(configuredQuota) && configuredQuota > 0 ? configuredQuota : 50;
const supported = new Set(['.pdf', '.docx', '.txt', '.md', '.csv', '.tsv', '.json']);
const botId = ENV.telegramBotToken.split(':')[0];
const fields = 'id, filename, bytes, status, owner_key, failure_code, created_at, updated_at';

class InputError extends Error {}

function telegramOwner(chatId) {
  const id = String(chatId ?? '');
  return /^[1-9]\d{0,19}$/.test(botId) && /^[1-9]\d{0,19}$/.test(id) ? `telegram:${botId}:${id}` : null;
}

function notificationChat(owner) {
  const chat = typeof owner === 'string' && owner.split(':').at(-1);
  return chat && telegramOwner(chat) === owner ? chat : null;
}

function supports(filename) {
  return supported.has(path.extname(String(filename ?? '')).toLowerCase());
}

function assertDocumentId(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
    throw new InputError('Invalid document ID.');
  }
}

async function enqueue({ owner, filename, buffer, notify = false, replaces = null }) {
  if (owner !== 'shared' && !notificationChat(owner)) throw new InputError('Invalid document owner.');
  const name = path.posix.basename(String(filename ?? '').replace(/\\/g, '/')).normalize('NFC');
  if (!supports(name) || name.length > 200 || /[\p{Cc}\p{Cf}]/u.test(name)) {
    throw new InputError('Use a PDF, DOCX, TXT, MD, CSV, TSV or JSON file with a valid name.');
  }
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > maxFileBytes) {
    throw new InputError(`File must contain between 1 and ${maxFileBytes} bytes.`);
  }
  if (replaces !== null) assertDocumentId(replaces);
  const hash = createHash('sha256').update(buffer).digest('hex');
  const id = randomUUID();
  const document = await db.transaction(async (client) => {
    if (owner !== 'shared') {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [db.namespace, owner]);
    }
    if (replaces) {
      const { rowCount } = await client.query(`
        SELECT id FROM rag.documents WHERE id = $1 AND namespace = $2 AND owner_key = $3 AND status = 'ready'
        FOR UPDATE
      `, [replaces, db.namespace, owner]);
      if (!rowCount) throw new InputError('The document to replace must be ready and in the same scope.');
    }
    const { rows: [created] } = await client.query(`
      INSERT INTO rag.documents (id, namespace, owner_key, filename, bytes, sha256, status,
        replaces_id, notify_chat, available_at)
      VALUES ($1,$2,$3,$4,$5,$6,'uploading',$7,$8,now() + interval '10 minutes')
      ON CONFLICT (namespace, owner_key, filename, sha256) WHERE status <> 'deleting' DO NOTHING
      RETURNING ${fields}
    `, [id, db.namespace, owner, name, buffer.length, hash, replaces, notify]);
    if (created) {
      if (owner !== 'shared' && !replaces) {
        const { rows: [{ count }] } = await client.query(`
          SELECT count(*)::int FROM rag.documents
          WHERE namespace = $1 AND owner_key = $2 AND status <> 'deleting' AND replaces_id IS NULL
        `, [db.namespace, owner]);
        if (count > maxDocuments) throw new InputError(`Document limit reached (${maxDocuments}).`);
      }
      return created;
    }
    const { rows: [existing] } = await client.query(`
      SELECT ${fields} FROM rag.documents
      WHERE namespace = $1 AND owner_key = $2 AND filename = $3 AND sha256 = $4 AND status <> 'deleting'
    `, [db.namespace, owner, name, hash]);
    if (!existing) throw new InputError('This file changed while uploading. Please try again.');
    if (replaces && existing.id !== replaces) throw new InputError('This replacement file is already in the document library.');
    return existing;
  }).catch((error) => {
    if (error.code === '23505') throw new InputError('A replacement is already in progress.');
    throw error;
  });
  if (document.id !== id) return document;

  try {
    await storage.upload(id, buffer);
    const { rows: [queued] } = await db.query(`
      UPDATE rag.documents SET status = 'queued', available_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'uploading' RETURNING ${fields}
    `, [id]);
    if (!queued) throw new Error('Upload reservation expired.');
    return queued;
  } catch (error) {
    await db.query(`
      UPDATE rag.documents SET status = 'deleting', available_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'uploading'
    `, [id]).catch(() => {});
    throw error;
  }
}

async function list(owner) {
  const { rows } = await db.query(`
    SELECT ${fields} FROM rag.documents
    WHERE namespace = $1 AND owner_key = $2 ORDER BY created_at DESC, id LIMIT 200
  `, [db.namespace, owner]);
  return rows;
}

async function remove(id) {
  assertDocumentId(id);
  return db.transaction(async (client) => {
    const { rowCount } = await client.query(`
      UPDATE rag.documents SET status = 'deleting', available_at = now(), updated_at = now(),
        attempts = 0, lease_token = NULL
      WHERE namespace = $1 AND id = $2 AND status NOT IN ('uploading', 'deleting')
    `, [db.namespace, id]);
    if (!rowCount) {
      const { rows: [document] } = await client.query(
        'SELECT status FROM rag.documents WHERE namespace = $1 AND id = $2', [db.namespace, id]
      );
      if (document?.status === 'uploading') throw new InputError('Wait for the upload to finish before deleting it.');
      return document?.status === 'deleting';
    }
    await client.query('DELETE FROM rag.chunks WHERE document_id = $1', [id]);
    return true;
  });
}

async function reindex(id) {
  assertDocumentId(id);
  const { rowCount } = await db.query(`
    UPDATE rag.documents SET status = 'queued', attempts = 0, failure_code = NULL,
      available_at = now(), updated_at = now()
    WHERE namespace = $1 AND id = $2 AND status IN ('ready', 'failed') AND replaces_id IS NULL
  `, [db.namespace, id]);
  return Boolean(rowCount);
}

function maxSemanticDistance() {
  const value = Number(process.env.RAG_MAX_DISTANCE);
  return Number.isFinite(value) && value > 0 && value <= 2 ? value : 0.55;
}

function extractRequestedPage(question) {
  const match = /\b(?:trang|page)\s+(\d{1,5})\b/i.exec(normalizeForIntent(question));
  return match ? Number(match[1]) : null;
}

function refersToFile(question) {
  const text = normalizeForIntent(question);
  return /\b(?:(?:file|tai lieu|pdf|docx) (?:nay|do)|(?:vua|moi) (?:gui|tai len|upload)|(?:this|that) (?:file|document|pdf)|(?:file|document) i (?:sent|uploaded))\b/.test(text)
    || /^(?:tom tat(?: cho (?:toi|minh))?|summari[sz]e)$/.test(text)
    || /\b(?:what does|what is|summari[sz]e|noi dung|tom tat).+\b(?:pdf|docx)\b/.test(text)
    || /\b(?:trang|page)\s+\d{1,5}\b/.test(text)
    || /^(?:y thu (?:\d+|hai|ba|tu)|point \d+)\b/.test(text);
}

async function rememberDocument(owner, roomId, documentId) {
  if (!owner || !roomId || !documentId) return;
  await db.query(`
    INSERT INTO rag.document_focus (namespace, owner_key, room_id, document_id)
    SELECT $1, $2, $3, id FROM rag.documents WHERE id = $4 AND namespace = $1
      AND status NOT IN ('uploading', 'deleting') AND owner_key IN ('shared', $2)
    ON CONFLICT (namespace, owner_key, room_id) DO UPDATE
      SET document_id = EXCLUDED.document_id, selected_at = now()
  `, [db.namespace, owner, roomId, documentId]);
}

async function focusedDocumentId(owner, roomId) {
  if (!owner || !roomId) return null;
  const { rows: [row] } = await db.query(`
    SELECT d.id
    FROM rag.document_focus f
    JOIN rag.documents d ON (d.namespace, d.id) = (f.namespace, f.document_id)
    WHERE f.namespace = $1 AND f.owner_key = $2 AND f.room_id = $3
      AND d.owner_key IN ('shared', $2) AND d.status NOT IN ('uploading', 'deleting')
  `, [db.namespace, owner, roomId]);
  return row ? row.id : null;
}

async function currentDocument(owner, question, { roomId, documentId } = {}) {
  const questionText = String(question).normalize('NFC').toLowerCase();
  if (documentId || /\.(?:pdf|docx|txt|md|csv|tsv|json)\b/i.test(questionText)) {
    const { rows: [document] } = await db.query(`
      SELECT id, filename, status, owner_key FROM rag.documents
      WHERE namespace = $1 AND (owner_key = 'shared' OR owner_key = $2)
        AND status NOT IN ('uploading', 'deleting')
        AND CASE WHEN $3::uuid IS NOT NULL THEN id = $3 ELSE strpos($4, lower(filename)) > 0 END
      ORDER BY length(filename) DESC, (owner_key = $2) DESC, created_at DESC, id LIMIT 1
    `, [db.namespace, owner, documentId ?? null, questionText]);
    await rememberDocument(owner, roomId, document?.id);
    return document || null;
  }
  if (!refersToFile(question)) return undefined;
  if (!owner || !roomId) return null;
  const { rows: [document] } = await db.query(`
    SELECT d.id, d.filename, d.status, d.owner_key
    FROM rag.document_focus f
    JOIN rag.documents d ON (d.namespace, d.id) = (f.namespace, f.document_id)
    WHERE f.namespace = $1 AND f.owner_key = $2 AND f.room_id = $3
      AND d.owner_key IN ('shared', $2) AND d.status NOT IN ('uploading', 'deleting')
  `, [db.namespace, owner, roomId]);
  return document || null;
}

async function retrieve(owner, question, focused) {
  const topK = Math.max(1, Math.min(10, Math.trunc(ENV.documentTopK) || 4));
  const maxDist = maxSemanticDistance();
  const query = String(question).slice(0, 4000);
  const words = [...new Set(tokenize(query))].slice(0, 32).join(' | ');
  const requestedPage = extractRequestedPage(query);
  const page = focused && requestedPage ? requestedPage : null;
  const queryVector = page ? null : await embeddings.embed([query], { timeoutMs: embeddings.queryTimeoutMs })
    .then(([vector]) => vector).catch(() => {
      metrics.inc('ragEmbedFallbacks');
      console.warn('[rag] Query embedding failed; using keywords.');
      return null;
    });
  const { rows } = await db.transaction((client) => client.query(`
    WITH eligible AS (
      SELECT id, filename, owner_key, updated_at FROM rag.documents
      WHERE namespace = $1 AND (owner_key = 'shared' OR owner_key = $2)
        AND status = 'ready' AND ($3::uuid IS NULL OR id = $3)
    ), keywords AS (
      SELECT document_id, position,
        row_number() OVER (ORDER BY ts_rank_cd(c.keywords, q.words) DESC NULLS LAST, c.document_id, c.position) AS rank
      FROM rag.chunks c JOIN eligible d ON d.id = c.document_id
      CROSS JOIN (SELECT to_tsquery('simple', NULLIF($4, '')) AS words) q
      WHERE ($8::integer IS NULL AND c.keywords @@ q.words) OR c.page = $8
      ORDER BY rank LIMIT 40
    ), distances AS (
      SELECT c.document_id, c.position,
        CASE WHEN $5::vector IS NOT NULL AND c.embedding_profile = $6
          AND vector_dims(c.embedding) = vector_dims($5::vector)
          THEN c.embedding <=> $5::vector END AS distance
      FROM rag.chunks c JOIN eligible d ON d.id = c.document_id
      WHERE $5::vector IS NOT NULL AND c.embedding_profile = $6
    ), semantic AS (
      SELECT document_id, position, distance,
        row_number() OVER (ORDER BY distance, document_id, position) AS rank
      FROM distances WHERE distance <= $9 ORDER BY rank LIMIT 40
    ), fused AS (
      SELECT document_id, position,
        COALESCE(1.0/(60 + keywords.rank), 0) + COALESCE(1.0/(60 + semantic.rank), 0) AS score,
        keywords.rank IS NOT NULL AS from_keyword,
        semantic.rank IS NOT NULL AS from_semantic,
        semantic.distance AS distance
      FROM keywords FULL JOIN semantic USING (document_id, position)
    )
    SELECT d.filename, c.page, c.content AS text, fused.from_keyword, fused.from_semantic, fused.distance
    FROM fused JOIN eligible d ON d.id = fused.document_id
    JOIN rag.chunks c USING (document_id, position)
    ORDER BY fused.score DESC, d.updated_at DESC, d.id, c.position LIMIT $7
  `, [db.namespace, owner, focused?.id ?? null, words, queryVector, embeddings.profile, topK, page, maxDist]));
  const kwHits = rows.filter((r) => r.from_keyword).length;
  const semHits = rows.filter((r) => r.from_semantic).length;
  const semDistances = rows
    .filter((r) => r.distance !== null && r.distance !== undefined)
    .map((r) => Number(r.distance))
    .filter(Number.isFinite);
  const minDist = semDistances.length ? Math.min(...semDistances) : null;
  console.log(
    `[rag] Retrieve: hits=${rows.length} kw=${kwHits} sem=${semHits} focused=${Boolean(focused)}`
    + ` page=${page ?? 'none'} maxDist=${maxDist}${minDist !== null ? ` minDist=${minDist.toFixed(3)}` : ''}`
  );
  return rows.map(({ filename, page: p, text }) => ({ filename, page: p, text }));
}

async function summarize(owner, focused) {
  const take = Math.max(1, Math.min(15, Math.trunc(ENV.documentSummaryTopK) || 8));
  const { rows } = await db.query(`
    WITH spread AS (
      SELECT d.filename, c.page, c.content AS text, c.position,
        ntile($4) OVER (ORDER BY c.position) AS part
      FROM rag.documents d JOIN rag.chunks c ON c.document_id = d.id
      WHERE d.id = $3 AND d.namespace = $1 AND d.status = 'ready'
        AND (d.owner_key = 'shared' OR d.owner_key = $2)
    )
    SELECT filename, page, text FROM (
      SELECT DISTINCT ON (part) filename, page, text, position FROM spread ORDER BY part, position
    ) chosen ORDER BY position
  `, [db.namespace, owner, focused.id, take]);
  return rows;
}

module.exports = {
  InputError, maxFileBytes, maxSemanticDistance, supports, telegramOwner, notificationChat,
  extractRequestedPage, enqueue, list, remove, reindex, refersToFile, rememberDocument, focusedDocumentId, currentDocument, retrieve, summarize,
};
