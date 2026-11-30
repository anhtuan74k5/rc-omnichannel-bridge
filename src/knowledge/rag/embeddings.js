const { createHash } = require('node:crypto');

const baseUrl = process.env.RAG_EMBEDDING_BASE_URL?.trim().replace(/\/+$/, '');
const model = process.env.RAG_EMBEDDING_MODEL?.trim();
const apiKey = process.env.RAG_EMBEDDING_API_KEY;
const profile = createHash('sha256').update(JSON.stringify([baseUrl, model])).digest('hex');
const batchSize = 32;

function validate() {
  if (!baseUrl || !model) throw new Error('Set RAG_EMBEDDING_BASE_URL and RAG_EMBEDDING_MODEL.');
  const url = new URL(baseUrl);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('Use HTTPS for remote embedding services.');
  }
}

async function embed(inputs) {
  const vectors = [];
  const deadline = AbortSignal.timeout(120000);
  for (let start = 0; start < inputs.length; start += batchSize) {
    const input = inputs.slice(start, start + batchSize);
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const response = await fetch(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, input }),
      redirect: 'error',
      signal: AbortSignal.any([deadline, AbortSignal.timeout(10000)]),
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

module.exports = { embed, profile, validate };
