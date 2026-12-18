# Cloud RAG

The bridge stores original files in a private Supabase Storage bucket. PostgreSQL
stores their ownership, indexing state, page references, text chunks and embeddings.
One environment uses one `RAG_NAMESPACE`. Shared documents can be searched by
Telegram, Messenger and Zalo in that namespace. Private document uploads and
queries are enabled for direct Telegram chats and scoped by bot ID and chat ID.
The bridge validates authorization before it retrieves excerpts for the chat model (`AI_MODEL`).
In a private Telegram chat, a file upload or an explicit choice by filename sets
the active document for the current Rocket.Chat room. Follow-ups such as “this file”
or “page 2” use that room's selection. A new room starts with no active document.
The same Telegram user can still choose an earlier private document by filename,
type `/files` (or `/docs`) to list their uploaded private documents and see
which one is currently selected in the room, or type `/delete <filename>`
(or `/del <filename>`) to delete one of their own private documents.

## Provisioning

1. Create a Supabase project for the target environment and a **private** Storage
   bucket called `rag-files`. Set its upload limit to at least the bridge's
   chosen `RAG_MAX_FILE_BYTES`. Obtain a server-only Supabase secret key and
   save it to the bridge's secret store or local `.env`.
2. Obtain a PostgreSQL 15 or newer connection for the schema owner (migration 003
   uses `UNIQUE NULLS NOT DISTINCT`). Use Direct or Session
   pooler, since migrations use a session advisory lock. Configure certificate
   verification with `sslmode=verify-full` and the provider's CA when needed.
   Verify the allowed database connections in the target environment.
3. Set `RAG_MIGRATION_DATABASE_URL` in the migration environment and apply the schema.

```powershell
npm run rag:migrate
```

4. Create a dedicated application login with the database provider or through an
   authorized database administrator. Grant `CONNECT` on the database, `USAGE` on
   the `rag` schema and the schema where `vector` is installed (usually
   `extensions` on Supabase), and `SELECT, INSERT, UPDATE, DELETE` on
   `rag.documents`, `rag.chunks` and `rag.document_focus`. The application login does not need table
   ownership or schema creation privileges.
5. Fill in `RAG_DATABASE_URL`, `RAG_SUPABASE_URL`, `RAG_SUPABASE_SECRET_KEY` and
   the embedding service URL and model in `.env`. Set
   `RAG_EMBEDDING_API_KEY` if the endpoint needs authentication. Use the same
   embedding model for questions and documents. Use separate credentials for
   `AI_*`, which control the chat model (for example DeepSeek, as in `.env.example`). Keep
   `RAG_MIGRATION_DATABASE_URL` out of the deployed bridge environment.

### Embedding with Ollama (`bge-m3`)

`bge-m3` supports Vietnamese and English and works through Ollama's
OpenAI-compatible `/v1/embeddings` endpoint (no API key needed, ~1.5 GB RAM).

