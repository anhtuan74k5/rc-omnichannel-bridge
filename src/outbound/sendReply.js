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
  if (!platformUserId) return () => {};
  if (platform === 'telegram') {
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
  if (platform === 'facebook') {
    let stopped = false;
    const ping = () => {
      if (!stopped) facebook.sendSenderAction(platformUserId, 'typing_on').catch(() => {});
    };
    ping();
    const timer = setInterval(ping, 10000);
    timer.unref();
    return () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      facebook.sendSenderAction(platformUserId, 'typing_off').catch(() => {});
    };
  }
  return () => {};
}

module.exports = { sendReplyToPlatform, startTypingIndicator };
