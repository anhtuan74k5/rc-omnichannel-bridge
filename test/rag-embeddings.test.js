const test = require('node:test');
const assert = require('node:assert/strict');

function loadEmbeddings(env = {}) {
  const keys = [
    'RAG_EMBEDDING_BASE_URL',
    'RAG_EMBEDDING_MODEL',
    'RAG_EMBEDDING_API_KEY',
    'RAG_EMBEDDING_ALLOW_HTTP',
    'RAG_EMBEDDING_BATCH_SIZE',
    'RAG_EMBEDDING_TIMEOUT_MS',
    'RAG_EMBEDDING_QUERY_TIMEOUT_MS',
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) {
    if (key in env) process.env[key] = env[key];
    else delete process.env[key];
  }
  const modulePath = require.resolve('../src/knowledge/rag/embeddings');
  delete require.cache[modulePath];
  const loaded = require(modulePath);
  for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  return loaded;
}

test('validate allows HTTPS and local/internal Docker HTTP hosts for Ollama', () => {
  const embeddings = loadEmbeddings();
  for (const baseUrl of [
    'https://api.example.com/v1',
    'http://127.0.0.1:11434/v1',
    'http://localhost:11434/v1',
    'http://[::1]:11434/v1',
    'http://ollama:11434/v1',
    'http://host.docker.internal:11434/v1',
  ]) {
    assert.doesNotThrow(() => embeddings.validate({ baseUrl, model: 'bge-m3' }), baseUrl);
  }
});

test('validate rejects remote plain HTTP unless RAG_EMBEDDING_ALLOW_HTTP=true, and rejects non-HTTP schemes', () => {
  const embeddings = loadEmbeddings();
  assert.throws(() => embeddings.validate({ baseUrl: 'http://embeddings.example.com/v1', model: 'bge-m3' }), /HTTPS/);
  assert.throws(() => embeddings.validate({ baseUrl: 'http://custom-embed:11434/v1', model: 'bge-m3' }), /HTTPS/);
  assert.doesNotThrow(() => embeddings.validate({
    baseUrl: 'http://custom-embed:11434/v1',
    model: 'bge-m3',
    allowInsecureHttp: true,
  }));
  assert.throws(() => embeddings.validate({
    baseUrl: 'file:///tmp/embeddings',
    model: 'bge-m3',
    allowInsecureHttp: true,
  }), /HTTPS/);
  assert.throws(() => embeddings.validate({ baseUrl: '', model: 'bge-m3' }), /RAG_EMBEDDING_BASE_URL/);
  assert.throws(() => embeddings.validate({ baseUrl: 'http://ollama:11434/v1', model: '' }), /RAG_EMBEDDING_MODEL/);
});

test('embed sends OpenAI-compatible batches to Ollama without Authorization when key is empty', async (t) => {
  const embeddings = loadEmbeddings({
    RAG_EMBEDDING_BASE_URL: 'http://ollama:11434/v1/',
    RAG_EMBEDDING_MODEL: 'bge-m3',
    RAG_EMBEDDING_BATCH_SIZE: '2',
  });
  embeddings.validate();

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'bge-m3');
    // Return reversed indices to verify reordering.
    const data = body.input.map((text, index) => ({
      index,
      embedding: [index + 1, text.length],
    })).reverse();
    return Response.json({ data });
  });

  const vectors = await embeddings.embed(['alpha', 'beta', 'gamma']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'http://ollama:11434/v1/embeddings');
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.deepEqual(vectors, ['[1,5]', '[2,4]', '[1,5]']);
});

test('embed rejects zero vectors and mismatched dimensions', async (t) => {
  const embeddings = loadEmbeddings({
    RAG_EMBEDDING_BASE_URL: 'http://127.0.0.1:11434/v1',
    RAG_EMBEDDING_MODEL: 'bge-m3',
  });

  t.mock.method(globalThis, 'fetch', async () => Response.json({
    data: [{ index: 0, embedding: [0, 0, 0] }],
  }));
  await assert.rejects(() => embeddings.embed(['hello']), /Invalid embedding vector/);
});
