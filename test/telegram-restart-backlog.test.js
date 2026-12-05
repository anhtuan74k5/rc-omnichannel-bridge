// Telegram polling: what piled up while the bridge was off arrives in one batch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mappingFile = path.join(os.tmpdir(), `restart-backlog-mapping-${process.pid}.json`);
const offsetFile = `${mappingFile}.tgoffset`;
for (const file of [mappingFile, offsetFile]) fs.rmSync(file, { force: true });
Object.assign(process.env, {
  MAPPING_FILE: mappingFile,
  ROCKETCHAT_URL: 'http://rc.test',
  TELEGRAM_BOT_TOKEN: '1:test',
  TELEGRAM_API_BASE_URL: 'http://127.0.0.1:9',
  RATE_LIMIT_PER_MINUTE: '3',
});

const rocketchat = require('../src/rocketchat/rocketchat');
const telegram = require('../src/platforms/telegram');
const { forwardToRocketChat } = require('../src/inbound/forwardToRocketChat');
const telegramFiles = require('../src/media/telegramFiles');
// Replaced before the inbound module copies the reference.
telegramFiles.downloadTelegramFile = async () => ({ buffer: Buffer.from('x') });
const { handleTelegramDocument } = require('../src/inbound/telegram');

test.after(() => {
  for (const file of [mappingFile, offsetFile]) fs.rmSync(file, { force: true });
});

/** Poll one batch and return what reached Rocket.Chat. */
async function pollBatch(t, updates) {
  const arrived = [];
  Object.assign(rocketchat, {
    getOrCreateVisitor: async (id) => `visitor_${id}`,
    getOrCreateRoom: async () => 'room-1',
    sendMessageToRocketChat: async (token, room, text) => { arrived.push(text); },
    uploadLivechatFile: async (token, room, file) => { arrived.push(file.filename); },
  });
  telegram.sendMessage = async () => {};
  const saved = global.fetch;
  t.after(() => { global.fetch = saved; });
  global.fetch = async () => new Response(JSON.stringify({ ok: true, result: updates }));
  await telegram.pollUpdates(
    (chatId, text, meta) => forwardToRocketChat('telegram', chatId, `TG ${chatId}`, text, meta),
    handleTelegramDocument,
  );
  return arrived;
}

const anHourAgo = Math.floor(Date.now() / 1000) - 3600;
const update = (id, chat, date, content) => ({ update_id: id, message: { chat: { id: chat }, date, ...content } });

test('messages sent slowly while the bridge was off are not dropped by the rate limit', async (t) => {
  // One every 30 s: never more than 3 in a minute.
  const updates = [1, 2, 3, 4, 5, 6].map((id) => update(id, 7, anHourAgo + id * 30, id === 6
    ? { document: { file_id: 'f', file_name: 'late.pdf' } }
    : { text: `m${id}` }));

  assert.deepEqual(await pollBatch(t, updates), ['m1', 'm2', 'm3', 'm4', 'm5', 'late.pdf']);
});

test('a flood sent while the bridge was off is still limited', async (t) => {
  const updates = [11, 12, 13, 14, 15].map((id) => update(id, 8, anHourAgo, { text: `m${id}` }));

  assert.deepEqual(await pollBatch(t, updates), ['m11', 'm12', 'm13']);
});
