/**
 * Which agent message each customer is waiting on, and when to try it again.
 * Attempts are spaced further and further apart, and a message is dropped only
 * after enough attempts AND enough time, so a short outage loses nothing.
 * Kept in memory; a caller that has to survive a restart saves `get()` and gives
 * it back with `restore()`.
 */

const { ENV } = require('../constants/config');

const MAX_DELAY_MS = 60000;

function createDeliveryRetries({ now = Date.now } = {}) {
  const waiting = new Map(); // customer -> { key, messageId, roomId, ts, attempts, since, nextAt }

  /** Record a failed attempt; `giveUp` true means stop trying this message. */
  function fail(customer, { key, messageId, roomId, ts }) {
    const time = now();
    const previous = waiting.get(customer);
    const state = previous && previous.key === key
      ? previous
      : { key, messageId, roomId, ts, attempts: 0, since: time };
    state.attempts += 1;
    const delay = Math.min(ENV.rocketChatRetryBaseMs * (2 ** (state.attempts - 1)), MAX_DELAY_MS);
    state.nextAt = time + delay;
    const giveUp = state.attempts >= ENV.rocketChatMaxMessageRetries
      && time - state.since >= ENV.rocketChatRetryWindowMs;
    if (giveUp) waiting.delete(customer);
    else waiting.set(customer, state);
    return { giveUp, attempts: state.attempts };
  }

  return {
    fail,
    get: (customer) => waiting.get(customer),
    restore: (customer, state) => waiting.set(customer, { ...state }),
    clear: (customer) => waiting.delete(customer),
    isTooEarly: (customer, messageId) => {
      const state = waiting.get(customer);
      return Boolean(state) && state.messageId === messageId && now() < state.nextAt;
    },
  };
}

module.exports = { createDeliveryRetries };
