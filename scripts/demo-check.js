/**
 * Pre-demo check for a Windows laptop. Read-only: it changes nothing and never
 * prints secret values.
 *   npm run demo:check
 *
 * Reads the project's .env (or the file in DOTENV_CONFIG_PATH). Optional variables:
 *   DEMO_PUBLIC_URL  fixed ngrok address, for example https://your-name.ngrok-free.app
 *   DEMO_DATE        demo date YYYY-MM-DD; the Facebook token must stay valid past this day
 * Exit code: 1 when any check is FAIL, otherwise 0.
 */
'use strict';

const path = require('path');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const NGROK_API = 'http://127.0.0.1:4040/api/tunnels';
const TIMEOUT_MS = 8000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN_WARN_DAYS = 14;

const ok = (name, detail) => ({ level: 'ok', name, detail });
const warn = (name, detail, fix) => ({ level: 'warn', name, detail, fix });
const fail = (name, detail, fix) => ({ level: 'fail', name, detail, fix });

const trimUrl = (value) => String(value || '').trim().replace(/\/+$/, '');
const originOf = (value) => {
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
};
const formatDate = (ms) => new Date(ms).toISOString().slice(0, 10);

function ago(ms, now) {
  if (!ms) return 'never';
  const seconds = Math.max(0, Math.round((now - ms) / 1000));
  return seconds < 120 ? `${seconds} s ago` : `${Math.round(seconds / 60)} min ago`;
}

// ---------------------------------------------------------------- Docker

const SERVICES = [
  ['rocketchat', (image) => /^rocket\.?chat$/.test(image)],
  ['mongo', (image) => /^mongo(db)?(-community-server)?$/.test(image)],
  ['nats', (image) => image === 'nats'],
];

/** "registry/path/name:tag@sha" -> "name" */
const imageName = (image) => String(image || '').split('@')[0].split('/').pop().split(':')[0];

/** One JSON object per line, as `docker ps --format "{{json .}}"` prints. */
function parseDockerPs(text) {
  return String(text || '').split(/\r?\n/).filter((line) => line.trim().startsWith('{')).map((line) => {
    const row = JSON.parse(line);
    return { name: row.Names, image: row.Image, state: row.State, status: row.Status, ports: row.Ports || '' };
  });
}

function evaluateContainers(containers) {
  return SERVICES.map(([service, matches]) => {
    const name = `Docker: ${service}`;
    const found = containers.filter((c) => matches(imageName(c.image)));
    const running = found.find((c) => c.state === 'running');
    if (!running) {
      return fail(name, found.length ? `container is stopped (${found[0].name})` : 'container not found',
        'Open Docker Desktop, then run `docker compose start` in the Rocket.Chat stack folder.');
    }
    const detail = `${running.name} - ${running.status}`;
    if (/unhealthy|starting/i.test(running.status || '')) {
      return warn(name, detail, 'Wait 1-3 minutes and run again.');
    }
    return ok(name, detail);
  });
}

const bridgeContainers = (containers) => containers.filter((c) => c.state === 'running'
  && imageName(c.image) === 'rc-omnichannel-bridge' && !/rc-setup/.test(c.name || ''));

function publishedHostPort(portsText, internalPort = 3001) {
  const match = String(portsText || '').match(new RegExp(`:(\\d+)->${internalPort}/tcp`));
  return match ? Number(match[1]) : null;
}

function resolveBridgePort(env, containers = [], fallbackPort = 3000) {
  const docker = bridgeContainers(containers);
  if (docker.length > 0) {
    return publishedHostPort(docker[0].ports, 3001) || Number(env.BRIDGE_HOST_PORT || 3001);
  }
  return Number(env.PORT || fallbackPort);
}

function resolveRocketChatUrl(env, containers = []) {
  const docker = bridgeContainers(containers);
  if (docker.length > 0) {
    const rc = containers.find((c) => c.state === 'running' && SERVICES[0][1](imageName(c.image)));
    const rcPort = (rc && publishedHostPort(rc.ports, 3000)) || Number(env.RC_HOST_PORT || 3000);
    return `http://127.0.0.1:${rcPort}`;
  }
  return trimUrl(env.ROCKETCHAT_URL) || 'http://localhost:3000';
}

