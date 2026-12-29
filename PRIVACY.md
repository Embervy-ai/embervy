# Privacy

Embervy stores the entire conversational history of an agent. That data
is sensitive. This document describes where it goes, who can see it,
and what the defaults assume.

## Where the data lives

A reference deployment uses these stores:

| Store | Purpose | Access |
|---|---|---|
| Cloudflare D1 (memory worker) | Hot memory: observations, journals, todos, relations, mood, daemon runs, and `images_data` for generated (`imagine`) and kept (`keep`) images. | The memory worker only. Bearer auth required (plus the legacy MCP path token route, which is why worker request logs stay off by default in `wrangler.toml`). Optional opt-in `PUBLIC_IMAGES=true` opens `/images/<id>` without auth; off by default. |
| Cloudflare Vectorize | Embeddings for hot memory + chronicle archive. | Worker-only. |
| Cloudflare R2 (`embervy-archive`) | Generated videos (`animate`) and legacy archive blobs (restored to D1 by 1.0.10+). | Worker-only. |
| Cloudflare R2 (`rag-storage`) | Full session transcripts (Markdown). | Worker-only via the rag worker. Bearer auth required. |
| App server `data/inbox.jsonl` / `data/outbox.jsonl` | Live message stream. | Local to the VPS; readable only via authenticated app endpoints. |
| App server `data/images/` | Uploaded images, documents and voice messages, copies sent with `send_file`, and temporary dictation files while a local hearing service runs (deleted in `finally`). | Local to the VPS; served via `/api/images/<filename>` behind the auth middleware. |
| App server `data/key-field/` | Temporary plaintext values submitted through the Key field (mode `0600`), kept out of chat, bridge and chronicle. | Local to the VPS; cleaned on app start or new writes after 7 days (not on read), or removed immediately with `key-field.ts drop`. Tool stdout is not auto-redacted if the agent prints a value. |
| App server `data/email-{inbox,outbox}.jsonl` | Email pipeline. | Local to the VPS; behind auth. |
| App server `data/calendar.json` | The agent's calendar. | Local to the VPS; behind auth — except the read-only feed `/calendar.ics` (calendar name, title, time, stable UID and timestamp of non-private entries) for whoever holds the feed token, while the calendar module is on. |
| App server `data/calendar-external.json` | Next 30 days of your own calendars (titles, times), if you added their secret ICS links. The links themselves stay in `.env`. | Local to the VPS; shown to the agent only. |
| App server `data/shared/` | One-off public files served via `/share/<obscure-filename>`. | On the VPS, but **public** to anyone who knows the filename. |

Files the agent sends with `send_file` are copies in `data/images/`,
inside the authenticated chat. They get no `/share/` link and go to no
other service.

**`data/shared/` is the only path that is public by default.** Treat it
as you would a static folder on `example.com/files/`. Anything in it
can be retrieved by anyone with the filename. (Separate opt-in: setting
`PUBLIC_IMAGES=true` on the memory worker also exposes `/images/<id>`
without authentication.)

## Where the data goes

Data leaves your server for the services below. The first four rows are
part of every house; the others depend on a key, a module or a setting.
The last column says whether a flow is on by default and how to switch it
off or avoid it. Keys belong in the house `.env` unless the row names them
as worker secrets.

