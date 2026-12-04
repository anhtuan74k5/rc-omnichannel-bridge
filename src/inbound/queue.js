/**
 * The per-customer task queue behind the webhooks that are acknowledged first
 * (Messenger, Zalo). The platform will not send those messages again, so each one
 * is saved on the customer's mapping entry until it has been handled.
 */

const { randomUUID } = require('crypto');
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
 *
 * `message` is a JSON description from which the task can be built again; with it
 * the part survives a restart. `restored` is a part that was saved before one.
 */
function enqueueInboundTask(platform, userId, dedupeKey, task, { message, restored } = {}) {
  const id = dedupeKey ? `${platform}:${userId}:${dedupeKey}` : null;
  if (id) {
    const entry = mapping.getOrCreate(platform, userId);
    if (inFlight.has(id) || mapping.hasProcessedInbound(entry, dedupeKey)) {
      console.log(`[${platform}] Duplicate delivery ignored.`);
      if (restored && !inFlight.has(id)) mapping.finishInbound(entry, restored);
      return;
    }
    inFlight.add(id);
  }

  const queuedAt = Date.now();
  const customer = `${platform}:${userId}`;
  sequence += 1;
  let record = restored || null;
  const job = inbound.createJob(customer, dedupeKey || `queued-${sequence}`, {
    saved: record,
    onProgress: () => {
      if (!record) return;
      Object.assign(record, inbound.snapshot(job));
      persist(platform, () => mapping.savePendingInbound(mapping.getOrCreate(platform, userId), record));
    },
  });
  if (restored) {
    // It arrived before the restart: a backlog must not hit the rate limit now.
    inbound.onArrival(job, 'ratelimit', () => ({ allowed: true }));
  } else {
    // A message that has to wait counts against the rate limit when it arrives,
    // not when the whole backlog is delivered at once.
    if (inbound.isWaiting(customer)) inbound.onArrival(job, 'ratelimit', () => rateLimiter.check(customer));
    if (message) {
      record = { id: randomUUID(), key: dedupeKey || null, message, ...inbound.snapshot(job) };
      persist(platform, () => {
        if (mapping.addPendingInbound(mapping.getOrCreate(platform, userId), record) > 0) {
          console.warn(`[${platform}] Too many waiting messages for ${customer}; the oldest will not survive a restart.`);
        }
      });
    }
  }
  inboundQueue.enqueue(customer, async () => {
    try {
      console.log(`[timing] ${platform}:${userId} queue-wait=${Date.now() - queuedAt}ms`);
      await inbound.runUntilDone(job, task);
    } finally {
      if (id) {
        inFlight.delete(id);
      }
      if (id || record) mapping.finishInbound(mapping.getOrCreate(platform, userId), record, dedupeKey);
    }
  });
}

/** A failed save is logged; the message is still delivered by this process. */
function persist(platform, write) {
  try {
    write();
  } catch (err) {
    console.error(`[${platform}] Could not save a waiting message:`, err.message);
  }
}

module.exports = { enqueueInboundTask };
