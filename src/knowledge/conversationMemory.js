/**
 * conversationMemory.js
 * ---------------------
 * Bounded short-term conversation history per customer so the AI understands
 * follow-up questions ("còn loại khác không?", "giá bao nhiêu?").
 *
 * Storage:
 *   - Default (`MAPPING_STORE=json`): in-memory Map.
 *   - SQLite (`MAPPING_STORE=sqlite` or `AI_HISTORY_DB=<path>`): write-through
 *     SQLite table alongside the mapping DB (using Node 22.13+ built-in
 *     `node:sqlite`) so recent context survives bridge restarts/redeploys.
 *     Set `AI_HISTORY_STORE=memory` to keep history purely in RAM.
 *
 * Cleared automatically on TTL expiry, `/bot` or `/clear` reset, AI handoff,
 * room close, or when a human agent joins. Message contents are never logged.
 */

const fs = require('fs');
const path = require('path');
const { ENV } = require('../constants/config');

const MAX_USERS = 2000;
const MAX_CHARS_PER_MESSAGE = 800;

/** @type {Map<string, Array<{ role: 'user' | 'assistant', content: string, at: number }>>} */
const sessions = new Map();

let db = null;
let dbPath = null;
let stmts = null;
let loaded = false;

function resolveSqlitePath() {
  const storeMode = String(process.env.AI_HISTORY_STORE || '').trim().toLowerCase();
  if (storeMode === 'memory') return null;
  const explicitDb = String(process.env.AI_HISTORY_DB || '').trim();
  if (explicitDb) return explicitDb;

  const mappingStore = String(process.env.MAPPING_STORE || 'json').trim().toLowerCase();
  if (storeMode !== 'sqlite' && mappingStore !== 'sqlite') return null;

  const mappingFile = process.env.MAPPING_FILE || path.join(__dirname, '..', '..', 'mapping.json');
  const mappingDb = process.env.MAPPING_DB || `${mappingFile.replace(/\.json$/i, '')}.db`;
  return `${mappingDb.replace(/\.db$/i, '')}-history.db`;
}

function closeDbHandle() {
  if (db) {
    try {
      db.close();
    } catch (err) {
      console.error('[conversation-memory] Failed to close SQLite database:', err.message);
    }
  }
  db = null;
  dbPath = null;
  stmts = null;
  loaded = false;
}