// ---------------------------------------------------------------- Processes

/** True for a node process that runs this bridge's index.js. */
function isBridgeCommand(commandLine) {
  const tokens = (String(commandLine || '').match(/"[^"]*"|\S+/g) || []).map((t) => t.replace(/"/g, ''));
  if (!/(^|[\\/])node(\.exe)?$/i.test(tokens[0] || '')) return false;
  const script = (tokens.slice(1).find((t) => !t.startsWith('-')) || '').replace(/\\+/g, '/');
  if (script === 'index.js' || script === './index.js') return true;
  return /rc-omnichannel-bridge.*\/index\.js$/i.test(script) && !/node_modules/i.test(script);
}

/**
 * `node --watch index.js` and its child are one bridge: count the processes that
 * have no bridge process above them.
 */
function evaluateBridgeProcesses({ processes = [], listeners = [], port, containers = [] }) {
  const name = 'Exactly one bridge process';
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const bridge = new Set(processes.filter((p) => isBridgeCommand(p.commandLine)).map((p) => p.pid));
  const rootOf = (pid) => {
    let root = bridge.has(pid) ? pid : null;
    const seen = new Set();
    for (let p = byPid.get(pid); p && !seen.has(p.pid); p = byPid.get(p.parentPid)) {
      seen.add(p.pid);
      if (bridge.has(p.pid)) root = p.pid;
    }
    return root;
  };
  const roots = [...new Set([...bridge].map(rootOf))];
  const restart = 'Close every window running the bridge, then open one window and run `npm run dev` (or run a single Docker container).';
  const docker = bridgeContainers(containers);
  if (docker.length > 1) {
    return fail(name, `${docker.length} bridge containers are running (${docker.map((c) => c.name).join(', ')})`,
      'Stop the extra ones so only one bridge container is left.');
  }
  if (docker.length === 1 && roots.length > 0) {
    return fail(name, `the bridge runs both on this machine (PID ${roots.join(', ')}) and in Docker (${docker[0].name})`,
      `Stop the local \`npm run dev\` or run \`docker stop ${docker[0].name}\` to avoid duplicate messages.`);
  }
  if (docker.length === 1) {
    const status = docker[0].status || 'running';
    if (/unhealthy|starting/i.test(status)) {
      return warn(name, `Docker container ${docker[0].name} (${status}), port ${port}`, 'Wait until the bridge container is healthy and run again.');
    }
    return ok(name, `one copy in Docker (${docker[0].name}), port ${port}`);
  }
  if (roots.length > 1) return fail(name, `${roots.length} bridge copies found (PID ${roots.join(', ')})`, restart);
  if (!listeners.length) return fail(name, `no process is listening on port ${port}`, 'Run `npm run dev` or `docker compose up -d`.');
  if (!roots.length || !listeners.every((pid) => rootOf(pid) === roots[0])) {
    return fail(name, `port ${port} is held by another process (PID ${listeners.join(', ')})`, restart);
  }
  return ok(name, `one copy, PID ${listeners.join(', ')} listening on port ${port}`);
}

// ---------------------------------------------------------------- HTTP checks

async function getJson(fetchImpl, url, headers = {}) {
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, body };
}

function isBridgeHealth(health) {
  return Boolean(
    health
    && health.status === 'ok'
    && typeof health.uptimeSeconds === 'number'
    && typeof health.activeRooms === 'number'
  );
}

