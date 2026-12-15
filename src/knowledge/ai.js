/**
 * ai.js
 * -----
 * AI bot integration. When a customer sends a message, the AI tries to answer
 * automatically. If the AI cannot handle it (complex / needs human), it signals
 * a handoff to a human agent.
 *
 * Uses an OpenAI-compatible Chat Completions API (works with OpenAI, or any
 * compatible endpoint like a local LLM / Azure / Groq etc.).
 *
 * Env vars:
 *   AI_ENABLED=true|false
 *   AI_API_KEY=sk-...
 *   AI_BASE_URL=https://api.openai.com/v1   (optional, default OpenAI)
 *   AI_MODEL=gpt-4o-mini                    (optional, default gpt-4o-mini)
 *   AI_JSON_MODE=true|false                 (optional, default true)
 *   AI_MAX_TOKENS=4096                      (optional, 0 = provider default)
 */

const documents = require('./documents');
const ragAnswers = require('./rag/answers');
const ragDb = require('./rag/db');
const ragStore = require('./rag/store');
const liveLookup = require('./liveLookup');
const { fetchWithTimeout } = require('../lib/httpClient');
const { log } = require('../lib/logger');
const { ENV } = require('../constants/config');
const { ERRORS } = require('../constants/errors');
const { MESSAGES } = require('../constants/messages');

const AI_ENABLED = ENV.aiEnabled;
const AI_API_KEY = ENV.aiApiKey;
const AI_BASE_URL = ENV.aiBaseUrl;
const AI_MODEL = ENV.aiModel;
const AI_BUSINESS_CONTEXT = ENV.aiBusinessContext;

const SYSTEM_PROMPT = MESSAGES.ai.systemPrompt;
const DOCUMENT_SYSTEM_PROMPT = MESSAGES.ai.documentSystemPrompt;

function buildDocumentContext(chunks) {
  return chunks
    .map((chunk, index) => {
      return MESSAGES.bridge.documentExcerpt(index + 1, chunk.filename, chunk.text);
    })
    .join('\n\n---\n\n');
}

function buildRuntimeContext() {
  const now = new Date();
  const timezone = ENV.timezone;
  const currentDateTime = new Intl.DateTimeFormat('vi-VN', {
    timeZone: timezone,
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(now);

  const lines = [
    MESSAGES.ai.runtimeDateTime(currentDateTime),
    MESSAGES.ai.runtimeTimezone(timezone),
  ];

  if (AI_BUSINESS_CONTEXT) {
    lines.push(`Business context:\n${AI_BUSINESS_CONTEXT}`);
  } else {
    lines.push(MESSAGES.bridge.businessContextMissing);
  }

  return lines.join('\n');
}

function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((turn) => turn && (turn.role === 'user' || turn.role === 'assistant')
      && typeof turn.content === 'string' && turn.content.trim())
    .map((turn) => ({ role: turn.role, content: turn.content.trim() }));
}

function formatHistoryBlock(history) {
  if (!history.length) return '';
  const lines = history.map((turn) => `${turn.role === 'user' ? 'Customer' : 'Assistant'}: ${turn.content}`);
  return `Recent conversation history (context for follow-up questions only; still respond with a single JSON object):\n${lines.join('\n')}`;
}

const HUMAN_HANDOFF_REQUEST = /\b(?:(?:can|muon|cho|xin)\s+)?(?:gap|chuyen|ket noi|noi chuyen|lien he)\s+(?:voi\s+|sang\s+|cho\s+|den\s+|toi\s+)?(?:nhan vien|tu van vien|ho tro vien|tong dai vien|nguoi that|cskh|support|agent|human)\b|\b(?:talk|speak|connect|transfer)\s+(?:me\s+)?(?:to|with)\s+(?:a\s+)?(?:human|real person|live agent|support agent|agent|representative|staff)\b/;

function requestsHumanAgent(customerMessage) {
  const normalized = documents.normalizeForIntent(customerMessage);
  return Boolean(normalized) && HUMAN_HANDOFF_REQUEST.test(normalized);
}

function getStaticReply(customerMessage) {
  const text = String(customerMessage || '').trim().toLowerCase();
  if (/^\/start(?:@\w+)?$/.test(text)) {
    return MESSAGES.ai.start;
  }

  if (/^\/help(?:@\w+)?$/.test(text)) {
    return MESSAGES.ai.help;
  }

  return '';
}

const TRANSIENT_AI_STATUS = new Set([502, 503, 504]);
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
]);

function isTransientNetworkError(err) {
  if (!err || err.name === 'AbortError') return false;
  const code = String(err.code || (err.cause && err.cause.code) || '');
  return err.name === 'TypeError' || TRANSIENT_NETWORK_CODES.has(code);
}