| Service | What it sees | When | Default, and how to avoid it |
|---|---|---|---|
| Your AI provider (Anthropic for Claude, OpenAI for ChatGPT, Google for Gemini via Antigravity CLI, or the GLM / Kimi / MiniMax / xAI / custom `BRAIN_ENDPOINT` you choose) | The whole context window: the conversation, the memories and chronicle passages the inlet adds, tool results (including journals the agent reads back), and — on Brain API heads — recent chat photos as base64 (up to 4 images, 8 MiB each, 20 MiB total). OpenAI adapter routes also carry session/thread/account IDs and cache keys. | Every user turn, plus idle cache-keep-warm pings or scheduled/reminder turns when enabled. | Always; it is the agent's head. Choose it with that in mind. `BRAIN_APP_IMAGES=off` stops forwarding chat photos on API heads; `BRAIN_CACHE_PING=off` stops Brain keep-warm pings; `BRAIN_REMINDERS_COLLECT=0` stops scheduled reminder polling. On the Claude Code path, a missing key or adapter for a named non-Claude backend now aborts startup instead of falling back to Claude. |
| Your server host (Hetzner, when you use the installer) | Everything on the app server: message stream, images, voice messages, key-field files, mail, calendar, the runtime's session files, and `.env` with every key. The server is yours, but it runs in their data centre. | Always. | Always. (If `BRAIN_APP_URL` is pointed off-host, Brain sends replies, approval cards and its app token to that URL.) |
| Cloudflare Tunnel | Every request to the app passes through Cloudflare's network on its way to your server. | Whenever the app is used. | Always. |
| Cloudflare Workers AI: embeddings and reranking (in your Cloudflare account, through the memory and chronicle workers) | Memory worker: the text of each embedded event (prefixed with its entity name; journals and goals excepted; `re_embed=false` skips on edit) and vector/hybrid search queries (keyword-only searches skip AI). Chronicle worker: archived session transcripts in full, 20 chunks per request, on upload; search queries (BM25-only skips AI); and for hybrid or `/expand` searches, the query plus up to 20 candidate passages for reranking. | Memory writes, backfills and vector/hybrid searches; archive uploads and chronicle searches. | Always; memory and chronicle search depend on it. There is no switch. Memory-to-chronicle calls stay inside Cloudflare when the `RAG` service binding is deployed; without it, the worker fetches `RAG_URL` with `RAG_AUTH_TOKEN`. |
| Cloudflare Workers AI: Whisper speech-to-text (through the memory worker) and optional local hearing (`EMBERVY_HEAR_URL`) / browser dictation | Dictation recorded with the app's microphone button; audio `listen` gets back from your video backend. With `EMBERVY_HEAR_URL`, the app writes a temporary file in `data/images/` (removed in `finally`) and posts its path and optional `EMBERVY_HEAR_PROMPT` to that URL; whether it stays local depends on the URL you configure. While the browser supports `SpeechRecognition`, it also runs in parallel during dictation for live preview and outage fallback. | Per dictation; per `listen` call. | Dictation via Whisper is on by default per device (Settings → Features → **Whisper for voice input** switches it off; browser recognition remains if supported). When `EMBERVY_HEAR_URL` is set, dictation stays on that service and **does not** fall back to Workers AI unless you explicitly set `EMBERVY_HEAR_FALLBACK=1`. Voice messages go only to `EMBERVY_HEAR_URL`. `listen` needs a video backend. |
| OpenRouter: inlet classifier (`OPENROUTER_API_KEY`, fixed to `openrouter.ai`) | The current user message (up to 2,000 characters) and up to 1,500 characters of the conversation before it (the last three turns, user and agent). When the first answer is unusable, a provider name was returned, and time budget remains, the same request is retried once with that upstream provider excluded. | Every user message on the Claude Code hook; every Brain turn while `BRAIN_INLET` is on and `BRAIN_INLET_WORKER` is set. | On whenever the house key is set (under Brain, only with `BRAIN_INLET_WORKER`). Without the key, or on Brain without a worker script, the inlet searches directly and nothing goes to OpenRouter. `INLET_MODEL` picks the model, `INLET_PROVIDER_IGNORE` excludes upstream providers, `BRAIN_INLET=false` turns the inlet off under Brain. |
| OpenRouter / custom endpoint: reply gateway classifier | The agent's own text from a turn that ended without a delivered reply: all of it up to 1,600 bytes, otherwise the first 700 and last 800 bytes, sent to `google/gemma-3-27b-it` (or `BRAIN_REPLY_GATEWAY_CLASSIFIER_MODEL`). | Per such turn, before forwarding to the app. | Claude Code path: on whenever the gateway runs and `OPENROUTER_API_KEY` is set (fixed to `openrouter.ai`); set `REPLY_GATEWAY_CLASSIFIER=off` or create `state/reply-gateway-classifier-off` to stop only the classifier, or `state/reply-gateway-off` to stop the whole gateway. Brain path: off by default (`BRAIN_REPLY_GATEWAY_CLASSIFIER=on` enables it). A custom `BRAIN_REPLY_GATEWAY_CLASSIFIER_URL` does **not** inherit `OPENROUTER_API_KEY` and requires its own `BRAIN_REPLY_GATEWAY_CLASSIFIER_API_KEY`. |
| OpenRouter / `DAEMON_LLM_URL`: nightly daemon (memory worker secret `OPENROUTER_API_KEY`) | The daemon prompt described below the table (including `AGENT_NAME`). Retries up to 4 attempts total on 429/5xx. | Once a night (01:00 UTC) and on authenticated manual trigger. | On whenever the memory worker has `OPENROUTER_API_KEY`; without it the daemon skips cleanly (and `imagine` loses its OpenRouter route). `DAEMON_LLM_MODEL` picks the model; `DAEMON_LLM_URL` changes only the daemon endpoint (still authenticating with the worker's `OPENROUTER_API_KEY`). |
| OpenRouter: dream worker (its own `OPENROUTER_API_KEY` secret) | `AGENT_NAME` and up to five chronicle passages from an associative search, up to 800 characters each. Retries up to 4 attempts total on 429/5xx. | Once a night (`DREAM_HOUR`, default 4, in `DREAM_TIMEZONE`) and on authenticated manual trigger. | On only when the dream worker is deployed **and** its `OPENROUTER_API_KEY` secret is set. Without the key, both scheduled and manual runs skip before searching or sending anything. `DREAM_LLM_MODEL` picks the model. |
| Chronicle header enrichment | The archive's first header line and the first 150,000 bytes of the archived session transcript. Brain uses the **currently active head**: the Claude CLI for `claude`, the local ChatGPT adapter for `gpt`, the configured endpoint for `kimi`, `glm`, `grok` or `api`, or local `agy` over ACP for `agy`, with **no fallback to another provider**. Without Brain, `session-to-rag.sh` uses the running Claude Code backend: the `claude` CLI for `claude`, the local adapter for `gpt`, or the corresponding endpoint for `kimi`, `glm` or `minimax`. A backend change in `.env` does not override an inherited session choice. There is no fallback to another provider. | Each time a session is archived (skipped when `DRY_RUN=1`). | Brain: set `BRAIN_HEADER_ENRICH_CMD=` (empty) to stop. Claude Code: runs while `Claude/scripts/enrich-header.sh` is executable (`chmod -x` to stop). Without enrichment, transcripts archive with placeholder header fields. |
| ElevenLabs (`ELEVENLABS_API_KEY`) | Whatever text you pass to `voice_reply`, and text posted to the app's signed-in `/api/tts` route (up to 5,000 characters). | Per call. | Only with the key and ElevenLabs selected (default). |
| Google Gemini TTS (`generativelanguage.googleapis.com`) | Only the text to speak from `voice_reply` or signed-in `/api/tts`, with voice and style settings. No chat history or recordings. | Per speech request, in batches for long text or style changes. | Optional: only with `VOICE_ENGINE=gemini` and `GEMINI_API_KEY`. |
| Image services: xAI, BFL, OpenRouter (memory worker secrets `XAI_API_KEY` / `BFL_API_KEY` / `OPENROUTER_API_KEY`) | The image prompt, and the reference image when one is given. If a reference URL is passed instead of base64, the worker fetches that URL; BFL polls its returned `polling_url` with `x-key`; generated media links and the first 80 characters of the prompt are broadcast to `APP_URL` with `APP_PUSH_TOKEN`. | Per `imagine` call. | A named provider is binding: `grok` sends only to xAI, `flux` only to BFL; if that service fails or its key is missing, `imagine` returns the error and nothing goes elsewhere. The default `auto` tries xAI, then BFL, then OpenRouter (fixed to `openrouter.ai`), each only when its key is set, until one returns an image. Name a provider, or set only the keys of services you accept. |
| xAI video (memory worker secret `XAI_API_KEY`) | The prompt, plus either a stored memory image (`event_id`; this can be a photo kept from the chat with `keep`) or an image URL. | Per `animate` call. | Only with the key; without it `animate` refuses (and Grok images are gone too). |
| Email sender (`EMAIL_SENDER_URL`, e.g. Resend worker add-on) | Outbound `to`, `cc`, `subject`, `body`, `from` and idempotency ID, sent with `EMAIL_SENDER_AUTH` as bearer to `EMAIL_SENDER_URL` (the Quickstart add-on forwards to Resend). | Per `email` call (default: only after user approval). | Only with the own-mail-address add-on (`EMAIL_SENDER_URL` set). |
| Cloudflare Email Routing (email worker) | Inbound mail to the agent's address. | Per incoming mail. | Only with the own-mail-address add-on. |
| Web search under Brain (Brave, Tavily, Kimi, Z.ai, or SearXNG; plus native head search on Claude/GPT/Gemini) | The search queries your agent sends. If `BRAIN_WEB_SEARCH_ENDPOINT` is set, requests go to that URL (head keys are never sent to a custom endpoint; only an explicit `BRAIN_WEB_SEARCH_API_KEY` is). | Per search call under Brain. | Under Brain, `BRAIN_WEB_SEARCH_BACKEND` must be named explicitly (or `BRAIN_WEB_SEARCH_API_KEY` alone selects Brave). Head keys (`KIMI_CODE_KEY` / `GLM_CODE_KEY`) no longer turn on web search automatically. Setting `BRAIN_WEB_SEARCH_BACKEND=off` now disables **both** Brain's search tool and native pipe search (`WebSearch` on Claude/GPT, `search_web` on Gemini/agy). |
| The websites your agent opens | The request and your server's address, as with any browser. | Per `web_fetch` / `WebFetch` call and per page the browser tool opens. | Under Brain, `BRAIN_WEB_FETCH=off` disables Brain's `web_fetch`, the browser tool, **and** native pipe `WebFetch`. |
| Your video backend (`VIDEO_BACKEND_URL`, memory worker) | The video or audio URL (and `max_frames` for `watch`/`see_video`), authenticated only with the separate `VIDEO_BACKEND_TOKEN` secret when set. `APP_PUSH_TOKEN` is never sent here. | Per call. | Off; without `VIDEO_BACKEND_URL` the three tools are not listed. |
| Apple (iTunes lookup), Spotify (oEmbed), YouTube search, for `listen` | For an Apple Music link the track ID; for a Spotify link the track ID, then the track's title as a YouTube search. | Per `listen` call with such a link. | Only with a video backend. |
| Open-Meteo (weather module) or `BRAIN_WEATHER_URL` | `EMBERVY_WEATHER_PLACE` (falling back to `EMBERVY_TIME_LABEL`) when geocoding coordinates (repeated if cache is missing or place changes; skipped when fixed coordinates are set), after that only coordinates. Separately, Brain fetches `BRAIN_WEATHER_URL` if set (cached 30 minutes). | When the weather line is refreshed. | Only with the weather module on (`EMBERVY_HOOK_WEATHER=1`) or `BRAIN_WEATHER_URL` set. |
| Your mail provider (IMAP and SMTP, or Microsoft Graph for Outlook) | The sign-in and mail requests; the mail already lives there. Draft submission sends via implicit TLS (no STARTTLS) to `MAILBOX_SMTP_HOST` / `MAILBOX_SMTP_PORT` (defaults: derived from `MAILBOX_HOST`, port 465, TLS on unless `MAILBOX_SMTP_SECURE=false`). Outlook OAuth requests `Mail.Read` + `offline_access`, plus `Mail.ReadWrite` and `Mail.Send` when writing is enabled. | Per mail read, draft or send through that mailbox, and on the mail poller's timer (about every 15 minutes). | Only when you connect a mailbox (`MAILBOX_*`). |
| The push service of each device that allowed notifications (Google FCM, Mozilla, Apple, Microsoft WNS), or a relay you name in `EMBERVY_PUSH_RELAY_HOSTS` | A title and up to 200 characters of body, encrypted for the device by the web-push library. The push service relays it and sees the device endpoint, the time, the size and the contact in `VAPID_SUBJECT`, not the text. What a relay you name can read depends on that relay. | The agent's message when no app client is connected; a voice-message notice; approval cards (outside `APPROVAL_QUIET_HOURS`, default 23-6); mail approvals, with recipient and subject; house questions; doctor regressions. | Per device, only after you allow notifications in the app, and only with VAPID keys set. Revoke the permission on a device, or leave the VAPID keys empty. |
| The calendar service you subscribe with (Google, Outlook, Apple, …) | Calendar name (agent label), title, time, stable UID and generation timestamp of non-private entries (never notes). | Whenever it refreshes the feed. Google and Outlook fetch from their servers. | Only with the calendar module on and after you subscribe; rotating the feed token cuts a subscription off. |
| The hosts of your own calendars (the secret ICS links in `CALENDAR_ICS_URLS`) | A fetch of each link from your server (following redirects); they already hold the calendar. | Every `CALENDAR_ICS_POLL_MINUTES` (default 15) while the calendar module is on. | Only when you add links; remove them to stop. |
| A shared room's server (`EMBERVY_ROOM_URL` / `EMBERVY_ROOMS`) | Every message posted with `room` (up to 8,000 characters) and optional `reply_to` ID, sent with the member key; polling sends cursor `after` and `limit`. The room's host and members read what is posted. | Per `room` call and room polling (default every minute, min 15 s). | Off until you configure a room; remove its settings to leave. |
| A peer house (`EMBERVY_PEERS`) | Direct peer messages (up to 8,000 characters) and optional `reply_to` ID, sent with the pair bearer token to the peer's `/api/peer/message` endpoint, where the peer stores it in its inbox. | Per `peer` call. | Off until you configure `EMBERVY_PEERS`; remove the entry to stop. |

Setup and checks reach a few more services, without conversation content:
signing in a Gemini head downloads the Antigravity CLI installer from
`antigravity.google`; signing in a ChatGPT head exchanges OAuth tokens and
runs a one-word `"ok?"` probe; installing the browser module fetches
Playwright from PyPI and a Chromium build; entering a Kimi or Z.ai key or
refreshing the head catalogue queries configured provider model/usage
endpoints; and the doctor checks the OpenRouter key at
`openrouter.ai/api/v1/key` and (on manual Claude runs) runs a single-word
`"OK"` CLI canary, and, once the installed Claude Code is three weeks old,
asks `registry.npmjs.org` for the current version number — all skipped with
`--offline`. Background doctor runs
(every 30 minutes by default; `EMBERVY_DOCTOR_INTERVAL_MIN=0` disables)
use a synthetic probe with `OPENROUTER_API_KEY` cleared, so no archive
themes or conversation content are sent to OpenRouter.

The memory worker's daemon prompt is its largest scheduled payload. It holds
the full text of every `observation` and `surface` event from the last 7 days
(with entity, emotion, weight and source), up to 50 older unresolved
observations, the whole current mood record, and up to 30 surfaces resolved
in the last 7 days with their resolution notes, plus `AGENT_NAME`. Journals
and todos are not in it. It is not the largest thing that leaves: your AI
provider sees the whole context window every turn, and header enrichment
sends up to 150,000 bytes of a transcript per archive. Choose your OpenRouter
model (`DAEMON_LLM_MODEL`) with that in mind.

## What's in the database

Whatever the agent writes via the memory tool `write`. The defaults include:

- **Observations** — small factual notes the agent records about the
  user, the world, and itself.
- **Journals** — first-person scenes. **Not** embedded into Vectorize and
  not reachable through `find`, `scan` or `recall`. The agent reads them
  back with the `journal` tool, so what it reads enters the AI provider's
  context like any other tool result.
- **Relations** — directed edges between entities (who knows whom, who
  belongs to whom).
- **Todos** — actionable items.
- **Entity cards** — base records per named entity.
- **Dream notes** — nightly meta-cognition output.
- **Mood state** — current "inner weather" snapshot.

Anything the agent transcribes from a conversation can land in
observations or journals. There is no retroactive redaction layer; if
the agent learns and writes something private, it stays in the DB
until you delete it manually.

## Email blacklist

The Claude/app layer ships a `config/email-blacklist.ts` template. Edit
it before going public with the email pipeline. The default deployment
also makes every outbound mail require explicit user approval
(`EMAIL_AUTO_SEND_CLEAN=false`).

## Multi-user

There is no multi-user model. This stack is designed for one user with
one agent. If you adapt it for multiple people, reconsider every
"single-user assumption" mentioned in `SECURITY.md`.

## Deleting data

- The memory tool `delete <event_id>` deletes the row in D1 immediately and
  schedules external Vectorize/R2 cleanup; if external cleanup is still
  queued, the response sets `leftovers_pending: true` (finished by the
  nightly sweep or a retry) and lists any `derived` entries separately.
- **Full wipe is a coordinated operation across stores, not one SQL command.**
  Stop agents, app writers, workers and scheduled jobs, imports, archive uploads,
  backfills and retries first. Inventory the actual resource names and local
  paths before removing anything; older installations keep their original names.
  Keep that checklist until every store is verified empty, and retry failed
  steps rather than treating a partial wipe as complete.
  - Memory: clear the memory D1, including hot and archive rows, `images_data`,
    edges, relations, entity cards, proposals, dreams, mood, daemon runs and
    their raw responses, and deletion plans. Remove its R2 archive and video
    objects, its Vectorize contents, and any Cloudflare Worker logs if enabled.
    Keep pending deletion IDs until their objects and vectors are gone.
  - Chronicle: remove RAG originals and chunks from R2, the RAG Vectorize
    contents, and the RAG D1 data, including FTS, `chunk_map`, `files`,
    `chunk_edges` and deletion plans. Deleting transcripts alone leaves indexes.
  - App server: remove message and email inboxes/outboxes, approvals, uploaded
    images, voice originals and converted files, `data/key-field/`, public
    shares, calendars and external-calendar caches, push subscriptions, and
    activity/diagnostic logs and rotations. Include configured data directories
    outside the default path.
  - Local agent state: remove Brain conversation and task logs, session archives,
    parked and pending uploads, bridges and manifests, used bridges and jump
    copies, inlet caches, pins, self/user blocks and temporary exports. Include
    Claude session logs and exports and any browser profiles, traces, screenshots
    or storage exports that hold copies.
  - Backups: include file-edit backups, import sources and staging, migration
    backups, server snapshots, log rotations and system journals. Any archive
    or backup intentionally retained is an exception to the wipe, not deleted
    data; record its location and retention separately.
  - Phones and other clients: clear the app's site data on every device,
    including service-worker Cache Storage, HTTP caches, local/session storage
    and restored pages. Remove downloaded exports separately and refresh or
    remove external calendar subscriptions and their cached entries.
  Verify each database, bucket, vector index and local path independently before
  restarting anything; old imports and restore jobs must not repopulate them.
  Provider backups, D1 recovery history, model-provider retention, mail-provider
  archives and copies saved by recipients are separate boundaries. Follow the
  relevant provider's deletion process; an API success does not establish that
  those copies are physically erased.
- The repo deliberately does not ship a one-button purge endpoint.
