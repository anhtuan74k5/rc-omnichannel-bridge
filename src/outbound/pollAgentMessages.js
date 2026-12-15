/**
 * Polling loop: forward agent messages to the correct platform.
 */

const mapping = require('../core/mapping');
const rocketchat = require('../rocketchat/rocketchat');
const ai = require('../knowledge/ai');
const conversationMemory = require('../knowledge/conversationMemory');
const { ENV } = require('../constants/config');
const { MESSAGES } = require('../constants/messages');
const { callsPerTick } = require('../rocketchat/pollScheduler');
const metrics = require('../core/metrics');
const { pollScheduler, rcWebhook } = require('../runtime');
const { deliverAgentMessages } = require('./deliverAgentMessages');
const { sendReplyToPlatform } = require('./sendReply');

const POLL_INTERVAL_MS = ENV.rocketChatPollIntervalMs;
let agentPollingInProgress = false;
let rocketChatPollingNotBefore = 0;

/**
 * When a human-agent / handoff session expires after AI_RESUME_AFTER_MINUTES,
 * reset its pause flags and notify the customer once that the conversation has
 * ended (so the next message starts fresh with the AI).
 */
async function notifyExpiredHumanSessions(now = Date.now()) {
  if (!ai.isEnabled() || ENV.aiResumeAfterMs <= 0) return 0;
  const expired = mapping.getActiveEntries().filter((entry) => {
    const last = Math.max(Number(entry.aiHandoffAt) || 0, Number(entry.agentActiveAt) || 0);
    return last > 0 && now - last >= ENV.aiResumeAfterMs;
  });
  let notified = 0;
  for (const entry of expired) {
    mapping.update(entry, { aiHandoffAt: 0, agentActiveAt: 0 });
    conversationMemory.clear(entry.platform, entry.platformUserId);
    console.log(`[ai] Human session timed out for ${entry.platform}:${entry.platformUserId}; returning to AI.`);
    if (!ENV.conversationClosedNotice) continue;
    try {
      await sendReplyToPlatform(
        entry.platform,
        entry.platformUserId,
        ENV.conversationClosedMessage || MESSAGES.bridge.conversationClosed
      );
      notified += 1;
    } catch (err) {
      console.error('[poll] Failed to send session-timeout closed notice:', err.message);
    }
  }
  return notified;
}

async function pollAgentMessages() {
  if (agentPollingInProgress) return;
  await notifyExpiredHumanSessions();
  if (Date.now() < rocketChatPollingNotBefore) return;
  // The Rocket.Chat webhook pushes agent messages; poll only as a safety net.
  if (!rcWebhook.shouldPoll()) return;
  agentPollingInProgress = true;
  metrics.set('lastAgentPollAt', Date.now());

  try {
  const activeEntries = mapping.getActiveEntries().filter((entry) => entry.roomId && entry.visitorToken);
  if (activeEntries.length === 0) return;

  // Rocket.Chat rate-limits messages.history, so spend a fixed call budget per
  // tick on the rooms that most need a poll instead of polling all of them.
  const entries = pollScheduler.select(
    activeEntries,
    callsPerTick(ENV.rocketChatPollMaxCallsPerMinute, POLL_INTERVAL_MS)
  );

  for (const entry of entries) {
    // The pair this poll is about; the customer may move on while it runs.
    const { roomId, visitorToken } = entry;
    if (!roomId || !visitorToken) continue;
    const fetchedAt = Date.now();
    try {
      pollScheduler.markPolled(entry);
      const newMessages = await rocketchat.pollNewAgentMessages(
        roomId,
        visitorToken,
        entry.lastMessageTimestamp,
        entry.processedMessageIds || []
      );

      await deliverAgentMessages(entry, newMessages, newMessages.closed, { complete: true, roomId, fetchedAt });
    } catch (err) {
      console.error(`[poll] Error polling room ${roomId}:`, err.message);
      if (rocketchat.isUnknownVisitorError(err) || rocketchat.isUnknownRoomError(err)) {
        // Rocket.Chat no longer has it: stop polling; the next message creates a new one.
        rocketchat.forgetStaleConversation(entry, err, { roomId, visitorToken });
      }
      if (err.status === 429) {
        // The room was refused, not served: keep it first in line for next time.
        pollScheduler.release(entry);
        const retryAfterSeconds = Number(
          String(err.body && err.body.error || err.message).match(/wait\s+(\d+)\s+seconds?/i)?.[1]
        );
        const cooldownMs = (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
          ? retryAfterSeconds
          : 10) * 1000;
        rocketChatPollingNotBefore = Date.now() + cooldownMs;
        console.warn(`[poll] Rocket.Chat rate limit reached; pausing polling for ${Math.ceil(cooldownMs / 1000)}s.`);
        break;
      }
    }

  }
  } finally {
    agentPollingInProgress = false;
  }
}

module.exports = { notifyExpiredHumanSessions, pollAgentMessages };
