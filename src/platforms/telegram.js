/**
 * telegram.js
 * -----------
 * Telegram Bot integration:
 *  - POST /webhook/telegram : receive incoming messages
 *  - pollUpdates()          : receive incoming messages via getUpdates polling
 *  - sendMessage()          : send a message back via Bot API
 */

require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { rememberTelegramName } = require('../core/customerNames');
const inbound = require('../core/inboundRetries');
const { API, ENV, FILES, HEADERS, MIME_TYPES, TELEGRAM_MESSAGE_TYPES } = require('../constants/config');
const { ERRORS } = require('../constants/errors');
const { dumpTelegramUpdate } = require('../lib/debugDump');
const { fetchWithTimeout } = require('../lib/httpClient');
const { log } = require('../lib/logger');
const { rateLimiter } = require('../runtime');
const { buildTelegramMessages, telegramToRcText } = require('../core/textFormat');
let lastUpdateId = 0;
let offsetLoaded = false;
const processedUpdateIds = new Set();

// The last handled update_id is saved next to mapping.json so a restart does not
// make Telegram deliver the previous update again. It is tied to the bot token
// (a different bot has its own update_id sequence, a stale offset would skip it).
function offsetFile() {
  return `${process.env.MAPPING_FILE || path.join(__dirname, '..', '..', 'mapping.json')}.tgoffset`;
}

function tokenFingerprint() {
  return crypto.createHash('sha256').update(String(ENV.telegramBotToken)).digest('hex').slice(0, 8);
}

function loadOffset() {
  if (offsetLoaded) return;
  offsetLoaded = true;
  try {
    const [fingerprint, id, ahead] = fs.readFileSync(offsetFile(), 'utf8').trim().split(':');
    const value = Number(id);
    if (fingerprint === tokenFingerprint() && Number.isFinite(value) && value >= lastUpdateId) {
      lastUpdateId = value;
      String(ahead || '').split(',').map(Number).filter((item) => item > value).forEach(rememberProcessedUpdate);
    }
  } catch {
    // no saved offset yet
  }
}

function saveOffset() {
  // Updates handled behind a waiting one: Telegram delivers them again after a restart.
  const ahead = [...processedUpdateIds].filter((id) => id > lastUpdateId);
  try {
    fs.writeFileSync(offsetFile(), `${tokenFingerprint()}:${lastUpdateId}${ahead.length ? `:${ahead.join(',')}` : ''}`);
  } catch (err) {
    log.warn('[telegram] Could not save the update offset', { error: err.message });
  }
}
const updateRetryCounts = new Map();
const MAX_PROCESSED_UPDATE_IDS = 1000;

function rememberProcessedUpdate(updateId) {
  processedUpdateIds.add(updateId);
  while (processedUpdateIds.size > MAX_PROCESSED_UPDATE_IDS) {
    processedUpdateIds.delete(processedUpdateIds.values().next().value);
  }
}

function getMessageType(message) {
  return TELEGRAM_MESSAGE_TYPES.find((type) => message[type]) || 'unsupported';
}

/**
 * Handle POST webhook payload from Telegram Bot API.
 * Parses chat_id and message text, then calls the provided callback.
 *
 * @param {object} body - parsed JSON body
 * @param {function} onMessage - async (chatId, text) => void
 */
async function handleWebhook(body, onMessage, onDocument, onUnsupportedMessage, onMedia) {
  try {
    dumpTelegramUpdate(body);
  } catch (err) {
    log.warn('[telegram] Failed to dump update payload:', err.message);
  }

  const message = body.message || body.edited_message;
  const edited = !body.message && Boolean(body.edited_message);

  if (!message) {
    log.info('[telegram] Received non-message update, ignoring.');
    return;
  }

  const chatId = message.chat && message.chat.id;
  const privateChat = message.chat?.type === 'private';
  const meta = { edited, ...(privateChat ? { privateChat } : {}) };
  const text = message.text && telegramToRcText(message.text);
  const caption = message.caption;
  const document = message.document;
  const mediaType = getMessageType(message);

  if (!chatId) {
    log.warn('[telegram] Update without chat id, skipping.');
    return;
  }
  if (ENV.telegramAllowedChatIds.length > 0
    && !ENV.telegramAllowedChatIds.includes(String(chatId))) {
    log.warn('[telegram] Ignoring message from chat outside the allowlist.');
    return;
  }
  rememberTelegramName(chatId, message);

  // Editing a photo/file caption must not re-upload or re-announce the media.
  if (edited && !text) {
    log.info('[telegram] Ignoring edit of a non-text message', { chatId });
    return;
  }

  if (text) {
    log.info('[telegram] Received message', { chatId, type: edited ? 'edited_text' : 'text', length: text.length });
    await onMessage(chatId, text, meta);
  } else if (document) {
    log.info('[telegram] Received document', { chatId, type: 'document', filenameLength: String(document.file_name || document.file_id || '').length });
    if (onDocument) {
      await onDocument(chatId, document, caption, meta);
    }
  } else if (mediaType !== 'unsupported' && onMedia) {
    log.info('[telegram] Received media', { chatId, type: mediaType });
    await onMedia(chatId, mediaType, message[mediaType], caption, meta);
  } else {
    log.info('[telegram] Received message', { chatId, type: mediaType, length: 0 });
    if (onUnsupportedMessage) {
      await onUnsupportedMessage(chatId, mediaType, caption);
    }
  }
}

