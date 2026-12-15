// Telegram polling: customers of one batch in parallel, each one in order.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mappingFile = path.join(os.tmpdir(), `polling-mapping-${process.pid}.json`);
const offsetFile = `${mappingFile}.tgoffset`;
Object.assign(process.env, {
  MAPPING_FILE: mappingFile,
  TELEGRAM_BOT_TOKEN: '1:test',
  TELEGRAM_API_BASE_URL: 'http://127.0.0.1:9',
  // A waiting update is due again at the next poll.
  ROCKETCHAT_RETRY_BASE_MS: '0',
  ROCKETCHAT_RETRY_WINDOW_MS: '600000',
});

const inbound = require('../src/core/inboundRetries');

/**
 * No clocks: a handler reports that it started and then waits until the test
 * finishes it. Between those two moments nothing else can move.
 */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function controlled() {
  const calls = [];
  let wake = () => {};
  const handler = (chatId, text) => new Promise((finish) => {
    calls.push({ chatId, text, finish });
    wake();
  });
  /** Resolves once `count` handlers have started and everything runnable has run. */
  async function started(count) {
    while (calls.length < count) await new Promise((resolve) => { wake = resolve; });
    await flush();
  }
  const texts = () => calls.map((call) => call.text);
  const finish = (text) => calls.find((call) => call.text === text).finish();
  return { handler, started, texts, finish };
}

/** Fresh module state, as after a restart. */
function loadTelegram() {
  delete require.cache[require.resolve('../src/platforms/telegram')];
  return require('../src/platforms/telegram');
}

/** getUpdates that behaves like Telegram: everything from the offset on. */
function telegramServer(t, updates) {
  const saved = global.fetch;
  global.fetch = async (url) => {
    const offset = Number(new URL(String(url)).searchParams.get('offset') || 0);
    return new Response(JSON.stringify({ ok: true, result: updates.filter((u) => u.update_id >= offset) }));
  };
  t.after(() => { global.fetch = saved; });
}

const textUpdate = (id, chat) => ({ update_id: id, message: { chat: { id: chat }, text: `u${id}` } });
const savedOffset = () => fs.readFileSync(offsetFile, 'utf8').split(':').slice(1).join(':');

function concurrency(t, value) {
  process.env.TELEGRAM_POLL_CONCURRENCY = value;
  t.after(() => { delete process.env.TELEGRAM_POLL_CONCURRENCY; });
}

test.beforeEach(() => fs.rmSync(offsetFile, { force: true }));
test.after(() => fs.rmSync(offsetFile, { force: true }));

test('a slow customer does not delay another one, and the offset stays below the unfinished update', async (t) => {
  telegramServer(t, [textUpdate(10, 1), textUpdate(11, 2), textUpdate(12, 1), textUpdate(13, 2)]);
  const chats = controlled();
  const pass = loadTelegram().pollUpdates(chats.handler);

  await chats.started(2);
  assert.deepEqual(chats.texts(), ['u10', 'u11']);
  chats.finish('u11');
  await chats.started(3);
  chats.finish('u13');
  await flush();
  assert.deepEqual(chats.texts(), ['u10', 'u11', 'u13'], 'customer 2 is done while u10 still runs');
  assert.equal(savedOffset(), '0:11,13', 'nothing passes update 10');

  chats.finish('u10');
  await chats.started(4);
  assert.equal(savedOffset(), '11:13', 'update 12 is still running');
  chats.finish('u12');
  await pass;
  assert.equal(savedOffset(), '13');
});

test('one customer is handled strictly one update at a time, in order', async (t) => {
  telegramServer(t, [textUpdate(20, 3), textUpdate(21, 4), textUpdate(22, 3), textUpdate(23, 4), textUpdate(24, 3)]);
  const chats = controlled();
  const pass = loadTelegram().pollUpdates(chats.handler);

  await chats.started(2);
  assert.deepEqual(chats.texts(), ['u20', 'u21'], 'one update per customer');
  chats.finish('u21');
  await chats.started(3);
  chats.finish('u23');
  await flush();
  assert.deepEqual(chats.texts(), ['u20', 'u21', 'u23'], 'u22 waits for u20');
  chats.finish('u20');
  await chats.started(4);
  assert.deepEqual(chats.texts(), ['u20', 'u21', 'u23', 'u22'], 'u24 waits for u22');
  chats.finish('u22');
  await chats.started(5);
  chats.finish('u24');
  await pass;
  assert.equal(savedOffset(), '24');
});

