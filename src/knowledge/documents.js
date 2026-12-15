/**
 * documents.js
 * ------------
 * Minimal local document store for per-user RAG.
 *
 * Documents are partitioned by platform + platformUserId so one customer never
 * retrieves another customer's uploaded context.
 */

const fs = require('fs');
const path = require('path');
const mammoth = require('mammoth');
const { PDFParse } = require('pdf-parse');
const { ENV } = require('../constants/config');
const { ERRORS } = require('../constants/errors');

const DATA_DIR = path.join(__dirname, '..', '..', 'data', 'documents');
const CHUNK_SIZE = Number.isInteger(ENV.documentChunkSize) && ENV.documentChunkSize > 0
  ? ENV.documentChunkSize : 1200;
const CHUNK_OVERLAP = Math.max(0, Math.min(
  Number.isInteger(ENV.documentChunkOverlap) ? ENV.documentChunkOverlap : 150, CHUNK_SIZE - 1
));
const DEFAULT_TOP_K = ENV.documentTopK;
const SUMMARY_TOP_K = ENV.documentSummaryTopK;
const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.html',
  '.htm',
  '.xml',
  '.yaml',
  '.yml',
  '.log',
  '.ini',
  '.conf',
  '.env',
]);

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'in',
  'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was', 'were',
  'will', 'with', 'ban', 'cua', 'co', 'la', 'mot', 'nhung', 'thi', 'toi',
  'trong', 'va', 've', 'ai', 'bay', 'biet', 'cai', 'cho', 'da', 'day', 'do',
  'duoc', 'gi', 'gio', 'hien', 'hoi', 'khong', 'lam', 'may', 'nao', 'nay',
  'nhu', 'noi', 'tai', 'the', 'thi', 'z',
]);

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function normalizeId(value) {
  return String(value || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
}

function getUserKey(platform, platformUserId) {
  const safePlatform = normalizeId(platform).toLowerCase();
  const safeUserId = normalizeId(platformUserId);
  if (!safePlatform || !safeUserId) {
    throw new Error(ERRORS.documents.requiredIdentity);
  }
  return `${safePlatform}_${safeUserId}`;
}

function getUserDir(platform, platformUserId) {
  return path.join(DATA_DIR, getUserKey(platform, platformUserId));
}

function getOriginalDir(platform, platformUserId) {
  return path.join(getUserDir(platform, platformUserId), 'original');
}

function getTextDir(platform, platformUserId) {
  return path.join(getUserDir(platform, platformUserId), 'text');
}

function getChunksPath(platform, platformUserId) {
  return path.join(getUserDir(platform, platformUserId), 'chunks.json');
}

function getExtension(filename) {
  const match = String(filename || '').toLowerCase().match(/\.[^.]+$/);
  return match ? match[0] : '';
}

function sanitizeFilename(filename) {
  const base = path.basename(String(filename || 'document.txt'));
  const safe = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  return safe || 'document.txt';
}

function normalizeText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[ \f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function findSplitPoint(text, start, targetEnd) {
  if (targetEnd >= text.length) return text.length;
  const windowStart = start + Math.floor((targetEnd - start) * 0.7);
  const slice = text.slice(windowStart, targetEnd);

  const paraIdx = slice.lastIndexOf('\n\n');
  if (paraIdx > 0) return windowStart + paraIdx;

  const lineIdx = slice.lastIndexOf('\n');
  if (lineIdx > 0) return windowStart + lineIdx;

  let sentenceEnd = -1;
  const sentenceRegex = /[.!?…](?:\s|$)/g;
  let match = sentenceRegex.exec(slice);
  while (match) {
    sentenceEnd = match.index + 1;
    match = sentenceRegex.exec(slice);
  }
  if (sentenceEnd > 0) return windowStart + sentenceEnd;

  const spaceIdx = slice.lastIndexOf(' ');
  if (spaceIdx > 0) return windowStart + spaceIdx;

  return targetEnd;
}

function findOverlapStart(text, prevStart, end, overlap) {
  if (overlap <= 0) return end;
  const baseStart = Math.max(prevStart + 1, end - overlap);
  if (baseStart >= end) return end;
  if (baseStart > 0 && !/\s/.test(text[baseStart - 1]) && !/\s/.test(text[baseStart])) {
    const lookahead = text.slice(baseStart, Math.min(end, baseStart + 40));
    const wsMatch = /\s+/.exec(lookahead);
    if (wsMatch) {
      const snapped = baseStart + wsMatch.index + wsMatch[0].length;
      if (snapped > prevStart && snapped < end) return snapped;
    }
  }
  return baseStart;
}

function tailOverlap(text, maxOverlap) {
  if (maxOverlap <= 0 || !text) return '';
  if (text.length <= maxOverlap) return text.trim();
  const raw = text.slice(-maxOverlap);
  const limit = Math.floor(raw.length * 0.4);
  const nl = raw.indexOf('\n');
  if (nl >= 0 && nl <= limit) return raw.slice(nl + 1).trim();
  const ws = raw.search(/\s+/);
  if (ws >= 0 && ws <= limit) return raw.slice(ws).trim();
  return raw.trim();
}

function splitLongText(text, size, overlap) {
  const chunks = [];
  let start = 0;

  while (start < text.length) {
    while (start < text.length && /\s/.test(text[start])) start += 1;
    if (start >= text.length) break;
    const end = findSplitPoint(text, start, Math.min(start + size, text.length));
    const piece = text.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= text.length) break;
    const nextStart = findOverlapStart(text, start, end, overlap);
    start = nextStart > start ? nextStart : end;
  }

  return chunks;
}

function chunkText(text, { size = CHUNK_SIZE, overlap = CHUNK_OVERLAP } = {}) {
  const normalized = normalizeText(text);
  if (!normalized) return [];
  const safeSize = Number.isInteger(size) && size > 0 ? size : CHUNK_SIZE;
  const safeOverlap = Math.max(0, Math.min(Number.isInteger(overlap) ? overlap : CHUNK_OVERLAP, safeSize - 1));

  const paragraphs = normalized.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let current = '';

  for (const paragraph of paragraphs) {
    if (paragraph.length > safeSize) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      chunks.push(...splitLongText(paragraph, safeSize, safeOverlap));
      continue;
    }

    const next = current ? `${current}\n\n${paragraph}` : paragraph;
    if (next.length > safeSize) {
      chunks.push(current);
      const carry = tailOverlap(current, safeOverlap);
      current = carry && (carry.length + 2 + paragraph.length) <= safeSize
        ? `${carry}\n\n${paragraph}`
        : paragraph;
    } else {
      current = next;
    }
  }

  if (current) chunks.push(current);
  return chunks.filter(Boolean);
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9_]+/g, ' ')
    .split(/\s+/)
    .filter((term) => term.length >= 2 && !STOP_WORDS.has(term));
}