const updatesInFlight = new Map();
// Updates that may have to wait for Rocket.Chat: update_id -> retry job.
const updateJobs = new Map();

const customerOf = (update) => {
  const message = update.message || update.edited_message;
  const chatId = message && message.chat && message.chat.id;
  return chatId ? `telegram:${chatId}` : `telegram:update-${update.update_id}`;
};

function jobFor(update) {
  if (!updateJobs.has(update.update_id)) {
    const job = inbound.createJob(customerOf(update), `update-${update.update_id}`);
    // A backlog read at once is rate limited by when it was sent.
    const message = update.message || update.edited_message;
    job.sentAt = Number(message && (message.edit_date || message.date)) * 1000 || undefined;
    updateJobs.set(update.update_id, job);
  }
  return updateJobs.get(update.update_id);
}

function finishUpdate(updateId) {
  updateRetryCounts.delete(updateId);
  updateJobs.delete(updateId);
  rememberProcessedUpdate(updateId);
}

// Webhook mode: customer -> the update Telegram has to deliver again first.
const heldChats = new Map();
const chatTails = new Map();

/** One update of a customer at a time, and none overtakes a waiting one. */
function runInChatOrder(update, handlers) {
  const customer = customerOf(update);
  const run = (chatTails.get(customer) || Promise.resolve()).catch(() => {}).then(async () => {
    const held = heldChats.get(customer);
    // Forgotten if Telegram never delivered the waiting update again.
    if (held && held.updateId < update.update_id
      && Date.now() - held.at < ENV.rocketChatRetryWindowMs + 60000) {
      // Counted now: the whole backlog is delivered at once later.
      const job = jobFor(update);
      inbound.onArrival(job, 'ratelimit', () => rateLimiter.check(customer, job.sentAt));
      throw new inbound.RetryLaterError();
    }
    const waiting = await inbound.attempt(jobFor(update), () => handleWebhook(update, ...handlers));
    if (waiting) {
      heldChats.set(customer, { updateId: update.update_id, at: Date.now() });
      throw new inbound.RetryLaterError();
    }
    if (held && held.updateId === update.update_id) heldChats.delete(customer);
  });
  chatTails.set(customer, run);
  run.catch(() => {}).finally(() => {
    if (chatTails.get(customer) === run) chatTails.delete(customer);
  });
  return run;
}

/**
 * Webhook mode: Telegram redelivers an update it considers unanswered (slow or
 * failed). A handled update is ignored; a copy arriving while the first is still
 * running shares its outcome.
 */
function handleWebhookUpdate(body, ...handlers) {
  const updateId = body && body.update_id;
  if (updateId === undefined) return handleWebhook(body, ...handlers);
  if (processedUpdateIds.has(updateId)) {
    log.info('[telegram] Duplicate update ignored', { updateId });
    return Promise.resolve();
  }
  if (!updatesInFlight.has(updateId)) {
    const done = () => {
      heldChats.delete(customerOf(body));
      finishUpdate(updateId);
    };
    const run = runInChatOrder(body, handlers)
      .then(() => finishUpdate(updateId), (err) => {
        // Waiting for Rocket.Chat has its own limit (the retry window).
        if (err instanceof inbound.RetryLaterError) throw err;
        const retries = (updateRetryCounts.get(updateId) || 0) + 1;
        updateRetryCounts.set(updateId, retries);
        if (retries < ENV.telegramMaxUpdateRetries) throw err; // Telegram delivers it again
        log.error('[telegram] Update exceeded retry limit; skipping update', {
          updateId, attempts: retries, error: err.message,
        });
        done();
      })
      .finally(() => updatesInFlight.delete(updateId));
    updatesInFlight.set(updateId, run);
  }
  return updatesInFlight.get(updateId);
}

