# Rocket.Chat Omnichannel Bridge

A Node.js bridge that connects **Telegram** and **Facebook Messenger** to
**Rocket.Chat Omnichannel** through the Livechat API (`/api/v1/livechat/*`). A
**Zalo Official Account** channel is included too, tested against a mock only.

What it does:

- Forwards customer messages from Telegram and Messenger into a Rocket.Chat
  Omnichannel room, one visitor and one room per customer.
- Delivers agent replies back to the right platform, pushed by the Rocket.Chat
  Omnichannel webhook (under a second) with polling as a fallback.
- Carries text, emoji, images, files, video, voice, audio, GIFs and static
  stickers in both directions.
- Keeps the visitor/room mapping on disk (JSON file or SQLite), so conversations
  continue after a restart.
- Optional AI auto-reply that uses business facts and documents uploaded for each
  customer, and hands the conversation to a human agent when it cannot answer.
- Runs either with `npm start` next to an existing Rocket.Chat, or as a complete
  Docker Compose stack (Rocket.Chat, MongoDB, NATS, the bridge and optional HTTPS).

## Contents

- [Architecture](#architecture)
- [Requirements](#requirements)
- [Quick start (Node.js)](#quick-start-nodejs)
- [Run the whole stack with Docker Compose](#run-the-whole-stack-with-docker-compose)
- [Configuration](#configuration)
- [Telegram: polling or webhook](#telegram-polling-or-webhook)
- [Facebook Messenger](#facebook-messenger)
- [Rocket.Chat Omnichannel webhook](#rocketchat-omnichannel-webhook)
- [Zalo (mock only)](#zalo-mock-only)
- [Conversations: AI, closing, failures, edits](#conversations-ai-closing-failures-edits)
- [Text formatting and media](#text-formatting-and-media)
- [Bridge HTTP API](#bridge-http-api)
- [Logging, retries and stored data](#logging-retries-and-stored-data)
- [Testing](#testing)
- [Troubleshooting](#troubleshooting)
- [Known limitations](#known-limitations)
- [Project layout](#project-layout)
- [Contributors](#contributors)

## Architecture

```mermaid
flowchart LR
    TG[Telegram Bot API] -- "updates (polling or webhook)" --> B[Bridge]
    FB[Facebook Messenger] -- "webhook (HMAC signed)" --> B
    B -- "visitor messages, files<br/>/api/v1/livechat/*" --> RC[Rocket.Chat Omnichannel]
    RC -- "Omnichannel webhook<br/>(agent messages, close)" --> B
    B -. "fallback polling<br/>messages.history" .-> RC
    B -- "sendMessage / sendPhoto ..." --> TG
    B -- "Send API" --> FB
    RC --- AG((Agents in the<br/>Rocket.Chat UI))
```

- **Customer → agent:** each platform message becomes a visitor message in the
  customer's Livechat room (created on the first message).
- **Agent → customer:** Rocket.Chat pushes each agent message to
  `POST /webhook/rocketchat`. Polling `messages.history` keeps running as a safety
  net and speeds up when the webhook goes quiet. Both paths share one delivery
  queue per customer and a list of delivered message ids, so nothing is sent twice.

## Requirements

- Node.js 22.13 or newer (CI tests Node 22 and 24; the Docker image uses Node 22).
- A Rocket.Chat server with Omnichannel enabled, plus an agent account or a
  Personal Access Token. Not needed with Docker Compose, which creates both.
- A Telegram bot token (from BotFather) if you use Telegram.
- A Facebook Page, a Meta app and a Page Access Token if you use Messenger.
- An OpenAI-compatible API key if you turn on the AI.

## Quick start (Node.js)

```bash
git clone https://github.com/anhtuan74k5/rc-omnichannel-bridge.git
cd rc-omnichannel-bridge
npm install
cp .env.example .env        # PowerShell: Copy-Item .env.example .env
```

Fill in `.env` (see [Configuration](#configuration)), then:

```bash
npm start        # or: npm run dev   (restarts on file changes)
```

The bridge listens on `PORT` (default `3000`). Rocket.Chat usually already uses
port 3000, so set a different port for the bridge and point it at Rocket.Chat:

```env
PORT=3001
ROCKETCHAT_URL=http://localhost:3000
```

Messenger needs a public HTTPS URL for its webhook. For local development use a
tunnel such as ngrok (see [Facebook Messenger](#facebook-messenger)). Telegram
polling needs no public URL: set `TELEGRAM_POLLING=true`.

## Run the whole stack with Docker Compose

`docker-compose.yml` starts everything with one command: MongoDB (single-node
replica set), NATS, Rocket.Chat 8.9.0, a one-shot `rc-setup` service, the bridge,
and Caddy for HTTPS when you deploy to a server.

```mermaid
flowchart TB
    NET["Internet<br/>(Meta, Telegram, agents' browsers)"] -- https --> CADDY
    subgraph stack ["docker compose"]
        CADDY["caddy<br/>(profile: proxy)"]
        BR["bridge :3001<br/>volume bridge_data"]
        RC["rocketchat :3000"]
        SETUP["rc-setup<br/>(runs once per up)"]
        DB[("mongodb rs0<br/>volume mongodb_data")]
        NATS[nats]
        CADDY -- "/webhook/facebook, telegram, zalo" --> BR
        CADDY -- "everything else (agent UI)" --> RC
        BR -- "Livechat REST API" --> RC
        RC -- "Omnichannel webhook (internal)" --> BR
        SETUP -- "admin REST API" --> RC
        RC --> DB
        RC --> NATS
    end
```

### On your computer

1. Copy `.env.example` to `.env` and fill it in. With Docker you need at least:
   - `RC_ADMIN_PASSWORD`: the Rocket.Chat admin created on the first start;
   - `ROCKETCHAT_AGENT_USERNAME` and `ROCKETCHAT_AGENT_PASSWORD`: the account the
     bridge logs in with (`rc-setup` creates it);
   - `ROCKETCHAT_WEBHOOK_SECRET`: any long random string;
   - the Telegram and/or Facebook tokens.

   For Telegram without a public URL, set `TELEGRAM_POLLING=true`.

   > With Docker the bridge **always** logs in with the agent username and password.
   > `ROCKETCHAT_AUTH_TOKEN` / `ROCKETCHAT_USER_ID` are ignored there: a token from
   > another Rocket.Chat is not valid in the stack's fresh Rocket.Chat.

2. Start the stack:

   ```bash
   docker compose up -d --build
   docker compose ps               # bridge "healthy", rc-setup "Exited (0)"
   docker compose logs -f bridge
   ```

3. Open `http://localhost:3000`, sign in as an agent and set your status to
   **Available**. Messenger still needs a tunnel (for example ngrok) to port 3001
   while you run on your own computer.

`rc-setup` runs before the bridge on every `docker compose up` and changes nothing
when Rocket.Chat is already set up. It:

- signs in as the admin;
- turns on Omnichannel;
- creates the bridge's agent account and keeps its password in step with `.env`;
- points the Omnichannel webhook at `http://bridge:3001/webhook/rocketchat`.

Rocket.Chat and the bridge talk over the Docker network, so this part needs neither
`host.docker.internal` nor a tunnel. If the admin password in `.env` no longer
matches but the agent account still works, `rc-setup` logs a warning and lets the
bridge start.

> Rocket.Chat refuses to open a new room while **no agent is online**
> (`no-agent-online`); the bridge then tells the customer. Keep at least one agent
> signed in and Available.

### On a server (instead of your computer and a tunnel)

1. Use an Ubuntu server with 2 vCPU and 4 GB RAM, and install Docker. Point a
   domain (A record) at the server and open ports 80 and 443.
2. In `.env`, set `PUBLIC_DOMAIN=chat.example.com` and
   `RC_ROOT_URL=https://chat.example.com`.
3. Run `docker compose --profile proxy up -d --build`. Caddy obtains and renews a
   Let's Encrypt certificate by itself.
4. In Meta for Developers → Messenger → Webhooks, set the Callback URL to
   `https://<PUBLIC_DOMAIN>/webhook/facebook`. Keep the same Verify token.

Only the platform webhooks (Facebook, Telegram, Zalo) and the Rocket.Chat UI are public.
`/health`, `/documents`, `/admin/documents` and the Rocket.Chat webhook answer `404` from
outside. Check health on the server with `curl http://127.0.0.1:3001/health`.
MongoDB and NATS publish no ports, and Rocket.Chat and the bridge listen on
`127.0.0.1` only (change with `RC_BIND_IP` / `BRIDGE_BIND_IP`).

### Data, updates and removal

| Task | Command |
|---|---|
| Update after `git pull` | `docker compose up -d --build` (data stays in the volumes) |
| Back up Rocket.Chat | `docker compose exec mongodb mongodump --archive > rc-backup.archive` |
| Back up the bridge | stop the bridge, then copy the `bridge_data` volume (`mapping.db`, Telegram offset, documents) |
| Stop | `docker compose down` |
| Stop and **delete all data** | `docker compose down -v` |

## Configuration

All settings come from environment variables, usually from `.env`.
`.env.example` lists every variable with a comment.

### Rocket.Chat

| Variable | Required | Description |
|---|---|---|
| `ROCKETCHAT_URL` | Yes | Rocket.Chat base URL |
| `ROCKETCHAT_AUTH_TOKEN` | One of the two pairs | Personal Access Token |
| `ROCKETCHAT_USER_ID` | With the token | User id that owns the token |
| `ROCKETCHAT_AGENT_USERNAME` | Other pair | Agent username (required with Docker) |
| `ROCKETCHAT_AGENT_PASSWORD` | Other pair | Agent password (required with Docker) |
| `ROCKETCHAT_DEPARTMENT_ID` | No | Department assigned to new visitors |
| `ROCKETCHAT_POLL_INTERVAL_MS` | No | Polling interval, minimum and default `10000` |
| `ROCKETCHAT_POLL_MAX_CALLS_PER_MINUTE` | No | `messages.history` calls per minute for **all** rooms together, default `8` |
| `ROCKETCHAT_HOT_WINDOW_MS` | No | A room counts as busy for this long after its last message, default `600000` |
| `ROCKETCHAT_MAX_MESSAGE_RETRIES` | No | Attempts for a temporary delivery failure, default `3` |
| `ROCKETCHAT_WEBHOOK_SECRET` | No | Enables `POST /webhook/rocketchat`; must match Rocket.Chat |
| `ROCKETCHAT_WEBHOOK_SILENCE_MS` | No | Webhook silent this long = considered down, default `300000` |
| `ROCKETCHAT_WEBHOOK_FALLBACK_POLL_MS` | No | Polling interval while the webhook is alive, default `60000` |
| `ROCKETCHAT_STARTUP_RETRIES` | No | Agent login attempts at startup while Rocket.Chat is not ready yet, default `15`; a wrong password stops at once |
| `ROCKETCHAT_STARTUP_RETRY_DELAY_MS` | No | Pause between those attempts, default `3000` |
| `RC_ROOT_URL` | No | Rocket.Chat address for the link in `/admin/documents`; defaults to `ROCKETCHAT_URL` (`http://localhost:3000` when that is the internal Docker name) |

When both `ROCKETCHAT_AUTH_TOKEN` and `ROCKETCHAT_USER_ID` are set (outside Docker),
the token is used instead of the username and password.

Polling shares one call budget across rooms. Each tick polls only as many rooms as
the budget allows, busy rooms first, and quiet rooms still get their turn. A room the
agent just closed, or one whose push failed, is polled on the next tick. Rocket.Chat's
default API limit is 10 calls per minute, so raise it first (Administration → Settings
→ Rate Limiter → API) if you raise `ROCKETCHAT_POLL_MAX_CALLS_PER_MINUTE`.

### Telegram

| Variable | Required | Description |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | For Telegram | Token from BotFather |
| `TELEGRAM_POLLING` | No | `true` to receive updates with `getUpdates` |
| `TELEGRAM_POLL_INTERVAL_MS` | No | Polling interval, default `2000` |
| `TELEGRAM_POLL_CONCURRENCY` | No | Customers of one polled batch handled at the same time, default `4`; `1` = one at a time |
| `TELEGRAM_WEBHOOK_SECRET` | Recommended for webhooks | Secret checked on every webhook request |
| `TELEGRAM_WEBHOOK_URL` | For the helper | Public URL of `/webhook/telegram` |
| `TELEGRAM_ALLOWED_CHAT_IDS` | No | Comma-separated chat ids; empty allows every chat |
| `TELEGRAM_MAX_DOCUMENT_BYTES` | No | Document size limit, default 100 MB (the cloud Bot API stops at 20 MB) |
| `TELEGRAM_MAX_MEDIA_BYTES` | No | Photo/video/voice size limit, default 20 MB (100 MB with a local Bot API server) |
| `TELEGRAM_LOCAL_FILES_DIR` | No | Folder shared with a [local Bot API server](#files-above-20-mb-local-bot-api-server) |
| `TELEGRAM_MAX_UPDATE_RETRIES` | No | Attempts per update (polling or webhook) before it is skipped, default `3` |
| `TELEGRAM_RENDER_MARKDOWN` | No | Default `true`; `false` sends agent messages as plain text |

With polling off and no `TELEGRAM_WEBHOOK_SECRET`, the bridge logs a startup warning
because webhook requests are not authenticated.

#### Files above 20 MB: local Bot API server

The cloud Bot API lets a bot download at most 20 MB. A
[local Bot API server](https://github.com/tdlib/telegram-bot-api) in `--local` mode
has no such limit. Rocket.Chat's own upload limit (100 MB by default) then applies,
and each file is held in memory while it is relayed.

> This path is tested with a stub only. It has not been run against a real server,
> which needs your own `api_id` and `api_hash`.

1. Create `api_id` and `api_hash` at <https://my.telegram.org>.
2. Move the bot off the cloud server by calling
   [`logOut`](https://core.telegram.org/bots/api#logout) once. While logged out you
   cannot return to the cloud API for 10 minutes.
3. Add to `.env`:

   ```env
   TELEGRAM_API_ID=123456
   TELEGRAM_API_HASH=your-api-hash
   TELEGRAM_API_BASE_URL=http://telegram-bot-api:8081
   TELEGRAM_LOCAL_FILES_DIR=/var/lib/telegram-bot-api
   ```

4. Start with the profile: `docker compose --profile telegram-local up -d --build`.

The Compose service uses the community image `aiogram/telegram-bot-api`. The bridge
reads the server's files through a shared read-only volume (group 101) and opens
nothing outside `TELEGRAM_LOCAL_FILES_DIR`.

### Facebook Messenger settings

| Variable | Required | Description |
|---|---|---|
| `FB_PAGE_ACCESS_TOKEN` | For Messenger | Page Access Token |
| `FB_VERIFY_TOKEN` | For Messenger | Token Meta sends when it verifies the webhook |
| `FB_APP_SECRET` | Recommended | App Secret; verifies `X-Hub-Signature-256` |
| `FB_MAX_MEDIA_BYTES` | No | Attachment size limit, default 25 MB (the Messenger limit) |
| `FB_HUMAN_AGENT_TAG` | No | `true` retries late replies with the `HUMAN_AGENT` tag (see below) |
| `FB_PAGE_ID` | No | Used only by `npm run fb:check` and `npm run demo:check` to confirm the token belongs to this Page |

Tokens and secrets are never written to the log.

### AI and documents

Cloud RAG setup and test instructions are in [docs/rag.md](docs/rag.md).

| Variable | Default | Description |
|---|---|---|
| `AI_ENABLED` | `false` | Turn on AI auto-replies |
| `AI_API_KEY` | empty | OpenAI-compatible API key |
| `AI_BASE_URL` | `https://api.openai.com/v1` | API base URL |
| `AI_MODEL` | `gpt-4o-mini` | Model name |
| `AI_BUSINESS_CONTEXT` | empty | Business facts the AI may use |
| `AI_HANDOFF_MESSAGE` | see `src/constants/messages.js` | Sent when the AI hands over to an agent |
| `AI_RESUME_AFTER_MINUTES` | `30` | AI stays silent in a room this long after a handoff or an agent reply |
| `AI_TIMEOUT_MS` | `30000` | A slower AI answer is dropped and the message goes to an agent |
| `AI_JSON_MODE` | `true` | Ask for a JSON answer (`response_format`); retried without it if the provider rejects it |
| `AI_MAX_TOKENS` | `4096` | Longest answer the model may produce; `0` keeps the provider's default |
| `AI_LIVE_LOOKUP` | `false` | Opt-in public weather/Wikipedia lookup; off by default so support/RAG queries are not intercepted |
| `AI_HISTORY_MAX_TURNS` | `20` | Short-term conversation turns (`user`+`assistant`) kept per customer for follow-ups, at most `40`; `0` disables |
| `AI_HISTORY_TTL_MINUTES` | `30` | Idle minutes before short-term AI conversation history expires |
| `AI_HISTORY_STORE` | empty | Where that history is kept: saved to SQLite when `MAPPING_STORE=sqlite` (so it survives a restart), otherwise in memory. `memory` forces memory, `sqlite` forces SQLite |
| `AI_HISTORY_DB` | `mapping-history.db` next to `mapping.db` | SQLite file for the AI history; setting it turns SQLite on |
| `ADMIN_API_KEY` | empty | Bearer key for `/documents` and `/admin/documents`; empty disables document endpoints (`503`) |
| `REQUEST_BODY_LIMIT` | `2mb` | Body limit for `/documents/upload` only |
| `DOCUMENT_CHUNK_SIZE` | `1200` | Document chunk size |
| `DOCUMENT_CHUNK_OVERLAP` | `150` | Overlap between chunks |
| `DOCUMENT_TOP_K` | `6` | Chunks used to answer a question |
| `DOCUMENT_SUMMARY_TOP_K` | `8` | Chunks used for a summary |

The AI only uses `AI_BUSINESS_CONTEXT`, documents uploaded for the same platform and
user and, with Cloud RAG, the shared company documents. When that is not enough it hands the conversation to an agent instead of
guessing. Without Cloud RAG, documents are matched by keywords, not by meaning;
with Cloud RAG (`RAG_ENABLED=true`) they are searched by keywords and meaning.

### Runtime

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Bridge HTTP port (`3001` inside Docker) |
| `WEBHOOK_BODY_LIMIT` | `1mb` | Body limit for every route except `/documents/upload`; larger bodies get `413` |
| `RATE_LIMIT_PER_MINUTE` | `20` | Messages per customer per minute; extra messages are skipped once with a notice. `0` disables |
| `HTTP_TIMEOUT_MS` | `15000` | Timeout for normal HTTP requests |
| `HTTP_UPLOAD_TIMEOUT_MS` | `120000` | Timeout for media downloads and uploads |
| `MAX_OUTBOUND_MEDIA_BYTES` | 50 MB | Largest Rocket.Chat file the bridge downloads to forward |
| `ROCKETCHAT_MAX_MESSAGE_RETRIES` | `3` | Minimum attempts before a waiting message (either direction) is given up |
| `ROCKETCHAT_RETRY_BASE_MS` | `5000` | First pause between attempts; doubles up to 60 s |
| `ROCKETCHAT_RETRY_WINDOW_MS` | `600000` | Minimum time to keep trying |
| `CONVERSATION_CLOSED_NOTICE` | `true` | Tell the customer when an agent ends the chat |
| `CONVERSATION_CLOSED_MESSAGE` | see `src/constants/messages.js` | Custom text for that notice |
| `MAPPING_STORE` | `json` (`sqlite` in Docker Compose) | How the visitor/room mapping is stored |
| `MAPPING_FILE` | `./mapping.json` | JSON mapping file; also the source of the one-time SQLite import |
| `MAPPING_DB` | `./mapping.db` | SQLite database, used with `MAPPING_STORE=sqlite` |
| `LOG_LEVEL` | empty | `debug` also logs routine events (Messenger read receipts, delivery reports, echoes) |
| `DEBUG_POLLING` | `false` | Log polling requests |
| `DEBUG_DUMP_PAYLOADS` | `false` | Write selected raw payloads to `debug-dumps/` |
| `TZ` | `Asia/Bangkok` | Process time zone (same offset as Vietnam) |

### Startup checks and the mock server

On start the bridge calls Facebook `/me` and `debug_token`, and Telegram `getMe`. It
logs `Token OK`, or a warning: `Token check FAILED`, `Token expires soon`, or
`Data access window ends soon`. The last two appear when less than 7 days are left.
A failed check only warns; it never stops the bridge.

A Page Access Token made from a long-lived user token never expires (`expires: never`).
Meta still limits *data access* to 90 days after a Page admin last used or granted the
app (`dataAccessUntil` in the log). Before that date, regenerate the Page token.
Telegram bot tokens do not expire.

`FB_GRAPH_BASE_URL`, `TELEGRAM_API_BASE_URL` and `ZALO_API_BASE_URL` (optional)
change the platform API origins, so a test bridge can talk to the included mock instead:

```bash
node scripts/e2e/mock-platforms.js 4010
```

The mock injects faults through `POST /__fault`, for example
`{"platform":"facebook","fault":"fb-190","count":1}`. Available faults:

- Facebook: `fb-190`, `fb-551`, `fb-10`, `fb-2018278`, `fb-100`, `fb-rate`.
- Telegram: `tg-401`, `tg-403`, `tg-400-chat`, `tg-400-parse`.
- Zalo: `zalo-216`, `zalo-230`, `zalo-213`, `zalo-32`.
- Any platform: `http-429`, `http-500`, `http-503`, `timeout`.
- Token checks: `ok-token-expiring`, `ok-data-access-expiring`.

Use the mock only with a test bridge (its own port and `.env`), never with the real one.

## Telegram: polling or webhook

### Polling (simplest, no public URL)

```env
TELEGRAM_POLLING=true
TELEGRAM_BOT_TOKEN=<your-token>
```

The bridge calls `getUpdates` on a timer. A failed update is retried up to
`TELEGRAM_MAX_UPDATE_RETRIES` times (waiting for an unavailable Rocket.Chat does not
count). The last handled `update_id` is saved next to `mapping.json` (`*.tgoffset`,
tied to the bot token), so a restart does not process the last message again. While polling is on, `POST /webhook/telegram` answers `404`.

The customers in one `getUpdates` batch are handled in parallel, at most
`TELEGRAM_POLL_CONCURRENCY` at a time; one customer's messages stay strictly in order.
A message that fails or waits for Rocket.Chat holds back only that customer. Each
parallel file transfer is held in memory, so lower the value on a small server.

### Webhook

```env
TELEGRAM_POLLING=false
TELEGRAM_WEBHOOK_URL=https://example.com/webhook/telegram
TELEGRAM_WEBHOOK_SECRET=a-long-random-secret
```

Register the webhook with the helper. It sends `secret_token` when configured and
the list of `allowed_updates` the bridge handles:

```bash
npm run tg:set-webhook
```

Requests without the secret, or with a wrong one, get `401` and are not processed.

## Facebook Messenger

Register this callback URL in Meta for Developers (Messenger → Webhooks) and
subscribe the Page to the `messages` field:

```text
GET  https://<domain>/webhook/facebook    (verification)
POST https://<domain>/webhook/facebook    (events)
```

Meta must send `FB_VERIFY_TOKEN` when it verifies the URL, and it only accepts
public HTTPS. For development, use a tunnel with a fixed domain, so the callback
URL never changes. Examples are an ngrok static domain or Cloudflare Tunnel:

```bash
ngrok http --url=<your-name>.ngrok-free.app 3001
```

Replace `3001` with the bridge's `PORT`. `npm run fb:check` checks the Facebook
settings in `.env` without printing any secret.

> While the Meta app is in **Development** mode, only people with a role on the app
> can message the Page. Public use needs App Review for `pages_messaging`.

### Webhook security and ordering

- With `FB_APP_SECRET` set, every `POST /webhook/facebook` must carry a valid
  `X-Hub-Signature-256` (HMAC-SHA256 of the raw body). Requests without one, or
  with a wrong one, get `401`. Without the secret the bridge logs a startup warning
  and accepts unsigned requests, so always set it when the webhook is public. With
  Cloud RAG enabled and no secret, the webhook answers `503`.
- The bridge answers `200` straight after the signature check, then works from a
  queue. Meta waits only about 20 seconds, so a slow AI or Rocket.Chat never makes
  Meta resend.
- Messages from the **same customer** are handled one at a time, in order. Different
  customers are handled in parallel.
- A message Meta sends again (same `message.mid`) is skipped, even after a restart.
  The last 100 ids per customer are kept in `mapping.json`.
- On Ctrl+C / `SIGTERM` the bridge waits up to 10 seconds for the queue to finish.

### Late replies (24-hour window)

Messenger only accepts replies within 24 hours of the customer's last message.
After that Meta refuses the reply (code `10`, subcode `2018278`). The bridge does
not retry, and the agent sees a `⚠️ [Bridge]` notice in the room. With
`FB_HUMAN_AGENT_TAG=true` the bridge retries once with the `HUMAN_AGENT` tag, which
Meta allows for 7 days. This only works if the Meta app has the "Human Agent"
permission.

## Rocket.Chat Omnichannel webhook

Rocket.Chat can push every agent message to the bridge instead of waiting for polling.

1. Set `ROCKETCHAT_WEBHOOK_SECRET` in `.env` and restart the bridge. Without it,
   `POST /webhook/rocketchat` answers `503`.
2. In Rocket.Chat (Omnichannel → Webhooks, or Administration → Settings →
   Omnichannel → CRM Integration) set:
   - **Webhook URL:** `http://host.docker.internal:<PORT>/webhook/rocketchat` when
     Rocket.Chat runs in Docker and the bridge runs with `npm start`, or
     `http://bridge:3001/webhook/rocketchat` with Docker Compose (`rc-setup` sets it);
   - **Secret Token:** the same value as `ROCKETCHAT_WEBHOOK_SECRET`;
   - turn on **Send Request on Chat Close**, **Visitor Messages** and **Agent Messages**.

Requests are checked with the `X-RocketChat-Livechat-Token` header and answered with
`200` at once. Delivery uses the same path as polling (same error handling, notices
and AI pause). `GET /health` shows the webhook state under `rocketChatWebhook`.

## Zalo (mock only)

The Zalo Official Account channel shows that a third platform fits the same
pipeline. It follows Zalo's public documentation and is tested against the mock;
**it has not been verified with a real Official Account**, and it does not refresh
the access token.

| Variable | Default | Description |
|---|---|---|
| `ZALO_ENABLED` | `false` | `true` turns on `POST /webhook/zalo` |
| `ZALO_APP_ID`, `ZALO_OA_SECRET_KEY` | empty | Verify `X-ZEvent-Signature`; without them every webhook is rejected |
| `ZALO_ACCESS_TOKEN` | empty | OA access token for sending |
| `ZALO_API_BASE_URL` | `https://openapi.zalo.me` | API origin |
| `ZALO_MEDIA_HOSTS` | `.zdn.vn,.zadn.vn,.zaloapp.com` | Hosts attachments may be downloaded from |
| `ZALO_MAX_MEDIA_BYTES` | 25 MB | Largest inbound attachment |

Customers' text, images, audio, video, files, locations and links reach the room.
Agents can send text, JPG/PNG/GIF images and PDF/Word files.

## Conversations: AI, closing, failures, edits

- **AI handoff.** When the AI hands a conversation to an agent, or an agent replies,
  the AI stays silent in that room for `AI_RESUME_AFTER_MINUTES` and announces the
  handoff only once. The customer can type `/bot` to turn the AI back on. If no AI
  key is set, or the AI is off, every message goes straight to the agents.
- **Agent closes the chat.** The customer gets "the conversation has ended" exactly
  once, even when the webhook and polling both report the close. Turn it off with
  `CONVERSATION_CLOSED_NOTICE=false`. The customer's next message opens a **new room**,
  also when Rocket.Chat answers `room-closed`.
- **Rocket.Chat unavailable.** Customer messages wait and are delivered in order
  when it is back; the customer is told once (see
  [Logging, retries and stored data](#logging-retries-and-stored-data)).
- **Delivery failures.** For agent messages, temporary errors (network, 5xx, rate limits) are retried up
  to `ROCKETCHAT_MAX_MESSAGE_RETRIES` times. Permanent errors stop at once: a blocked
  bot, a closed 24-hour window, or rejected content. When the bridge gives up it
  posts `⚠️ [Bridge] …` in the room so the agent knows. A rejected token (Facebook
  `190`, Telegram `401`) is logged as `[ALERT]` and shown in `/health`.
- **Edited Telegram messages** reach the room as a new message starting with `✏️`
  ("the customer edited the message"), without running the AI. Edited captions are
  ignored.
- **Rate limit.** More than `RATE_LIMIT_PER_MINUTE` messages per minute from one
  customer: the extra messages are skipped and the customer is told once.

## Text formatting and media

### Agent messages to Telegram

Agent messages and file captions are converted from Rocket.Chat Markdown to Telegram
HTML (`parse_mode: "HTML"`):

| Rocket.Chat | Telegram |
|---|---|
| `*bold*` or `**bold**` | **bold** |
| `_italic_` or `__italic__` | _italic_ |
| `~strike~` or `~~strike~~` | ~~strike~~ |
| `` `code` `` | inline code |
| fenced code block (with an optional language) | code block |
| `[label](https://...)` | link (`http`, `https`, `tg` and `mailto` only) |

- Nothing inside code is formatted, so `snake_case_name`, `2 * 3 * 4` and URLs that
  contain `_` stay as they are.
- Invalid or badly nested syntax falls back to plain text, and no message is lost.
  If Telegram still rejects the entities, the same text is sent once more as plain text.
- Only agent messages are formatted. System messages, bridge notices and AI answers
  are sent as written.
- Long messages are split at 4096 characters (captions at 1024). A code fence cut
  in the middle is closed and reopened in the next part.
- `TELEGRAM_RENDER_MARKDOWN=false` turns this off.

### Agent messages to Messenger

Messenger has no formatting, so Markdown symbols are removed. Messages longer than
2000 characters are split, preferably at a line break. Messenger has no captions
either, so text sent with a file arrives as a separate message right after the file.

### Text handling (both platforms)

- Known shortcodes such as `:smile:` and `:thumbsup:` become emoji; unknown ones
  are kept. Code is never converted.
- Telegram text is normalized to Unicode NFC before it goes to Rocket.Chat.
- Splitting works on grapheme clusters, so combined emoji and flags are never cut in half.

### Media

| Direction | Supported |
|---|---|
| Telegram → Rocket.Chat | Photos, files of any type, video, voice, audio (including MP3), GIF/animation, video notes, static WebP stickers. Contacts, locations and venues are not forwarded: the room gets a note and the customer is told |
| Rocket.Chat → Telegram | Photos, GIFs, video, audio/voice, documents |
| Messenger → Rocket.Chat | Images, video, audio, files, stickers (one image per sticker); locations as a map link |
| Rocket.Chat → Messenger | Images, GIFs (as images), video, audio/voice, files |

- Messenger attachments are downloaded only from Meta's CDN hosts (`fbcdn.net`,
  `fbsbx.com`, `facebook.com`). Any other URL is refused.
- Files without an extension get one from their content (magic bytes), so audio
  from Messenger gets a player in Rocket.Chat.
- Messenger refuses archives (`.zip`, `.rar`, `.7z`). The customer gets a clear
  "this file type is not supported" notice instead of "try again later".
- The Page Access Token travels in the `Authorization` header, never in a URL.
- Files above the size limits are refused and the customer is told.
- Agent files are downloaded only from Rocket.Chat upload paths on `ROCKETCHAT_URL`.
  If Rocket.Chat redirects to external storage, the agent credentials are not sent there.
  A link card pointing elsewhere is delivered as ordinary text.

## Bridge HTTP API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Status, active rooms, queue depth, rate-limit counters, webhook state |
| `GET` | `/webhook/facebook` | Facebook webhook verification |
| `POST` | `/webhook/facebook` | Facebook events |
| `POST` | `/webhook/telegram` | Telegram updates (webhook mode) |
| `POST` | `/webhook/zalo` | Zalo events (`404` unless `ZALO_ENABLED=true`) |
| `POST` | `/webhook/rocketchat` | Rocket.Chat Omnichannel events (needs `ROCKETCHAT_WEBHOOK_SECRET`) |
| `POST` | `/documents/upload` | Upload a document for one customer (or `scope=shared`) |
| `GET` | `/documents` | List documents in a scope |
| `POST` | `/documents/query` | Admin-only preview of `shared`-scope RAG search (and optional AI answer) |
| `GET` | `/admin/documents` | Built-in web UI to manage, replace and test `scope=shared` company documents (sign in with `ADMIN_API_KEY`) |

`GET /health` returns these fields, and none of them is a secret:

- `status`, `activeRooms`, `facebookQueueDepth`, `uptimeSeconds`;
- `lastAgentPollAt`, `lastTelegramPollAt`;
- `rocketChat429`, `customerRateLimited`;
- `credentialsRejectedAt`, `facebookTokenConfigured` (true or false);
- `rocketChatWebhook`;
- `ai` (`handled`, `handoff`, `errors` counters) and `rag` (`enabled`, plus `namespace` and
  `embedFallbacks` when RAG is on).

Every `/documents` route needs `Authorization: Bearer <ADMIN_API_KEY>` (the RAG-only routes
are listed in [docs/rag.md](docs/rag.md)):

```bash
curl -X POST "http://localhost:3001/documents/upload" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <ADMIN_API_KEY>" \
  -d '{"platform":"telegram","platformUserId":"222333444","filename":"faq.md","content":"Opening hours: 8:00-17:00, Monday to Friday."}'
```

Documents are stored per `platform` + `platformUserId`. Supported types: `.txt`,
`.md`, `.csv`, `.tsv`, `.json`, `.jsonl`, `.html`, `.htm`, `.xml`, `.yaml`, `.yml`,
`.log`, `.ini`, `.conf`, `.env`, `.pdf` and `.docx`. A file a customer sends in
Telegram always goes to the agent; with the AI on, readable documents are indexed too.

## Logging, retries and stored data

- A failing agent message is retried with growing pauses (5 s up to 60 s) and given up
  only after `ROCKETCHAT_MAX_MESSAGE_RETRIES` attempts spread over at least
  `ROCKETCHAT_RETRY_WINDOW_MS` (10 minutes). Later messages wait, so order is kept. A
  refusal that retrying cannot fix is reported to the agent at once. A long message
  resumes from the part that failed; if only the rest of a long file caption fails,
  the file is not sent again and the agent is told. If the customer moves to a new
  room before a message could be sent, the agent is told there.
- A customer message that Rocket.Chat cannot take for a temporary reason (network
  error, timeout, `408`, `429`, `5xx`) is kept and retried with the same pauses and the
  same limits (`ROCKETCHAT_MAX_MESSAGE_RETRIES`, `ROCKETCHAT_RETRY_BASE_MS`,
  `ROCKETCHAT_RETRY_WINDOW_MS`). The same customer's later messages wait behind it;
  other customers are not held. The customer is told once per outage that the message
  will be delivered later. Another kind of error, or the end of the window, gives one
  "system unavailable" notice and the message is dropped, with a log line. This covers
  text, edits, captions and file uploads; the AI is asked only once per message, and its
  answer reaches the customer without waiting.
  - Telegram polling keeps the update offset below the waiting update, so Telegram still
    holds the message if the bridge restarts. Updates handled behind it are listed in
    `*.tgoffset` so they are not processed twice.
  - The Telegram webhook answers `500` until the message is delivered.
  - Messenger and Zalo webhooks are answered `200` at once; the message waits in the
    customer's queue and is also saved until it has been handled (see below).
- Waiting messages survive a restart. They are saved with the customer's mapping entry
  (`mapping.json`, or the SQLite database), so there is nothing extra to set up:
  - Agent messages: which message waits, its room, the attempt count and start time,
    and how many text parts or which files already arrived. The order, the retry window
    (time while the bridge was off counts) and the resume point carry on. The message
    itself is read from Rocket.Chat again; its text is not saved.
  - Messenger and Zalo customer messages: every message not yet handled, with its text
    or the attachment's type, URL, name and coordinates (never the file), its dedupe
    key and the steps already done, so an AI answer or a notice is not sent again. They
    are queued again at startup, in order, before new webhooks, with a new retry window
    and without counting against the rate limit. At most 50 per customer are saved;
    beyond that the oldest is left out, with a log line (the running bridge still
    delivers it). They are removed as soon as they are handled.
- A visitor or room that Rocket.Chat no longer knows (reinstall, deleted contact) is
  created again on the customer's next message.
- HTTP requests share one timeout and retry policy. `GET` requests may retry network
  errors, timeouts, `429` and `5xx`. The HTTP layer does not retry `POST` requests;
  only the message queues above send one again.
- When Rocket.Chat answers `429`, polling pauses for the time it asks for. Telegram's
  `retry_after` is respected.
- Tokens, passwords, authorization headers and visitor tokens are masked in the log.
  Message text is never logged, only its length.
- Each message gets one timing line:
  `[timing] <platform>:<id> ai=..ms rocketchat=..ms reply=..ms total=..ms`
  (Messenger adds `queue-wait`).
- Customer names come from Telegram (`first_name last_name` or `@username`) or the
  Facebook User Profile API. They fall back to `TG <id>` / `FB <psid>`, and are
  stored in the mapping so they are looked up only once.
- The JSON store is written to a temporary file and then renamed, so a crash never
  leaves a half-written file. A damaged file is set aside as `mapping.json.corrupt-*`.
- With `MAPPING_STORE=sqlite` (Node's built-in `node:sqlite`), only the changed
  customer is written. On first start an existing `mapping.json` is imported once and
  left untouched, so changes made afterwards exist only in the database.
- Visitor tokens are random, because a token alone gives access to a visitor's chat
  history. Older guessable tokens (`visitor_<platform id>`) are replaced, and revoked,
  on the customer's first message after their room closes.
- With `DEBUG_DUMP_PAYLOADS=true`, selected raw payloads go to `debug-dumps/`, with
  tokens removed. That folder is never committed.

## Testing

```bash
npm test         # node:test
npm run lint     # ESLint; fails only on errors (setup and first baseline: docs/lint-baseline.md)
npm run test:e2e # needs Docker: the whole Compose stack against mocked platforms
```

The tests cover:

- secret masking, timeouts and retries;
- Telegram and Messenger media, Markdown conversion, splitting;
- webhook signatures, the per-customer queue and dedupe;
- the polling scheduler, the Rocket.Chat webhook, and closed-room recovery;
- delivery error classification, the 24-hour window and the `HUMAN_AGENT` retry;
- the Telegram offset;
- AI replies, conversation memory (in memory and SQLite), Cloud RAG retrieval and
  indexing, the `/admin/documents` page and `npm run demo:check`.

On 18 Dec 2026, in GitHub Actions CI on Node 22 and 24, the suite had 325 tests:
324 passed, 1 skipped and 0 failed. The skipped one is `test/rag.test.js`, which needs
`RAG_TEST_DATABASE_URL` (a disposable PostgreSQL database with pgvector).

Many of them run against `scripts/e2e/mock-platforms.js`.

`npm run test:e2e` uses its own project name, ports (3300, 3301, 4310) and random
secrets, and removes its containers and volumes afterwards (`E2E_KEEP=1` keeps them).

CI/CD (`.github/workflows/ci.yml`):

| Job | Runs on | Does |
|---|---|---|
| `test` | every push and pull request | `npm ci`, lint and tests on Node 22 and 24 |
| `e2e` | after `test` | builds the image and runs `npm run test:e2e` |
| `publish` | `main` and `v*` tags, after both pass | pushes the image to `ghcr.io/<owner>/rc-omnichannel-bridge` |

The tests use no repository secrets. Server deployment is documented in
[deploy/README-deploy.md](deploy/README-deploy.md) but has not been run on a real
server yet. Code style follows `.editorconfig`: UTF-8, LF, two-space indent.

A blank manual checklist against real Telegram, Messenger and Rocket.Chat is in
[scripts/smoke.md](scripts/smoke.md). It covers text, emoji, images, PDF, video,
voice, MP3, GIF, stickers, large files, restarts and network loss. The results of the
real-platform runs are in the project report.

## Troubleshooting

| Symptom | Check |
|---|---|
| `fetch failed` when polling Rocket.Chat | Rocket.Chat is running; `ROCKETCHAT_URL` has the right host and port and is reachable from the bridge; the bridge and Rocket.Chat do not share a port; the token or agent password is still valid |
| `[startup] Initial agent login failed` | Wrong agent credentials. With Docker, make sure `ROCKETCHAT_AGENT_USERNAME` / `ROCKETCHAT_AGENT_PASSWORD` are set and look at `docker compose logs rc-setup` |
| Customer is told no agent is available | No agent is online and Available in Rocket.Chat (`no-agent-online`) |
| `/documents` answers `503` | Set `ADMIN_API_KEY` and restart; send `Authorization: Bearer <ADMIN_API_KEY>` |
| Telegram webhook answers `401` | `TELEGRAM_WEBHOOK_SECRET` differs from the secret registered with Telegram |
| Telegram webhook answers `404` | `TELEGRAM_POLLING=true`; the webhook route is off while polling |
| Messenger webhook answers `401` | `FB_APP_SECRET` is not the App Secret of the app that sends the webhook |
| `/webhook/rocketchat` answers `503` or `401` | `ROCKETCHAT_WEBHOOK_SECRET` is empty, or differs from the Secret Token in Rocket.Chat |

## Known limitations

- The Meta app is in Development mode, so only testers can message the Page.
  Public use needs App Review, and `FB_HUMAN_AGENT_TAG` needs the "Human Agent" permission.
- Rocket.Chat opens no room while no agent is online, so the customer is told to
  wait instead of being queued.
- The cloud Telegram Bot API lets bots download files of at most 20 MB; larger ones
  need a local Bot API server (not yet verified against a real one).
- Animated and video stickers are not converted into animations, Telegram contacts
  and locations are not forwarded, and archives cannot be sent to Messenger.
- Zalo is tested against the mock only.
- One bridge instance: the mapping and the queues are not shared between processes.
- While a Telegram message waits, polling sees only the 100 oldest unhandled updates.
- Only the 50 newest unhandled Messenger or Zalo messages of a customer survive a
  restart. An attachment is downloaded again from the saved platform URL, which can
  expire; the customer and the agent are then told it failed.
- If the bridge stops in the middle of sending something, that one step can be repeated
  after the restart.
- Saved messages are resumed only once the bridge has started: with username and
  password login it exits while Rocket.Chat is unreachable (they stay saved).
- If Rocket.Chat accepted a customer message or file but the answer was lost
  (timeout), the retry posts it a second time.
- A waiting message that needs a new room (the old one was closed) is dropped with a
  notice if no agent is online when Rocket.Chat returns.
- An unsupported-content line for the agent (location, sticker, link) also waits, but
  media downloads that fail on the platform side are not retried this way.
- Polling reads the latest 100 messages of a room.
- A Telegram update that keeps failing for another reason than an unavailable
  Rocket.Chat is skipped after `TELEGRAM_MAX_UPDATE_RETRIES` attempts, with polling and
  with the webhook.
- Telegram polling fetches the next batch only when the current one is finished, so a
  slow AI answer or file still delays messages that arrive after it was fetched.
- Documents uploaded for the AI are kept until you delete them.
- With `RAG_ENABLED=false` (local document store), the AI finds documents by
  keywords, not by meaning. Enable Cloud RAG (`RAG_ENABLED=true`, see
  [docs/rag.md](docs/rag.md)) for hybrid keyword + semantic (`pgvector` + `bge-m3`)
  retrieval with page citations.

## Project layout

```text
index.js                    Entry point (npm start): loads .env, calls start(), re-exports for tests
Dockerfile                  Bridge image (node:22-alpine, non-root, HEALTHCHECK)
docker-compose.yml          MongoDB + NATS + Rocket.Chat + rc-setup + bridge (+ caddy, ollama)
deploy/Caddyfile            HTTPS and public routing on a server
src/
  app.js                    Express app, body parsers, error handler
  server.js                 start(): startup checks, polling loops, graceful shutdown
  runtime.js                Shared singletons: queues, rate limiter, scheduler, rcWebhook
  auth.js                   authorizeAdmin (ADMIN_API_KEY)
  routes/                   facebook, telegram, zalo, rocketchat, health, documents, adminDocuments
  inbound/                  Customer -> Rocket.Chat
    forwardToRocketChat.js    AI auto-reply, rate limit, send to the room
    rocketchatRoom.js         Create or reuse the visitor and room
    mediaPipeline.js          Download -> upload -> notify, shared by both platforms
    telegram.js               Documents, media, unsupported types
    facebook.js, zalo.js      Attachments
    queue.js                  Per-customer queue and dedupe behind the webhooks
    webhookMessages.js        Saved Messenger/Zalo messages, resumed at startup
    pollTelegram.js           Telegram polling loop
  outbound/                 Agent -> customer
    deliverAgentMessages.js   Delivery with retries and dedupe (polling and webhook)
    pollAgentMessages.js      Fallback Rocket.Chat polling loop
    sendReply.js, sendAttachment.js, deliveryNotices.js
  platforms/                External platforms
    telegram.js               Bot API: polling, webhook, text and media
    facebook.js               Graph API: webhook, Send API, HUMAN_AGENT retry
    facebookProfile.js        Customer names from the Graph API
    zalo.js                   Zalo OA: webhook and sending (mock-tested)
    webhookGuards.js          Turns the Telegram webhook off while polling
  rocketchat/               Rocket.Chat
    rocketchat.js             Livechat API client
    rcWebhook.js              Omnichannel webhook receiver, fallback polling pace
    pollScheduler.js          Fair polling across rooms, urgent rooms first
  core/                     mapping, mappingStore, agentWaiting, deliveryRetries, inboundRetries, keyedQueue, rateLimiter, deliveryErrors,
                            customerNames, metrics, textFormat
  lib/                      httpClient, logger, debugDump
  media/                    Download, classify and convert media
  constants/                Configuration, messages, errors
  knowledge/                ai.js, conversationMemory.js, documents.js, liveLookup.js, rag/ (Cloud RAG)
scripts/
  rc-bootstrap.js           rc-setup: prepares a fresh Rocket.Chat
  rag-migrate.js            npm run rag:migrate (PostgreSQL/pgvector schema migrations)
  demo-check.js             npm run demo:check (read-only health check of a running setup)
  e2e/mock-platforms.js     Mock Graph, Telegram and Zalo APIs with fault injection
  e2e/compose-e2e.js        npm run test:e2e
  fb-check.js               npm run fb:check (checks the Facebook settings in .env without printing secrets)
  restart-bridge.ps1        Restart one local bridge instance (Windows)
  smoke.md                  Manual test checklist (blank template)
test/                       node:test suites
docs/                       Cloud RAG guide, automated test results, lint baseline
```

At run time the bridge keeps `mapping.json` or `mapping.db` (plus `mapping.json.tgoffset`, and
`mapping-history.db` for the AI history when SQLite is on) and
`data/documents/` in the project root, or in the `bridge_data` volume with Docker.

## Contributors

- **Nguyễn Lê Anh Tuấn** ([@anhtuan74k5](https://github.com/anhtuan74k5)): Telegram and Messenger bridge, delivery reliability, deployment and CI.
- **Dương Anh Tuấn** ([@tuan3705](https://github.com/tuan3705)): AI auto-reply and document search (RAG).