function evaluateHealth(health, { now, telegramPolling, hasTelegram }) {
  const name = 'Bridge /health';
  if (!isBridgeHealth(health)) {
    return fail(name, 'the bridge does not answer /health correctly (not running, or the wrong port)',
      'Check `docker compose ps` (port BRIDGE_HOST_PORT, default 3001) or the `npm run dev` window.');
  }
  const rejected = Object.entries(health.credentialsRejectedAt || {}).filter(([, at]) => at).map(([p]) => p);
  const detail = [
    `open rooms=${health.activeRooms}`,
    `up ${Math.round((health.uptimeSeconds || 0) / 60)} min`,
    `Facebook queue=${health.facebookQueueDepth}`,
    `Rocket.Chat 429=${health.rocketChat429}`,
    `rate-limited customers=${health.customerRateLimited}`,
    `poll agent ${ago(health.lastAgentPollAt, now)}`,
    ...(telegramPolling ? [`poll Telegram ${ago(health.lastTelegramPollAt, now)}`] : []),
  ].join(', ');
  if (rejected.length) {
    return fail(name, `${detail}; token rejected: ${rejected.join(', ')}`,
      'Replace the token in .env and restart the bridge.');
  }
  if (telegramPolling && hasTelegram && health.uptimeSeconds > 60
    && now - (health.lastTelegramPollAt || 0) > 60000) {
    return warn(name, detail, 'Telegram polling has been stuck for over 60 seconds; check the bridge log.');
  }
  if (health.facebookQueueDepth > 0) return warn(name, detail, 'Facebook messages are still queued; wait and run again.');
  return ok(name, detail);
}

function evaluateRcWebhook(health, { now, secretConfigured }) {
  const name = 'Webhook Rocket.Chat';
  const hook = health && health.rocketChatWebhook;
  if (!hook) return fail(name, 'cannot read the status (is the bridge running?)', 'Fix the Bridge /health check first.');
  if (!hook.enabled) {
    const fix = 'Set ROCKETCHAT_WEBHOOK_SECRET in .env to match the Secret Token in Rocket.Chat, then restart the bridge.';
    return secretConfigured
      ? fail(name, 'the running bridge has not picked up the secret', fix)
      : warn(name, 'disabled; polling only (slower)', fix);
  }
  const counts = `events=${hook.events}, rejected=${hook.rejected}`;
  if (hook.rejected > 0 && !hook.events) {
    return fail(name, `every request was rejected (${counts})`,
      'The Secret Token in Rocket.Chat differs from ROCKETCHAT_WEBHOOK_SECRET.');
  }
  if (hook.alive) return ok(name, `alive, last event ${ago(hook.lastEventAt, now)} (${counts})`);
  return warn(name, `no recent events, last event ${ago(hook.lastEventAt, now)} (${counts})`,
    'Normal right after startup. Send a test message as an agent and run again; if nothing changes, check the Webhook URL.');
}

function evaluateAgents(config) {
  const name = 'Agent Omnichannel';
  if (!config) return fail(name, 'cannot read the Livechat config', 'Check that Rocket.Chat has finished starting.');
  if (config.enabled === false) return fail(name, 'Omnichannel/Livechat is disabled', 'Enable it in Administration > Omnichannel.');
  if (!config.online) {
    return fail(name, 'no agent is online and Available',
      'Sign in to Rocket.Chat as an agent, set the status to Online and turn on Omnichannel chats.');
  }
  return ok(name, 'at least one agent is online');
}

// ---------------------------------------------------------------- ngrok

function configuredPublicUrl(env) {
  const direct = trimUrl(env.DEMO_PUBLIC_URL);
  if (direct) return originOf(direct) || originOf(`https://${direct}`);
  const domain = trimUrl(env.PUBLIC_DOMAIN);
  if (domain && domain !== 'localhost') return originOf(domain.includes('://') ? domain : `https://${domain}`);
  const webhook = originOf(env.TELEGRAM_WEBHOOK_URL);
  if (env.TELEGRAM_POLLING !== 'true' && webhook && !webhook.endsWith('example.com')) return webhook;
  return '';
}

/** Decide from the ngrok local API which public URL to test; `url` is '' when none fits. */
function evaluateTunnel(tunnels, expected, port) {
  const name = 'Tunnel ngrok';
  const restart = `Run \`ngrok http --url=<fixed-domain> ${port}\`.`;
  if (!tunnels) {
    return {
      url: expected,
      result: expected ? null : fail(name, 'cannot read the API at 127.0.0.1:4040 and DEMO_PUBLIC_URL is not set', restart),
    };
  }
  const https = tunnels.filter((t) => String(t.public_url).startsWith('https://'));
  if (!https.length) return { url: '', result: fail(name, 'ngrok is running but has no https tunnel', restart) };
  const tunnel = expected ? https.find((t) => originOf(t.public_url) === expected) : https[0];
  if (!tunnel) {
    return {
      url: '',
      result: fail(name, `the open tunnel is ${https.map((t) => t.public_url).join(', ')}, not ${expected}`, restart),
    };
  }
  const addr = String((tunnel.config && tunnel.config.addr) || '');
  const target = (addr.match(/(\d+)\/?$/) || [])[1];
  if (target && Number(target) !== Number(port)) {
    return { url: '', result: fail(name, `the tunnel points to port ${target}, the bridge is on port ${port}`, restart) };
  }
  return { url: originOf(tunnel.public_url), result: null };
}

