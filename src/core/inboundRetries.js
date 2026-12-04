/**
 * Customer -> Rocket.Chat messages that survive an outage. One "job" is one
 * customer message; while Rocket.Chat is unreachable it is attempted again with
 * the same growing pauses as agent messages. The caller keeps the customer's
 * later messages behind it (Telegram: the update offset; webhooks: their queue).
 * Kept in memory.
 */

const { AsyncLocalStorage } = require('async_hooks');
const { createDeliveryRetries } = require('./deliveryRetries');

// Nothing waiting and no failure for this long: the next failure is a new outage.
const OUTAGE_QUIET_MS = 2 * 60000;

const current = new AsyncLocalStorage();
const retries = createDeliveryRetries();
const outages = new Map(); // customer -> time of the last failure, once the customer was told

class RetryLaterError extends Error {
  constructor(cause) {
    super(cause ? cause.message : 'an earlier message of this customer is still waiting');
    this.name = 'RetryLaterError';
  }
}

/** Network errors, timeouts, 429 and 5xx; anything else will fail the same way again. */
function isTransientRocketChatError(error) {
  if (!error) return false;
  const status = Number(error.status);
  if (status) return status === 408 || status === 429 || status >= 500;
  return error.name === 'AbortError'
    || error.code === 'ECONNRESET'
    || (error.name === 'TypeError' && /fetch failed|terminated/i.test(error.message));
}

const createJob = (customer, key) => ({ customer, key: String(key), done: new Map() });

/** Run `step` once per message: a retry skips what already succeeded. */
async function once(name, step) {
  const job = current.getStore();
  if (!job) return step();
  if (!job.done.has(name)) job.done.set(name, await step());
  return job.done.get(name);
}

/** Do `step` now for a message that has to wait, as if it was handled on arrival. */
function onArrival(job, name, step) {
  if (!job.done.has(name)) job.done.set(name, step());
}

/**
 * Call from a catch around Rocket.Chat calls. Throws RetryLaterError when the
 * message must be kept; `tellCustomer` runs once per outage. Returns when the
 * caller should handle the error itself: `{ gaveUp: true }` after the retry
 * window, otherwise the error is not temporary or nobody can retry.
 */
async function keepForRetry(error, tellCustomer) {
  const job = current.getStore();
  if (!job || !isTransientRocketChatError(error)) return { gaveUp: false };
  const { giveUp, attempts } = retries.fail(job.customer, { key: job.key, messageId: job.key });
  const lastFailure = outages.get(job.customer);
  if (giveUp) {
    job.gaveUp = true;
    console.error(`[rocketchat] Giving up on a message from ${job.customer} after ${attempts} attempt(s): ${error.message}`);
    if (lastFailure) outages.set(job.customer, Date.now());
    return { gaveUp: true };
  }
  console.warn(`[rocketchat] Unavailable; keeping a message from ${job.customer} (attempt ${attempts}): ${error.message}`);
  const sameOutage = lastFailure && (attempts > 1 || Date.now() - lastFailure < OUTAGE_QUIET_MS);
  outages.set(job.customer, Date.now());
  if (!sameOutage) {
    try {
      await tellCustomer();
    } catch (noticeError) {
      outages.delete(job.customer);
      console.error(`[rocketchat] Failed to send the delay notice to ${job.customer}:`, noticeError.message);
    }
  }
  throw new RetryLaterError(error);
}

/** Resolves true when the message has to wait; other errors are thrown. */
async function attempt(job, task) {
  try {
    await current.run(job, task);
  } catch (error) {
    if (error instanceof RetryLaterError) return true;
    throw error;
  }
  const state = retries.get(job.customer);
  if (state && state.key === job.key) retries.clear(job.customer);
  // A message got through: the outage is over for this customer.
  if (!job.gaveUp) outages.delete(job.customer);
  return false;
}

/** Milliseconds until this message may be tried again. */
function delayFor(job) {
  const state = retries.get(job.customer);
  return state && state.key === job.key ? Math.max(0, state.nextAt - Date.now()) : 0;
}

/** For a queue that holds the customer's later messages: retry until done. */
async function runUntilDone(job, task) {
  while (await attempt(job, task)) {
    await new Promise((resolve) => setTimeout(resolve, delayFor(job)));
  }
}

module.exports = {
  RetryLaterError,
  attempt,
  createJob,
  delayFor,
  isTransientRocketChatError,
  isWaiting: (customer) => Boolean(retries.get(customer)),
  keepForRetry,
  onArrival,
  once,
  runUntilDone,
};
