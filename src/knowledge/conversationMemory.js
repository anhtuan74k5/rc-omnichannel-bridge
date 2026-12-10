/**
 * conversationMemory.js
 * ---------------------
 * Bounded in-memory short-term conversation history per customer so the AI
 * understands follow-up questions ("còn loại khác không?", "giá bao nhiêu?").
 *
 * Cleared automatically on TTL expiry, `/bot` reset, AI handoff, or when a
 * human agent joins the conversation. Never persisted to disk and never logged
 * with message contents.
 */

const { ENV } = require('../constants/config');

const MAX_USERS = 2000;
const MAX_CHARS_PER_MESSAGE = 800;

/** @type {Map<string, Array<{ role: 'user' | 'assistant', content: string, at: number }>>} */
const sessions = new Map();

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
  const raw = sessions.get(key);
  if (!raw || !raw.length) return [];

  const fresh = pruneExpired(raw, now, ENV.aiHistoryTtlMs);
  if (!fresh.length) {
    sessions.delete(key);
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

  const existing = pruneExpired(sessions.get(key) || [], now, ENV.aiHistoryTtlMs);
  const updated = [
    ...existing,
    { role: 'user', content: userContent, at: now },
    { role: 'assistant', content: assistantContent, at: now },
  ].slice(-maxTurns);

  sessions.delete(key);
  sessions.set(key, updated);

  while (sessions.size > MAX_USERS) {
    const oldestKey = sessions.keys().next().value;
    sessions.delete(oldestKey);
  }
}

function clear(platform, platformUserId) {
  const key = makeKey(platform, platformUserId);
  if (key) sessions.delete(key);
}

function clearAll() {
  sessions.clear();
}

module.exports = {
  clear,
  clearAll,
  getHistory,
  recordTurn,
  stripSourceFooter,
};
