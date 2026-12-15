// How the model's answer is requested and read, with a stubbed fetch.
const test = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  AI_ENABLED: 'true',
  RAG_ENABLED: 'false',
  AI_API_KEY: 'test-key',
  AI_BASE_URL: 'http://ai.test/v1',
  AI_JSON_MODE: '',
  AI_MAX_TOKENS: '',
});

const ai = require('../src/knowledge/ai');
const { MESSAGES } = require('../src/constants/messages');

const answer = { handled: true, reply: 'Xin chào {bạn}, ví dụ: ```npm test```' };

const completion = (content, finishReason = 'stop') => ({
  body: { choices: [{ message: { content }, finish_reason: finishReason }] },
});

// Serves the given responses in order; records request bodies and log output.
function world(t, ...responses) {
  const state = { requests: [], logs: [] };
  const savedFetch = global.fetch;
  global.fetch = async (url, options) => {
    state.requests.push(JSON.parse(options.body));
    const { body, status = 200 } = responses[Math.min(state.requests.length, responses.length) - 1];
    return new Response(JSON.stringify(body), { status });
  };
  t.after(() => { global.fetch = savedFetch; });
  for (const method of ['log', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => state.logs.push(args.map((a) => JSON.stringify(a)).join(' ')));
  }
  return state;
}

function setEnv(t, name, value) {
  process.env[name] = value;
  t.after(() => { process.env[name] = ''; });
}

const ask = () => ai.askAI('cau hoi cua khach');

test('a plain JSON answer is returned as it is, asked for in JSON mode', async (t) => {
  const state = world(t, completion(JSON.stringify(answer)));
  assert.deepEqual(await ask(), answer);
  assert.equal(state.requests.length, 1);
  assert.deepEqual(state.requests[0].response_format, { type: 'json_object' });
  assert.equal(state.requests[0].max_tokens, 4096);
  assert.deepEqual(await ask(), answer);
});

test('both prompts mention JSON and limit the reply length', () => {
  for (const prompt of [MESSAGES.ai.systemPrompt, MESSAGES.ai.documentSystemPrompt]) {
    assert.match(prompt, /JSON/);
    assert.match(prompt, /under about 1500 characters/);
  }
});

test('JSON mode and the token limit can be turned off', async (t) => {
  setEnv(t, 'AI_JSON_MODE', 'false');
  setEnv(t, 'AI_MAX_TOKENS', '0');
  const state = world(t, completion(JSON.stringify(answer)));
  assert.deepEqual(await ask(), answer);
  assert.equal('response_format' in state.requests[0], false);
  assert.equal('max_tokens' in state.requests[0], false);
});

test('a fenced JSON answer is read', async (t) => {
  for (const fence of ['```json', '```']) {
    world(t, completion(`${fence}\n${JSON.stringify(answer, null, 2)}\n\`\`\``));
    assert.deepEqual(await ask(), answer);
  }
});

test('JSON with text around it is read', async (t) => {
  world(t, completion(`Đây là câu trả lời:\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`\nHết.`));
  assert.deepEqual(await ask(), answer);
});

test('text without a decision object hands off without logging it', async (t) => {
  for (const content of ['secret-answer in plain text', 'secret-answer {"name": 1}', 'null', '']) {
    const state = world(t, completion(content));
    assert.deepEqual(await ask(), { handled: false });
    assert.match(state.logs.join('\n'), /Could not parse AI response/);
    assert.doesNotMatch(state.logs.join('\n'), /secret-answer/);
  }
});

test('a truncated answer hands off and logs lengths only', async (t) => {
  const content = '{"handled": true, "reply": "secret-answer cut';
  const state = world(t, completion(content, 'length'));
  assert.deepEqual(await ask(), { handled: false });
  const logs = state.logs.join('\n');
  assert.match(logs, /cut off by the output limit/);
  assert.ok(logs.includes(`"length":${content.length},"limit":4096`), logs);
  assert.doesNotMatch(logs, /secret-answer|cau hoi cua khach/);
});

test('a provider rejecting response_format is asked once more without it', async (t) => {
  const rejected = { status: 400, body: { error: { message: 'response_format is not supported' } } };
  const state = world(t, rejected, completion(JSON.stringify(answer)));
  assert.deepEqual(await ask(), answer);
  assert.equal(state.requests.length, 2);
  assert.equal('response_format' in state.requests[1], false);
  assert.deepEqual(state.requests[1].messages, state.requests[0].messages);
});

test('the retry happens only once, and not for other errors', async (t) => {
  const rejected = { status: 400, body: { error: { message: 'response_format is not supported' } } };
  const twice = world(t, rejected);
  await assert.rejects(ask(), /AI API error 400/);
  assert.equal(twice.requests.length, 2);
  const other = world(t, { status: 400, body: { error: { message: 'unknown model' } } });
  await assert.rejects(ask(), /AI API error 400/);
  assert.equal(other.requests.length, 1);
});

test('transient network error and HTTP 503 retry once; HTTP 500 and AbortError do not retry', async (t) => {
  const savedFetch = global.fetch;
  t.after(() => { global.fetch = savedFetch; });

  // 1. Transient TypeError (dropped socket / fetch failed) retries once and succeeds.
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    if (calls === 1) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(completion(JSON.stringify(answer)).body), { status: 200 });
  };
  assert.deepEqual(await ask(), answer);
  assert.equal(calls, 2);

  // 2. Transient HTTP 503 retries once and succeeds.
  const state503 = world(t, { status: 503, body: { error: 'bad gateway' } }, completion(JSON.stringify(answer)));
  assert.deepEqual(await ask(), answer);
  assert.equal(state503.requests.length, 2);

  // 3. HTTP 500 does NOT retry (preserves fast fallback behavior).
  const state500 = world(t, { status: 500, body: { error: 'boom' } });
  await assert.rejects(ask(), /AI API error 500/);
  assert.equal(state500.requests.length, 1);

  // 4. AbortError timeout does NOT retry.
  let abortCalls = 0;
  global.fetch = async () => {
    abortCalls += 1;
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  };
  await assert.rejects(ask(), /aborted/);
  assert.equal(abortCalls, 1);
});
