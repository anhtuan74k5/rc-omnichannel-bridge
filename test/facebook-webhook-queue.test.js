const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

// Isolate from the developer's real .env and mapping.json.
const mappingFile = path.join(os.tmpdir(), `fb-queue-mapping-${process.pid}.json`);
process.env.MAPPING_FILE = mappingFile;
process.env.AI_ENABLED = 'false';
process.env.FB_APP_SECRET = 'queue-test-secret';
process.env.FB_PAGE_ACCESS_TOKEN = 'queue-test-token';
// The customer-name lookup must not reach the real Graph API.
process.env.FB_GRAPH_BASE_URL = 'http://127.0.0.1:9';
// A file left by an earlier run with the same PID would mark these messages as already seen.
fs.rmSync(mappingFile, { force: true });
test.after(() => fs.rmSync(mappingFile, { force: true }));

const mapping = require('../src/core/mapping');
const rocketchat = require('../src/rocketchat/rocketchat');
const { app, facebookQueue } = require('..');

/**
 * Stands in for a slow Rocket.Chat / AI: nothing finishes until the test opens it,
 * so "before the work is done" needs no clock. Opened after the test in any case.
 */
function gate(t) {
  let open;
  const closed = new Promise((resolve) => { open = resolve; });
  t.after(open);
  return { closed, open };
}

/** Fails instead of hanging if the webhook ever waits for the gated work. */
const post = (url, payload) => fetch(url, {
  method: 'POST', headers: payload.headers, body: payload.body, signal: AbortSignal.timeout(10000),
});

function signed(payload) {
  const body = JSON.stringify(payload);
  const signature = `sha256=${crypto.createHmac('sha256', 'queue-test-secret').update(body).digest('hex')}`;
  return { body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature } };
}

function message(psid, mid, text) {
  return { sender: { id: psid }, message: { mid, text } };
}

async function startServer(t) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/webhook/facebook`;
}

test('webhook is acknowledged before slow processing finishes; order and dedupe hold', async (t) => {
  t.after(() => { try { fs.unlinkSync(mappingFile); } catch { /* already gone */ } });

  const original = {
    getOrCreateVisitor: rocketchat.getOrCreateVisitor,
    getOrCreateRoom: rocketchat.getOrCreateRoom,
    sendMessageToRocketChat: rocketchat.sendMessageToRocketChat,
  };
  t.after(() => Object.assign(rocketchat, original));

  const delivered = [];
  const rc = gate(t);
  rocketchat.getOrCreateVisitor = async (id) => `visitor_${id}`;
  rocketchat.getOrCreateRoom = async () => 'room-1';
  rocketchat.sendMessageToRocketChat = async (token, roomId, text) => {
    await rc.closed;
    delivered.push(text);
    return { success: true };
  };

  mapping.load();
  const url = await startServer(t);
  const payload = signed({
    object: 'page',
    entry: [{ messaging: [message('u-1', 'mid-1', 'first'), message('u-1', 'mid-2', 'second')] }],
  });

  const res = await post(url, payload);
  assert.equal(res.status, 200);
  assert.equal(delivered.length, 0, 'work must still be pending when the 200 is returned');

  rc.open();
  assert.equal(await facebookQueue.idle(5000), true);
  assert.deepEqual(delivered, ['first', 'second'], 'messages keep arrival order');

  // Meta redelivers the same webhook (it did not see a fast answer): no duplicates.
  const retry = await post(url, payload);
  assert.equal(retry.status, 200);
  assert.equal(await facebookQueue.idle(5000), true);
  assert.deepEqual(delivered, ['first', 'second'], 'redelivery must be ignored');

  const stored = mapping.findByPlatformUser('facebook', 'u-1');
  assert.deepEqual(stored.processedInboundIds, ['mid-1:text', 'mid-2:text']);
});

test('a redelivery that arrives while the first copy is still processing is ignored', async (t) => {
  const original = rocketchat.sendMessageToRocketChat;
  t.after(() => { rocketchat.sendMessageToRocketChat = original; });
  rocketchat.getOrCreateVisitor = async (id) => `visitor_${id}`;
  rocketchat.getOrCreateRoom = async () => 'room-2';

  const delivered = [];
  const rc = gate(t);
  rocketchat.sendMessageToRocketChat = async (token, roomId, text) => {
    await rc.closed;
    delivered.push(text);
    return { success: true };
  };

  mapping.load();
  const url = await startServer(t);
  const payload = signed({ object: 'page', entry: [{ messaging: [message('u-2', 'mid-9', 'once')] }] });

  await post(url, payload);
  await post(url, payload); // the first copy cannot have finished
  rc.open();

  assert.equal(await facebookQueue.idle(5000), true);
  assert.deepEqual(delivered, ['once']);
});

test('different customers are processed in parallel', async (t) => {
  const rc = gate(t);
  let waiting = 0;
  let allWaiting;
  const together = new Promise((resolve) => { allWaiting = resolve; });
  rocketchat.getOrCreateVisitor = async (id) => `visitor_${id}`;
  rocketchat.getOrCreateRoom = async () => 'room-3';
  rocketchat.sendMessageToRocketChat = async () => {
    waiting += 1;
    if (waiting === 3) allWaiting();
    await rc.closed;
    return { success: true };
  };

  mapping.load();
  const url = await startServer(t);
  const payload = signed({
    object: 'page',
    entry: [{ messaging: [message('p-1', 'mid-p1', 'a'), message('p-2', 'mid-p2', 'b'), message('p-3', 'mid-p3', 'c')] }],
  });

  await post(url, payload);
  // Only reachable if no customer waits for another one: none of the three can finish yet.
  const limit = AbortSignal.timeout(10000);
  await Promise.race([together, new Promise((resolve, reject) => {
    limit.addEventListener('abort', () => reject(new Error(`only ${waiting} of 3 customers started`)));
  })]);
  rc.open();
  assert.equal(await facebookQueue.idle(5000), true);
});