async function requestCompletion(messages, jsonMode) {
  const body = { model: AI_MODEL, messages, temperature: 0.3 };
  if (ENV.aiMaxTokens > 0) body.max_tokens = ENV.aiMaxTokens;
  if (jsonMode) body.response_format = { type: 'json_object' };
  const url = `${AI_BASE_URL}/chat/completions`;
  const init = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${AI_API_KEY}`,
    },
    body: JSON.stringify(body),
  };
  // A slow model must not hold the conversation forever: on timeout (AbortError)
  // or HTTP 500 the caller falls back immediately. Retry once only on dropped
  // keep-alive sockets or gateway 502/503/504 blips.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetchWithTimeout(url, init, { timeoutMs: ENV.aiTimeoutMs, retries: 0 });
      if (attempt === 0 && TRANSIENT_AI_STATUS.has(res.status)) {
        log.warn('[ai] Transient upstream HTTP status, retrying once', { status: res.status });
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      return res;
    } catch (err) {
      if (attempt === 0 && isTransientNetworkError(err)) {
        log.warn('[ai] Transient network error calling AI API, retrying once', {
          code: err.code || (err.cause && err.cause.code) || err.name || 'network',
        });
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      throw err;
    }
  }
}

function rejectsJsonMode(status, data) {
  return status === 400 && JSON.stringify(data).includes('response_format');
}

/**
 * Read the decision object from the model's text. Models sometimes wrap it in a
 * code fence or add words around it. Returns null when there is none.
 */
function parseDecision(content) {
  const text = String(content || '').trim();
  const unfenced = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const outermost = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  for (const candidate of [text, unfenced, outermost]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && 'handled' in parsed) return parsed;
    } catch {
      // Try the next form.
    }
  }
  return null;
}

/**
 * Ask the AI whether it can handle the message.
 * Returns { handled: boolean, reply?: string }.
 */
async function askAI(customerMessage, context = {}) {
  const staticReply = getStaticReply(customerMessage);
  if (staticReply) {
    return { handled: true, reply: staticReply };
  }

  if (requestsHumanAgent(customerMessage)) {
    console.log('[ai] Customer explicitly requested a human agent; handing off.');
    return { handled: false, reason: 'human_requested' };
  }

  if (!AI_ENABLED) {
    return { handled: false };
  }
  if (!AI_API_KEY) {
    console.warn('[ai] AI_ENABLED=true but AI_API_KEY is missing. Skipping AI.');
    return { handled: false };
  }

  const runtimeContext = buildRuntimeContext();
  const history = sanitizeHistory(context.history);
  const historyBlock = formatHistoryBlock(history);
  let messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'system', content: runtimeContext },
    ...(historyBlock ? [{ role: 'system', content: historyBlock }] : []),
    { role: 'user', content: customerMessage },
  ];
  const documentQuestion = ragDb.enabled && (context.documentId || ragStore.refersToFile(customerMessage)
    || /\.(?:pdf|docx|txt|md|csv|tsv|json)\b/i.test(customerMessage));
  const liveContext = ENV.aiLiveLookup && !documentQuestion
    ? await liveLookup.getLiveContext(customerMessage)
    : null;
  if (liveContext && liveContext.directReply) {
    console.log('[ai] Live lookup returned a direct reply.');
    return { handled: true, reply: liveContext.directReply };
  }
  if (liveContext && liveContext.context) {
    console.log('[ai] Live lookup context available.');
    messages.splice(2, 0, {
      role: 'system',
      content: MESSAGES.ai.liveLookupResult(liveContext.context),
    });
  }

  const prepared = !liveContext && context.platform && context.platformUserId
    ? await ragAnswers.prepare(customerMessage, { ...context, runtimeContext, history }) : null;
  if (prepared?.directReply) return { handled: true, reply: prepared.directReply };
  if (prepared) {
    messages = prepared.messages;
    if (prepared.focused && !prepared.excerpts.length) return { handled: false };
  } else if (!liveContext && context.platform && context.platformUserId) {
    const retrieval = documents.retrieveRelevantChunks(
      context.platform,
      context.platformUserId,
      customerMessage
    );

    if (retrieval.hasDocuments) {
      if (retrieval.chunks.length === 0) {
        console.log(`[ai] Documents exist but no relevant context for ${context.platform}:${context.platformUserId}.`);
      } else {
        console.log(
          `[ai] Using ${retrieval.chunks.length} document chunk(s) for ${context.platform}:${context.platformUserId}.`
        );
        messages = [
          { role: 'system', content: DOCUMENT_SYSTEM_PROMPT },
          { role: 'system', content: runtimeContext },
          ...(historyBlock ? [{ role: 'system', content: historyBlock }] : []),
          {
            role: 'user',
            content: MESSAGES.bridge.documentExcerpts(
              buildDocumentContext(retrieval.chunks),
              customerMessage
            ),
          },
        ];
      }
    }
  }

  // Log the size only: customer messages are personal data and stay out of logs.
  log.info('[ai] Asking AI to handle a message', { length: String(customerMessage).length });
  const useJsonMode = Boolean(prepared) || ENV.aiJsonMode;
  let res = await requestCompletion(messages, useJsonMode);
  let data = await res.json().catch(() => null);
  if (useJsonMode && rejectsJsonMode(res.status, data)) {
    log.warn('[ai] Provider rejected response_format, retrying without it');
    res = await requestCompletion(messages, false);
    data = await res.json().catch(() => null);
  }
  if (!res.ok) {
    throw new Error(prepared ? `AI API returned HTTP ${res.status}.` : ERRORS.ai.api(res.status, data));
  }

  const choice = (data && data.choices && data.choices[0]) || {};
  const content = String((choice.message && choice.message.content) || '');
  // Lengths only: the answer may quote the customer or private documents.
  if (choice.finish_reason === 'length') {
    log.warn('[ai] AI response was cut off by the output limit', { length: content.length, limit: ENV.aiMaxTokens });
  }

  const decision = parseDecision(content);
  if (!decision) {
    log.warn('[ai] Could not parse AI response, defaulting to handoff', { length: content.length });
    return { handled: false };
  }
  if (prepared) {
    const rendered = ragAnswers.render(decision, prepared);
    console.log(
      `[ai] RAG decision: handled=${Boolean(rendered.handled)} kind=${decision.kind || 'none'}`
      + ` sources=${Array.isArray(decision.sources) ? decision.sources.length : 0} focused=${prepared.focused}`
    );
    return rendered;
  }
  console.log(`[ai] AI decision: handled=${Boolean(decision.handled)}`);
  return decision;
}

module.exports = {
  askAI,
  isEnabled: () => AI_ENABLED,
  requestsHumanAgent,
};
