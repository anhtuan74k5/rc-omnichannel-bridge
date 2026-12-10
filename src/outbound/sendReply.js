const facebook = require('../platforms/facebook');
const telegram = require('../platforms/telegram');
const zalo = require('../platforms/zalo');

/**
 * Send a reply back to the correct platform (Facebook, Telegram or Zalo).
 */
async function sendReplyToPlatform(platform, platformUserId, text) {
  if (platform === 'facebook') {
    await facebook.sendMessage(platformUserId, text);
  } else if (platform === 'telegram') {
    await telegram.sendMessage(platformUserId, text);
  } else if (platform === 'zalo') {
    await zalo.sendMessage(platformUserId, text);
  }
}

/**
 * Start a best-effort "typing..." indicator on supported platforms while the
 * AI prepares a reply. Returns a stop() function that must be called in finally.
 */
function startTypingIndicator(platform, platformUserId) {
  if (platform !== 'telegram' || !platformUserId) return () => {};
  let stopped = false;
  const ping = () => {
    if (!stopped) telegram.sendChatAction(platformUserId, 'typing').catch(() => {});
  };
  ping();
  const timer = setInterval(ping, 4000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

module.exports = { sendReplyToPlatform, startTypingIndicator };
