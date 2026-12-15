/**
 * What an agent -> customer message that waits for a retry needs to resume after
 * a restart, saved on the customer's mapping entry:
 *   agentRetry     the retry state (message, room, attempts, since, next try)
 *   agentProgress  { messageId, textHash, partsSent, delivered }: what already
 *                  reached the customer
 * Only ids, counters and a hash are saved, never the text.
 */

const { createHash } = require('crypto');
const mapping = require('./mapping');
const { createDeliveryRetries } = require('./deliveryRetries');

const MAX_DELIVERED_FILES = 50;

const hashText = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 32);

function createAgentWaiting() {
  const retries = createDeliveryRetries();

  const saveRetry = (customer, entry) => {
    const state = retries.get(customer);
    if (state) mapping.update(entry, { agentRetry: { ...state } });
    else if (entry.agentRetry) mapping.update(entry, { agentRetry: undefined });
  };

  const progressOf = (entry, messageId) => {
    const progress = entry.agentProgress;
    return progress && progress.messageId === messageId ? progress : null;
  };
  const saveProgress = (entry, messageId, fields) => mapping.update(entry, {
    agentProgress: { ...progressOf(entry, messageId), messageId, ...fields },
  });

  return {
    /** Take over what was saved before a restart. */
    resume(customer, entry) {
      if (!retries.get(customer) && entry.agentRetry) retries.restore(customer, entry.agentRetry);
    },
    get: retries.get,
    isTooEarly: retries.isTooEarly,
    fail(customer, entry, details) {
      const result = retries.fail(customer, details);
      saveRetry(customer, entry);
      return result;
    },
    clear(customer, entry) {
      retries.clear(customer);
      saveRetry(customer, entry);
    },

    /** Parts of a long text already sent; 0 when the agent has edited it since. */
    partsSent(entry, messageId, text) {
      const progress = progressOf(entry, messageId);
      return progress && progress.textHash === hashText(text) ? progress.partsSent : 0;
    },
    savePartsSent: (entry, messageId, text, partsSent) =>
      saveProgress(entry, messageId, { textHash: hashText(text), partsSent }),
    /** Files of this message that need no further attempt. */
    delivered: (entry, messageId) => new Set((progressOf(entry, messageId) || {}).delivered || []),
    saveDelivered: (entry, messageId, sources) =>
      saveProgress(entry, messageId, { delivered: [...sources].slice(-MAX_DELIVERED_FILES) }),
    forgetProgress(entry, messageId) {
      if (progressOf(entry, messageId)) mapping.update(entry, { agentProgress: undefined });
    },
  };
}

module.exports = { createAgentWaiting, hashText };