/** Move the offset up to the first update that is not handled yet. */
function advanceOffset(updates) {
  for (const { update_id: updateId } of updates) {
    if (updateId <= lastUpdateId) continue;
    if (!processedUpdateIds.has(updateId)) break;
    lastUpdateId = updateId;
  }
  saveOffset();
}

/** The updates of a batch as one list per customer, each in arrival order. */
function groupByCustomer(updates) {
  const chats = new Map();
  for (const update of updates) {
    const customer = customerOf(update);
    if (!chats.has(customer)) chats.set(customer, []);
    chats.get(customer).push(update);
  }
  return [...chats.values()];
}

/**
 * One customer's updates, one at a time. An update waiting for Rocket.Chat holds
 * back the ones behind it; a failed one ends this customer's turn until the next poll.
 */
async function pollChat(chatUpdates, batch, handlers) {
  let blocked = false; // an earlier update is waiting
  for (const update of chatUpdates) {
    const updateId = update.update_id;
    if (processedUpdateIds.has(updateId) || updateId <= lastUpdateId) {
      continue;
    }

    const job = jobFor(update);
    if (blocked) {
      inbound.onArrival(job, 'ratelimit', () => rateLimiter.check(job.customer, job.sentAt));
      continue;
    }
    if (inbound.delayFor(job) > 0) {
      blocked = true;
      continue;
    }

    try {
      const waiting = await inbound.attempt(job, () => handleWebhook(update, ...handlers));
      if (waiting) {
        blocked = true;
        continue;
      }
      finishUpdate(updateId);
      advanceOffset(batch);
    } catch (err) {
      const retries = (updateRetryCounts.get(updateId) || 0) + 1;
      updateRetryCounts.set(updateId, retries);
      if (retries < ENV.telegramMaxUpdateRetries) {
        log.warn('[telegram] Update handling failed; retaining offset for retry', {
          updateId,
          attempt: retries,
          error: err.message,
        });
        return;
      }

      log.error('[telegram] Update exceeded retry limit; skipping update', {
        updateId,
        attempts: retries,
        error: err.message,
      });
      finishUpdate(updateId);
      advanceOffset(batch);
      return;
    }
  }
}

/**
 * Customers in a batch are served in parallel (TELEGRAM_POLL_CONCURRENCY at a
 * time). The offset stays below the first update that is not handled, so Telegram
 * still holds it after a restart; updates handled behind it are saved with the
 * offset. Resolves when the whole batch has had its turn.
 */
async function pollUpdates(onMessage, onDocument, onUnsupportedMessage, onMedia) {
  if (!ENV.telegramBotToken) return;
  loadOffset();

  const params = new URLSearchParams({
    timeout: '0',
    allowed_updates: JSON.stringify(API.telegram.allowedUpdates),
  });
  if (lastUpdateId > 0) {
    params.set('offset', String(lastUpdateId + 1));
  }

  const url = `${API.telegram.baseUrl}/bot${ENV.telegramBotToken}/getUpdates?${params.toString()}`;
  const res = await fetchWithTimeout(url, {}, { retries: 2 });
  const data = await res.json();

  if (!res.ok || !data.ok) {
    throw new Error(ERRORS.telegram.updateFailed(res.status, data));
  }

  const updates = data.result || [];
  const chats = groupByCustomer(updates);
  const handlers = [onMessage, onDocument, onUnsupportedMessage, onMedia];
  const worker = async () => {
    while (chats.length > 0) await pollChat(chats.shift(), updates, handlers);
  };
  await Promise.all(Array.from({ length: Math.min(ENV.telegramPollConcurrency, chats.length) }, worker));
}

function telegramApiError(status, data) {
  const error = new Error(ERRORS.telegram.sendFailed(status, data));
  error.status = status;
  error.description = String(data && data.description || '');
  return error;
}

/**
 * True when Telegram rejected the *formatting* (not the chat, token or size),
 * so a plain-text resend of the same content is worth trying.
 */
function isEntityParseError(error) {
  return Boolean(error)
    && error.status === 400
    && /can't parse entities|unsupported start tag|unmatched end tag|can't find end tag/i.test(error.description || '');
}

function isMarkdownEnabled(options) {
  return Boolean(options && options.markdown) && ENV.telegramRenderMarkdown;
}

