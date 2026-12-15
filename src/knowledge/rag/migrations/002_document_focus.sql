CREATE TABLE rag.document_focus (
  namespace text NOT NULL,
  owner_key text NOT NULL,
  document_id uuid NOT NULL REFERENCES rag.documents(id) ON DELETE CASCADE,
  selected_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (namespace, owner_key)
);
