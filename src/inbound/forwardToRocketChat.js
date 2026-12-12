/**
 * Platform message -> Rocket.Chat (with the AI auto-reply in front).
 */

const mapping = require('../core/mapping');
const rocketchat = require('../rocketchat/rocketchat');
const ai = require('../knowledge/ai');
const conversationMemory = require('../knowledge/conversationMemory');
const ragDb = require('../knowledge/rag/db');
const ragStore = require('../knowledge/rag/store');
const ragAnswers = require('../knowledge/rag/answers');
const { CHANNELS, ENV } = require('../constants/config');
const { MESSAGES } = require('../constants/messages');
const metrics = require('../core/metrics');
const inbound = require('../core/inboundRetries');
const { rateLimiter } = require('../runtime');
const { ensureRocketChatRoom } = require('./rocketchatRoom');
const { sendReplyToPlatform, startTypingIndicator } = require('../outbound/sendReply');

const AI_HANDOFF_MESSAGE = ENV.aiHandoffMessage || MESSAGES.ai.handoffDefault;

/** True while a human owns the conversation and the AI must not answer. */
function isAiPaused(entry) {
  if (!entry) return false;
  const last = Math.max(Number(entry.aiHandoffAt) || 0, Number(entry.agentActiveAt) || 0);
  return last > 0 && Date.now() - last < ENV.aiResumeAfterMs;
}

/** Told once per outage; the message itself is delivered later. */
const tellDelayed = (platform, platformUserId) => () =>
  sendReplyToPlatform(platform, platformUserId, MESSAGES.routing.delayed);

/**
 * Given a platform user id, name and platform, ensure the visitor + room
 * exist on Rocket.Chat, then send the message into the room.
 *
 * AI integration: before routing to a human agent, ask the AI if it can
 * handle the message automatically. If yes, the AI reply is sent to the
 * customer AND logged into the Rocket.Chat room (so the agent sees the full
 * AI conversation in Omnichannel). If no (or AI disabled), hand off to agent.
 */
async function forwardToRocketChat(platform, platformUserId, name, text, options = {}) {
  const timer = metrics.createTimer();
  try {
    await forwardToRocketChatInner(platform, platformUserId, name, text, options, timer);
  } finally {
    console.log(`[timing] ${platform}:${platformUserId} ${timer.summary()}`);
  }
}