async function postTextMessage(chatId, text, parseMode) {
  const url = `${API.telegram.baseUrl}/bot${ENV.telegramBotToken}/sendMessage`;
  const payload = { chat_id: chatId, text };
  if (parseMode) payload.parse_mode = parseMode;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { [HEADERS.contentType]: 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  }, { retries: 0 });
  const data = await res.json();
  if (!res.ok || !data.ok) throw telegramApiError(res.status, data);
  return data;
}

/**
 * Send one prepared part. If Telegram rejects the formatting, resend the same
 * part as plain text so the customer still receives the agent's message.
 */
async function sendTextPart(chatId, part) {
  log.info('[telegram] Sending message', { chatId, type: 'text', length: part.source.length, formatted: Boolean(part.parseMode) });
  try {
    return await postTextMessage(chatId, part.text, part.parseMode);
  } catch (error) {
    if (!part.parseMode || !isEntityParseError(error)) throw error;
    log.warn('[telegram] Formatting rejected by Telegram; resending as plain text', { chatId, error: error.description });
    return postTextMessage(chatId, part.source);
  }
}

/**
 * Send a text message to a Telegram chat via Bot API.
 * POST https://api.telegram.org/bot<TOKEN>/sendMessage
 *
 * @param {string|number} chatId
 * @param {string} text
 * @param {{markdown?: boolean}} [options] markdown=true renders Rocket.Chat
 *   Markdown (bold/italic/strike/code/links). Leave unset for bridge, system and
 *   AI messages, which must be sent verbatim.
 */
async function sendMessage(chatId, text, options = {}) {
  const parts = buildTelegramMessages(text, { markdown: isMarkdownEnabled(options) });

  let lastData;
  // `skipParts`: parts an earlier attempt already delivered.
  for (let i = options.skipParts || 0; i < parts.length; i += 1) {
    try {
      lastData = await sendTextPart(chatId, parts[i]);
    } catch (error) {
      error.partsSent = i;
      throw error;
    }
  }

  log.info('[telegram] Message sent', { chatId, type: 'text' });
  return lastData;
}

function mediaError(status, data) {
  return telegramApiError(status, data);
}

async function sendTelegramMedia(method, field, chatId, descriptor, caption, parseMode) {
  if (!descriptor || !Buffer.isBuffer(descriptor.buffer) || descriptor.buffer.length === 0) {
    throw new Error(ERRORS.telegram.mediaInvalidBuffer);
  }
  const url = `${API.telegram.baseUrl}/bot${ENV.telegramBotToken}/${method}`;
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', caption);
  if (caption && parseMode) form.append('parse_mode', parseMode);
  form.append(field, new Blob([descriptor.buffer], {
    type: descriptor.mimeType || MIME_TYPES.octetStream,
  }), descriptor.filename || FILES.defaultUpload);

  const res = await fetchWithTimeout(url, {
    method: 'POST',
    body: form,
  }, { timeoutMs: ENV.httpUploadTimeoutMs, retries: 0 });
  const data = await res.json();
  if (!res.ok || !data.ok) throw mediaError(res.status, data);
  return data;
}

async function sendMediaPart(method, field, chatId, descriptor, caption, options = {}) {
  // Telegram caps captions at 1024 characters; the overflow goes out as text.
  const [first, ...remainders] = buildTelegramMessages(caption, {
    markdown: isMarkdownEnabled(options),
    limit: 1024,
  });

  // Same shape as the Facebook media log, so a delivered file is visible in the log.
  const size = descriptor && descriptor.buffer ? descriptor.buffer.length : undefined;
  log.info('[telegram] Sending media', { chatId, type: field, size });
  let result;
  try {
    result = await sendTelegramMedia(method, field, chatId, descriptor, first ? first.text : '', first && first.parseMode);
  } catch (error) {
    if (!first || !first.parseMode || !isEntityParseError(error)) throw error;
    log.warn('[telegram] Caption formatting rejected by Telegram; resending as plain text', { chatId, error: error.description });
    result = await sendTelegramMedia(method, field, chatId, descriptor, first.source);
  }
  log.info('[telegram] Media sent', { chatId, type: field });
  try {
    for (const remainder of remainders) {
      await sendTextPart(chatId, remainder);
    }
  } catch (error) {
    error.mediaDelivered = true; // sending the file again would duplicate it
    throw error;
  }
  return result;
}

