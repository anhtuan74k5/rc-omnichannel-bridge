const { createHash } = require('node:crypto');

const baseUrl = process.env.RAG_EMBEDDING_BASE_URL?.trim().replace(/\/+$/, '');
const model = process.env.RAG_EMBEDDING_MODEL?.trim();
const apiKey = process.env.RAG_EMBEDDING_API_KEY;
const allowHttp = process.env.RAG_EMBEDDING_ALLOW_HTTP === 'true';
const profile = createHash('sha256').update(JSON.stringify([baseUrl, model])).digest('hex');

function parsePositiveInt(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}

const batchSize = parsePositiveInt(process.env.RAG_EMBEDDING_BATCH_SIZE, 16, 1, 64);
const requestTimeoutMs = parsePositiveInt(process.env.RAG_EMBEDDING_TIMEOUT_MS, 60000, 1000, 300000);
const queryTimeoutMs = parsePositiveInt(process.env.RAG_EMBEDDING_QUERY_TIMEOUT_MS, 15000, 1000, 60000);
const totalDeadlineMs = Math.max(120000, requestTimeoutMs * 4);

const INTERNAL_HTTP_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '[::1]',
  'host.docker.internal',
  'ollama',
]);

function isAllowedUrl(value, { allowInsecureHttp = allowHttp } = {}) {
  const url = new URL(value);
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  return allowInsecureHttp || INTERNAL_HTTP_HOSTS.has(url.hostname.toLowerCase());
}

function validate(config = { baseUrl, model, allowInsecureHttp: allowHttp }) {
  if (!config.baseUrl || !config.model) throw new Error('Set RAG_EMBEDDING_BASE_URL and RAG_EMBEDDING_MODEL.');
  if (!isAllowedUrl(config.baseUrl, { allowInsecureHttp: config.allowInsecureHttp })) {
    throw new Error('Use HTTPS for remote embedding services (or set RAG_EMBEDDING_ALLOW_HTTP=true for a private internal host).');
  }
}

async function embed(inputs, { timeoutMs = requestTimeoutMs, deadlineMs = totalDeadlineMs } = {}) {
  const vectors = [];
  const deadline = AbortSignal.timeout(Math.max(timeoutMs, deadlineMs));
  for (let start = 0; start < inputs.length; start += batchSize) {
    const input = inputs.slice(start, start + batchSize);
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const response = await fetch(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, input }),
      redirect: 'error',
      signal: AbortSignal.any([deadline, AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok) throw new Error('Embedding request failed.');
    const { data } = await response.json();
    if (!Array.isArray(data) || data.length !== input.length) throw new Error('Invalid embedding count.');
    const ordered = [...data].sort((a, b) => a.index - b.index);
    for (const [index, item] of ordered.entries()) {
      const { embedding } = item;
      if (item.index !== index || !Array.isArray(embedding) || embedding.length < 1
        || embedding.length > 16000 || (vectors.length && embedding.length !== vectors[0].length)
        || !embedding.every((value) => Number.isFinite(value) && Number.isFinite(Math.fround(value)))
        || !embedding.some((value) => Math.fround(value) !== 0)) {
        throw new Error('Invalid embedding vector.');
      }
      vectors.push(embedding);
    }
  }
  return vectors.map((vector) => JSON.stringify(vector));
}

module.exports = { embed, isAllowedUrl, profile, queryTimeoutMs, validate };
