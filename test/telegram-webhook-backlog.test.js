// Telegram webhook mode: what was sent during a long outage and delivered at once.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mappingFile = path.join(os.tmpdir(), `webhook-backlog-mapping-${process.pid}.json`);
fs.rmSync(mappingFile, { force: true });
Object.assign(process.env, {
  MAPPING_FILE: mappingFile,
  ROCKETCHAT_URL: 'http://rc.test',
  TELEGRAM_BOT_TOKEN: '1:test',
  TELEGRAM_API_BASE_URL: 'http://127.0.0.1:9',
  RATE_LIMIT_PER_MINUTE: '3',
  ROCKETCHAT_RETRY_BASE_MS: '0',
  ROCKETCHAT_RETRY_WINDOW_MS: '600000',
});

// Set before the rate limiter copies the reference.
const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;

const rocketchat = require('../src/rocketchat/rocketchat');
const telegram = require('../src/platforms/telegram');
const { forwardToRocketChat } = require('../src/inbound/forwardToRocketChat');

test.after(() => {
  Date.now = realNow;
  fs.rmSync(mappingFile, { force: true });
});

test('messages sent slowly during an outage are not dropped by the rate limit on redelivery', async () => {
  let down = true;
  const posted = [];
  const notices = [];
  Object.assign(rocketchat, {
    getOrCreateVisitor: async (id) => `visitor_${id}`,
    getOrCreateRoom: async () => 'room-1',
    sendMessageToRocketChat: async (token, room, text) => {
      if (down) throw Object.assign(new Error('Bad gateway'), { status: 502 });
      posted.push(text);
    },
  });
  telegram.sendMessage = async (id, text) => { notices.push(text); };
  const deliver = (id) => telegram.handleWebhookUpdate(
    { update_id: id, message: { chat: { id: 7 }, text: `m${id}` } },
    (chatId, text, meta) => forwardToRocketChat('telegram', chatId, `TG ${chatId}`, text, meta),
  ).then(() => 200, () => 500);

  // One message every 30 s: never more than 3 in a minute.
  const ids = [1, 2, 3, 4, 5, 6];
  for (const id of ids) {
    assert.equal(await deliver(id), 500);
    clock += 30000;
  }

  down = false;
  for (const id of ids) assert.equal(await deliver(id), 200);

  assert.deepEqual(posted, ids.map((id) => `m${id}`));
});
