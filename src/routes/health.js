const express = require('express');
const mapping = require('../core/mapping');
const ragDb = require('../knowledge/rag/db');
const { ENV } = require('../constants/config');
const metrics = require('../core/metrics');
const { rateLimiter, facebookQueue, rcWebhook } = require('../runtime');

const router = express.Router();

router.get('/health', (req, res) => {
  const m = metrics.snapshot();
  res.json({
    status: 'ok',
    activeRooms: mapping.getActiveEntries().length,
    facebookQueueDepth: facebookQueue.size(),
    lastAgentPollAt: m.lastAgentPollAt || null,
    lastTelegramPollAt: m.lastTelegramPollAt || null,
    rocketChat429: m.rateLimited429,
    customerRateLimited: rateLimiter.limitedTotal(),
    credentialsRejectedAt: {
      facebook: m.facebookAuthRejectedAt || null,
      telegram: m.telegramAuthRejectedAt || null,
      zalo: m.zaloAuthRejectedAt || null,
    },
    facebookTokenConfigured: Boolean(ENV.facebookPageAccessToken),
    rocketChatWebhook: rcWebhook.status(),
    ai: {
      handled: m.aiHandled || 0,
      handoff: m.aiHandoff || 0,
      errors: m.aiErrors || 0,
    },
    rag: {
      enabled: ragDb.enabled,
      ...(ragDb.enabled ? { namespace: ragDb.namespace, embedFallbacks: m.ragEmbedFallbacks || 0 } : {}),
    },
    uptimeSeconds: Math.round((Date.now() - m.startedAt) / 1000),
  });
});

module.exports = router;
