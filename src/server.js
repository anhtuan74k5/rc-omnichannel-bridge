/**
 * Startup: load state, log in to Rocket.Chat, start the polling loops and the
 * HTTP server, and drain queued work on shutdown.
 */

const mapping = require('./core/mapping');
const rocketchat = require('./rocketchat/rocketchat');
const facebook = require('./platforms/facebook');
const telegram = require('./platforms/telegram');
const ai = require('./knowledge/ai');
const conversationMemory = require('./knowledge/conversationMemory');
const ragDb = require('./knowledge/rag/db');
const ragEmbeddings = require('./knowledge/rag/embeddings');
const ragWorker = require('./knowledge/rag/worker');
const { statusMessage } = require('./knowledge/rag/answers');
const { ENV } = require('./constants/config');
const { app } = require('./app');
const { facebookQueue, agentDeliveryQueue, rcWebhook } = require('./runtime');
const { pollAgentMessages } = require('./outbound/pollAgentMessages');
const { pollTelegramUpdates } = require('./inbound/pollTelegram');
const { resumePendingInbound } = require('./inbound/webhookMessages');

const PORT = ENV.port;
const POLL_INTERVAL_MS = ENV.rocketChatPollIntervalMs;
const TELEGRAM_POLLING_ENABLED = ENV.telegramPollingEnabled;
const TELEGRAM_POLL_INTERVAL_MS = ENV.telegramPollIntervalMs;

function isAuthError(err) {
  const status = Number(err && err.status);
  return status === 401 || status === 403 || /\b(?:401|403|unauthorized)\b/i.test(String(err && err.message || ''));
}

async function loginAgentWithRetry({
  login = () => rocketchat.loginAgent(),
  maxAttempts = Math.max(1, Number(process.env.ROCKETCHAT_STARTUP_RETRIES || 15)),
  delayMs = Math.max(0, Number(process.env.ROCKETCHAT_STARTUP_RETRY_DELAY_MS ?? 3000)),
} = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await login();
    } catch (err) {
      if (attempt >= maxAttempts || isAuthError(err)) throw err;
      console.warn(`[startup] Rocket.Chat not ready (attempt ${attempt}/${maxAttempts}): ${err.message}. Retrying in ${Math.round(delayMs / 1000)}s...`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function start() {
  // Load persisted mapping and short-term AI conversation history.
  mapping.load();
  conversationMemory.load();

  // Verify required env vars are present. Use either a Personal Access Token
  // pair or username/password credentials for the Rocket.Chat agent.
  const hasPersonalAccessToken = process.env.ROCKETCHAT_AUTH_TOKEN && process.env.ROCKETCHAT_USER_ID;
  const required = hasPersonalAccessToken
    ? ['ROCKETCHAT_URL', 'ROCKETCHAT_AUTH_TOKEN', 'ROCKETCHAT_USER_ID']
    : ['ROCKETCHAT_URL', 'ROCKETCHAT_AGENT_USERNAME', 'ROCKETCHAT_AGENT_PASSWORD'];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length > 0) {
    console.error(`[startup] Missing required env vars: ${missing.join(', ')}`);
    process.exit(1);
  }

  if (ragDb.enabled) {
    try {
      await ragWorker.assertReady();
    } catch (error) {
      console.error('[startup] RAG is unavailable:', error.code || error.message);
      await ragDb.close();
      process.exit(1);
    }
  }

  // Pre-login the agent so the first webhook is fast. Retry transient startup
  // network errors so Docker cold boots do not crash-loop while Rocket.Chat starts.
  try {
    await loginAgentWithRetry();
  } catch (err) {
    console.error('[startup] Initial agent login failed:', err.message);
    console.error('[startup] Check ROCKETCHAT_URL / credentials and try again.');
    process.exit(1);
  }

  const stopRagWorker = ragDb.enabled
    ? ragWorker.start((chatId, status, filename) => telegram.sendMessage(chatId, statusMessage(status, filename)))
    : async () => true;

  // Messages saved before the last stop go first, ahead of new webhooks.
  resumePendingInbound();

  // Start the polling loop.
  const agentPollTimer = setInterval(pollAgentMessages, POLL_INTERVAL_MS);
  console.log(`[startup] Polling loop started (every ${POLL_INTERVAL_MS / 1000}s).`);
  console.log(`[startup] AI bot: ${ai.isEnabled() ? 'ENABLED' : 'disabled'}`);

  let telegramPollTimer = null;
  if (TELEGRAM_POLLING_ENABLED) {
    telegramPollTimer = setInterval(pollTelegramUpdates, TELEGRAM_POLL_INTERVAL_MS);
    console.log(`[startup] Telegram polling enabled (every ${TELEGRAM_POLL_INTERVAL_MS / 1000}s).`);
  } else if (!ENV.telegramWebhookSecret) {
    console.warn('[startup] TELEGRAM_WEBHOOK_SECRET is not set while Telegram polling is disabled; webhook requests are unauthenticated.');
  }


  const server = app.listen(PORT, () => {
    console.log(`[startup] Bridge server listening on port ${PORT}`);
    if (!ENV.facebookAppSecret) {
      console.warn('[startup] FB_APP_SECRET is not set; Facebook webhook signatures are NOT verified.');
    }
    console.log(`[startup] Facebook webhook:  http://localhost:${PORT}/webhook/facebook`);
    console.log(`[startup] Telegram webhook:  http://localhost:${PORT}/webhook/telegram`);
    if (ENV.zaloEnabled) {
      console.log(`[startup] Zalo webhook:      http://localhost:${PORT}/webhook/zalo (mock-tested only)`);
      if (!ENV.zaloAppId || !ENV.zaloOaSecretKey) {
        console.warn('[startup] ZALO_APP_ID / ZALO_OA_SECRET_KEY missing; every Zalo webhook will be rejected.');
      }
    }
    console.log(`[startup] Rocket.Chat webhook: ${rcWebhook.isEnabled() ? `http://localhost:${PORT}/webhook/rocketchat` : 'disabled (ROCKETCHAT_WEBHOOK_SECRET not set)'}`);
    if (ENV.adminApiKey) {
      console.log(`[startup] Admin documents UI: http://localhost:${PORT}/admin/documents`);
    }
    // Informational only: failures are logged, never fatal.
    facebook.checkToken().catch(() => {});
    telegram.checkToken().catch(() => {});
    if (ragDb.enabled) {
      ragEmbeddings.embed(['warmup'])
        .then(() => console.log('[startup] RAG embedding model warmed up.'))
        .catch(() => console.warn('[startup] RAG embedding warm-up skipped; will load on first query.'));
    }
  });

  // Let queued Facebook work finish before exiting so acknowledged messages
  // are not lost on a normal stop or restart.
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(agentPollTimer);
    if (telegramPollTimer) clearInterval(telegramPollTimer);
    console.log(`[shutdown] ${signal} received; draining ${facebookQueue.size()} queued task(s).`);
    server.close();
    const drained = (await Promise.all([
      facebookQueue.idle(10000),
      agentDeliveryQueue.idle(10000),
      stopRagWorker(10000),
    ])).every(Boolean);
    if (!drained) console.warn('[shutdown] Timed out; waiting messages are saved and resume on the next start.');
    await ragDb.close()?.catch(() => {});
    conversationMemory.close();
    mapping.close();
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = { loginAgentWithRetry, start };
