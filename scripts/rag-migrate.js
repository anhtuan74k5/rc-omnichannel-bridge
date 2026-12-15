require('dotenv').config();

const dns = require('node:dns');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Client } = require('pg');

dns.setDefaultResultOrder('ipv4first');

async function migrate(connectionString) {
  if (!connectionString) throw new Error('Set RAG_MIGRATION_DATABASE_URL.');
  const directory = path.join(__dirname, '../src/knowledge/rag/migrations');
  const files = (await fs.readdir(directory)).filter((file) => /^\d+_[a-z0-9_]+\.sql$/.test(file)).sort();
  const client = new Client({ connectionString, connectionTimeoutMillis: 15000, statement_timeout: 60000 });
  try {
    await client.connect();
    await client.query('SELECT pg_advisory_lock(7441, 2)');
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS rag;
      CREATE TABLE IF NOT EXISTS rag.migrations (
        name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    for (const file of files) {
      const sql = await fs.readFile(path.join(directory, file), 'utf8');
      const checksum = createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
      const { rows: [previous] } = await client.query('SELECT checksum FROM rag.migrations WHERE name = $1', [file]);
      if (previous) {
        if (previous.checksum !== checksum) throw new Error(`Applied migration changed: ${file}`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO rag.migrations (name, checksum) VALUES ($1, $2)', [file, checksum]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  migrate(process.env.RAG_MIGRATION_DATABASE_URL)
    .then(() => console.log('RAG migrations applied.'))
    .catch((error) => {
      console.error('RAG migration failed:', error.code || error.message);
      process.exitCode = 1;
    });
}

module.exports = { migrate };