async function forwardToRocketChatInner(platform, platformUserId, name, text, options, timer) {
  const known = mapping.findByPlatformUser(platform, platformUserId);
  const customer = `${platform}:${platformUserId}`;
  const keep = (err) => inbound.keepForRetry(err, tellDelayed(platform, platformUserId));
  /** Post into the room; a retry does not repeat a line that already arrived. */
  const post = (step, visitorToken, roomId, line, opts) => inbound.once(step, async () => {
    const delivery = await rocketchat.sendMessageToRocketChat(visitorToken, roomId, line, opts);
    return { roomId: delivery?.roomId ?? roomId };
  });

  // Per-customer rate limit: skip the message (and the AI) once a customer floods.
  const limit = options.skipRateLimit
    ? { allowed: true }
    : await inbound.once('ratelimit', () => rateLimiter.check(customer, inbound.sentAt()));
  if (!limit.allowed) {
    console.warn(`[ratelimit] Dropping message from ${platform}:${platformUserId}.`);
    if (limit.notify) {
      try {
        await sendReplyToPlatform(platform, platformUserId, MESSAGES.routing.rateLimited);
      } catch (err) {
        console.error(`[${platform}] Failed to send rate-limit notice:`, err.message);
      }
    }
    return;
  }

  // A customer edited an earlier message: show the agent the new text, but do
  // not run the AI or reply again.
  if (options.edited) {
    try {
      const { visitorToken, roomId } = await ensureRocketChatRoom(platform, platformUserId, name);
      await post('edited', visitorToken, roomId, MESSAGES.bridge.editedForRoom(text));
    } catch (err) {
      await keep(err);
      console.error(`[rocketchat] Failed to forward an edited message for ${platform}:${platformUserId}:`, err.message);
    }
    return;
  }

  // `/files` or `/docs` lists a private Telegram customer's uploaded RAG documents.
  if (ai.isEnabled() && ragDb.enabled && platform === CHANNELS.telegram && options.privateChat
    && /^\/(?:files|docs)(?:@\w+)?$/i.test(String(text).trim())) {
    const owner = ragStore.telegramOwner(platformUserId);
    if (owner) {
      let reply;
      try {
        const [docs, focusedId] = await Promise.all([
          ragStore.list(owner),
          known?.roomId ? ragStore.focusedDocumentId(owner, known.roomId) : null,
        ]);
        reply = ragAnswers.formatDocumentList(docs, focusedId);
      } catch (err) {
        console.warn('[rag] Could not list Telegram documents:', err.message);
        reply = 'Không thể tải danh sách tài liệu lúc này. Bạn thử lại sau nhé.';
      }
      try {
        await sendReplyToPlatform(platform, platformUserId, reply);
      } catch (err) {
        console.error(`[${platform}] Failed to send document list:`, err.message);
      }
      return;
    }
  }

  // `/delete <filename>` (or `/del <filename>`) deletes one of a private Telegram user's own documents.
  const deleteCmd = ai.isEnabled() && ragDb.enabled && platform === CHANNELS.telegram && options.privateChat
    ? /^\/(?:delete|del)(?:@\w+)?(?:\s+([\s\S]+))?$/i.exec(String(text).trim())
    : null;
  if (deleteCmd) {
    const owner = ragStore.telegramOwner(platformUserId);
    if (owner) {
      const targetName = String(deleteCmd[1] || '').trim();
      let reply;
      if (!targetName) {
        reply = 'Vui lòng nhập tên tài liệu cần xóa, ví dụ: /delete policy.pdf (gõ /files để xem danh sách).';
      } else {
        try {
          const docs = await ragStore.list(owner);
          const { match, ambiguous } = ragAnswers.findDocumentByName(docs, targetName);
          if (ambiguous.length > 0) {
            const names = ambiguous.slice(0, 5).map((d) => `• ${ragAnswers.defangFilenameTld(d.filename)}`).join('\n');
            reply = `Có nhiều tài liệu khớp với “${targetName}”. Bạn hãy nhập chính xác tên file muốn xóa:\n${names}`;
          } else if (!match) {
            reply = `Không tìm thấy tài liệu cá nhân nào khớp với “${targetName}”. Gõ /files để xem danh sách tài liệu của bạn.`;
          } else {
            await ragStore.remove(match.id);
            reply = `Đã xóa tài liệu “${ragAnswers.defangFilenameTld(match.filename)}”.`;
          }
        } catch (err) {
          console.warn('[rag] Could not delete Telegram document:', err.message);
          reply = 'Không thể xóa tài liệu lúc này. Bạn thử lại sau nhé.';
        }
      }
      try {
        await sendReplyToPlatform(platform, platformUserId, reply);
      } catch (err) {
        console.error(`[${platform}] Failed to send document deletion reply:`, err.message);
      }
      return;
    }
  }

  // `/clear` (or `/reset`) clears short-term AI conversation history for this customer.
  if (ai.isEnabled() && /^\/(?:clear|reset)(?:@\w+)?$/i.test(String(text).trim())) {
    conversationMemory.clear(platform, platformUserId);
    try {
      await sendReplyToPlatform(platform, platformUserId, MESSAGES.ai.cleared);
    } catch (err) {
      console.error(`[${platform}] Failed to confirm conversation reset:`, err.message);
    }
    return;
  }

  // `/bot` hands the conversation back to the AI.
  if (ai.isEnabled() && /^\/bot(?:@\w+)?$/i.test(String(text).trim())) {
    if (known) mapping.update(known, { aiHandoffAt: 0, agentActiveAt: 0 });
    conversationMemory.clear(platform, platformUserId);
    try {
      const { visitorToken, roomId } = await ensureRocketChatRoom(platform, platformUserId, name);
      await post('resumed', visitorToken, roomId, MESSAGES.ai.resumedForRoom);
    } catch (err) {
      await keep(err);
      console.error(`[rocketchat] Failed to log AI resume for ${platform}:${platformUserId}:`, err.message);
    }
    try {
      await sendReplyToPlatform(platform, platformUserId, MESSAGES.ai.resumed);
    } catch (err) {
      console.error(`[${platform}] Failed to confirm AI resume:`, err.message);
    }
    return;
  }

  // Once a human is involved the AI stays out of the way (until it times out or
  // the customer types /bot), otherwise it would answer between agent messages.
  // Asked once: a retry of the same message reuses the answer.
  const aiEnabled = ai.isEnabled();
  const useRoomFocus = aiEnabled && ragDb.enabled && platform === CHANNELS.telegram && options.privateChat;
  const runAi = (roomId) => inbound.once('ai', async () => {
    const current = mapping.findByPlatformUser(platform, platformUserId);
    const decided = {
      aiPaused: aiEnabled && isAiPaused(current),
      aiReply: null,
      aiDeclined: false,
      aiHandoffReason: null,
    };
    if (!aiEnabled || decided.aiPaused) return decided;
    const isStaticCmd = /^\/(?:start|help)(?:@\w+)?$/i.test(String(text).trim());
    const stopTyping = isStaticCmd ? () => {} : startTypingIndicator(platform, platformUserId);
    try {
      const decision = await ai.askAI(text, {
        platform,
        platformUserId,
        roomId,
        privateChat: options.privateChat,
        documentId: options.documentId,
        history: conversationMemory.getHistory(platform, platformUserId),
      });
      if (decision.handled && decision.reply) {
        decided.aiReply = decision.reply;
        if (!isStaticCmd) metrics.inc('aiHandled');
        console.log(`[ai] AI auto-replied to ${platform}:${platformUserId}.`);
      } else {
        decided.aiDeclined = true;
        decided.aiHandoffReason = decision.reason || null;
        metrics.inc('aiHandoff');
        console.log(`[ai] AI cannot handle, handing off to agent for ${platform}:${platformUserId}.`);
      }
    } catch (err) {
      metrics.inc('aiErrors');
      console.error('[ai] AI call failed, falling back to agent:', err.message);
    } finally {
      stopTyping();
    }
    timer.mark('ai');
    return decided;
  });

  let aiPaused = aiEnabled && isAiPaused(known);
  let aiReply = null;
  let aiDeclined = false;
  let aiHandoffReason = null;
  if (!useRoomFocus) {
    ({ aiPaused, aiReply, aiDeclined, aiHandoffReason } = await runAi());
  }

  const answerCustomer = () => inbound.once('ai-reply', async () => {
    try {
      await sendReplyToPlatform(platform, platformUserId, aiReply);
      conversationMemory.recordTurn(platform, platformUserId, text, aiReply);
      timer.mark('reply');
    } catch (err) {
      console.error(`[${platform}] Failed to send AI reply back to platform:`, err.message);
    }
  });

  let delivered = false;
  try {
    const room = await ensureRocketChatRoom(platform, platformUserId, name);
    const { visitorToken } = room;

    // 4. Send the visitor message into the room.
    const delivery = await post('text', visitorToken, room.roomId, text);
    const roomId = delivery?.roomId ?? room.roomId;
    delivered = true;
    timer.mark('rocketchat');
    if (useRoomFocus) {
      // The visitor message can reopen a closed room. Use the room that accepted it.
      ({ aiPaused, aiReply, aiDeclined, aiHandoffReason } = await runAi(roomId));
    }
    const active = mapping.findByPlatformUser(platform, platformUserId);
    if (!aiPaused && isAiPaused(active)) return;
    if (useRoomFocus && active?.roomId && active.roomId !== roomId) return;
    const deliveryOptions = { retryClosedRoom: !useRoomFocus };

    // 5. If AI handled it, also send the AI reply into the room so the agent
    //    can see the full AI conversation in Omnichannel, AND send it to the
    //    customer on the platform.
    if (aiReply) {
      const entry = mapping.findByPlatformUser(platform, platformUserId);
      if (entry && (entry.aiOutageNoticeAt || entry.aiHandoffAt || entry.agentActiveAt)) {
        mapping.update(entry, { aiOutageNoticeAt: 0, aiHandoffAt: 0, agentActiveAt: 0 });
      }
      await post('ai-log', visitorToken, roomId, MESSAGES.bridge.aiReplyForRoom(aiReply), deliveryOptions);
      await answerCustomer();
    } else if (aiEnabled && !aiPaused) {
      const entry = mapping.findByPlatformUser(platform, platformUserId);
      // While the AI is failing, say so once, not after every message.
      const alreadyTold = !aiDeclined && entry
        && Date.now() - (Number(entry.aiOutageNoticeAt) || 0) < ENV.aiResumeAfterMs;
      if (!alreadyTold) {
        // Tell the customer once; from now on messages go straight to the agent.
        const handoffNotice = aiHandoffReason === 'human_requested'
          ? MESSAGES.ai.handoffRequested
          : AI_HANDOFF_MESSAGE;
        await post('handoff', visitorToken, roomId, MESSAGES.bridge.aiHandoffForRoom(handoffNotice), deliveryOptions);
        if (entry && (!useRoomFocus || entry.roomId === roomId)) {
          mapping.update(entry, aiDeclined ? { aiHandoffAt: Date.now() } : { aiOutageNoticeAt: Date.now() });
          if (aiDeclined) conversationMemory.clear(platform, platformUserId);
        }
        try {
          await sendReplyToPlatform(platform, platformUserId, handoffNotice);
        } catch (err) {
          console.error(`[${platform}] Failed to send handoff notice back to platform:`, err.message);
        }
      }
    }
  } catch (err) {
    // The AI answer does not depend on Rocket.Chat: the customer gets it now.
    if (aiReply) await answerCustomer();
    // Throws while the message is kept for another attempt.
    await keep(err);
    if (useRoomFocus && !delivered) {
      ({ aiReply } = await runAi());
      if (aiReply) await answerCustomer();
    }
    if (aiReply) {
      console.error('[rocketchat] Failed to log AI-handled message, sending platform reply only:', err.message);
      return;
    }
    console.error(`[rocketchat] Failed to route message for ${platform}:${platformUserId}:`, err.message);
    try {
      await sendReplyToPlatform(platform, platformUserId, MESSAGES.routing.failed);
    } catch (sendErr) {
      console.error(`[${platform}] Failed to send routing error notice:`, sendErr.message);
    }
  }
}

module.exports = { forwardToRocketChat, isAiPaused };
