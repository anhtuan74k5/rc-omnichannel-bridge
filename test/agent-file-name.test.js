// A file an agent sends keeps its real name, even when the download URL is percent-encoded.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mappingFile = path.join(os.tmpdir(), `agent-file-name-mapping-${process.pid}.json`);
fs.rmSync(mappingFile, { force: true });
Object.assign(process.env, {
  MAPPING_FILE: mappingFile,
  ROCKETCHAT_URL: 'http://rc.test',
  ROCKETCHAT_AUTH_TOKEN: 'agent-token',
  ROCKETCHAT_USER_ID: 'agent-id',
  TELEGRAM_BOT_TOKEN: '1:test',
  AI_ENABLED: 'false',
});

const mapping = require('../src/core/mapping');
const telegram = require('../src/platforms/telegram');
const { downloadRocketChatFile } = require('../src/media/rocketchatFiles');
const { deliverAgentMessages } = require('../src/outbound/deliverAgentMessages');

test.before(() => mapping.load());
test.after(() => fs.rmSync(mappingFile, { force: true }));

function serveFile(t) {
  const saved = global.fetch;
  t.after(() => { global.fetch = saved; });
  global.fetch = async () => new Response(Buffer.from('%PDF-1.4'), {
    status: 200,
    headers: { 'content-type': 'application/pdf' },
  });
}

test('an agent file with a Vietnamese name reaches the customer under that name', async (t) => {
  serveFile(t);
  const sent = [];
  const saved = telegram.sendMedia;
  t.after(() => { telegram.sendMedia = saved; });
  telegram.sendMedia = async (id, descriptor) => { sent.push(descriptor.filename); };
  const entry = mapping.getOrCreate('telegram', 'file-name-1');
  mapping.update(entry, { visitorToken: 'visitor_file_name', roomId: 'room-file-name' });

  await deliverAgentMessages(entry, [{
    _id: 'file-name-msg',
    ts: new Date().toISOString(),
    msg: '',
    attachments: [{ title: 'Báo cáo.pdf', title_link: '/file-upload/file-id/B%C3%A1o%20c%C3%A1o.pdf' }],
  }], false, { complete: true });

  assert.deepEqual(sent, ['Báo cáo.pdf']);
});

test('the name taken from a download URL is decoded, and a broken escape does not throw', async (t) => {
  serveFile(t);
  assert.equal((await downloadRocketChatFile('/file-upload/id/B%C3%A1o%20c%C3%A1o.pdf')).filename, 'Báo cáo.pdf');
  assert.equal((await downloadRocketChatFile('/file-upload/id/report%E0%A4.pdf')).filename, 'report%E0%A4.pdf');
  assert.equal((await downloadRocketChatFile('/file-upload/id/a.pdf?download')).filename, 'a.pdf');
});