function ensureStore(now = Date.now()) {
  const targetPath = resolveSqlitePath();
  if (!targetPath) {
    if (db) closeDbHandle();
    return null;
  }
  if (db && dbPath === targetPath && stmts) {
    if (!loaded) hydrateFromSqlite(now);
    return stmts;
  }
  if (db && dbPath !== targetPath) {
    closeDbHandle();
    sessions.clear();
  }

  try {
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const instance = new DatabaseSync(targetPath);
    instance.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS conversation_history (
        session_key TEXT PRIMARY KEY,
        turns       TEXT NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conversation_history_updated_at
        ON conversation_history (updated_at);
    `);
    db = instance;
    dbPath = targetPath;
    stmts = {
      selectAll: instance.prepare(
        'SELECT session_key, turns, updated_at FROM conversation_history ORDER BY updated_at ASC'
      ),
      upsert: instance.prepare(`
        INSERT INTO conversation_history (session_key, turns, updated_at) VALUES (?, ?, ?)
        ON CONFLICT (session_key) DO UPDATE SET turns = excluded.turns, updated_at = excluded.updated_at
      `),
      deleteOne: instance.prepare('DELETE FROM conversation_history WHERE session_key = ?'),
      deleteAll: instance.prepare('DELETE FROM conversation_history'),
      deleteBefore: instance.prepare('DELETE FROM conversation_history WHERE updated_at < ?'),
      pruneOverflow: instance.prepare(`
        DELETE FROM conversation_history
        WHERE session_key NOT IN (
          SELECT session_key FROM conversation_history ORDER BY updated_at DESC LIMIT ?
        )
      `),
    };
    hydrateFromSqlite(now);
    return stmts;
  } catch (err) {
    console.error('[conversation-memory] SQLite unavailable, falling back to memory:', err.message);
    closeDbHandle();
    return null;
  }
}

function parseStoredTurns(rawJson) {
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item) => item
        && (item.role === 'user' || item.role === 'assistant')
        && typeof item.content === 'string'
        && item.content.length > 0
        && Number.isFinite(item.at)
    );
  } catch {
    return [];
  }
}

function hydrateFromSqlite(now = Date.now()) {
  loaded = true;
  if (!stmts) return 0;
  try {
    const ttlMs = ENV.aiHistoryTtlMs;
    const maxTurns = ENV.aiHistoryMaxTurns;
    if (ttlMs > 0) {
      stmts.deleteBefore.run(now - ttlMs);
    }
    const rows = stmts.selectAll.all();
    sessions.clear();
    for (const row of rows) {
      const turns = pruneExpired(parseStoredTurns(row.turns), now, ttlMs);
      if (!turns.length || maxTurns <= 0) {
        if (!turns.length) stmts.deleteOne.run(row.session_key);
        continue;
      }
      sessions.set(row.session_key, turns.slice(-maxTurns));
    }
    while (sessions.size > MAX_USERS) {
      const oldestKey = sessions.keys().next().value;
      sessions.delete(oldestKey);
    }
    return sessions.size;
  } catch (err) {
    console.error('[conversation-memory] Failed to load history from SQLite:', err.message);
    return 0;
  }
}

function load(now = Date.now()) {
  const store = ensureStore(now);
  if (store && dbPath) {
    console.log(`[conversation-memory] Loaded ${sessions.size} conversation(s) from ${dbPath}`);
  }
  return sessions.size;
}

function makeKey(platform, platformUserId) {
  if (!platform || platformUserId === undefined || platformUserId === null || platformUserId === '') {
    return null;
  }
  return `${String(platform).toLowerCase()}:${String(platformUserId)}`;
}

function truncateText(text, maxChars = MAX_CHARS_PER_MESSAGE) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Remove the rendered Cloud RAG citation footer (`\n\n• file.pdf, p. 2`)
 * before storing an assistant turn so the model does not copy bullet citations
 * into raw JSON replies.
 */
function stripSourceFooter(text) {
  return String(text || '').replace(/\n\n(?:• [^\n]+(?:\n|$))+$/, '').trim();
}

function pruneExpired(entries, now, ttlMs) {
  if (!entries.length) return [];
  if (ttlMs <= 0) return entries;
  const cutoff = now - ttlMs;
  return entries.filter((item) => item.at >= cutoff);
}

/**
 * Return recent `{ role, content }` turns for this customer, oldest first.
 */
function getHistory(platform, platformUserId, now = Date.now()) {
  const maxTurns = ENV.aiHistoryMaxTurns;
  if (maxTurns <= 0) return [];
  const key = makeKey(platform, platformUserId);
  if (!key) return [];
  const store = ensureStore(now);
  const raw = sessions.get(key);
  if (!raw || !raw.length) return [];

  const fresh = pruneExpired(raw, now, ENV.aiHistoryTtlMs);
  if (!fresh.length) {
    sessions.delete(key);
    if (store) {
      try { store.deleteOne.run(key); } catch (err) {
        console.error('[conversation-memory] Failed to delete expired session:', err.message);
      }
    }
    return [];
  }
  const trimmed = fresh.slice(-maxTurns);
  // Refresh LRU order on read.
  sessions.delete(key);
  sessions.set(key, trimmed);
  return trimmed.map(({ role, content }) => ({ role, content }));
}

/**
 * Record one completed customer -> AI exchange.
 */
function recordTurn(platform, platformUserId, userText, assistantReply, now = Date.now()) {
  const maxTurns = ENV.aiHistoryMaxTurns;
  if (maxTurns <= 0) return;
  const key = makeKey(platform, platformUserId);
  if (!key) return;

  const userContent = truncateText(userText);
  const assistantContent = truncateText(stripSourceFooter(assistantReply));
  if (!userContent || !assistantContent) return;

  const store = ensureStore(now);
  const existing = pruneExpired(sessions.get(key) || [], now, ENV.aiHistoryTtlMs);
  const updated = [
    ...existing,
    { role: 'user', content: userContent, at: now },
    { role: 'assistant', content: assistantContent, at: now },
  ].slice(-maxTurns);

  sessions.delete(key);
  sessions.set(key, updated);

  const evicted = [];
  while (sessions.size > MAX_USERS) {
    const oldestKey = sessions.keys().next().value;
    sessions.delete(oldestKey);
    evicted.push(oldestKey);
  }

  if (store) {
    try {
      store.upsert.run(key, JSON.stringify(updated), now);
      for (const oldKey of evicted) store.deleteOne.run(oldKey);
      if (evicted.length > 0) store.pruneOverflow.run(MAX_USERS);
    } catch (err) {
      console.error('[conversation-memory] Failed to persist conversation turn:', err.message);
    }
  }
}

function clear(platform, platformUserId) {
  const key = makeKey(platform, platformUserId);
  if (!key) return;
  const store = ensureStore();
  sessions.delete(key);
  if (store) {
    try { store.deleteOne.run(key); } catch (err) {
      console.error('[conversation-memory] Failed to clear session from SQLite:', err.message);
    }
  }
}

function clearAll() {
  const store = ensureStore();
  sessions.clear();
  if (store) {
    try { store.deleteAll.run(); } catch (err) {
      console.error('[conversation-memory] Failed to clear all sessions from SQLite:', err.message);
    }
  }
}

function close() {
  closeDbHandle();
  sessions.clear();
}

module.exports = {
  clear,
  clearAll,
  close,
  getHistory,
  load,
  recordTurn,
  resolveSqlitePath,
  stripSourceFooter,
};