async function checkTunnel(fetchImpl, env, port) {
  const name = 'Tunnel ngrok';
  const expected = configuredPublicUrl(env);
  const api = await getJson(fetchImpl, NGROK_API).catch(() => null);
  const { url, result } = evaluateTunnel(api && api.body && api.body.tunnels, expected, port);
  if (result) return { url, result };
  const health = await getJson(fetchImpl, `${url}/health`, { 'ngrok-skip-browser-warning': '1' }).catch(() => null);
  if (!health || !health.ok || !isBridgeHealth(health.body)) {
    return {
      url,
      result: fail(name, `${url}/health did not answer ok (${health ? `HTTP ${health.status}` : 'cannot connect'})`,
        'Check the network, the ngrok window and the bridge.'),
    };
  }
  if (!expected) {
    return {
      url,
      result: warn(name, `${url} reaches the bridge, but no configured address to compare with`,
        'Add DEMO_PUBLIC_URL=<fixed ngrok address> to .env and compare it with the Callback URL in Meta.'),
    };
  }
  return { url, result: ok(name, `${url} reaches the bridge`) };
}

// ---------------------------------------------------------------- Telegram

function evaluateTelegramMode(info, { polling, publicUrl, secretConfigured, now }) {
  const name = 'Telegram: receive mode';
  if (!info) return fail(name, 'cannot call getWebhookInfo', 'Check the network and TELEGRAM_BOT_TOKEN.');
  const pending = Number(info.pending_update_count) || 0;
  if (polling) {
    if (info.url) {
      return fail(name, `TELEGRAM_POLLING=true but the bot still has a webhook (${originOf(info.url)}); getUpdates will get 409`,
        'Remove the webhook with the Bot API deleteWebhook, or set TELEGRAM_POLLING=false.');
    }
    return pending > 5
      ? warn(name, `polling, ${pending} updates pending`, 'Wait for the bridge to process them and run again.')
      : ok(name, `polling, no webhook, pending updates=${pending}`);
  }
  if (!info.url) {
    return fail(name, 'TELEGRAM_POLLING=false but no webhook is registered', 'Run `npm run tg:set-webhook`.');
  }
  if (!/\/webhook\/telegram\/?$/.test(info.url) || (publicUrl && originOf(info.url) !== publicUrl)) {
    return fail(name, `the webhook points to ${originOf(info.url)} (path or domain does not match)`,
      'Fix TELEGRAM_WEBHOOK_URL, then run `npm run tg:set-webhook`.');
  }
  if (info.last_error_date && now - info.last_error_date * 1000 < 60 * 60 * 1000) {
    return warn(name, `the webhook had an error in the last hour: ${info.last_error_message}; pending updates=${pending}`,
      'Send a test message and run again.');
  }
  if (!secretConfigured) return warn(name, 'the webhook has no secret', 'Set TELEGRAM_WEBHOOK_SECRET.');
  return ok(name, `webhook ${originOf(info.url)}, pending updates=${pending}`);
}

// ---------------------------------------------------------------- Facebook