- **Local (`npm start`):** install [Ollama](https://ollama.com), pull the model,
  and point `.env` at localhost:

  ```powershell
  ollama pull bge-m3
  ```

  ```env
  RAG_EMBEDDING_BASE_URL=http://127.0.0.1:11434/v1
  RAG_EMBEDDING_MODEL=bge-m3
  RAG_EMBEDDING_API_KEY=
  ```

- **Docker Compose:** enable the `rag-ollama` profile, which runs Ollama and
  automatically pulls `RAG_EMBEDDING_MODEL` into the `ollama_data` volume:

  ```env
  RAG_EMBEDDING_BASE_URL=http://ollama:11434/v1
  RAG_EMBEDDING_MODEL=bge-m3
  RAG_EMBEDDING_API_KEY=
  ```

  ```powershell
  docker compose --profile rag-ollama up -d --build
  ```

Plain HTTP is allowed for `localhost`, `127.0.0.1`, `[::1]`, `ollama`, and
`host.docker.internal` (set `RAG_EMBEDDING_ALLOW_HTTP=true` for another private
internal hostname). Docker Compose defaults `OLLAMA_KEEP_ALIVE=-1` and warms up
the embedding model at bridge startup so the first query after idle stays fast.
On CPU machines, you can tune `RAG_EMBEDDING_BATCH_SIZE` (default `16`),
`RAG_EMBEDDING_TIMEOUT_MS` (default `60000` for indexing),
`RAG_EMBEDDING_QUERY_TIMEOUT_MS` (default `15000` for live queries), and
`RAG_MAX_DISTANCE` (default `0.62`). Changing either `RAG_EMBEDDING_BASE_URL` or
`RAG_EMBEDDING_MODEL` changes the embedding profile, so run
`POST /documents/:id/reindex` for existing documents afterwards.

Short-term conversation memory (`AI_HISTORY_MAX_TURNS`, default `20`, and
`AI_HISTORY_TTL_MINUTES`, default `30`) keeps recent turns for follow-up questions.
With `MAPPING_STORE=sqlite` (the Docker Compose default) the turns are also saved to
`mapping-history.db`, so they survive a restart; `AI_HISTORY_STORE=memory` keeps them
in memory only. The history clears automatically on `/clear`, `/bot`, handoff, room
close, or agent takeover.
Public weather/Wikipedia lookup is disabled by default (`AI_LIVE_LOOKUP=false`) so
support and RAG queries are not intercepted.

6. Set `AI_ENABLED=true` and `RAG_ENABLED=true`. For Telegram polling, configure a
   dedicated test bot and ensure one bridge consumes its updates. For Telegram
   webhooks, set and register `TELEGRAM_WEBHOOK_SECRET`. Messenger webhooks
   require `FB_APP_SECRET` when cloud RAG is on. Set `ADMIN_API_KEY` for
   document management on the private bridge endpoint.

Start the bridge. When running with Node, set `ROCKETCHAT_URL` to your Rocket.Chat
server. The bundled Docker Compose stack runs its own Rocket.Chat.

```powershell
npm start
```

### Other settings

| Variable | Default | Description |
| --- | --- | --- |
| `RAG_NAMESPACE` | `default` | Separates documents of different environments in one database |
| `RAG_STORAGE_BUCKET` | `rag-files` | Private Supabase Storage bucket for original files |
| `RAG_MAX_FILE_BYTES` | `12582912` (12 MB) | Largest accepted file; capped at 25 MB |
| `RAG_MAX_DOCUMENTS_PER_OWNER` | `50` | Private documents one Telegram user can keep |
| `RAG_SHOW_SOURCES` | `focused` | Source file bullets under answers: `focused`, `all` or `none` |
| `RAG_EMBEDDING_ALLOW_HTTP` | `false` | Allow plain HTTP to another private embedding host |

## Document lifecycle

You can manage `scope=shared` company documents either through the built-in web UI
at `GET /admin/documents` (sign in with `ADMIN_API_KEY`) or directly via the HTTP API.
Use `Authorization: Bearer <ADMIN_API_KEY>` for these endpoints. Use
`scope=shared` for company documents, or `platform=telegram&platformUserId=<id>`
for a private Telegram document.
Use the shared scope for reference material approved for customer-facing answers.

| Request | Purpose |
| --- | --- |
| `GET /admin/documents` | Web UI for uploading, replacing, testing RAG queries, reindexing and deleting `shared` company documents |
| `POST /documents/query` | Admin-only preview of `shared`-scope RAG excerpts (and optional AI answer) |
| `POST /documents/upload` | JSON with scope, `filename` and `content` for text |
| `POST /documents/upload/file?scope=shared&filename=policy.pdf` | Raw file body with `Content-Type: application/octet-stream` |
| `GET /documents?scope=shared` | List documents and their current indexing status |
| `POST /documents/:id/reindex` | Requeue an existing file after fixing an indexing failure or changing its embedding model |
| `DELETE /documents/:id` | Immediately hide the document from new searches and queue removal of its original |

Use `replaces=<id>` on the file upload URL or `replaces` in the JSON body to
replace a ready document in the same scope. The current document stays searchable
until its replacement is ready. Send a PDF/DOCX again if the original extraction
failed because it was unreadable. PDF scans require OCR before upload. Supported
file types are PDF, DOCX, TXT, MD, CSV, TSV and JSON.

The background worker uses PostgreSQL to claim work and recover interrupted jobs.
A temporarily failing embedding service triggers retries during indexing and
keyword search during queries. Check document status through the authenticated
API. Maintain backups of both the database and the bucket according to your
data retention policy. Changing the embedding model requires reindexing existing
documents for semantic search.

When cloud RAG is enabled, re-upload the files from the legacy
`data/documents/<platform>_<id>/original/` folders after verifying their scope.
The old store is still used when cloud RAG is disabled. Original files and
excerpts use the storage and model services configured above. Use test files
approved for those services for the first run.

## Verification

Send a text PDF in a private Telegram chat, wait for the ready message, then ask
a question phrased differently from the file. Verify the answer cites the correct
page in Telegram and Rocket.Chat. Send `/files` to confirm the document appears as
ready and active for the current room. Repeat with another Telegram user and check that
only the shared source is available to that user. Close the Rocket.Chat room and
check that “this file” in the next room prompts for a file or filename. Name the
previous file to resume asking about it. Try a question without enough
evidence and verify the existing staff handoff. Test replacement and deletion
from the private admin endpoint.

The integration test expects `RAG_TEST_DATABASE_URL` to be a disposable
PostgreSQL database with pgvector available. It mocks the remote HTTP services
and uses real PostgreSQL queries, worker extraction and HTTP routes.

```powershell
node --test test/rag.test.js
```
