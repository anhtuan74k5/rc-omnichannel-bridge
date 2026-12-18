const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

// Isolate from the developer's real .env and mapping.json: every value the
// token checks read at require time is set here.
Object.assign(process.env, {
  MAPPING_FILE: path.join(os.tmpdir(), `demo-check-mapping-${process.pid}.json`),
  TELEGRAM_BOT_TOKEN: '123456:test-telegram-token',
  TELEGRAM_API_BASE_URL: '',
  FB_PAGE_ACCESS_TOKEN: 'test-page-token',
  FB_GRAPH_BASE_URL: '',
  ROCKETCHAT_DEPARTMENT_ID: '',
});

const check = require('../scripts/demo-check');

const NOW = Date.parse('2026-12-17T03:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const inDays = (days) => Math.floor((NOW + days * DAY) / 1000);
const levels = (results) => results.map((r) => r.level);

test('containers are matched by image, stopped or missing ones fail', () => {
  const rows = check.parseDockerPs([
    '{"Names":"stack-rocketchat-1","Image":"registry.rocket.chat/rocketchat/rocket.chat:8.9.0","State":"running","Status":"Up 2 hours"}',
    '{"Names":"stack-mongodb-1","Image":"mongodb/mongodb-community-server:8.0-ubi8","State":"exited","Status":"Exited (0)"}',
    '{"Names":"express","Image":"mongo-express:latest","State":"running","Status":"Up"}',
  ].join('\r\n'));
  assert.deepEqual(levels(check.evaluateContainers(rows)), ['ok', 'fail', 'fail']);
});

test('npm run dev counts as one bridge; a second tree or a Docker bridge fails', () => {
  const dev = [
    { pid: 1, parentPid: 0, commandLine: '"C:\\Program Files\\nodejs\\node.exe" "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js" run dev' },
    { pid: 2, parentPid: 9, commandLine: 'node  --watch index.js' },
    { pid: 3, parentPid: 2, commandLine: '"C:\\Program Files\\nodejs\\node.exe" index.js' },
    { pid: 4, parentPid: 0, commandLine: 'node C:\\tools\\node_modules\\some-mcp\\dist\\index.js' },
  ];
  const one = { processes: dev, listeners: [3], port: 3001 };
  assert.equal(check.evaluateBridgeProcesses(one).level, 'ok');

  const two = [...dev, { pid: 5, parentPid: 0, commandLine: 'node index.js' }];
  assert.equal(check.evaluateBridgeProcesses({ ...one, processes: two }).level, 'fail');
  assert.equal(check.evaluateBridgeProcesses({ ...one, listeners: [] }).level, 'fail');
  assert.equal(check.evaluateBridgeProcesses({ ...one, listeners: [77] }).level, 'fail');
  const containers = [{ name: 'stack-bridge-1', image: 'rc-omnichannel-bridge:local', state: 'running' }];
  assert.equal(check.evaluateBridgeProcesses({ ...one, containers }).level, 'fail');
});

test('PowerShell output with a single process is parsed', () => {
  const parsed = check.parseProcessQuery('{"processes":{"ProcessId":3,"ParentProcessId":2,"CommandLine":"node index.js"},"listeners":3,"battery":[1]}');
  assert.equal(parsed.processes[0].pid, 3);
  assert.deepEqual(parsed.listeners, [3]);
  assert.equal(parsed.onBattery, true);
});

test('powercfg numbers are read whatever the Windows language', () => {
  const output = [
    '  Minimum Possible Setting: 0x00000000',
    '  Maximum Possible Setting: 0xffffffff',
    '  Possible Settings increment: 0x00000001',
    '  Chỉ số cài đặt nguồn AC hiện tại: 0x00002a30',
    '  Chỉ số cài đặt nguồn DC hiện tại: 0x000000b4',
  ].join('\r\n');
  assert.deepEqual(check.parsePowercfg(output), { ac: 10800, dc: 180 });
  assert.equal(check.parsePowercfg(''), null);
  assert.equal(check.evaluateSleep({ ac: 10800, dc: 180 }, null).level, 'fail');
  assert.equal(check.evaluateSleep({ ac: 0, dc: 180 }, null).level, 'ok');
  assert.equal(check.evaluateSleep({ ac: 0, dc: 180 }, { ac: 3600, dc: 0 }).level, 'warn');
  assert.equal(check.evaluateSleep({ ac: 0, dc: 180 }, null, { onBattery: true }).level, 'warn');
});

test('Facebook expiry: days left, demo date, expired and invalid tokens', () => {
  const token = (extra) => ({ ok: true, status: 'ok', pageId: '1', expiresAt: 0, dataAccessExpiresAt: inDays(60), ...extra });
  const evaluate = (result, extra) => check.evaluateFacebook(result, { now: NOW, ...extra });
  assert.equal(evaluate(token()).level, 'ok');
  assert.match(evaluate(token()).detail, /does not expire.*expires in 60 days/);
  assert.equal(evaluate(token({ dataAccessExpiresAt: inDays(10) })).level, 'warn');
  assert.equal(evaluate(token({ expiresAt: inDays(-1) })).level, 'fail');
  assert.equal(evaluate(token({ expiresAt: inDays(20) }), { demoDate: '2027-02-01' }).level, 'fail');
  assert.equal(evaluate(token({ dataAccessExpiresAt: 0 })).level, 'warn');
  assert.equal(evaluate(token(), { pageId: '999' }).level, 'warn');
  assert.equal(evaluate({ ok: false, status: 'invalid', code: 190 }).level, 'fail');
});

test('Telegram: webhook and polling settings must agree', () => {
  const evaluate = (info, extra) => check.evaluateTelegramMode(info, { now: NOW, secretConfigured: true, ...extra }).level;
  assert.equal(evaluate({ url: '', pending_update_count: 0 }, { polling: true }), 'ok');
  assert.equal(evaluate({ url: 'https://a.ngrok-free.app/webhook/telegram' }, { polling: true }), 'fail');
  assert.equal(evaluate({ url: '' }, { polling: false }), 'fail');
  const info = { url: 'https://a.ngrok-free.app/webhook/telegram' };
  assert.equal(evaluate(info, { polling: false, publicUrl: 'https://a.ngrok-free.app' }), 'ok');
  assert.equal(evaluate(info, { polling: false, publicUrl: 'https://b.ngrok-free.app' }), 'fail');
  assert.equal(evaluate({ ...info, last_error_date: NOW / 1000 - 60, last_error_message: 'x' }, { polling: false }), 'warn');
});

test('configured public URL and ngrok tunnel selection', () => {
  assert.equal(check.configuredPublicUrl({ DEMO_PUBLIC_URL: 'a.ngrok-free.app/' }), 'https://a.ngrok-free.app');
  assert.equal(check.configuredPublicUrl({ TELEGRAM_POLLING: 'true', TELEGRAM_WEBHOOK_URL: 'https://a.test/webhook/telegram' }), '');
  const tunnels = [{ public_url: 'https://a.ngrok-free.app', config: { addr: 'http://localhost:3001' } }];
  assert.equal(check.evaluateTunnel(tunnels, '', 3001).url, 'https://a.ngrok-free.app');
  assert.equal(check.evaluateTunnel(tunnels, 'https://b.ngrok-free.app', 3001).result.level, 'fail');
  assert.equal(check.evaluateTunnel(tunnels, '', 3005).result.level, 'fail');
  assert.equal(check.evaluateTunnel(null, '', 3001).result.level, 'fail');
});

test('health, webhook and agent decisions', () => {
  const health = {
    status: 'ok', uptimeSeconds: 600, activeRooms: 0, facebookQueueDepth: 0, lastTelegramPollAt: NOW - 1000,
    credentialsRejectedAt: { facebook: null }, rocketChatWebhook: { enabled: true, alive: false, events: 0, rejected: 0 },
  };
  const options = { now: NOW, telegramPolling: true, hasTelegram: true };
  assert.equal(check.evaluateHealth(health, options).level, 'ok');
  assert.equal(check.evaluateHealth({ ...health, lastTelegramPollAt: NOW - 5 * 60000 }, options).level, 'warn');
  assert.equal(check.evaluateHealth({ ...health, credentialsRejectedAt: { telegram: NOW } }, options).level, 'fail');
  assert.equal(check.evaluateHealth(null, options).level, 'fail');

  const hook = (value) => check.evaluateRcWebhook({ rocketChatWebhook: value }, { now: NOW, secretConfigured: true }).level;
  assert.equal(hook({ enabled: true, alive: true, events: 3, rejected: 0, lastEventAt: NOW }), 'ok');
  assert.equal(hook({ enabled: true, alive: false, events: 0, rejected: 0 }), 'warn');
  assert.equal(hook({ enabled: true, alive: false, events: 0, rejected: 4 }), 'fail');
  assert.equal(hook({ enabled: false }), 'fail');

  assert.equal(check.evaluateAgents({ enabled: true, online: true }).level, 'ok');
  assert.equal(check.evaluateAgents({ enabled: true, online: false }).level, 'fail');
});

test('the whole run with stubbed services only reads and prints no secret', async (t) => {
  const env = {
    PORT: '3001', ROCKETCHAT_URL: 'http://rc.test', TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_POLLING: 'true', FB_PAGE_ACCESS_TOKEN: process.env.FB_PAGE_ACCESS_TOKEN, FB_PAGE_ID: '42',
    FB_VERIFY_TOKEN: 'verify-secret', FB_APP_SECRET: 'app-secret', ROCKETCHAT_WEBHOOK_SECRET: 'hook-secret',
    DEMO_PUBLIC_URL: 'https://a.ngrok-free.app', AI_ENABLED: 'true', AI_API_KEY: 'ai-secret-key', ADMIN_API_KEY: 'admin-secret',
  };
  const health = {
    status: 'ok', activeRooms: 1, uptimeSeconds: 600, facebookQueueDepth: 0, lastTelegramPollAt: NOW,
    lastAgentPollAt: NOW, rocketChat429: 0, customerRateLimited: 0, credentialsRejectedAt: {},
    rocketChatWebhook: { enabled: true, alive: true, events: 2, rejected: 0, lastEventAt: NOW },
  };
  const bodies = [
    [/rc\.test\/api\/info/, { version: '8.9' }],
    [/livechat\/config/, { config: { enabled: true, online: true } }],
    [/\/health$/, health],
    [/4040/, { tunnels: [{ public_url: 'https://a.ngrok-free.app', config: { addr: 'http://localhost:3001' } }] }],
    [/getMe$/, { ok: true, result: { username: 'demo_bot' } }],
    [/getWebhookInfo$/, { ok: true, result: { url: '', pending_update_count: 0 } }],
    [/debug_token/, { data: { expires_at: 0, data_access_expires_at: inDays(80) } }],
    [/\/me\?fields/, { id: '42', name: 'Demo Page' }],
    [/\/models$/, { data: [] }],
  ];
  const methods = new Set();
  const stub = async (url, options = {}) => {
    methods.add(options.method || 'GET');
    const match = bodies.find(([pattern]) => pattern.test(String(url)));
    assert.ok(match, 'unexpected request');
    return new Response(JSON.stringify(match[1]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  // The platform token checks use the global fetch.
  t.mock.method(global, 'fetch', stub);

  const image = (name, value) => JSON.stringify({ Names: name, Image: value, State: 'running', Status: 'Up' });
  const exec = async (file, args) => {
    if (file === 'docker') return [image('rc', 'rocket.chat:8.9.0'), image('db', 'mongo:8'), image('mq', 'nats:2')].join('\n');
    if (file === 'powercfg') return `0x00000000 0xffffffff 0x00000001 0x00000000 ${args.includes('STANDBYIDLE') ? '0x000000b4' : '0x00000000'}`;
    return '{"processes":[{"ProcessId":3,"ParentProcessId":2,"CommandLine":"node index.js"}],"listeners":[3],"battery":[]}';
  };

  const results = await check.runChecks({ env, fetchImpl: stub, exec, platform: 'win32', now: NOW });
  assert.deepEqual(results.filter((r) => r.level !== 'ok'), []);
  assert.deepEqual([...methods], ['GET']);

  const report = check.formatReport([...results, { level: 'fail', name: 'x', detail: 'leak ai-secret-key hook-secret' }], env);
  assert.match(report, /\[FAIL\] {2}x: leak \*\*\* \*\*\*/);
  for (const [key, value] of Object.entries(env)) {
    if (/TOKEN|SECRET|KEY/.test(key)) assert.ok(!report.includes(value), `${key} leaked`);
  }
});

test('a stopped stack gives FAIL lines instead of crashing', async (t) => {
  const offline = async () => { throw new TypeError('fetch failed'); };
  t.mock.method(global, 'fetch', offline);
  const results = await check.runChecks({
    env: { TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN },
    fetchImpl: offline,
    exec: async () => { throw new Error('not running'); },
    platform: 'win32',
    now: NOW,
  });
  const failed = results.filter((r) => r.level === 'fail').map((r) => r.name);
  for (const name of ['Docker', 'Rocket.Chat', 'Bridge /health', 'Tunnel ngrok', 'Telegram: bot token', 'Facebook: Page token', 'Agent Omnichannel']) {
    assert.ok(failed.includes(name), name);
  }
});

test('Docker Compose bridge mode resolves port 3001, accepts single bridge container, and rejects non-bridge /health', () => {
  const rows = check.parseDockerPs([
    '{"Names":"rc-omnichannel-bridge-1","Image":"rc-omnichannel-bridge:local","State":"running","Status":"Up 10 minutes (healthy)","Ports":"127.0.0.1:3001->3001/tcp"}',
    '{"Names":"rc-omnichannel-rocketchat-1","Image":"registry.rocket.chat/rocketchat/rocket.chat:8.9.0","State":"running","Status":"Up 10 minutes (healthy)","Ports":"127.0.0.1:3000->3000/tcp"}',
  ].join('\n'));
  assert.equal(check.publishedHostPort(rows[0].ports, 3001), 3001);
  // Even when .env has PORT=3000 for local npm run dev, Docker bridge resolves to 3001.
  assert.equal(check.resolveBridgePort({ PORT: '3000' }, rows, 3000), 3001);
  // Without Docker bridge container, falls back to env.PORT.
  assert.equal(check.resolveBridgePort({ PORT: '3000' }, [rows[1]], 3000), 3000);

  // In Docker bridge mode, Rocket.Chat check targets the local Docker Rocket.Chat (not an external ROCKETCHAT_URL in .env).
  assert.equal(
    check.resolveRocketChatUrl({ ROCKETCHAT_URL: 'https://dev.example.net', RC_HOST_PORT: '3000' }, rows),
    'http://127.0.0.1:3000'
  );
  // Outside Docker bridge mode, uses env.ROCKETCHAT_URL as before.
  assert.equal(
    check.resolveRocketChatUrl({ ROCKETCHAT_URL: 'https://dev.example.net/' }, [rows[1]]),
    'https://dev.example.net'
  );

  // Single Docker bridge with zero host node bridge processes -> OK.
  const dockerOnly = check.evaluateBridgeProcesses({ processes: [], listeners: [], port: 3001, containers: rows });
  assert.equal(dockerOnly.level, 'ok');
  assert.match(dockerOnly.detail, /Docker.*rc-omnichannel-bridge-1/);

  // Two Docker bridge containers -> FAIL.
  const twoDocker = check.evaluateBridgeProcesses({
    processes: [],
    listeners: [],
    port: 3001,
    containers: [...rows, { ...rows[0], name: 'other-bridge-1' }],
  });
  assert.equal(twoDocker.level, 'fail');

  // Rocket.Chat /health (`{ status: 'ok' }` without bridge fields) must NOT pass as Bridge /health OK.
  assert.equal(check.isBridgeHealth({ status: 'ok' }), false);
  assert.equal(
    check.evaluateHealth({ status: 'ok' }, { now: NOW, telegramPolling: true, hasTelegram: true }).level,
    'fail'
  );
});
