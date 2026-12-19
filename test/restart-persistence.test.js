// Waiting messages across a bridge restart. Every "run" is its own process that
// loads the mapping from the same files and exits without cleaning up.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const [major, minor] = process.versions.node.split('.').map(Number);
const noSqlite = major < 22 || (major === 22 && minor < 13) ? 'node:sqlite needs Node 22.13+' : false;
const root = path.join(__dirname, '..');

/** Rocket.Chat, the platforms and the AI as recorders; runs inside the child. */
function prelude() {
  const fs = require('fs');
  const world = { posted: [], sent: [], notices: [], uploads: [], downloads: [], aiCalls: 0, logs: [], down: false };
  for (const level of ['log', 'warn', 'error']) console[level] = (...args) => world.logs.push(args.join(' '));
  const temporary = () => Object.assign(new Error('Bad gateway'), { status: 502 });
  const check = () => { if (world.down) throw temporary(); };
  // A stand-in for the AI module: the real one loads the PDF and Word parsers,
  // which makes every child process start slowly.
  const ai = {
    isEnabled: () => process.env.TEST_AI === 'true',
    askAI: async () => { world.aiCalls += 1; return { handled: true, reply: 'ai answer' }; },
  };
  const aiPath = require.resolve('./src/knowledge/ai');
  require.cache[aiPath] = { id: aiPath, filename: aiPath, loaded: true, exports: ai };
  const mapping = require('./src/core/mapping');
  const rocketchat = require('./src/rocketchat/rocketchat');
  const facebook = require('./src/platforms/facebook');
  const telegram = require('./src/platforms/telegram');
  const zalo = require('./src/platforms/zalo');
  // Replaced before the inbound and outbound modules copy the references.
  const download = async (url) => { world.downloads.push(url); return { buffer: Buffer.from('FILE-BYTES'), filename: 'a.jpg' }; };
  require('./src/media/facebookFiles').downloadFacebookAttachment = download;
  require('./src/media/rocketchatFiles').downloadRocketChatFile = download;
  Object.assign(rocketchat, {
    getOrCreateVisitor: async (id) => `visitor_${id}`,
    getOrCreateRoom: async (token) => token.replace('visitor_', 'room-'),
    sendMessageToRocketChat: async (token, room, text) => { check(); world.posted.push([room, text]); },
    uploadLivechatFile: async (token, room, file) => { check(); world.uploads.push([room, file.filename]); },
  });
  const notice = async (id, text) => { world.notices.push([String(id), text]); };
  facebook.sendMessage = notice;
  zalo.sendMessage = notice;
  const { facebookQueue } = require('./src/runtime');
  const until = async (condition) => {
    for (let i = 0; i < 1000 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    if (!condition()) throw new Error('timed out');
  };
  mapping.load();
  return {
    world, mapping, rocketchat, telegram, facebookQueue, until, temporary,
    /** Print the result and stop the process, whatever is still waiting. */
    exit: (extra = {}) => { fs.writeSync(1, JSON.stringify({ ...world, ...extra })); process.exit(0); },
  };
}

function bridge(t, store) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `restart-${store}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (scenario, env = {}) => {
    const code = `(${scenario})((${prelude})()).catch((error) => { process.stderr.write(String(error.stack)); process.exit(1); });`;
    const output = execFileSync(process.execPath, ['-e', code], {
      cwd: root,
      env: {
        ...process.env,
        MAPPING_STORE: store,
        MAPPING_FILE: path.join(dir, 'mapping.json'),
        MAPPING_DB: '',
        NODE_NO_WARNINGS: '1',
        ROCKETCHAT_URL: 'http://rc.test',
        ROCKETCHAT_AUTH_TOKEN: 'agent-token',
        ROCKETCHAT_USER_ID: 'agent-id',
        TELEGRAM_BOT_TOKEN: '1:test',
        FB_PAGE_ACCESS_TOKEN: 'page-token',
        FB_GRAPH_BASE_URL: 'http://127.0.0.1:9',
        RATE_LIMIT_PER_MINUTE: '5',
        ROCKETCHAT_RETRY_BASE_MS: '60000',
        ROCKETCHAT_RETRY_WINDOW_MS: '600000',
        AI_HANDOFF_MESSAGE: '',
        ...env,
      },
      encoding: 'utf8',
      timeout: 60000,
    });
    return JSON.parse(output);
  };
  return { run, dir };
}

/** Saved entries by platform user id, read the way a new process reads them. */
async function readSaved({ mapping, exit }) {
  const ids = ['100', '200', '300', '400'];
  const found = {};
  for (const id of ids) {
    for (const platform of ['facebook', 'zalo', 'telegram']) {
      const entry = mapping.findByPlatformUser(platform, id);
      if (entry) found[id] = entry;
    }
  }
  exit({ saved: found });
}

for (const store of ['json', 'sqlite']) {
  const skip = store === 'sqlite' ? noSqlite : false;

  test(`${store}: waiting Messenger and Zalo messages are replayed in order after a restart`, { skip }, (t) => {
    const { run } = bridge(t, store);
    const first = run(async ({ world, facebookQueue, until, exit }) => {
      const { enqueueText, enqueueAttachment } = require('./src/inbound/webhookMessages');
      const inbound = require('./src/core/inboundRetries');
      world.down = true;
      enqueueText('facebook', '100', { key: 'm1:text' }, 'SECRET one');
      enqueueAttachment('facebook', '100', { key: 'm1:0' },
        { type: 'image', payload: { url: 'https://x.fbcdn.net/a.jpg', sticker_id: 7 } });
      await until(() => inbound.isWaiting('facebook:100') && world.notices.length === 2);
      enqueueText('facebook', '100', { key: 'm2:text' }, 'two');
      enqueueText('zalo', '200', { key: 'z1:0' }, 'zalo one');
      await until(() => inbound.isWaiting('zalo:200') && world.notices.length === 4);
      exit({ queued: facebookQueue.size() });
    }, { TEST_AI: 'true' });
    assert.equal(first.aiCalls, 2);
    assert.deepEqual(first.posted, []);
    assert.ok(!first.logs.some((line) => line.includes('SECRET')), 'no content in logs');

    const { saved } = run(readSaved);
    assert.deepEqual(saved['100'].pendingInbound.map((item) => item.key), ['m1:text', 'm1:0', 'm2:text']);
    assert.deepEqual(saved['100'].pendingInbound[1].message,
      { attachment: { type: 'image', payload: { url: 'https://x.fbcdn.net/a.jpg' } } });
    assert.ok(!JSON.stringify(saved).includes('FILE-BYTES'));

    const second = run(async ({ mapping, facebookQueue, exit }) => {
      const { enqueueText, resumePendingInbound } = require('./src/inbound/webhookMessages');
      const resumed = resumePendingInbound();
      // Meta sends one of them again: it must not be queued twice.
      enqueueText('facebook', '100', { key: 'm2:text' }, 'two');
      await facebookQueue.idle(20000);
      exit({ resumed, left: mapping.getEntriesWithPendingInbound().length });
    }, { TEST_AI: 'true' });
    assert.equal(second.resumed, 4);
    assert.equal(second.left, 0);
    const facebookRoom = second.posted.filter(([room]) => room === 'room-100').map(([, text]) => text);
    assert.equal(facebookRoom[0], 'SECRET one');
    assert.match(facebookRoom[1], /ai answer/);
    assert.deepEqual(facebookRoom.filter((text) => text === 'two').length, 1);
    assert.deepEqual(second.uploads, [['room-100', 'a.jpg']]);
    assert.deepEqual(second.downloads, ['https://x.fbcdn.net/a.jpg']);
    assert.ok(second.posted.some(([room, text]) => room === 'room-200' && text === 'zalo one'));
    // The first messages were answered before the restart; only "two" is new to the AI.
    assert.equal(second.aiCalls, 1);
    assert.deepEqual(second.notices, [['100', 'ai answer']]);

    const third = run(async ({ facebookQueue, exit }) => {
      const resumed = require('./src/inbound/webhookMessages').resumePendingInbound();
      await facebookQueue.idle(20000);
      exit({ resumed });
    });
    assert.equal(third.resumed, 0);
    assert.deepEqual(third.posted, []);
  });

  test(`${store}: still down after the restart, the customer is not told twice and nothing is lost`, { skip }, (t) => {
    const { run } = bridge(t, store);
    const outage = async ({ world, mapping, until, exit }) => {
      const { enqueueText, resumePendingInbound } = require('./src/inbound/webhookMessages');
      const inbound = require('./src/core/inboundRetries');
      world.down = true;
      if (resumePendingInbound() === 0) enqueueText('facebook', '300', { key: 'k' }, 'held');
      await until(() => inbound.isWaiting('facebook:300'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      exit({ left: mapping.findByPlatformUser('facebook', '300').pendingInbound.length });
    };
    assert.equal(run(outage).notices.length, 1);
    const again = run(outage);
    assert.deepEqual(again.notices, []);
    assert.equal(again.left, 1);
  });

  test(`${store}: a backlog is bounded, drops the oldest and is not rate limited when resumed`, { skip }, (t) => {
    const { run } = bridge(t, store);
    const first = run(async ({ world, mapping, until, exit }) => {
      const { enqueueText } = require('./src/inbound/webhookMessages');
      const inbound = require('./src/core/inboundRetries');
      world.down = true;
      enqueueText('facebook', '400', { key: 'k0' }, 'SECRET 0');
      await until(() => inbound.isWaiting('facebook:400'));
      // Without the limit these would all be marked as flooding on arrival.
      process.env.RATE_LIMIT_PER_MINUTE = '100';
      for (let i = 1; i < 53; i += 1) enqueueText('facebook', '400', { key: `k${i}` }, `SECRET ${i}`);
      exit({ keys: mapping.findByPlatformUser('facebook', '400').pendingInbound.map((item) => item.key) });
    }, { RATE_LIMIT_PER_MINUTE: '100' });
    assert.equal(first.keys.length, 50);
    assert.deepEqual([first.keys[0], first.keys[49]], ['k3', 'k52']);
    assert.equal(first.logs.filter((line) => line.includes('Too many waiting messages')).length, 3);
    assert.ok(!first.logs.some((line) => line.includes('SECRET')), 'no content in logs');

    const second = run(async ({ facebookQueue, exit }) => {
      require('./src/inbound/webhookMessages').resumePendingInbound();
      await facebookQueue.idle(20000);
      exit();
    });
    assert.deepEqual(second.posted.map(([, text]) => text), Array.from({ length: 50 }, (_, i) => `SECRET ${i + 3}`));
  });

  test(`${store}: a waiting agent message keeps its place, progress and count across a restart`, { skip }, (t) => {
    const { run } = bridge(t, store);
    const first = run(async ({ mapping, telegram, temporary, exit }) => {
      const { deliverAgentMessages } = require('./src/outbound/deliverAgentMessages');
      const text = mapping.getOrCreate('telegram', '100');
      mapping.update(text, { visitorToken: 'visitor_100', roomId: 'room-100' });
      const files = mapping.getOrCreate('telegram', '200');
      mapping.update(files, { visitorToken: 'visitor_200', roomId: 'room-200' });
      const attempts = [];
      telegram.sendMessage = async () => { throw Object.assign(temporary(), { partsSent: 2 }); };
      telegram.sendMedia = async (id, descriptor) => {
        attempts.push(descriptor.filename);
        if (attempts.length > 1) throw temporary();
      };
      const ts = '2026-01-01T00:00:01.000Z';
      await deliverAgentMessages(text, [{ _id: 'long', ts, msg: 'SECRET long answer' }], false, { complete: true });
      await deliverAgentMessages(files, [{
        _id: 'two-files', ts, msg: '',
        attachments: [
          { title: 'one.pdf', title_link: '/file-upload/1/one.pdf' },
          { title: 'two.pdf', title_link: '/file-upload/2/two.pdf' },
        ],
      }], false, { complete: true });
      exit();
    });
    assert.ok(!first.logs.some((line) => line.includes('SECRET')), 'no content in logs');

    const { saved } = run(readSaved);
    const { agentRetry, agentProgress } = saved['100'];
    assert.deepEqual([agentRetry.messageId, agentRetry.roomId, agentRetry.attempts], ['long', 'room-100', 1]);
    assert.ok(agentRetry.since > 0);
    assert.equal(agentProgress.partsSent, 2);
    assert.ok(!JSON.stringify(saved).includes('SECRET'), 'the text itself is not saved');
    assert.equal(saved['200'].agentProgress.delivered.length, 1);

    // Still failing after the restart: a pushed message waits, the count goes on.
    const second = run(async ({ mapping, telegram, temporary, exit }) => {
      const { deliverAgentMessages } = require('./src/outbound/deliverAgentMessages');
      const entry = mapping.findByPlatformUser('telegram', '100');
      const sent = [];
      telegram.sendMessage = async (id, text, options) => { sent.push([text, options.skipParts]); throw temporary(); };
      const long = { _id: 'long', ts: '2026-01-01T00:00:01.000Z', msg: 'SECRET long answer' };
      const newer = { _id: 'newer', ts: '2026-01-01T00:00:02.000Z', msg: 'newer' };
      // Skip the pause between attempts.
      mapping.update(entry, { agentRetry: { ...entry.agentRetry, nextAt: 0 } });
      const pushed = await deliverAgentMessages(entry, [newer]);
      const tries = sent.length;
      await deliverAgentMessages(entry, [long, newer], false, { complete: true });
      exit({ pushed: pushed.pending, tries, sent, retry: entry.agentRetry, first: entry.agentRetry.since });
    });
    assert.equal(second.pushed, true);
    assert.equal(second.tries, 0, 'the newer message did not overtake');
    assert.deepEqual(second.sent, [['SECRET long answer', 2]]);
    assert.equal(second.retry.attempts, 2);
    assert.equal(second.first, agentRetry.since);

    const third = run(async ({ mapping, telegram, exit }) => {
      const { deliverAgentMessages } = require('./src/outbound/deliverAgentMessages');
      const entry = mapping.findByPlatformUser('telegram', '100');
      const files = mapping.findByPlatformUser('telegram', '200');
      const sent = [];
      telegram.sendMessage = async (id, text, options) => { sent.push([text, options.skipParts]); };
      telegram.sendMedia = async (id, descriptor) => { sent.push(descriptor.filename); };
      entry.agentRetry.nextAt = 0;
      files.agentRetry.nextAt = 0;
      mapping.save();
      const ts = '2026-01-01T00:00:01.000Z';
      await deliverAgentMessages(entry, [
        { _id: 'long', ts, msg: 'SECRET long answer' },
        { _id: 'newer', ts: '2026-01-01T00:00:02.000Z', msg: 'newer' },
      ], false, { complete: true });
      await deliverAgentMessages(files, [{
        _id: 'two-files', ts, msg: '',
        attachments: [
          { title: 'one.pdf', title_link: '/file-upload/1/one.pdf' },
          { title: 'two.pdf', title_link: '/file-upload/2/two.pdf' },
        ],
      }], false, { complete: true });
      exit({ sentToCustomer: sent });
    });
    assert.deepEqual(third.sentToCustomer, [['SECRET long answer', 2], ['newer', 0], 'two.pdf']);
    const after = run(readSaved).saved;
    for (const id of ['100', '200']) {
      assert.equal(after[id].agentRetry, undefined);
      assert.equal(after[id].agentProgress, undefined);
    }
  });

  test(`${store}: the retry window and a room change are still honoured after a restart`, { skip }, (t) => {
    const { run } = bridge(t, store);
    run(async ({ mapping, telegram, temporary, exit }) => {
      const { deliverAgentMessages } = require('./src/outbound/deliverAgentMessages');
      telegram.sendMessage = async () => { throw temporary(); };
      for (const id of ['300', '400']) {
        const entry = mapping.getOrCreate('telegram', id);
        mapping.update(entry, { visitorToken: `visitor_${id}`, roomId: `room-${id}` });
        await deliverAgentMessages(entry, [{ _id: `w${id}`, ts: '2026-01-01T00:00:01.000Z', msg: 'x' }], false, { complete: true });
      }
      // The customer of 400 moved on to a new room.
      mapping.update(mapping.findByPlatformUser('telegram', '400'), { roomId: 'room-new' });
      exit();
    });
    const second = run(async ({ mapping, telegram, temporary, exit }) => {
      const { deliverAgentMessages } = require('./src/outbound/deliverAgentMessages');
      telegram.sendMessage = async () => { throw temporary(); };
      const entry = mapping.findByPlatformUser('telegram', '300');
      entry.agentRetry.nextAt = 0;
      const result = await deliverAgentMessages(entry, [{ _id: 'w300', ts: '2026-01-01T00:00:01.000Z', msg: 'x' }], false, { complete: true });
      await deliverAgentMessages(mapping.findByPlatformUser('telegram', '400'), [], false, { complete: true });
      exit({ pending: result.pending, retries: [entry.agentRetry, mapping.findByPlatformUser('telegram', '400').agentRetry] });
    }, { ROCKETCHAT_MAX_MESSAGE_RETRIES: '2', ROCKETCHAT_RETRY_WINDOW_MS: '1' });
    assert.equal(second.pending, false, 'second attempt after the window: given up');
    assert.deepEqual(second.retries, [null, null]);
    assert.deepEqual(second.posted.map(([room]) => room), ['room-300', 'room-new']);
  });
}
