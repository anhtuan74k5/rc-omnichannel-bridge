const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const db = require('./db');
const storage = require('./storage');
const embeddings = require('./embeddings');
const store = require('./store');
const { tokenize } = require('../documents');

class PermanentFailure extends Error {}

async function assertReady() {
  embeddings.validate();
  await db.query(`
    SELECT d.status, c.embedding, f.room_id FROM rag.documents d
    JOIN rag.chunks c ON d.id = c.document_id
    LEFT JOIN rag.document_focus f ON (d.namespace, d.id) = (f.namespace, f.document_id) LIMIT 0
  `);
  await storage.check();
}

function extract(filename, buffer) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn(value);
    };
    const worker = new Worker(path.join(__dirname, 'extract.js'), {
      workerData: { filename, buffer },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const deadline = setTimeout(() => {
      void worker.terminate();
      finish(reject, new PermanentFailure('extraction_timeout'));
    }, 45000);
    worker.once('message', (chunks) => finish(resolve, chunks));
    worker.once('error', (err) => finish(reject, err));
    worker.once('exit', (code) => {
      if (code !== 0) finish(reject, new PermanentFailure('extraction_failed'));
    });
  });
}

async function claim() {
  const { rows: [job] } = await db.query(`
    WITH candidate AS (
      SELECT id, status FROM rag.documents
      WHERE namespace = $1 AND status IN ('uploading','queued','indexing','deleting') AND available_at <= now()
      ORDER BY available_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE rag.documents d SET
      status = CASE WHEN candidate.status IN ('uploading','deleting') THEN 'deleting' ELSE 'indexing' END,
      lease_token = $2, available_at = now() + interval '5 minutes',
      updated_at = now(), attempts = attempts + 1
    FROM candidate WHERE d.id = candidate.id RETURNING d.*
  `, [db.namespace, randomUUID()]);
  return job;
}

async function publish(job, chunks, vectors) {
  return db.transaction(async (client) => {
    const { rowCount } = await client.query(`
      SELECT id FROM rag.documents WHERE id = $1 AND status = 'indexing' AND lease_token = $2
      FOR UPDATE
    `, [job.id, job.lease_token]);
    if (!rowCount) return false;

    if (job.replaces_id) {
      const { rowCount: replaced } = await client.query(`
        UPDATE rag.documents SET status = 'deleting', lease_token = NULL, attempts = 0,
          available_at = now(), updated_at = now()
        WHERE id = $1 AND namespace = $2 AND owner_key = $3 AND status = 'ready'
      `, [job.replaces_id, job.namespace, job.owner_key]);
      if (!replaced) throw new PermanentFailure('replacement_unavailable');
      await client.query('DELETE FROM rag.chunks WHERE document_id = $1', [job.replaces_id]);
    }

    await client.query('DELETE FROM rag.chunks WHERE document_id = $1', [job.id]);
    for (let offset = 0; offset < chunks.length; offset += 32) {
      const batch = chunks.slice(offset, offset + 32).map((chunk, i) => ({
        ...chunk,
        position: offset + i,
        keywords: tokenize(`${job.filename} ${chunk.content}`).join(' '),
        embedding: vectors[offset + i],
      }));
      await client.query(`
        INSERT INTO rag.chunks (document_id, position, page, content, keywords, embedding, embedding_profile)
        SELECT $1, position, page, content, to_tsvector('simple', keywords), embedding::vector, $3
        FROM jsonb_to_recordset($2::jsonb) AS chunk(
          position integer, page integer, content text, keywords text, embedding text
        )
      `, [job.id, JSON.stringify(batch), embeddings.profile]);
    }
    await client.query(`
      UPDATE rag.documents SET status = 'ready', lease_token = NULL, replaces_id = NULL,
        failure_code = NULL, updated_at = now()
      WHERE id = $1
    `, [job.id]);
    return true;
  });
}

async function fail(job, error) {
  const deleting = job.status === 'deleting';
  const failed = !deleting && (error instanceof PermanentFailure || job.attempts >= 3);
  const code = error instanceof PermanentFailure ? error.message : deleting ? 'cleanup_retry' : 'indexing_retry';
  const delay = Math.min(900, 5 * 2 ** Math.min(job.attempts, 8));
  const { rowCount } = await db.query(`
    UPDATE rag.documents SET status = $3, failure_code = $4, lease_token = NULL,
      available_at = now() + make_interval(secs => $5), updated_at = now()
    WHERE id = $1 AND lease_token = $2
  `, [job.id, job.lease_token, failed ? 'failed' : deleting ? 'deleting' : 'queued', code, delay]);
  console.warn('[rag] Document job did not complete:', code);
  return failed && Boolean(rowCount);
}

async function processNext(notify = async () => {}) {
  const job = await claim();
  if (!job) return false;
  let notice;
  try {
    if (job.status === 'deleting') {
      await storage.remove(job.id);
      await db.query('DELETE FROM rag.documents WHERE id = $1 AND lease_token = $2', [job.id, job.lease_token]);
    } else {
      if (job.attempts > 3) throw new PermanentFailure('retry_limit');
      const buffer = await storage.download(job.id);
      if (buffer.length !== job.bytes || createHash('sha256').update(buffer).digest('hex') !== job.sha256) {
        throw new PermanentFailure('invalid_file');
      }
      const chunks = await extract(job.filename, buffer);
      if (!chunks?.length) throw new PermanentFailure('unreadable_file');
      const vectors = await embeddings.embed(chunks.map(({ content }) => content));
      if (await publish(job, chunks, vectors)) notice = 'ready';
    }
  } catch (error) {
    if (await fail(job, error)) notice = 'failed';
  }
  const chat = job.notify_chat && store.notificationChat(job.owner_key);
  if (notice && chat) {
    try {
      await notify(chat, notice, job.filename);
    } catch {
      console.warn('[rag] Could not notify Telegram about document status.');
    }
  }
  return true;
}

function start(notify) {
  let current = null;
  let stopped = false;
  const poll = () => {
    if (stopped || current) return;
    current = processNext(notify)
      .catch((error) => console.error('[rag] Worker could not access its queue:', error?.code || error?.message || 'unknown'))
      .finally(() => { current = null; });
  };
  const timer = setInterval(poll, 2000);
  timer.unref();
  poll();
  return async (timeoutMs = 10000) => {
    stopped = true;
    clearInterval(timer);
    if (!current) return true;
    let timerId;
    const finished = await Promise.race([
      current.then(() => true, () => true),
      new Promise((resolve) => { timerId = setTimeout(() => resolve(false), timeoutMs); timerId.unref(); }),
    ]);
    clearTimeout(timerId);
    return finished;
  };
}

module.exports = { assertReady, processNext, start };
