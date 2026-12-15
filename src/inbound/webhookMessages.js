/**
 * Messenger and Zalo messages as plain data: what is saved while one waits, how
 * its task is built, and how saved ones are queued again after a restart.
 */

const mapping = require('../core/mapping');
const { CHANNELS } = require('../constants/config');
const { forwardToRocketChat } = require('./forwardToRocketChat');
const { handleFacebookAttachment } = require('./facebook');
const { handleZaloAttachment } = require('./zalo');
const { enqueueInboundTask } = require('./queue');

const PLATFORMS = {
  [CHANNELS.facebook]: {
    roomName: (userId) => `FB ${userId}`,
    attachment: handleFacebookAttachment,
  },
  [CHANNELS.zalo]: {
    roomName: (userId) => `Zalo ${userId}`,
    attachment: handleZaloAttachment,
  },
};

/** Only what is needed to forward the attachment again: where it is, never its bytes. */
function describeAttachment(attachment) {
  const { type, title, payload } = attachment || {};
  const { url, name, coordinates } = payload || {};
  // Unset fields disappear when the entry is saved.
  return { type, title, payload: { url, name, coordinates } };
}

function taskFor(platform, userId, message) {
  const { roomName, attachment } = PLATFORMS[platform];
  if (message.attachment) return () => attachment(userId, message.attachment);
  return () => forwardToRocketChat(platform, userId, roomName(userId), message.text);
}

function enqueue(platform, userId, key, message) {
  enqueueInboundTask(platform, userId, key, taskFor(platform, userId, message), { message });
}

const enqueueText = (platform, userId, meta, text) =>
  enqueue(platform, userId, meta && meta.key, { text });

const enqueueAttachment = (platform, userId, meta, attachment) =>
  enqueue(platform, userId, meta && meta.key, { attachment: describeAttachment(attachment) });

/** Queue what was still waiting when the bridge stopped, in its old order. */
function resumePendingInbound() {
  let resumed = 0;
  for (const entry of mapping.getEntriesWithPendingInbound()) {
    const { platform, platformUserId } = entry;
    if (!PLATFORMS[platform]) continue;
    for (const record of [...entry.pendingInbound]) {
      if (!record || !record.message) continue;
      enqueueInboundTask(platform, platformUserId, record.key,
        taskFor(platform, platformUserId, record.message), { restored: record });
      resumed += 1;
    }
  }
  if (resumed > 0) console.log(`[startup] Resuming ${resumed} waiting customer message(s).`);
  return resumed;
}

module.exports = { enqueueText, enqueueAttachment, resumePendingInbound };
