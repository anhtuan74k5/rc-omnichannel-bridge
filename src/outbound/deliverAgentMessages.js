/**
 * Agent -> customer delivery (shared by polling and the Rocket.Chat webhook).
 */

const mapping = require('../core/mapping');
const rocketchat = require('../rocketchat/rocketchat');
const conversationMemory = require('../knowledge/conversationMemory');
const facebook = require('../platforms/facebook');
const telegram = require('../platforms/telegram');
const zalo = require('../platforms/zalo');
const { ENV } = require('../constants/config');
const { MESSAGES } = require('../constants/messages');
const { dumpRocketChatMessage } = require('../lib/debugDump');
const { downloadRocketChatFile, isPermanentDownloadError } = require('../media/rocketchatFiles');
const { classifyDeliveryError } = require('../core/deliveryErrors');
const { createAgentWaiting, hashText } = require('../core/agentWaiting');
const { stripQuoteLinks } = require('../core/textFormat');
const { agentDeliveryQueue } = require('../runtime');
const { sendReplyToPlatform } = require('./sendReply');
const { sendAttachmentToPlatform, mediaDeliveryFailedMessage } = require('./sendAttachment');
const { alertCredentialsRejected, notifyDeliveryFailure } = require('./deliveryNotices');

// Which message each customer waits on; saved, so a restart continues from there.
const retries = createAgentWaiting();
const MAX_PROCESSED_MESSAGE_IDS = 200;
const MEDIA_PLATFORMS = new Set(['telegram', 'facebook', 'zalo']);

/** Rocket.Chat's own file name (already decoded) wins when it has an extension. */
function preferredFilename(rocketChatName, downloadedName) {
  const name = String(rocketChatName || '').trim();
  return /\.[A-Za-z0-9]{1,8}$/.test(name) ? name : (downloadedName || name);
}

/**
 * `moveCursor`: only a polled batch of the current room may advance the polling
 * cursor. A pushed message says nothing about the ones before it.
 */
function markMessageProcessed(entry, messageId, timestamp, { moveCursor = true } = {}) {
  const processedMessageIds = Array.isArray(entry.processedMessageIds)
    ? entry.processedMessageIds.filter((id) => id !== messageId)
    : [];
  if (messageId) processedMessageIds.push(messageId);
  entry.processedMessageIds = processedMessageIds.slice(-MAX_PROCESSED_MESSAGE_IDS);
  if (moveCursor) entry.lastMessageTimestamp = Math.max(entry.lastMessageTimestamp || 0, timestamp);
  mapping.update(entry, {
    lastMessageTimestamp: entry.lastMessageTimestamp,
    processedMessageIds: entry.processedMessageIds,
  });
}

// The id is saved to disk, so a message without one is named by a hash of its text.
const idOf = (msg) => msg._id || `${new Date(msg.ts).getTime()}:${hashText(msg.msg || '')}`;

/** The agent's own words, formatted for the platform. */
async function sendAgentText(entry, text, skipParts) {
  if (entry.platform === 'facebook') {
    // Messenger has no formatting or date entity: plain text, split at 2000.
    await facebook.sendAgentMessage(entry.platformUserId, text, { timeZone: ENV.timezone, skipParts });
  } else if (entry.platform === 'telegram') {
    // Agent text only: render Rocket.Chat Markdown (bold/italic/strike/code).
    await telegram.sendMessage(entry.platformUserId, text, { markdown: true, skipParts });
  } else if (entry.platform === 'zalo') {
    await zalo.sendAgentMessage(entry.platformUserId, text, { timeZone: ENV.timezone, skipParts });
  }
}

/**
 * Deliver agent messages (from polling or the Rocket.Chat webhook) to the
 * customer's platform. Runs one at a time per customer, and skips messages the
 * other path already delivered, so webhook + polling never send twice.
 * `complete` marks a polled batch, which holds every undelivered message; a
 * pushed batch must not overtake one that is still waiting for a retry.
 * `roomId` is the room the batch came from and `fetchedAt` when it was requested;
 * the customer may have moved on since.
 * Resolves `{ pending }`: true when a message is waiting for a retry.
 */
