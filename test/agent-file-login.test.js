// An agent's file needs the agent login; a refused login says nothing about the platform.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mappingFile = path.join(os.tmpdir(), `agent-login-mapping-${process.pid}.json`);
fs.rmSync(mappingFile, { force: true });
Object.assign(process.env, {
  MAPPING_FILE: mappingFile,
  ROCKETCHAT_URL: 'http://rc.test',
  ROCKETCHAT_AUTH_TOKEN: '',
  ROCKETCHAT_USER_ID: '',
  ROCKETCHAT_AGENT_USERNAME: 'agent',
  ROCKETCHAT_AGENT_PASSWORD: 'test-only',
  FB_PAGE_ACCESS_TOKEN: 'page-token',
});

const mapping = require('../src/core/mapping');
const rocketchat = require('../src/rocketchat/rocketchat');
const facebook = require('../src/platforms/facebook');
const { deliverAgentMessages } = require('../src/outbound/deliverAgentMessages');

test.after(() => fs.rmSync(mappingFile, { force: true }));

for (const status of [401, 403, 404]) {
  test(`a login answered with ${status} leaves the agent's file waiting instead of dropping it`, async (t) => {
    const saved = global.fetch;
    t.after(() => { global.fetch = saved; });
    global.fetch = async () => new Response(JSON.stringify({ status: 'error', message: 'Unauthorized' }), { status });
    const told = [];
    rocketchat.sendMessageToRocketChat = async (token, room, text) => { told.push(text); };
    facebook.sendMessage = async (id, text) => { told.push(text); };
    const entry = mapping.getOrCreate('facebook', `psid-${status}`);
    mapping.update(entry, { visitorToken: 'token', roomId: `room-${status}` });

    const result = await deliverAgentMessages(entry, [{
      _id: `file-${status}`,
      ts: new Date().toISOString(),
      msg: '',
      attachments: [{ title: 'a.pdf', title_link: '/file-upload/id/a.pdf' }],
    }], false, { complete: true });

    assert.equal(result.pending, true);
    assert.deepEqual(entry.processedMessageIds, []);
    assert.deepEqual(told, []);
  });
}
