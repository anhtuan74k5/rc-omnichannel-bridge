# Automated test matrix: results

Results of the automated tests for the reliability, security and load cases
(codes T-xxx). The tests live in:

- `test/auto-webhook-security.test.js`: T-F13, T-F14, T-S04, T-H02, T-S03, T-F11, T-S05
- `test/auto-delivery-recovery.test.js`: T-S06, T-F24, T-F25, T-F23, T-T19, T-T20, T-A05, T-H06, T-H09
- `test/auto-load.test.js`: T-P01, T-P02

They run as part of `npm test` (`node:test`), locally and in CI on Node 22 and 24.

## Current result

On 18 Dec 2026, in GitHub Actions CI, the whole suite had
**325 tests: 324 passed, 1 skipped, 0 failed**, on both Node 22 and 24, and the
`e2e` job passed. The skipped test is `test/rag.test.js`, which needs
`RAG_TEST_DATABASE_URL` (a disposable PostgreSQL database with pgvector). For later
results, see the latest run on the
[Actions page](https://github.com/anhtuan74k5/rc-omnichannel-bridge/actions).

The table below is the detailed run of the T-xxx cases recorded on **24 Nov 2026**,
when the whole suite had 157 tests, all passing. The case-by-case results and the
timings come from that run.

## Test conditions

- Rocket.Chat is stubbed in the test process. The Graph (Messenger) and Telegram
  APIs are served by `scripts/e2e/mock-platforms.js`. The AI is a local stub server.
- The bridge listens on a random port, and `MAPPING_FILE` points to a temporary
  file. No request leaves the machine; no real token or `.env` is used.
- Set `AUTO_TEST_VERBOSE=1` to see the bridge's log output while the tests run.
- `test/auto-delivery-recovery.test.js` sets `ROCKETCHAT_RETRY_BASE_MS=0` and
  `ROCKETCHAT_RETRY_WINDOW_MS=0`, so retries happen at once. The pauses between
  retries are tested in `test/delivery-retries.test.js`.

## Results

| Code | What is checked | Result | Timing |
|---|---|---|---|
| T-F13 | Missing, empty, wrong-scheme, non-hex, truncated, wrong-secret, other-body and tampered signatures get 401; no mapping is created and nothing reaches a room | pass | - |
| T-F13 (replay) | The same correctly signed body sent 3 times: 200 each time, processed once (Meta signatures carry no timestamp, so replays are stopped by the message `mid`) | pass | - |
| T-F14 | 14 malformed payloads (bad JSON, `null`, a number, empty, `[]`, `object` other than `page`, empty/missing/null `entry`, wrong `messaging` type, no sender, read receipt, echo, wrong `attachments` type): no crash, no junk message; bad JSON gets 400 | **bug fixed** (400 returned an HTML page with a stack trace and local paths) | - |
| T-S04 | A 1.5 MB body to `/webhook/facebook`, `/webhook/telegram` and `/webhook/rocketchat` gets 413; the server keeps serving | pass | - |
| T-H02 | The same `mid` sent 5 times at once, and again after reloading the mapping (simulated restart): processed once; a new `mid` is still processed | pass | - |
| T-S03 | 18 bad URLs (169.254.169.254 over http/https, IPv6 metadata, localhost, 127.0.0.1, 10.x, unknown host, `fbcdn.net.evil.com`, `evilfbcdn.net`, `@` userinfo, plain http, ftp, file, javascript, empty) are refused before any request is made | pass | - |
| T-S03 (redirect) | A valid CDN URL that answers 302 to 169.254.169.254: the redirect is not followed | **bug fixed** (added `redirect: 'manual'`) | - |
| T-F11 | Files over 25 MB are refused, with and without a `Content-Length`; exactly 25 MB passes | pass | - |
| T-F11 (end to end) | Through the webhook: a 26 MB file sends the customer `mediaTooLarge` and the agent one status message, nothing is uploaded; an expired CDN URL (403) sends the customer `mediaUploadFailed`; unknown, metadata or localhost hosts cause no outgoing request | pass | - |
| T-S05 | The logs written during the test file contain no app secret, page token, verify token, bot token, Rocket.Chat token, message text or body of a refused request; only lengths | pass | - |
| T-S06 | One customer sends 100 messages: exactly 20 get through, the AI is called at most 20 times, the rate-limit notice is sent once, other customers are not affected | pass | - |
| T-F24 | Revoked Page token (code 190): exactly 3 attempts, `[ALERT]` in the log, the agent is told once, `/health` shows `credentialsRejectedAt.facebook`, no token is exposed | **bug fixed** (`/health` did not report it; the field was added) | - |
| T-F25 | Graph 500/503/429/code 4/timeout once, then success: sent again on the next attempt, the customer gets it exactly once (1 failed + 1 successful request) | pass | recovered in < 3 s (simulated 300 ms timeout) |
| T-F25 (persistent) | Graph 500 on every attempt: stops after the retry budget, the agent is told once | pass | - |
| T-F23 | Permanent errors (code 10, 551): one attempt, the agent is told at once | pass | - |
| T-T19 | Bot blocked (403), chat not found (400): classified as permanent, one attempt, agent told, no resend | pass | - |
| T-T19 (401) | Invalid bot token: `[ALERT]` and `/health`, stops after the retry budget | pass | - |
| T-T20 | Telegram 429 (`retry_after`) and 5xx: first attempt fails, second succeeds, exactly one message; the send does not sleep inside the request | pass | < 3 s |
| T-A05 | AI returns 500, times out (400 ms) or returns garbage: the message still reaches the agent room; the customer only sees a polite handoff message, never a raw error | **bug fixed** (the log kept the provider's whole error body, which could repeat the API key) | fallback < 2 s |
| T-A05 (declined) | AI answers `handled:false`: exactly one handoff notice | pass | - |
| T-H06 | `mapping.json` truncated, empty, binary junk or `null`: the bridge starts without crashing, warns clearly and starts a new valid mapping | **bug fixed** (a damaged file was overwritten on the next save and lost; it is now renamed to `mapping.json.corrupt-<timestamp>`) | - |
| T-H06 (failed write) | `renameSync` fails midway: the previous file stays intact, no `.tmp` file is left | pass | - |
| T-H09 | SIGTERM with 4 messages queued (Rocket.Chat stub at 250 ms per message): waits for all of them, exits with code 0, dedupe state is saved, the port is closed | pass | exits after ~1 s |
| T-P01 | 100 sequential messages through the real webhook (Rocket.Chat stub at 20 ms): in order, none lost or duplicated | pass | end to end p50 32.8 ms, p95 43.5 ms; webhook ack p50 9.1 ms, p95 11.7 ms |
| T-P02 | 20 customers x 5 messages at once: per-customer order kept, no loss, no duplicates, no mixed rooms | pass | end to end p50 524.7 ms, p95 619.5 ms (max 644 ms); ack p50 49 ms, p95 149 ms |

## Bugs fixed

1. **Stack trace on a malformed body (T-F14).** Express returned an HTML page with
   the stack and local paths. `src/app.js` now ends with an error handler that
   answers a short JSON `400` or `413` and logs one line without the body.
2. **SSRF through a redirect (T-S03).** `src/media/facebookFiles.js` downloads
   attachments with `redirect: 'manual'` (so do the Zalo and Rocket.Chat downloads).
3. **`/health` did not report a revoked token (T-F24).** A rejected token now logs
   `[ALERT]` and updates the metrics; `/health` (`src/routes/health.js`) shows
   `credentialsRejectedAt.facebook` and `.telegram` as timestamps, with no secret.
4. **The log repeated the AI provider's error body (T-A05).**
   `src/constants/errors.js` keeps only the error message, masks `sk-…` keys and
   cuts it to 200 characters.
5. **A damaged mapping file was lost (T-H06).** `src/core/mappingStore.js` renames
   an unreadable file to `.corrupt-<timestamp>` before starting a new one.
6. `scripts/e2e/mock-platforms.js` gained the `tg-400-chat` fault (chat not found).

## Decisions and notes (not changed)

- **Replay of a valid signature (T-F13):** the test plan expected 401, but Meta
  signatures carry no timestamp, so a replay cannot be told apart from Meta's own
  retry. The bridge answers 200 and drops duplicates by `mid`. Dedupe remembers
  the last 100 message IDs per customer.
- **Retry timing (T-F24, T-F25, T-T19):** a failed agent message is retried with
  growing pauses (`ROCKETCHAT_RETRY_BASE_MS`, default 5 s, doubling up to 60 s).
  It is dropped only after `ROCKETCHAT_MAX_MESSAGE_RETRIES` attempts (default 3)
  and `ROCKETCHAT_RETRY_WINDOW_MS` (default 10 minutes) have both passed, so a
  short outage loses nothing.
- **PSIDs appear in the log** (`[timing] facebook:<psid>`). A PSID is a platform
  ID, not a secret, so T-S05 checks only tokens and message content. Hiding PSIDs
  would need a separate decision.
- **T-P02 p50 of about 0.5 s** came mostly from the JSON mapping store writing the
  whole file on every message. The SQLite store (`MAPPING_STORE=sqlite`), added
  later, keeps one row per customer instead.
- **T-H09** calls the registered SIGTERM handler directly, because real signals
  cannot be tested on Windows. The case where shutdown work outlasts its time limit is tested separately
  (`idle()` in `test/scheduler-queue.test.js`).
