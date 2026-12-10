const dns = require('node:dns');
const { Pool } = require('pg');

const enabled = process.env.RAG_ENABLED === 'true';
const databaseUrl = process.env.RAG_DATABASE_URL;
const namespace = process.env.RAG_NAMESPACE || 'default';
if (enabled) dns.setDefaultResultOrder('ipv4first');
const pool = enabled && databaseUrl ? new Pool({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 10000,
  statement_timeout: 10000,
  max: 5,
}) : null;

pool?.on('error', () => console.error('[rag] Idle database connection failed.'));

function query(sql, values) {
  if (!pool) throw new Error('RAG_DATABASE_URL is required.');
  return pool.query(sql, values);
}

async function transaction(run) {
  if (!pool) throw new Error('RAG_DATABASE_URL is required.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL search_path TO pg_catalog, extensions, public');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { enabled, namespace, query, transaction, close: () => pool?.end() };
