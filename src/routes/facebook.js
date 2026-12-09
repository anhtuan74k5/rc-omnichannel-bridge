const express = require('express');
const facebook = require('../platforms/facebook');
const { CHANNELS, ENV } = require('../constants/config');
const ragDb = require('../knowledge/rag/db');
const { enqueueText, enqueueAttachment } = require('../inbound/webhookMessages');

const router = express.Router();

router.get('/webhook/facebook', (req, res) => {
  facebook.handleVerify(req, res);
});

router.post('/webhook/facebook', (req, res) => {
  if (ragDb.enabled && !ENV.facebookAppSecret) return res.sendStatus(503);
  if (ENV.facebookAppSecret
    && !facebook.verifySignature(req.rawBody, req.get('X-Hub-Signature-256'))) {
    console.warn('[facebook] Rejected webhook with missing or invalid signature.');
    return res.sendStatus(401);
  }

  // Acknowledge at once: Meta retries after ~20 s, but AI and Rocket.Chat can be
  // slower than that. The real work continues in the per-customer queue.
  res.sendStatus(200);

  facebook.handleWebhook(
    req.body,
    (psid, text, meta) => enqueueText(CHANNELS.facebook, psid, meta, text),
    (psid, attachment, meta) => enqueueAttachment(CHANNELS.facebook, psid, meta, attachment)
  ).catch((err) => console.error('[facebook] Error handling webhook:', err.message));
});

module.exports = router;
