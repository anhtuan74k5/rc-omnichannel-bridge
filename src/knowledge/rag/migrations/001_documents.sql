CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;
SET LOCAL search_path TO pg_catalog, extensions, public;

CREATE TABLE rag.documents (
  id uuid PRIMARY KEY,
  namespace text NOT NULL,
  owner_key text NOT NULL,
  filename text NOT NULL,
  bytes integer NOT NULL CHECK (bytes > 0),
  sha256 text NOT NULL,
  status text NOT NULL CHECK (status IN ('uploading', 'queued', 'indexing', 'ready', 'failed', 'deleting')),
  replaces_id uuid,
  notify_chat boolean NOT NULL DEFAULT false,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  attempts integer NOT NULL DEFAULT 0,
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX rag_documents_scope_idx ON rag.documents (namespace, owner_key, created_at DESC);
CREATE INDEX rag_documents_jobs_idx ON rag.documents (available_at, id)
  WHERE status IN ('uploading', 'queued', 'indexing', 'deleting');
CREATE UNIQUE INDEX rag_active_replacement_idx ON rag.documents (replaces_id)
  WHERE replaces_id IS NOT NULL AND status IN ('uploading', 'queued', 'indexing');
CREATE UNIQUE INDEX rag_document_content_idx ON rag.documents (namespace, owner_key, filename, sha256)
  WHERE status <> 'deleting';

CREATE TABLE rag.chunks (
  document_id uuid NOT NULL REFERENCES rag.documents (id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 0),
  page integer CHECK (page > 0),
  content text NOT NULL CHECK (content <> ''),
  keywords tsvector NOT NULL,
  embedding vector NOT NULL,
  embedding_profile text NOT NULL,
  PRIMARY KEY (document_id, position)
);

CREATE INDEX rag_chunks_keywords_idx ON rag.chunks USING gin (keywords);
