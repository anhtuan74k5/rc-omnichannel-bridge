// An agent's text travels as the file's caption; it must arrive when the file cannot.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mappingFile = path.join(os.tmpdir(), `agent-text-mapping-${process.pid}.json`);
fs.rmSync(mappingFile, { force: true });
Object.assign(process.env, {
  MAPPING_FILE: mappingFile,
  ROCKETCHAT_URL: 'http://rc.test',
  TELEGRAM_BOT_TOKEN: '1:test',
  FB_PAGE_ACCESS_TOKEN: 'page-token',
});

const mapping = require('../src/core/mapping');
const rocketchat = require('../src/rocketchat/rocketchat');
const facebook = require('../src/platforms/facebook');
const telegram = require('../src/platforms/telegram');
const files = require('../src/media/rocketchatFiles');
// Replaced before the delivery module copies the reference.
files.downloadRocketChatFile = async (source) => {
  if (source.includes('gone')) throw Object.assign(new Error('gone'), { code: 'ROCKETCHAT_FILE_NOT_FOUND' });
  return { buffer: Buffer.from('x') };
};
const { deliverAgentMessages } = require('../src/outbound/deliverAgentMessages');

test.after(() => fs.rmSync(mappingFile, { force: true }));

async function deliver(platform, id, names) {
  const sent = { texts: [], captions: [] };
  rocketchat.sendMessageToRocketChat = async () => {};
  telegram.sendMessage = async (chat, text) => { sent.texts.push(text); };
  telegram.sendMedia = async (chat, file, caption) => { sent.captions.push(caption); };
  facebook.sendMessage = async (psid, text) => { sent.texts.push(text); };
  facebook.sendAgentMessage = async (psid, text) => { sent.texts.push(text); };
  facebook.sendMedia = async () => {};
  const entry = mapping.getOrCreate(platform, id);
  mapping.update(entry, { visitorToken: 'token', roomId: `room-${id}` });
  const result = await deliverAgentMessages(entry, [{
    _id: `message-${id}`,
    ts: new Date().toISOString(),
    msg: 'please read this',
    attachments: names.map((name) => ({ title: name, title_link: `/file-upload/${id}/${name}` })),
  }], false, { complete: true });
  assert.equal(result.pending, false);
  return sent;
}

const count = (sent) => [...sent.texts, ...sent.captions].filter((text) => text === 'please read this').length;

for (const platform of ['telegram', 'facebook']) {
  test(`${platform}: the text of a message whose only file is given up still arrives`, async () => {
    assert.equal(count(await deliver(platform, `${platform}-one`, ['gone.pdf'])), 1);
  });

  test(`${platform}: the text arrives once when the first of two files is given up`, async () => {
    assert.equal(count(await deliver(platform, `${platform}-two`, ['gone.pdf', 'ok.pdf'])), 1);
  });
}
