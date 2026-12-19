/**
 * Shared pipeline for customer media: download from the platform, upload into
 * the Rocket.Chat room, and on failure tell the customer and the agent.
 * Used by the Telegram, Facebook and Zalo inbound handlers.
 */

const rocketchat = require('../rocketchat/rocketchat');
const { ensureRocketChatRoom } = require('./rocketchatRoom');
const { rateLimiter } = require('../runtime');
const { MESSAGES } = require('../constants/messages');
const inbound = require('../core/inboundRetries');

/**
 * @param {object} o
 * @param {string} o.platform       'telegram' | 'facebook' | 'zalo' (log prefix and room key)
 * @param {string|number} o.userId  platform user id
 * @param {string} o.roomName       visitor display name for a new room
 * @param {string} o.type           media type, for logs and the agent status line
 * @param {string} o.origin         log fragment, e.g. `from chat 123`
 * @param {string} o.filename       name used until the download supplies one
 * @param {() => Promise<{buffer: Buffer, filename?: string, mimeType?: string}>} o.download
 * @param {(err: Error) => boolean} o.isTooLarge
 * @param {(text: string) => Promise<unknown>} o.sendNotice  message to the customer
 * @param {{tooLarge: string, failed: string}} o.notices     customer-facing texts
 * @param {(filename: string, reason: string) => string} o.statusMessage  agent-facing line
 * @param {(roomId: string) => Promise<unknown>} [o.afterUpload]  receives the room that accepted the file
 * @param {boolean} [o.rethrow]     rethrow non-"too large" errors after reporting
 */
async function relayMediaToRocketChat(o) {
  // Files count against the same per-customer limit as text.
  const customer = `${o.platform}:${o.userId}`;
  const limit = await inbound.once('ratelimit', () => rateLimiter.check(customer, inbound.sentAt()));
  if (!limit.allowed) {
    console.warn(`[ratelimit] Dropping ${o.type} ${o.origin}.`);
    if (limit.notify) {
      try {
        await o.sendNotice(MESSAGES.routing.rateLimited);
      } catch (err) {
        console.error(`[${o.platform}] Failed to send rate-limit notice:`, err.message);
      }
    }
    return;
  }

  let filename = o.filename;
  let gaveUp = false;
  try {
    // A retry of the caption must not upload the file again.
    const uploadedRoomId = await inbound.once('upload', async () => {
      const downloaded = await o.download();
      filename = downloaded.filename || filename;
      try {
        const { visitorToken, roomId } = await ensureRocketChatRoom(o.platform, o.userId, o.roomName);
        const delivered = await rocketchat.uploadLivechatFile(visitorToken, roomId, {
          filename,
          buffer: downloaded.buffer,
          mimeType: downloaded.mimeType,
        });
        return delivered?.roomId ?? roomId;
      } catch (err) {
        // Only Rocket.Chat failures wait; the file is downloaded again then.
        ({ gaveUp } = await inbound.keepForRetry(err, () => o.sendNotice(MESSAGES.routing.delayed)));
        throw err;
      }
    });
    if (o.afterUpload) await o.afterUpload(uploadedRoomId);
  } catch (err) {
    if (err instanceof inbound.RetryLaterError) throw err;
    console.error(`[${o.platform}] Failed to handle ${o.type} ${o.origin}:`, err.message);
    const tooLarge = o.isTooLarge(err);
    try {
      await o.sendNotice(tooLarge ? o.notices.tooLarge : o.notices.failed);
    } catch (sendErr) {
      console.error(`[${o.platform}] Failed to send ${o.type} error notice:`, sendErr.message);
    }
    try {
      const { visitorToken, roomId } = await ensureRocketChatRoom(o.platform, o.userId, o.roomName);
      await rocketchat.sendMessageToRocketChat(visitorToken, roomId, o.statusMessage(filename, err.message));
    } catch (roomErr) {
      console.error(`[rocketchat] Failed to log ${o.type} upload error:`, roomErr.message);
    }
    // After giving up the message is dropped, not handed back for more attempts.
    if (o.rethrow && !tooLarge && !gaveUp) throw err;
  }
}

module.exports = { relayMediaToRocketChat };
