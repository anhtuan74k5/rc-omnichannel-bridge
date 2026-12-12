/**
 * Kiểm tra trước khi demo trên laptop Windows. Chỉ đọc, không đổi gì, không in
 * giá trị bí mật.
 *   npm run demo:check
 *
 * Đọc .env của dự án (hoặc file trong DOTENV_CONFIG_PATH). Biến tuỳ chọn:
 *   DEMO_PUBLIC_URL  địa chỉ ngrok cố định, ví dụ https://ten-cua-ban.ngrok-free.app
 *   DEMO_DATE        ngày demo YYYY-MM-DD; token Facebook phải còn hạn qua ngày này
 * Mã thoát: 1 khi có mục FAIL, ngược lại 0.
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
const dateVi = (ms) => new Date(ms).toLocaleDateString('vi-VN');

function ago(ms, now) {
  if (!ms) return 'chưa lần nào';
  const seconds = Math.max(0, Math.round((now - ms) / 1000));
  return seconds < 120 ? `${seconds} giây trước` : `${Math.round(seconds / 60)} phút trước`;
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
      return fail(name, found.length ? `container đang dừng (${found[0].name})` : 'không thấy container',
        'Mở Docker Desktop rồi chạy `docker compose start` trong thư mục chứa stack Rocket.Chat.');
    }
    const detail = `${running.name} - ${running.status}`;
    if (/unhealthy|starting/i.test(running.status || '')) {
      return warn(name, detail, 'Đợi 1-3 phút rồi chạy lại.');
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
  const name = 'Đúng một tiến trình bridge';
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
  const restart = 'Tắt mọi cửa sổ đang chạy bridge, rồi mở đúng một cửa sổ và chạy `npm run dev` (hoặc chạy duy nhất 1 container Docker).';
  const docker = bridgeContainers(containers);
  if (docker.length > 1) {
    return fail(name, `thấy ${docker.length} container bridge đang chạy (${docker.map((c) => c.name).join(', ')})`,
      'Dừng bớt để chỉ còn đúng 1 container bridge.');
  }
  if (docker.length === 1 && roots.length > 0) {
    return fail(name, `bridge đang chạy cả trên máy (PID ${roots.join(', ')}) lẫn trong Docker (${docker[0].name})`,
      `Tắt bản \`npm run dev\` trên máy hoặc chạy \`docker stop ${docker[0].name}\` để tránh trùng tin.`);
  }
  if (docker.length === 1) {
    const status = docker[0].status || 'running';
    if (/unhealthy|starting/i.test(status)) {
      return warn(name, `container Docker ${docker[0].name} (${status}), cổng ${port}`, 'Đợi container bridge healthy rồi chạy lại.');
    }
    return ok(name, `một bản trong Docker (${docker[0].name}), cổng ${port}`);
  }
  if (roots.length > 1) return fail(name, `thấy ${roots.length} bản bridge (PID ${roots.join(', ')})`, restart);
  if (!listeners.length) return fail(name, `không tiến trình nào đang nghe cổng ${port}`, 'Chạy `npm run dev` hoặc `docker compose up -d`.');
  if (!roots.length || !listeners.every((pid) => rootOf(pid) === roots[0])) {
    return fail(name, `cổng ${port} do tiến trình khác giữ (PID ${listeners.join(', ')})`, restart);
  }
  return ok(name, `một bản, PID ${listeners.join(', ')} nghe cổng ${port}`);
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
    return fail(name, 'bridge không trả lời đúng /health (chưa chạy hoặc đang gọi nhầm cổng)',
      'Kiểm tra `docker compose ps` (cổng BRIDGE_HOST_PORT, mặc định 3001) hoặc cửa sổ `npm run dev`.');
  }
  const rejected = Object.entries(health.credentialsRejectedAt || {}).filter(([, at]) => at).map(([p]) => p);
  const detail = [
    `phòng đang mở=${health.activeRooms}`,
    `chạy ${Math.round((health.uptimeSeconds || 0) / 60)} phút`,
    `hàng đợi Facebook=${health.facebookQueueDepth}`,
    `Rocket.Chat 429=${health.rocketChat429}`,
    `khách bị giới hạn=${health.customerRateLimited}`,
    `poll agent ${ago(health.lastAgentPollAt, now)}`,
    ...(telegramPolling ? [`poll Telegram ${ago(health.lastTelegramPollAt, now)}`] : []),
  ].join(', ');
  if (rejected.length) {
    return fail(name, `${detail}; token bị từ chối: ${rejected.join(', ')}`,
      'Thay token trong .env rồi khởi động lại bridge.');
  }
  if (telegramPolling && hasTelegram && health.uptimeSeconds > 60
    && now - (health.lastTelegramPollAt || 0) > 60000) {
    return warn(name, detail, 'Telegram polling đứng quá 60 giây; xem log bridge.');
  }
  if (health.facebookQueueDepth > 0) return warn(name, detail, 'Còn tin Facebook đang chờ; đợi rồi chạy lại.');
  return ok(name, detail);
}

function evaluateRcWebhook(health, { now, secretConfigured }) {
  const name = 'Webhook Rocket.Chat';
  const hook = health && health.rocketChatWebhook;
  if (!hook) return fail(name, 'không đọc được trạng thái (bridge chưa chạy?)', 'Sửa mục Bridge /health trước.');
  if (!hook.enabled) {
    const fix = 'Đặt ROCKETCHAT_WEBHOOK_SECRET trong .env, khớp Secret Token trong Rocket.Chat, rồi khởi động lại bridge.';
    return secretConfigured
      ? fail(name, 'bridge đang chạy chưa nhận secret', fix)
      : warn(name, 'đang tắt; chỉ dùng polling (chậm hơn)', fix);
  }
  const counts = `sự kiện=${hook.events}, bị từ chối=${hook.rejected}`;
  if (hook.rejected > 0 && !hook.events) {
    return fail(name, `mọi yêu cầu đều bị từ chối (${counts})`,
      'Secret Token trong Rocket.Chat khác ROCKETCHAT_WEBHOOK_SECRET.');
  }
  if (hook.alive) return ok(name, `đang sống, sự kiện cuối ${ago(hook.lastEventAt, now)} (${counts})`);
  return warn(name, `chưa/không còn sự kiện gần đây, sự kiện cuối ${ago(hook.lastEventAt, now)} (${counts})`,
    'Bình thường sau khi vừa khởi động. Gửi 1 tin thử từ agent rồi chạy lại; vẫn vậy thì kiểm tra Webhook URL.');
}

function evaluateAgents(config) {
  const name = 'Agent Omnichannel';
  if (!config) return fail(name, 'không đọc được cấu hình Livechat', 'Kiểm tra Rocket.Chat đã khởi động xong.');
  if (config.enabled === false) return fail(name, 'Omnichannel/Livechat đang tắt', 'Bật trong Administration > Omnichannel.');
  if (!config.online) {
    return fail(name, 'không có agent nào online và Available',
      'Đăng nhập Rocket.Chat bằng tài khoản agent, đặt trạng thái Online và bật nhận chat Omnichannel.');
  }
  return ok(name, 'có ít nhất một agent online');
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
  const restart = `Chạy \`ngrok http --url=<domain-cố-định> ${port}\`.`;
  if (!tunnels) {
    return {
      url: expected,
      result: expected ? null : fail(name, 'không đọc được API 127.0.0.1:4040 và chưa đặt DEMO_PUBLIC_URL', restart),
    };
  }
  const https = tunnels.filter((t) => String(t.public_url).startsWith('https://'));
  if (!https.length) return { url: '', result: fail(name, 'ngrok chạy nhưng không có tunnel https', restart) };
  const tunnel = expected ? https.find((t) => originOf(t.public_url) === expected) : https[0];
  if (!tunnel) {
    return {
      url: '',
      result: fail(name, `tunnel đang mở là ${https.map((t) => t.public_url).join(', ')}, không phải ${expected}`, restart),
    };
  }
  const addr = String((tunnel.config && tunnel.config.addr) || '');
  const target = (addr.match(/(\d+)\/?$/) || [])[1];
  if (target && Number(target) !== Number(port)) {
    return { url: '', result: fail(name, `tunnel trỏ vào cổng ${target}, bridge ở cổng ${port}`, restart) };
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
      result: fail(name, `${url}/health không trả lời ok (${health ? `HTTP ${health.status}` : 'không kết nối được'})`,
        'Kiểm tra mạng, cửa sổ ngrok và bridge.'),
    };
  }
  if (!expected) {
    return {
      url,
      result: warn(name, `${url} tới được bridge, nhưng chưa có địa chỉ cấu hình để đối chiếu`,
        'Thêm DEMO_PUBLIC_URL=<địa chỉ ngrok cố định> vào .env và so với Callback URL trên Meta.'),
    };
  }
  return { url, result: ok(name, `${url} tới được bridge`) };
}

// ---------------------------------------------------------------- Telegram

function evaluateTelegramMode(info, { polling, publicUrl, secretConfigured, now }) {
  const name = 'Telegram: chế độ nhận tin';
  if (!info) return fail(name, 'không gọi được getWebhookInfo', 'Kiểm tra mạng và TELEGRAM_BOT_TOKEN.');
  const pending = Number(info.pending_update_count) || 0;
  if (polling) {
    if (info.url) {
      return fail(name, `TELEGRAM_POLLING=true nhưng bot còn webhook (${originOf(info.url)}); getUpdates sẽ bị 409`,
        'Xoá webhook bằng Bot API deleteWebhook, hoặc đặt TELEGRAM_POLLING=false.');
    }
    return pending > 5
      ? warn(name, `polling, còn ${pending} update chờ`, 'Đợi bridge xử lý hết rồi chạy lại.')
      : ok(name, `polling, không có webhook, update chờ=${pending}`);
  }
  if (!info.url) {
    return fail(name, 'TELEGRAM_POLLING=false nhưng chưa đăng ký webhook', 'Chạy `npm run tg:set-webhook`.');
  }
  if (!/\/webhook\/telegram\/?$/.test(info.url) || (publicUrl && originOf(info.url) !== publicUrl)) {
    return fail(name, `webhook đang trỏ tới ${originOf(info.url)} (đường dẫn hoặc domain không khớp)`,
      'Sửa TELEGRAM_WEBHOOK_URL rồi chạy `npm run tg:set-webhook`.');
  }
  if (info.last_error_date && now - info.last_error_date * 1000 < 60 * 60 * 1000) {
    return warn(name, `webhook có lỗi trong 1 giờ qua: ${info.last_error_message}; update chờ=${pending}`,
      'Gửi tin thử rồi chạy lại.');
  }
  if (!secretConfigured) return warn(name, 'webhook không có secret', 'Đặt TELEGRAM_WEBHOOK_SECRET.');
  return ok(name, `webhook ${originOf(info.url)}, update chờ=${pending}`);
}

// ---------------------------------------------------------------- Facebook

/** `token` is the result of facebook.checkToken(). */
function evaluateFacebook(token, { now, pageId, demoDate }) {
  const name = 'Facebook: Page token';
  const renew = 'Tạo lại Page token (admin của Page cấp quyền lại), sửa .env, khởi động lại bridge.';
  if (!token.ok) {
    const reason = {
      missing: 'chưa đặt FB_PAGE_ACCESS_TOKEN',
      invalid: 'token hết hạn hoặc đã bị thu hồi',
      unreachable: 'không kết nối được Graph API',
    }[token.status] || `Graph API báo lỗi (code ${token.code || '?'})`;
    return fail(name, reason, token.status === 'unreachable' ? 'Kiểm tra mạng rồi chạy lại.' : renew);
  }
  const limits = [['token', token.expiresAt], ['quyền truy cập dữ liệu', token.dataAccessExpiresAt]]
    .filter(([, seconds]) => seconds > 0)
    .map(([label, seconds]) => ({ label, at: seconds * 1000, days: Math.floor((seconds * 1000 - now) / DAY_MS) }));
  if (!limits.length) {
    return warn(name, 'token hợp lệ nhưng không đọc được hạn', 'Chạy `npm run fb:check` và xem Access Token Debugger của Meta.');
  }
  const parts = limits.map((l) => `${l.label} còn ${l.days} ngày (đến ${dateVi(l.at)})`);
  if (!token.expiresAt) parts.unshift('token không hết hạn');
  const detail = parts.join(', ');
  const soonest = limits.reduce((a, b) => (a.at < b.at ? a : b));
  if (soonest.at <= now) return fail(name, detail, renew);
  const demoEnd = demoDate ? Date.parse(`${demoDate}T23:59:59`) : NaN;
  if (soonest.at <= demoEnd) return fail(name, `${detail}; hết hạn trước ngày demo ${demoDate}`, renew);
  if (soonest.days < TOKEN_WARN_DAYS) return warn(name, detail, renew);
  if (pageId && /^\d+$/.test(pageId) && token.pageId !== pageId) {
    return warn(name, `${detail}; token thuộc Page khác FB_PAGE_ID`, 'Kiểm tra lại token đang dùng.');
  }
  return ok(name, detail);
}