function normalizeForIntent(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLatestDocumentReference(question) {
  const normalized = normalizeForIntent(question);
  const mentionsDocument = /\b(file|tai lieu|pdf|docx|document)\b/.test(normalized);
  const asksAboutContent = /\b(tom tat|noi ve|noi dung|vua gui|vua upload|vua tai|moi gui|moi upload|bai|de yeu cau|yeu cau|lam gi)\b/.test(normalized);

  return (mentionsDocument && asksAboutContent) || /\btom tat\b/.test(normalized);
}

function getLatestDocument(documents) {
  return [...documents]
    .filter((document) => document.filename)
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())[0];
}

function readChunks(platform, platformUserId) {
  const chunksPath = getChunksPath(platform, platformUserId);
  if (!fs.existsSync(chunksPath)) {
    return { documents: [], chunks: [] };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(chunksPath, 'utf8'));
    return {
      documents: Array.isArray(parsed.documents) ? parsed.documents : [],
      chunks: Array.isArray(parsed.chunks) ? parsed.chunks : [],
    };
  } catch (err) {
    console.error(`[documents] Failed to read chunks for ${platform}:${platformUserId}:`, err.message);
    return { documents: [], chunks: [] };
  }
}

function buildIndex(platform, platformUserId) {
  const textDir = getTextDir(platform, platformUserId);
  const chunksPath = getChunksPath(platform, platformUserId);
  ensureDir(textDir);

  const filenames = fs.readdirSync(textDir)
    .filter((filename) => fs.statSync(path.join(textDir, filename)).isFile())
    .sort();

  const documents = [];
  const chunks = [];

  for (const filename of filenames) {
    const filePath = path.join(textDir, filename);
    const content = fs.readFileSync(filePath, 'utf8');
    const textChunks = chunkText(content);
    const stat = fs.statSync(filePath);

    documents.push({
      filename: filename.replace(/\.txt$/, ''),
      textFilename: filename,
      size: stat.size,
      chunks: textChunks.length,
      updatedAt: stat.mtime.toISOString(),
    });

    textChunks.forEach((text, chunkIndex) => {
      chunks.push({
        id: `${filename}:${chunkIndex}`,
        filename: filename.replace(/\.txt$/, ''),
        chunkIndex,
        text,
      });
    });
  }

  const index = {
    userKey: getUserKey(platform, platformUserId),
    platform: String(platform),
    platformUserId: String(platformUserId),
    updatedAt: new Date().toISOString(),
    documents,
    chunks,
  };

  ensureDir(path.dirname(chunksPath));
  fs.writeFileSync(chunksPath, JSON.stringify(index, null, 2), 'utf8');
  return index;
}

function uploadDocument({ platform, platformUserId, filename, content }) {
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error(ERRORS.documents.requiredContent);
  }

  const originalDir = getOriginalDir(platform, platformUserId);
  const textDir = getTextDir(platform, platformUserId);
  ensureDir(originalDir);
  ensureDir(textDir);

  const safeFilename = sanitizeFilename(filename);
  fs.writeFileSync(path.join(originalDir, safeFilename), content, 'utf8');
  fs.writeFileSync(path.join(textDir, `${safeFilename}.txt`), content, 'utf8');

  const index = buildIndex(platform, platformUserId);
  const document = index.documents.find((doc) => doc.filename === safeFilename);

  console.log(`[documents] Uploaded ${safeFilename} for ${platform}:${platformUserId}`);
  return {
    userKey: index.userKey,
    filename: safeFilename,
    document,
    totalDocuments: index.documents.length,
    totalChunks: index.chunks.length,
  };
}

