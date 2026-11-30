const { StorageClient } = require('@supabase/storage-js');
const baseUrl = process.env.RAG_SUPABASE_URL?.trim().replace(/\/+$/, '');
const key = process.env.RAG_SUPABASE_SECRET_KEY;
const bucket = process.env.RAG_STORAGE_BUCKET || 'rag-files';

async function request(url, options) {
  return fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(45000) });
}

const client = baseUrl && key ? new StorageClient(`${baseUrl}/storage/v1`, {
  apikey: key,
}, request) : null;

function requireStorage() {
  if (!client || new URL(baseUrl).protocol !== 'https:') {
    throw new Error('Set RAG_SUPABASE_URL to an HTTPS URL and configure RAG_SUPABASE_SECRET_KEY.');
  }
  return client;
}

async function check() {
  const { data, error } = await requireStorage().getBucket(bucket);
  if (error || data?.public !== false) throw new Error('The RAG Storage bucket must exist and be private.');
}

async function upload(id, buffer) {
  const { error } = await requireStorage().from(bucket).upload(id, buffer, {
    contentType: 'application/octet-stream',
    upsert: false,
  });
  if (error) throw new Error('RAG object upload failed.');
}

async function download(id) {
  const { data, error } = await requireStorage().from(bucket).download(id);
  if (error || !data) throw new Error('RAG object download failed.');
  return Buffer.from(await data.arrayBuffer());
}

async function remove(id) {
  const { error } = await requireStorage().from(bucket).remove([id]);
  if (error) throw new Error('RAG object deletion failed.');
}

module.exports = { check, upload, download, remove };