function deliverAgentMessages(entry, messages, closed = Boolean(messages.closed), {
  complete = false, roomId: batchRoomId = entry.roomId, fetchedAt = Infinity,
} = {}) {
  const customer = `${entry.platform}:${entry.platformUserId}`;
  return agentDeliveryQueue.enqueue(customer, async () => {
    const seen = new Set(entry.processedMessageIds || []);
    const newMessages = messages.filter((m) => !m._id || !seen.has(m._id));
    // A human answered: keep the AI quiet in this room for a while.
    if (newMessages.some((m) => (m.msg && m.msg !== 'connected') || rocketchat.extractAttachments(m).length > 0)) {
      mapping.update(entry, { agentActiveAt: Date.now() });
      conversationMemory.clear(entry.platform, entry.platformUserId);
    }

    retries.resume(customer, entry);
    const mark = (messageId, ts) => markMessageProcessed(entry, messageId, ts, {
      moveCursor: complete && entry.roomId === batchRoomId,
    });
    // Only the message being waited for may end its own wait.
    const settle = (id) => {
      const state = retries.get(customer);
      if (state && state.messageId === id) retries.clear(customer, entry);
    };
    const abandon = (id) => {
      retries.clear(customer, entry);
      retries.forgetProgress(entry, id);
    };

    const waiting = retries.get(customer);
    if (waiting && !newMessages.some((m) => idOf(m) === waiting.messageId)) {
      if (waiting.roomId !== entry.roomId) {
        // The customer is in a new room; tell the agent there. Without a room yet, keep it.
        if (entry.roomId) {
          abandon(waiting.messageId);
          await notifyDeliveryFailure(entry, 'tin nhắn của cuộc trò chuyện trước', 'phòng đã đổi trước khi gửi được');
        }
      } else if (batchRoomId === waiting.roomId) {
        // Sending a later message first would break the order. A poll requested
        // before the failure cannot say whether the message still exists.
        if (!complete || waiting.since >= fetchedAt) return { pending: true };
        abandon(waiting.messageId);
        if (messages.oldestTs > waiting.ts) {
          await notifyDeliveryFailure(entry, 'tin nhắn', 'tin đã trôi khỏi 100 tin gần nhất');
        } // otherwise it was deleted in Rocket.Chat
      }
    }

    let deliveryPending = false; // a message is waiting for a retry
    for (const msg of newMessages) {
      try {
        dumpRocketChatMessage(msg);
      } catch (err) {
        console.warn('[poll] Failed to dump message payload:', err.message);
      }

      const text = stripQuoteLinks(msg.msg);
      const ts = new Date(msg.ts).getTime();
      const messageId = msg._id;
      const id = idOf(msg);
      if (retries.isTooEarly(customer, id)) {
        deliveryPending = true;
        break;
      }
      const retryKey = `${customer}:${id}`;
      const attachments = rocketchat.extractAttachments(msg);
      const completed = retries.delivered(entry, id);
      const pendingAttachments = attachments.filter((attachment) => !completed.has(attachment.source));

      if (MEDIA_PLATFORMS.has(entry.platform)
        && attachments.length > 0 && text !== 'connected') {
        let attachmentFailed = false;
        for (const attachment of pendingAttachments) {
          try {
            const downloaded = await downloadRocketChatFile(attachment.source);
            await sendAttachmentToPlatform(entry.platform, entry.platformUserId, {
              ...attachment,
              buffer: downloaded.buffer,
              mimeType: downloaded.mimeType || attachment.mimeType,
              filename: preferredFilename(attachment.filename, downloaded.filename),
              size: downloaded.buffer.length,
            }, completed.size === 0 ? text : '');
            completed.add(attachment.source);
            retries.saveDelivered(entry, id, completed);
            settle(id);
          } catch (err) {
            console.error(`[poll] Failed to forward attachment ${attachment.filename} to ${entry.platform}:`, err.message);
            const failure = classifyDeliveryError(entry.platform, err);
            if (failure.kind === 'auth') alertCredentialsRejected(entry.platform, failure.reason);
            if (err.mediaDelivered) {
              // The file arrived; only the rest of a long caption did not.
              completed.add(attachment.source);
              retries.saveDelivered(entry, id, completed);
              settle(id);
              await notifyDeliveryFailure(entry, `phần còn lại của chú thích file "${attachment.filename}"`, failure.reason);
              continue;
            }
            const downloadFailed = isPermanentDownloadError(err);
            const permanent = downloadFailed || failure.kind === 'permanent';
            if (!permanent && !retries.fail(customer, entry, {
              key: `${retryKey}:${attachment.source}`, messageId: id, roomId: batchRoomId, ts,
            }).giveUp) {
              attachmentFailed = true;
              break;
            }
            // Given up: tell the agent and, once, the customer.
            // This file was carrying the message text, which must not go with it.
            if (completed.size === 0 && text) {
              try {
                await sendAgentText(entry, text);
              } catch (textErr) {
                console.error('[poll] Failed to send the text of a failed attachment:', textErr.message);
                await notifyDeliveryFailure(entry, 'tin nhắn', classifyDeliveryError(entry.platform, textErr).reason);
              }
            }
            completed.add(attachment.source);
            retries.saveDelivered(entry, id, completed);
            settle(id);
            await notifyDeliveryFailure(
              entry,
              `file "${attachment.filename}"`,
              downloadFailed ? 'không tải được file từ Rocket.Chat' : failure.reason
            );
            try {
              await sendReplyToPlatform(entry.platform, entry.platformUserId, mediaDeliveryFailedMessage(entry.platform, attachment.filename));
            } catch (noticeErr) {
              console.error('[poll] Failed to send attachment error notice:', noticeErr.message);
            }
          }
        }
        if (attachmentFailed) {
          deliveryPending = true;
          break; // later messages wait for this one
        }
        mark(messageId, ts);
        retries.forgetProgress(entry, id);
        continue;
      }

      if (!text || text === 'connected') {
        mark(messageId, ts);
        continue;
      }

      console.log(
        `[poll] New agent message in room ${entry.roomId} -> ${entry.platform}:${entry.platformUserId}`
      );

      // Long texts resume from the failed part; an edited one is sent again in full.
      const skipParts = retries.partsSent(entry, id, text);
      try {
        await sendAgentText(entry, text, skipParts);
        settle(id);
        mark(messageId, ts);
        retries.forgetProgress(entry, id);
      } catch (err) {
        console.error(`[poll] Failed to forward message ${msg._id} to ${entry.platform}:`, err.message);
        const failure = classifyDeliveryError(entry.platform, err);
        if (failure.kind === 'auth') alertCredentialsRejected(entry.platform, failure.reason);
        // Retrying cannot fix a blocked customer or a closed 24 h window.
        const permanent = failure.kind === 'permanent';
        // Saved before the retry state: a restart in between must not resend parts.
        if (!permanent && err.partsSent > 0) retries.savePartsSent(entry, id, text, err.partsSent);
        const attempt = permanent ? null : retries.fail(customer, entry, {
          key: retryKey, messageId: id, roomId: batchRoomId, ts,
        });
        if (permanent || attempt.giveUp) {
          console.error(`[poll] Giving up on message ${msg._id} (${failure.kind}) after ${attempt ? attempt.attempts : 1} attempt(s).`);
          retries.forgetProgress(entry, id);
          settle(id);
          mark(messageId, ts);
          await notifyDeliveryFailure(entry, 'tin nhắn', failure.reason);
        } else {
          deliveryPending = true;
          break;
        }
      }
    }

    // The agent closed the conversation and everything was delivered: stop
    // polling this room; the customer's next message opens a fresh one.
    // A late batch of an older room must not close the current one.
    if (closed && !deliveryPending && entry.roomId === batchRoomId) {
      // Webhook and polling can both report the close; only the first one
      // (the room is still set) tells the customer.
      const firstClose = Boolean(entry.roomId);
      mapping.update(entry, { roomId: null, ...rocketchat.roomStateReset() });
      conversationMemory.clear(entry.platform, entry.platformUserId);
      console.log(`[poll] Conversation closed by the agent for ${entry.platform}:${entry.platformUserId}.`);
      if (firstClose && ENV.conversationClosedNotice) {
        try {
          await sendReplyToPlatform(
            entry.platform,
            entry.platformUserId,
            ENV.conversationClosedMessage || MESSAGES.bridge.conversationClosed
          );
        } catch (err) {
          console.error('[poll] Failed to send the conversation-closed notice:', err.message);
        }
      }
    }
    return { pending: deliveryPending };
  });
}

module.exports = { deliverAgentMessages, markMessageProcessed };