/** `token` is the result of facebook.checkToken(). */
function evaluateFacebook(token, { now, pageId, demoDate }) {
  const name = 'Facebook: Page token';
  const renew = 'Create a new Page token (a Page admin grants access again), update .env and restart the bridge.';
  if (!token.ok) {
    const reason = {
      missing: 'FB_PAGE_ACCESS_TOKEN is not set',
      invalid: 'the token has expired or was revoked',
      unreachable: 'cannot connect to the Graph API',
    }[token.status] || `Graph API error (code ${token.code || '?'})`;
    return fail(name, reason, token.status === 'unreachable' ? 'Check the network and run again.' : renew);
  }
  const limits = [['token', token.expiresAt], ['data access', token.dataAccessExpiresAt]]
    .filter(([, seconds]) => seconds > 0)
    .map(([label, seconds]) => ({ label, at: seconds * 1000, days: Math.floor((seconds * 1000 - now) / DAY_MS) }));
  if (!limits.length) {
    return warn(name, 'the token is valid but its expiry cannot be read', 'Run `npm run fb:check` and check the token in the Meta Access Token Debugger.');
  }
  const parts = limits.map((l) => `${l.label} expires in ${l.days} days (on ${formatDate(l.at)})`);
  if (!token.expiresAt) parts.unshift('token does not expire');
  const detail = parts.join(', ');
  const soonest = limits.reduce((a, b) => (a.at < b.at ? a : b));
  if (soonest.at <= now) return fail(name, detail, renew);
  const demoEnd = demoDate ? Date.parse(`${demoDate}T23:59:59`) : NaN;
  if (soonest.at <= demoEnd) return fail(name, `${detail}; expires before the demo date ${demoDate}`, renew);
  if (soonest.days < TOKEN_WARN_DAYS) return warn(name, detail, renew);
  if (pageId && /^\d+$/.test(pageId) && token.pageId !== pageId) {
    return warn(name, `${detail}; the token belongs to a Page other than FB_PAGE_ID`, 'Check which token is in use.');
  }
  return ok(name, detail);
}

// ---------------------------------------------------------------- AI

async function checkAi(fetchImpl, env) {
  const name = 'AI auto-reply';
  if (env.AI_ENABLED !== 'true') return warn(name, 'disabled; the AI part of the demo will not run', 'Set AI_ENABLED=true and restart the bridge.');
  if (!env.AI_API_KEY) return fail(name, 'AI is enabled but AI_API_KEY is missing', 'Fill in AI_API_KEY in .env.');
  const base = trimUrl(env.AI_BASE_URL) || 'https://api.openai.com/v1';
  const res = await getJson(fetchImpl, `${base}/models`, { Authorization: `Bearer ${env.AI_API_KEY}` }).catch(() => null);
  if (!res) return fail(name, 'cannot connect to the AI server', 'Check the network and AI_BASE_URL.');
  if (res.status === 401 || res.status === 403) return fail(name, `API key rejected (HTTP ${res.status})`, 'Replace AI_API_KEY.');
  if (!res.ok) return warn(name, `GET /models returned HTTP ${res.status}`, 'Ask the bot a test question to be sure.');
  const admin = env.ADMIN_API_KEY ? '' : '; ADMIN_API_KEY is not set, so documents cannot be uploaded';
  const detail = `API key accepted, model ${env.AI_MODEL || 'gpt-4o-mini'}${admin}`;
  return admin ? warn(name, detail, 'Set ADMIN_API_KEY to upload documents for Messenger customers.') : ok(name, detail);
}

// ---------------------------------------------------------------- Windows power

/**
 * `powercfg /query ... <setting>` is translated on non-English Windows, so read
 * only the numbers: the last two hex values are the AC and DC settings.
 */
function parsePowercfg(text) {
  const values = String(text || '').match(/0x[0-9a-fA-F]{8}/g) || [];
  if (values.length < 2) return null;
  const [ac, dc] = values.slice(-2).map((v) => Number(v));
  return { ac, dc };
}

function evaluateSleep(standby, hibernate, { onBattery } = {}) {
  const name = 'Windows: no sleep on AC power';
  const fix = 'Settings > System > Power > Screen and sleep: choose "Never" when plugged in (or run `powercfg /change standby-timeout-ac 0` and `powercfg /change hibernate-timeout-ac 0`).';
  if (!standby) return warn(name, 'cannot read powercfg', fix);
  if (standby.ac !== 0) return fail(name, `the laptop sleeps after ${Math.round(standby.ac / 60)} min on AC power`, fix);
  if (hibernate && hibernate.ac !== 0) {
    return warn(name, `sleep is off, but it hibernates after ${Math.round(hibernate.ac / 60)} min`, fix);
  }
  if (onBattery) return warn(name, 'sleep on AC power is off, but the laptop is on battery', 'Plug in the charger.');
  return ok(name, 'sleep on AC power is off');
}