test('a restart while one customer is still busy repeats only the unhandled updates', async (t) => {
  telegramServer(t, [textUpdate(30, 5), textUpdate(31, 6), textUpdate(32, 7), textUpdate(33, 5)]);
  const chats = controlled();
  const pass = loadTelegram().pollUpdates(chats.handler);
  await chats.started(3);
  chats.finish('u31');
  chats.finish('u32');
  await flush();
  const atCrash = fs.readFileSync(offsetFile, 'utf8');
  // Let the old process end, then put back what it had saved before "crashing".
  chats.finish('u30');
  await chats.started(4);
  chats.finish('u33');
  await pass;
  fs.writeFileSync(offsetFile, atCrash);

  const after = [];
  await loadTelegram().pollUpdates(async (chatId, text) => { after.push(text); });
  assert.deepEqual(after, ['u30', 'u33']);
  assert.equal(savedOffset(), '33');
});

test('an update waiting for Rocket.Chat blocks only its own customer', async (t) => {
  telegramServer(t, [textUpdate(40, 8), textUpdate(41, 9), textUpdate(42, 8), textUpdate(43, 9)]);
  const telegram = loadTelegram();
  let down = true;
  const handled = [];
  const handler = async (chatId, text) => {
    if (down && chatId === 8) {
      await inbound.keepForRetry(Object.assign(new Error('down'), { status: 503 }), async () => {});
    }
    handled.push(text);
  };

  // More passes than TELEGRAM_MAX_UPDATE_RETRIES (3).
  for (let i = 0; i < 5; i += 1) await telegram.pollUpdates(handler);
  assert.deepEqual(handled, ['u41', 'u43'], 'handled once, despite being delivered again');
  assert.equal(savedOffset(), '0:41,43');

  down = false;
  await telegram.pollUpdates(handler);
  assert.deepEqual(handled, ['u41', 'u43', 'u40', 'u42']);
  assert.equal(savedOffset(), '43');
});

test('a failing update stops only its customer and is skipped after the retry limit', async (t) => {
  telegramServer(t, [textUpdate(50, 10), textUpdate(51, 11), textUpdate(52, 10), textUpdate(53, 11)]);
  const telegram = loadTelegram();
  let attempts = 0;
  const handled = [];
  const handler = async (chatId, text) => {
    if (text === 'u50') {
      attempts += 1;
      throw new Error('broken');
    }
    handled.push(text);
  };

  await telegram.pollUpdates(handler);
  assert.deepEqual(handled, ['u51', 'u53']);
  assert.equal(savedOffset(), '0:51,53');

  await telegram.pollUpdates(handler);
  await telegram.pollUpdates(handler); // third attempt: skipped
  await telegram.pollUpdates(handler);
  assert.equal(attempts, 3);
  assert.deepEqual(handled, ['u51', 'u53', 'u52']);
  assert.equal(savedOffset(), '53');
});

/** Ten slow customers: how many are being handled before any of them finishes. */
async function startedTogether(t, firstId) {
  telegramServer(t, Array.from({ length: 10 }, (_, i) => textUpdate(firstId + i, firstId + i)));
  const chats = controlled();
  const pass = loadTelegram().pollUpdates(chats.handler);
  await chats.started(1);
  const together = chats.texts().length;
  // Every finished customer makes room for exactly one more.
  for (let done = 0; done < 10; done += 1) {
    await chats.started(Math.min(together + done, 10));
    assert.equal(chats.texts().length, Math.min(together + done, 10));
    chats.finish(chats.texts()[done]);
  }
  await pass;
  return together;
}

test('at most TELEGRAM_POLL_CONCURRENCY customers are handled at once', async (t) => {
  concurrency(t, '2');
  assert.equal(await startedTogether(t, 60), 2);
});

test('the concurrency defaults to 4, also for an unreadable value, and is at least 1', async (t) => {
  assert.equal(await startedTogether(t, 100), 4);
  fs.rmSync(offsetFile, { force: true });
  concurrency(t, 'many');
  assert.equal(await startedTogether(t, 200), 4);
  fs.rmSync(offsetFile, { force: true });
  process.env.TELEGRAM_POLL_CONCURRENCY = '0';
  assert.equal(await startedTogether(t, 300), 1);
});