async function sendPhoto(chatId, descriptor, caption, options) {
  try {
    return await sendMediaPart('sendPhoto', 'photo', chatId, descriptor, caption, options);
  } catch (error) {
    if (error.mediaDelivered || error.status !== 400) throw error;
    return sendMediaPart('sendDocument', 'document', chatId, descriptor, caption, options);
  }
}

async function sendDocument(chatId, descriptor, caption, options) {
  return sendMediaPart('sendDocument', 'document', chatId, descriptor, caption, options);
}

async function sendVideo(chatId, descriptor, caption, options) {
  return sendMediaPart('sendVideo', 'video', chatId, descriptor, caption, options);
}

async function sendAudio(chatId, descriptor, caption, options) {
  return sendMediaPart('sendAudio', 'audio', chatId, descriptor, caption, options);
}

async function sendVoice(chatId, descriptor, caption, options) {
  return sendMediaPart('sendVoice', 'voice', chatId, descriptor, caption, options);
}

async function sendAnimation(chatId, descriptor, caption, options) {
  return sendMediaPart('sendAnimation', 'animation', chatId, descriptor, caption, options);
}

async function sendMedia(chatId, descriptor, caption, options) {
  const senders = { image: sendPhoto, animation: sendAnimation, document: sendDocument,
    video: sendVideo, audio: sendAudio, voice: sendVoice };
  const sender = senders[descriptor && descriptor.kind] || sendDocument;
  return sender(chatId, descriptor, caption, options);
}

/** Best-effort chat action (e.g. 'typing') while AI is preparing a reply. Never throws. */
async function sendChatAction(chatId, action = 'typing') {
  if (!ENV.telegramBotToken || !chatId) return;
  try {
    await fetchWithTimeout(
      `${API.telegram.baseUrl}/bot${ENV.telegramBotToken}/sendChatAction`,
      {
        method: 'POST',
        headers: { [HEADERS.contentType]: 'application/json; charset=utf-8' },
        body: JSON.stringify({ chat_id: chatId, action }),
      },
      { retries: 0, timeoutMs: 4000 }
    );
  } catch {
    // Purely cosmetic UX hint; ignore network errors.
  }
}

async function setWebhook(webhookUrl = ENV.telegramWebhookUrl) {
  if (!ENV.telegramBotToken) throw new Error(ERRORS.telegram.tokenMissing);
  if (!webhookUrl) throw new Error('TELEGRAM_WEBHOOK_URL is required');
  const body = {
    url: webhookUrl,
    allowed_updates: API.telegram.allowedUpdates,
  };
  if (ENV.telegramWebhookSecret) body.secret_token = ENV.telegramWebhookSecret;
  const res = await fetchWithTimeout(
    `${API.telegram.baseUrl}/bot${ENV.telegramBotToken}/setWebhook`,
    {
      method: 'POST',
      headers: { [HEADERS.contentType]: 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    },
    { retries: 0 }
  );
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(ERRORS.telegram.sendFailed(res.status, data));
  return data;
}

/** Startup health check via getMe. Never throws and never logs the token. */
async function checkToken() {
  if (!ENV.telegramBotToken) {
    log.info('[telegram] Token check skipped: TELEGRAM_BOT_TOKEN not set.');
    return { ok: false, status: 'missing' };
  }
  try {
    const res = await fetchWithTimeout(`${API.telegram.baseUrl}/bot${ENV.telegramBotToken}/getMe`, {}, { retries: 0, timeoutMs: 8000 });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      log.warn('[telegram] Token check FAILED; the bot token is invalid or revoked.', {
        status: res.status, description: data && data.description,
      });
      return { ok: false, status: res.status === 401 ? 'invalid' : 'error' };
    }
    log.info('[telegram] Token OK', { bot: data.result && data.result.username });
    return { ok: true, status: 'ok', username: data.result && data.result.username };
  } catch (error) {
    log.warn('[telegram] Token check could not reach Telegram.', { error: error.message });
    return { ok: false, status: 'unreachable' };
  }
}

module.exports = {
  checkToken,
  handleWebhook,
  handleWebhookUpdate,
  pollUpdates,
  sendAnimation,
  sendAudio,
  sendChatAction,
  sendDocument,
  sendMessage,
  sendMedia,
  sendPhoto,
  sendVideo,
  sendVoice,
  setWebhook,
};

if (require.main === module && process.argv.includes('--set-webhook')) {
  setWebhook()
    .then(() => console.log('[telegram] Webhook configured.'))
    .catch((err) => {
      console.error('[telegram] Failed to configure webhook:', err.message);
      process.exitCode = 1;
    });
}