// ---------------------------------------------------------------- AI

async function checkAi(fetchImpl, env) {
  const name = 'AI trả lời tự động';
  if (env.AI_ENABLED !== 'true') return warn(name, 'đang tắt; phần demo AI sẽ không chạy', 'Đặt AI_ENABLED=true rồi khởi động lại bridge.');
  if (!env.AI_API_KEY) return fail(name, 'bật AI nhưng chưa có AI_API_KEY', 'Điền AI_API_KEY trong .env.');
  const base = trimUrl(env.AI_BASE_URL) || 'https://api.openai.com/v1';
  const res = await getJson(fetchImpl, `${base}/models`, { Authorization: `Bearer ${env.AI_API_KEY}` }).catch(() => null);
  if (!res) return fail(name, 'không kết nối được máy chủ AI', 'Kiểm tra mạng và AI_BASE_URL.');
  if (res.status === 401 || res.status === 403) return fail(name, `API key bị từ chối (HTTP ${res.status})`, 'Thay AI_API_KEY.');
  if (!res.ok) return warn(name, `GET /models trả HTTP ${res.status}`, 'Hỏi thử bot một câu để chắc chắn.');
  const admin = env.ADMIN_API_KEY ? '' : '; chưa có ADMIN_API_KEY nên không upload tài liệu được';
  const detail = `API key được chấp nhận, model ${env.AI_MODEL || 'gpt-4o-mini'}${admin}`;
  return admin ? warn(name, detail, 'Đặt ADMIN_API_KEY nếu muốn nạp tài liệu cho khách Messenger.') : ok(name, detail);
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
  const name = 'Windows: không ngủ khi cắm sạc';
  const fix = 'Settings > System > Power > Screen and sleep: khi cắm sạc chọn "Never" (hoặc tự chạy `powercfg /change standby-timeout-ac 0` và `powercfg /change hibernate-timeout-ac 0`).';
  if (!standby) return warn(name, 'không đọc được powercfg', fix);
  if (standby.ac !== 0) return fail(name, `máy sẽ ngủ sau ${Math.round(standby.ac / 60)} phút khi cắm sạc`, fix);
  if (hibernate && hibernate.ac !== 0) {
    return warn(name, `sleep đã tắt, nhưng hibernate sau ${Math.round(hibernate.ac / 60)} phút`, fix);
  }
  if (onBattery) return warn(name, 'đã tắt sleep khi cắm sạc, nhưng máy đang chạy pin', 'Cắm sạc.');
  return ok(name, 'sleep khi cắm sạc đã tắt');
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
    results.push(fail('Docker', 'không chạy được `docker ps`', 'Mở Docker Desktop và đợi trạng thái Running.'));
  }

  const port = resolveBridgePort(env, containers, DEFAULTS.port);
  const rocketChatUrl = resolveRocketChatUrl(env, containers);

  const info = await getJson(fetchImpl, `${rocketChatUrl}/api/info`).catch(() => null);
  results.push(info && info.ok
    ? ok('Rocket.Chat', `${rocketChatUrl} trả lời, phiên bản ${(info.body && info.body.version) || '?'}`)
    : fail('Rocket.Chat', `${rocketChatUrl} không trả lời`, 'Kiểm tra container rocketchat; lần đầu khởi động mất 1-3 phút.'));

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
      : warn('Đúng một tiến trình bridge', 'không đọc được danh sách tiến trình (chỉ hỗ trợ Windows)', 'Tự kiểm tra bằng Task Manager.')));

  const tunnel = await checkTunnel(fetchImpl, env, port);
  results.push(tunnel.result);

  if (!env.TELEGRAM_BOT_TOKEN) {
    results.push(fail('Telegram: bot token', 'chưa đặt TELEGRAM_BOT_TOKEN', 'Điền token trong .env.'));
  } else {
    const token = await quietly(() => telegram.checkToken());
    results.push(token.ok
      ? ok('Telegram: bot token', `getMe thành công, bot @${token.username}`)
      : fail('Telegram: bot token', token.status === 'unreachable' ? 'không kết nối được Telegram' : 'token sai hoặc đã bị thu hồi',
        'Kiểm tra mạng / lấy token mới từ BotFather.'));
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
    results.push(warn('Facebook: webhook', 'thiếu FB_VERIFY_TOKEN hoặc FB_APP_SECRET', 'Điền đủ trong .env.'));
  }
  const mocked = ['TELEGRAM_API_BASE_URL', 'FB_GRAPH_BASE_URL'].filter((key) => env[key]);
  if (mocked.length) {
    results.push(warn('Địa chỉ API nền tảng', `đang bị đổi bởi ${mocked.join(', ')}`, 'Bỏ các biến này khi demo thật (trừ khi cố ý).'));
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
    results.push(warn('Windows: không ngủ khi cắm sạc', 'bỏ qua vì không phải Windows'));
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
  if (env.RAG_ENABLED !== 'true') return ok(name, 'đang tắt (RAG_ENABLED=false)');
  const required = [
    'RAG_DATABASE_URL',
    'RAG_SUPABASE_URL',
    'RAG_SUPABASE_SECRET_KEY',
    'RAG_EMBEDDING_BASE_URL',
    'RAG_EMBEDDING_MODEL',
  ];
  const missing = required.filter((key) => !String(env[key] || '').trim());
  if (missing.length) {
    return fail(name, `thiếu biến: ${missing.join(', ')}`, 'Điền đủ biến RAG_* trong .env (xem docs/rag.md).');
  }
  const { isAllowedUrl } = require('../src/knowledge/rag/embeddings');
  const baseUrl = trimUrl(env.RAG_EMBEDDING_BASE_URL);
  const model = String(env.RAG_EMBEDDING_MODEL).trim();
  const allowInsecureHttp = env.RAG_EMBEDDING_ALLOW_HTTP === 'true';
  try {
    if (!isAllowedUrl(baseUrl, { allowInsecureHttp })) {
      return fail(name, `RAG_EMBEDDING_BASE_URL không hợp lệ (${baseUrl})`,
        'Dùng HTTPS cho dịch vụ ngoài, hoặc dùng ollama/localhost, hoặc bật RAG_EMBEDDING_ALLOW_HTTP=true.');
    }
  } catch {
    return fail(name, 'RAG_EMBEDDING_BASE_URL không phải URL hợp lệ', 'Kiểm tra lại URL embedding trong .env.');
  }
  const host = new URL(baseUrl).hostname.toLowerCase();
  if (host === 'ollama') {
    const running = containers.find((c) => c.state === 'running' && imageName(c.image) === 'ollama');
    if (!running) {
      return fail(name, `embedding trỏ http://ollama nhưng container ollama không chạy`,
        'Chạy `docker compose --profile rag-ollama up -d` để bật Ollama và kéo model.');
    }
    return ok(name, `namespace=${env.RAG_NAMESPACE || 'default'}, model=${model}, container ${running.name} đang chạy`);
  }
  if (!modelsResponse) {
    return warn(name, `không gọi được ${baseUrl}/models`, 'Kiểm tra dịch vụ embedding đã bật chưa.');
  }
  if (modelsResponse.status === 401 || modelsResponse.status === 403) {
    return fail(name, 'RAG_EMBEDDING_API_KEY bị từ chối', 'Kiểm tra lại RAG_EMBEDDING_API_KEY trong .env.');
  }
  const list = Array.isArray(modelsResponse.body && modelsResponse.body.data)
    ? modelsResponse.body.data.map((m) => String(m && m.id || ''))
    : [];
  if (list.length > 0 && !list.some((id) => id === model || id.startsWith(`${model}:`))) {
    return warn(name, `dịch vụ embedding không liệt kê model "${model}"`, `Kéo/chọn đúng model "${model}" (VD: ollama pull ${model}).`);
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
  const label = { ok: '[OK]   ', warn: '[CHÚ Ý]', fail: '[FAIL] ' };
  const lines = results.map((r) => {
    const line = `${label[r.level]} ${r.name}: ${r.detail}`;
    return r.level !== 'ok' && r.fix ? `${line}\n         -> ${r.fix}` : line;
  });
  const count = (level) => results.filter((r) => r.level === level).length;
  lines.push('', `Kết quả: ${count('ok')} OK, ${count('warn')} chú ý, ${count('fail')} FAIL.`,
    count('fail') ? 'CHƯA sẵn sàng demo: sửa các mục FAIL rồi chạy lại.' : 'Sẵn sàng demo (đọc lại các mục CHÚ Ý nếu có).');
  return redact(lines.join('\n'), env);
}

async function main() {
  require('dotenv').config({ path: process.env.DOTENV_CONFIG_PATH || path.join(ROOT, '.env') });
  const results = await runChecks();
  console.log(`KIỂM TRA TRƯỚC DEMO - ${new Date().toLocaleString('vi-VN')}\n`);
  console.log(formatReport(results, process.env));
  process.exitCode = results.some((r) => r.level === 'fail') ? 1 : 0;
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(redact(`[FAIL] demo:check dừng vì lỗi: ${err.message}`, process.env));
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
