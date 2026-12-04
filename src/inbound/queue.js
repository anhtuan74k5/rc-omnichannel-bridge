/**
 * The per-customer task queue behind the webhooks that are acknowledged first
 * (Messenger, Zalo).
 */

const mapping = require('../core/mapping');
const inbound = require('../core/inboundRetries');
// One queue for all of them; the keys carry the platform, and shutdown drains it.
const { facebookQueue: inboundQueue, facebookInFlight: inFlight, rateLimiter } = require('../runtime');

let sequence = 0;

/**
 * Queue one message part. Parts of the same customer run in order; different
 * customers run in parallel. A part already seen (the platform redelivers a
 * webhook it considers unanswered) is dropped, also across restarts. While
 * Rocket.Chat is unavailable a part is retried here, and later ones wait.
 */
function enqueueInboundTask(platform, userId, dedupeKey, task) {
  const id = dedupeKey ? `${platform}:${userId}:${dedupeKey}` : null;
  if (id) {
    const entry = mapping.getOrCreate(platform, userId);
    if (inFlight.has(id) || mapping.hasProcessedInbound(entry, dedupeKey)) {
      console.log(`[${platform}] Duplicate delivery ignored.`);
      return;
    }
    inFlight.add(id);
  }

  const queuedAt = Date.now();
  const customer = `${platform}:${userId}`;
  sequence += 1;
  const job = inbound.createJob(customer, dedupeKey || `queued-${sequence}`);
  // A message that has to wait counts against the rate limit when it arrives,
  // not when the whole backlog is delivered at once.
  if (inbound.isWaiting(customer)) inbound.onArrival(job, 'ratelimit', () => rateLimiter.check(customer));
  inboundQueue.enqueue(customer, async () => {
    try {
      console.log(`[timing] ${platform}:${userId} queue-wait=${Date.now() - queuedAt}ms`);
      await inbound.runUntilDone(job, task);
    } finally {
      if (id) {
        inFlight.delete(id);
        mapping.markInboundProcessed(mapping.getOrCreate(platform, userId), dedupeKey);
      }
    }
  });
}

module.exports = { enqueueInboundTask };