async function extractTextFromBuffer(filename, buffer) {
  const extension = getExtension(filename);

  if (TEXT_EXTENSIONS.has(extension)) {
    return buffer.toString('utf8');
  }

  if (extension === '.pdf') {
    return (await parsePdf(buffer)).text || '';
  }

  if (extension === '.docx') {
    const parsed = await mammoth.extractRawText({ buffer });
    return parsed.value || '';
  }

  throw new Error(ERRORS.documents.unsupportedDocument(extension));
}

async function parsePdf(buffer) {
  const parser = new PDFParse({ data: buffer });
  try {
    return await parser.getText({ pageJoiner: '' });
  } finally {
    await parser.destroy();
  }
}

async function extractChunks(filename, buffer) {
  const ext = getExtension(filename);
  const pages = ext === '.pdf'
    ? (await parsePdf(buffer)).pages
    : [{ num: null, text: await extractTextFromBuffer(filename, buffer) }];
  const chunks = [];
  for (const { num, text } of pages) {
    const cleaned = text.replace(/\0/g, '');
    const pageChunks = chunkText(cleaned);
    let tabularHeader = '';
    if ((ext === '.csv' || ext === '.tsv') && pageChunks.length > 1) {
      const firstLine = normalizeText(cleaned).split('\n')[0]?.trim() || '';
      if (firstLine && firstLine.length <= 250) tabularHeader = firstLine;
    }
    for (let i = 0; i < pageChunks.length; i += 1) {
      let content = pageChunks[i];
      if (i > 0 && tabularHeader && !content.startsWith(tabularHeader)) {
        content = `${tabularHeader}\n${content}`;
      }
      chunks.push({ page: num, content });
      if (chunks.length > 600) throw new Error('Document has too many text chunks.');
    }
  }
  return chunks;
}

async function uploadDocumentBuffer({ platform, platformUserId, filename, buffer }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error(ERRORS.documents.invalidBuffer);
  }

  const safeFilename = sanitizeFilename(filename);
  const content = normalizeText(await extractTextFromBuffer(safeFilename, buffer));
  if (!content) {
    throw new Error(ERRORS.documents.unreadableContent(safeFilename));
  }

  const originalDir = getOriginalDir(platform, platformUserId);
  const textDir = getTextDir(platform, platformUserId);
  ensureDir(originalDir);
  ensureDir(textDir);

  fs.writeFileSync(path.join(originalDir, safeFilename), buffer);
  fs.writeFileSync(path.join(textDir, `${safeFilename}.txt`), content, 'utf8');

  const index = buildIndex(platform, platformUserId);
  const document = index.documents.find((doc) => doc.filename === safeFilename);

  console.log(`[documents] Uploaded ${safeFilename} for ${platform}:${platformUserId}`);
  return {
    userKey: index.userKey,
    filename: safeFilename,
    document,
    totalDocuments: index.documents.length,
    totalChunks: index.chunks.length,
  };
}

function listDocuments(platform, platformUserId) {
  const index = readChunks(platform, platformUserId);
  return {
    userKey: getUserKey(platform, platformUserId),
    documents: index.documents,
    totalChunks: index.chunks.length,
  };
}

function retrieveRelevantChunks(platform, platformUserId, question, limit = DEFAULT_TOP_K) {
  const index = readChunks(platform, platformUserId);
  const hasDocuments = index.chunks.length > 0;
  if (!hasDocuments) {
    return { hasDocuments: false, chunks: [] };
  }

  if (isLatestDocumentReference(question)) {
    const latestDocument = getLatestDocument(index.documents);
    if (latestDocument) {
      const chunks = index.chunks
        .filter((chunk) => chunk.filename === latestDocument.filename)
        .slice(0, Math.max(limit, SUMMARY_TOP_K));
      if (chunks.length > 0) {
        return { hasDocuments: true, chunks };
      }
    }
  }

  const queryTerms = tokenize(question);
  if (queryTerms.length === 0) {
    return { hasDocuments: true, chunks: [] };
  }

  const querySet = new Set(queryTerms);
  const scored = index.chunks
    .map((chunk) => {
      const textTerms = tokenize(`${chunk.filename} ${chunk.text}`);
      const textTermCounts = new Map();
      for (const term of textTerms) {
        textTermCounts.set(term, (textTermCounts.get(term) || 0) + 1);
      }

      let score = 0;
      for (const term of querySet) {
        if (textTermCounts.has(term)) {
          score += 1 + Math.log(1 + textTermCounts.get(term));
        }
      }

      return { ...chunk, score };
    })
    .filter((chunk) => chunk.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return { hasDocuments: true, chunks: scored };
}

module.exports = {
  chunkText,
  extractChunks,
  normalizeForIntent,
  tokenize,
  buildIndex,
  getUserKey,
  listDocuments,
  retrieveRelevantChunks,
  uploadDocument,
  uploadDocumentBuffer,
};
