const express = require('express');
const zalo = require('../platforms/zalo');
const { CHANNELS, ENV } = require('../constants/config');
const { enqueueText, enqueueAttachment } = require('../inbound/webhookMessages');

const router = express.Router();

router.post('/webhook/zalo', (req, res) => {
  if (!ENV.zaloEnabled) return res.sendStatus(404);
  if (!zalo.verifySignature(req.rawBody, req.get('X-ZEvent-Signature'), req.body && req.body.timestamp)) {
    console.warn('[zalo] Rejected webhook with missing or invalid signature.');
    return res.sendStatus(401);
  }
  // Acknowledge at once; the work continues in the per-customer queue.
  res.sendStatus(200);

  zalo.handleWebhook(
    req.body,
    (userId, text, meta) => enqueueText(CHANNELS.zalo, userId, meta, text),
    (userId, attachment, meta) => enqueueAttachment(CHANNELS.zalo, userId, meta, attachment)
  ).catch((err) => console.error('[zalo] Error handling webhook:', err.message));
});

module.exports = router;
