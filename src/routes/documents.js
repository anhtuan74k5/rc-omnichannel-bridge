const express = require('express');
const ai = require('../knowledge/ai');
const documents = require('../knowledge/documents');
const ragAnswers = require('../knowledge/rag/answers');
const ragDb = require('../knowledge/rag/db');
const rag = require('../knowledge/rag/store');
const { authorizeAdmin } = require('../auth');

const router = express.Router();

function authenticate(req, res, next) {
  const authResult = authorizeAdmin(req);
  if (authResult) return res.status(authResult.status).json({ success: false, error: authResult.message });
  next();
}

function scopeOwner({ scope, platform, platformUserId }) {
  if (scope === 'shared' && platform === undefined && platformUserId === undefined) return 'shared';
  const owner = (scope === 'private' || scope === undefined) && platform === 'telegram'
    && rag.telegramOwner(platformUserId);
  if (!owner) throw new rag.InputError('Set scope=shared or supply a private Telegram user ID.');
  return owner;
}

function handleRagError(res, error) {
  if (error instanceof rag.InputError) {
    return res.status(400).json({ success: false, error: error.message });
  }
  console.error('[rag] Document API request failed.');
  return res.status(503).json({ success: false, error: 'Document storage is unavailable.' });
}

router.post('/documents/upload', authenticate, async (req, res) => {
  try {
    const input = req.body || {};
    if (ragDb.enabled) {
      if (typeof input.content !== 'string' || !input.content.trim()) {
        throw new rag.InputError('Provide non-empty text, or use the file upload endpoint.');
      }
      const filename = input.filename ?? 'document.txt';
      if (/\.(?:pdf|docx)$/i.test(filename)) throw new rag.InputError('Use the file upload endpoint for PDF and DOCX.');
      const document = await rag.enqueue({
        owner: scopeOwner(input), filename, buffer: Buffer.from(input.content), replaces: input.replaces ?? null,
      });
      return res.status(202).json({ success: true, document });
    }
    const result = documents.uploadDocument(input);
    res.json({ success: true, ...result });
  } catch (err) {
    if (ragDb.enabled) return handleRagError(res, err);
    console.error('[documents] Upload failed:', err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

function requireRag(req, res, next) {
  if (!ragDb.enabled) return res.status(404).json({ success: false, error: 'RAG is disabled.' });
  next();
}

router.post('/documents/upload/file', authenticate, requireRag,
  express.raw({ type: 'application/octet-stream', limit: rag.maxFileBytes }), async (req, res) => {
    try {
      const document = await rag.enqueue({
        owner: scopeOwner(req.query), filename: req.query.filename, buffer: req.body,
        replaces: req.query.replaces ?? null,
      });
      res.status(202).json({ success: true, document });
    } catch (error) {
      handleRagError(res, error);
    }
  });

router.get('/documents', authenticate, async (req, res) => {
  try {
    if (ragDb.enabled) {
      const result = await rag.list(scopeOwner(req.query));
      return res.json({ success: true, documents: result });
    }
    const { platform, platformUserId } = req.query;
    const result = documents.listDocuments(platform, platformUserId);
    res.json({ success: true, ...result });
  } catch (err) {
    if (ragDb.enabled) return handleRagError(res, err);
    console.error('[documents] List failed:', err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/documents/:id', authenticate, requireRag, async (req, res) => {
  try {
    const removed = await rag.remove(req.params.id);
    res.status(removed ? 202 : 404).json({ success: removed });
  } catch (error) {
    handleRagError(res, error);
  }
});

router.post('/documents/:id/reindex', authenticate, requireRag, async (req, res) => {
  try {
    const queued = await rag.reindex(req.params.id);
    res.status(queued ? 202 : 409).json({ success: queued });
  } catch (error) {
    handleRagError(res, error);
  }
});

// Admin-only preview of shared-scope RAG retrieval (and optional AI answer).
// Never searches private Telegram customer documents.
router.post('/documents/query', authenticate, requireRag, async (req, res) => {
  try {
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    if (!question || question.length > 1000) {
      throw new rag.InputError('Provide a question between 1 and 1000 characters.');
    }
    const askAi = req.body?.askAi === true;
    const started = Date.now();
    if (askAi && ai.requestsHumanAgent(question)) {
      return res.json({
        success: true,
        elapsedMs: Date.now() - started,
        selectedDocument: null,
        excerpts: [],
        ai: { handled: false, reason: 'human_requested' },
      });
    }
    const focused = await rag.currentDocument(null, question, {});
    const readyFocused = focused && focused.status === 'ready' ? focused : null;
    let excerpts = [];
    let directAiResult = null;
    if (focused === null) {
      directAiResult = {
        handled: true,
        reply: 'Mình chưa biết bạn đang nhắc tới tài liệu nào. Bạn cho mình biết tên tài liệu hoặc câu hỏi cụ thể nhé.',
      };
    } else if (focused && focused.status !== 'ready') {
      directAiResult = {
        handled: true,
        reply: ragAnswers.statusMessage(focused.status, focused.filename),
      };
    } else if (!readyFocused && askAi && ragAnswers.isChitchatWithoutDocIntent(question)) {
      excerpts = [];
    } else {
      const summary = Boolean(readyFocused)
        && /\b(tom tat|summari[sz]e|summary|noi dung chinh)\b/.test(documents.normalizeForIntent(question));
      excerpts = summary
        ? await rag.summarize(null, readyFocused)
        : await rag.retrieve(null, question, readyFocused);
    }
    let aiResult = null;
    if (askAi) {
      if (!ai.isEnabled()) {
        aiResult = { handled: false, error: 'AI is disabled.' };
      } else if (directAiResult) {
        aiResult = directAiResult;
      } else {
        try {
          aiResult = await ai.askAI(question, {
            platform: 'admin',
            platformUserId: 'shared-preview',
            showSources: true,
            precomputedRag: { focused: readyFocused || undefined, excerpts },
          });
        } catch (aiErr) {
          console.error('[documents/query] AI preview failed:', aiErr.message || 'unknown error');
          aiResult = { handled: false, error: aiErr.message || 'AI request failed.' };
        }
      }
    }
    res.json({
      success: true,
      elapsedMs: Date.now() - started,
      selectedDocument: focused?.filename ?? null,
      excerpts,
      ...(askAi ? { ai: aiResult } : {}),
    });
  } catch (error) {
    handleRagError(res, error);
  }
});

module.exports = router;