const processQuery = (port) => [
  "$ProgressPreference = 'SilentlyContinue'",
  "$p = @(Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' | Select-Object ProcessId, ParentProcessId, CommandLine)",
  `$l = @(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)`,
  '$b = @(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -ExpandProperty BatteryStatus)',
  '[pscustomobject]@{ processes = $p; listeners = $l; battery = $b } | ConvertTo-Json -Depth 4 -Compress',
].join('; ');

function parseProcessQuery(text) {
  const data = JSON.parse(String(text).trim());
  const list = (value) => [].concat(value || []);
  return {
    processes: list(data.processes).map((p) => ({ pid: p.ProcessId, parentPid: p.ParentProcessId, commandLine: p.CommandLine })),
    listeners: list(data.listeners).map(Number),
    // Win32_Battery.BatteryStatus 1 = discharging.
    onBattery: list(data.battery).includes(1),
  };
}

// ---------------------------------------------------------------- Runner

const run = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
    (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

/** The bridge's token checks log their own lines; keep the report clean. */
async function quietly(task) {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try {
    return await task();
  } finally {
    Object.assign(console, saved);
  }
}

async function runChecks({ env = process.env, fetchImpl = fetch, exec = run, platform = process.platform, now = Date.now() } = {}) {
  // Required here, after .env is loaded: the config is read at require time.
  const facebook = require('../src/platforms/facebook');
  const telegram = require('../src/platforms/telegram');
  const { API, ENV, DEFAULTS } = require('../src/constants/config');

  const polling = env.TELEGRAM_POLLING === 'true';
  const results = [];

  let containers = [];
  try {
    containers = parseDockerPs(await exec('docker', ['ps', '-a', '--format', '{{json .}}']));
    results.push(...evaluateContainers(containers));
  } catch {
    results.push(fail('Docker', 'cannot run `docker ps`', 'Open Docker Desktop and wait until it shows Running.'));
  }

  const port = resolveBridgePort(env, containers, DEFAULTS.port);
  const rocketChatUrl = resolveRocketChatUrl(env, containers);

  const info = await getJson(fetchImpl, `${rocketChatUrl}/api/info`).catch(() => null);
  results.push(info && info.ok
    ? ok('Rocket.Chat', `${rocketChatUrl} answers, version ${(info.body && info.body.version) || '?'}`)
    : fail('Rocket.Chat', `${rocketChatUrl} does not answer`, 'Check the rocketchat container; the first start takes 1-3 minutes.'));

  const healthRes = await getJson(fetchImpl, `http://127.0.0.1:${port}/health`).catch(() => null);
  const health = healthRes && healthRes.ok && isBridgeHealth(healthRes.body) ? healthRes.body : null;
  results.push(evaluateHealth(health, { now, telegramPolling: polling, hasTelegram: Boolean(env.TELEGRAM_BOT_TOKEN) }));

  let machine = null;
  if (platform === 'win32') {
    machine = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', processQuery(port)])
      .then(parseProcessQuery).catch(() => null);
  }
  results.push(machine
    ? evaluateBridgeProcesses({ ...machine, port, containers })
    : (bridgeContainers(containers).length
      ? evaluateBridgeProcesses({ processes: [], listeners: [], port, containers })
      : warn('Exactly one bridge process', 'cannot read the process list (Windows only)', 'Check in Task Manager.')));

  const tunnel = await checkTunnel(fetchImpl, env, port);
  results.push(tunnel.result);

  if (!env.TELEGRAM_BOT_TOKEN) {
    results.push(fail('Telegram: bot token', 'TELEGRAM_BOT_TOKEN is not set', 'Fill in the token in .env.'));
  } else {
    const token = await quietly(() => telegram.checkToken());
    results.push(token.ok
      ? ok('Telegram: bot token', `getMe succeeded, bot @${token.username}`)
      : fail('Telegram: bot token', token.status === 'unreachable' ? 'cannot connect to Telegram' : 'the token is wrong or was revoked',
        'Check the network, or get a new token from BotFather.'));
    const hook = await getJson(fetchImpl, `${API.telegram.baseUrl}/bot${ENV.telegramBotToken}/getWebhookInfo`).catch(() => null);
    results.push(evaluateTelegramMode(hook && hook.body && hook.body.ok ? hook.body.result : null, {
      polling,
      publicUrl: configuredPublicUrl(env) || tunnel.url,
      secretConfigured: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
      now,
    }));
  }

  const fbToken = await quietly(() => facebook.checkToken());
  results.push(evaluateFacebook(fbToken, { now, pageId: env.FB_PAGE_ID, demoDate: env.DEMO_DATE }));
  if (env.FB_PAGE_ACCESS_TOKEN && (!env.FB_VERIFY_TOKEN || !env.FB_APP_SECRET)) {
    results.push(warn('Facebook: webhook', 'FB_VERIFY_TOKEN or FB_APP_SECRET is missing', 'Fill them in .env.'));
  }
  const mocked = ['TELEGRAM_API_BASE_URL', 'FB_GRAPH_BASE_URL'].filter((key) => env[key]);
  if (mocked.length) {
    results.push(warn('Platform API addresses', `overridden by ${mocked.join(', ')}`, 'Remove these variables for the real demo (unless intended).'));
  }

  results.push(evaluateRcWebhook(health, { now, secretConfigured: Boolean(env.ROCKETCHAT_WEBHOOK_SECRET) }));

  const department = env.ROCKETCHAT_DEPARTMENT_ID
    ? `?department=${encodeURIComponent(env.ROCKETCHAT_DEPARTMENT_ID)}` : '';
  const livechat = await getJson(fetchImpl, `${rocketChatUrl}/api/v1/livechat/config${department}`).catch(() => null);
  results.push(evaluateAgents(livechat && livechat.ok && livechat.body ? livechat.body.config : null));

  results.push(await checkAi(fetchImpl, env));
  results.push(await checkRag(fetchImpl, env, containers));

  if (platform === 'win32') {
    const query = (setting) => exec('powercfg', ['/query', 'SCHEME_CURRENT', 'SUB_SLEEP', setting])
      .then(parsePowercfg).catch(() => null);
    results.push(evaluateSleep(await query('STANDBYIDLE'), await query('HIBERNATEIDLE'), machine || {}));
  } else {
    results.push(warn('Windows: no sleep on AC power', 'skipped, not Windows'));
  }
  return results;
}

/** Last line of defence: never print a configured secret, wherever it came from. */
function redact(text, env) {
  return Object.entries(env)
    .filter(([key, value]) => /TOKEN|SECRET|KEY|PASSWORD|HASH/i.test(key) && String(value).length >= 6)
    .reduce((out, [, value]) => out.split(value).join('***'), String(text));
}

function evaluateRag(env, { containers = [], modelsResponse = null } = {}) {
  const name = 'Cloud RAG';
  if (env.RAG_ENABLED !== 'true') return ok(name, 'disabled (RAG_ENABLED=false)');
  const required = [
    'RAG_DATABASE_URL',
    'RAG_SUPABASE_URL',
    'RAG_SUPABASE_SECRET_KEY',
    'RAG_EMBEDDING_BASE_URL',
    'RAG_EMBEDDING_MODEL',
  ];
  const missing = required.filter((key) => !String(env[key] || '').trim());
  if (missing.length) {
    return fail(name, `missing variables: ${missing.join(', ')}`, 'Fill in the RAG_* variables in .env (see docs/rag.md).');
  }
  const { isAllowedUrl } = require('../src/knowledge/rag/embeddings');
  const baseUrl = trimUrl(env.RAG_EMBEDDING_BASE_URL);
  const model = String(env.RAG_EMBEDDING_MODEL).trim();
  const allowInsecureHttp = env.RAG_EMBEDDING_ALLOW_HTTP === 'true';
  try {
    if (!isAllowedUrl(baseUrl, { allowInsecureHttp })) {
      return fail(name, `RAG_EMBEDDING_BASE_URL is not allowed (${baseUrl})`,
        'Use HTTPS for an external service, or ollama/localhost, or set RAG_EMBEDDING_ALLOW_HTTP=true.');
    }
  } catch {
    return fail(name, 'RAG_EMBEDDING_BASE_URL is not a valid URL', 'Check the embedding URL in .env.');
  }
  const host = new URL(baseUrl).hostname.toLowerCase();
  if (host === 'ollama') {
    const running = containers.find((c) => c.state === 'running' && imageName(c.image) === 'ollama');
    if (!running) {
      return fail(name, `embedding points to http://ollama but the ollama container is not running`,
        'Run `docker compose --profile rag-ollama up -d` to start Ollama and pull the model.');
    }
    return ok(name, `namespace=${env.RAG_NAMESPACE || 'default'}, model=${model}, container ${running.name} is running`);
  }
  if (!modelsResponse) {
    return warn(name, `cannot call ${baseUrl}/models`, 'Check that the embedding service is running.');
  }
  if (modelsResponse.status === 401 || modelsResponse.status === 403) {
    return fail(name, 'RAG_EMBEDDING_API_KEY was rejected', 'Check RAG_EMBEDDING_API_KEY in .env.');
  }
  const list = Array.isArray(modelsResponse.body && modelsResponse.body.data)
    ? modelsResponse.body.data.map((m) => String(m && m.id || ''))
    : [];
  if (list.length > 0 && !list.some((id) => id === model || id.startsWith(`${model}:`))) {
    return warn(name, `the embedding service does not list model "${model}"`, `Pull or pick model "${model}" (for example: ollama pull ${model}).`);
  }
  return ok(name, `namespace=${env.RAG_NAMESPACE || 'default'}, model=${model}`);
}

async function checkRag(fetchImpl, env, containers) {
  if (env.RAG_ENABLED !== 'true') return evaluateRag(env);
  const baseUrl = trimUrl(env.RAG_EMBEDDING_BASE_URL);
  let host = '';
  try { host = new URL(baseUrl).hostname.toLowerCase(); } catch { /* handled in evaluateRag */ }
  if (!baseUrl || host === 'ollama') return evaluateRag(env, { containers });
  const headers = env.RAG_EMBEDDING_API_KEY ? { Authorization: `Bearer ${env.RAG_EMBEDDING_API_KEY}` } : {};
  const modelsResponse = await getJson(fetchImpl, `${baseUrl}/models`, headers).catch(() => null);
  return evaluateRag(env, { containers, modelsResponse });
}

function formatReport(results, env = {}) {
  const label = { ok: '[OK]   ', warn: '[WARN] ', fail: '[FAIL] ' };
  const lines = results.map((r) => {
    const line = `${label[r.level]} ${r.name}: ${r.detail}`;
    return r.level !== 'ok' && r.fix ? `${line}\n         -> ${r.fix}` : line;
  });
  const count = (level) => results.filter((r) => r.level === level).length;
  lines.push('', `Result: ${count('ok')} OK, ${count('warn')} WARN, ${count('fail')} FAIL.`,
    count('fail') ? 'NOT ready for the demo: fix the FAIL items and run again.' : 'Ready for the demo (review any WARN items).');
  return redact(lines.join('\n'), env);
}

async function main() {
  require('dotenv').config({ path: process.env.DOTENV_CONFIG_PATH || path.join(ROOT, '.env') });
  const results = await runChecks();
  console.log(`PRE-DEMO CHECK - ${new Date().toLocaleString('en-GB')}\n`);
  console.log(formatReport(results, process.env));
  process.exitCode = results.some((r) => r.level === 'fail') ? 1 : 0;
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(redact(`[FAIL] demo:check stopped on an error: ${err.message}`, process.env));
      process.exitCode = 1;
    })
    // Keep-alive sockets must not delay the exit.
    .finally(() => setTimeout(() => process.exit(), 200).unref());
}

module.exports = {
  configuredPublicUrl,
  evaluateAgents,
  evaluateBridgeProcesses,
  evaluateContainers,
  evaluateFacebook,
  evaluateHealth,
  evaluateRag,
  evaluateRcWebhook,
  evaluateSleep,
  evaluateTelegramMode,
  evaluateTunnel,
  formatReport,
  isBridgeCommand,
  isBridgeHealth,
  parseDockerPs,
  parsePowercfg,
  parseProcessQuery,
  publishedHostPort,
  resolveBridgePort,
  resolveRocketChatUrl,
  runChecks,
};
