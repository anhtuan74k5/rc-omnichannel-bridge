ALTER TABLE rag.documents
  ADD CONSTRAINT documents_namespace_id_key UNIQUE (namespace, id);

-- Existing selections have no known room. Keep them without assigning them to a new conversation.
ALTER TABLE rag.document_focus
  ADD COLUMN room_id text CHECK (room_id IS NULL OR btrim(room_id) <> ''),
  DROP CONSTRAINT document_focus_pkey,
  DROP CONSTRAINT document_focus_document_id_fkey,
  ADD CONSTRAINT document_focus_room_key UNIQUE NULLS NOT DISTINCT (namespace, owner_key, room_id),
  ADD CONSTRAINT document_focus_document_fkey FOREIGN KEY (namespace, document_id)
    REFERENCES rag.documents (namespace, id) ON DELETE CASCADE;

CREATE INDEX document_focus_document_idx ON rag.document_focus (namespace, document_id);
