# Privacy

Embervy stores the entire conversational history of an agent. That data
is sensitive. This document describes where it goes, who can see it,
and what the defaults assume.

## Where the data lives

A reference deployment uses these stores:

| Store | Purpose | Access |
|---|---|---|
| Cloudflare D1 (memory worker) | Hot memory: observations, journals, todos, relations, mood, daemon runs. | The memory worker only. Bearer-auth required. |
| Cloudflare Vectorize | Embeddings for hot + archive. | Worker-only. |
| Cloudflare R2 (`embervy-archive`) | Generated videos and legacy archive blobs (restored to D1 by 1.0.10+). | Worker-only. |
| Cloudflare R2 (`rag-storage`) | Full session transcripts (Markdown). | Worker-only via the rag worker. Bearer-auth required. |
| App server `data/inbox.jsonl` / `data/outbox.jsonl` | Live message stream. | Local to the VPS; readable only via authenticated app endpoints. |
| App server `data/images/` | Uploaded images, documents and voice messages, and copies sent with `send_file`. | Local to the VPS; served via `/api/images/<filename>` behind the auth middleware. |
| App server `data/email-{inbox,outbox}.jsonl` | Email pipeline. | Local to the VPS; behind auth. |
| App server `data/calendar.json` | The agent's calendar. | Local to the VPS; behind auth — except the read-only feed `/calendar.ics` (title + time of non-private entries) for whoever holds the feed token, while the calendar module is on. |
| App server `data/calendar-external.json` | Next 30 days of your own calendars (titles, times), if you added their secret ICS links. The links themselves stay in `.env`. | Local to the VPS; shown to the agent only. |
| App server `data/shared/` | One-off public files served via `/share/<obscure-filename>`. | On the VPS, but **public** to anyone who knows the filename. |

Files the agent sends with `send_file` are copies in `data/images/`,
inside the authenticated chat. They get no `/share/` link and go to no
other service.

**`data/shared/` is the only deliberately public path.** Treat it as
you would a static folder you'd put on `example.com/files/`. Anything
in it can be retrieved by anyone with the filename.

## Where the data goes

Data leaves your server for the services below. The first four rows are
part of every house; the others depend on a key, a module or a setting.
The last column says whether a flow is on by default and how to switch it
off or avoid it. Keys belong in the house `.env` unless the row names them
as worker secrets.

| Service | What it sees | When | Default, and how to avoid it |
|---|---|---|---|
| Your AI provider (Anthropic for Claude, OpenAI for ChatGPT, Google for Gemini via Antigravity CLI, or the GLM / Kimi / MiniMax / xAI endpoint you choose) | The whole context window: the conversation, the memories and chronicle passages the inlet adds, tool results (including journals the agent reads back). | Every turn. | Always; it is the agent's head. Choose it with that in mind. |
| Your server host (Hetzner, when you use the installer) | Everything on the app server: message stream, images, voice messages, mail, calendar, the runtime's session files, and `.env` with every key. The server is yours, but it runs in their data centre. | Always. | Always. |
| Cloudflare Tunnel | Every request to the app passes through Cloudflare's network on its way to your server. | Whenever the app is used. | Always. |
| Cloudflare Workers AI: embeddings and reranking (in your Cloudflare account, through the memory and chronicle workers) | Memory worker: the text of every event when it is written (journals and goals excepted) and every search query. Chronicle worker: every archived session transcript in full, 20 chunks per request, when it is uploaded; every search query; and for a hybrid search the query together with up to 20 candidate passages, for reranking. | Every memory write and search; every archive upload and chronicle search (the inlet searches on every user message). | Always; memory and chronicle search depend on it. There is no switch. |
| Cloudflare Workers AI: Whisper speech-to-text (through the memory worker) | Voice input recorded with the app's microphone button; the audio `listen` gets back from your video backend. The recording is not stored. | Per dictation; per `listen` call. | Dictation is on by default, per device: Settings → Features → **Whisper for voice input** switches it off (then only the browser's own recognition listens). With a local hearing service (`EMBERVY_HEAR_URL`) dictation goes there first, and the same recording goes to Workers AI whenever the local service fails or returns no words, as long as the app has `EMBERVY_URL` and `EMBERVY_API_KEY`. Voice messages go only to the local hearing service. `listen` needs a video backend. |
| OpenRouter: inlet classifier (`OPENROUTER_API_KEY`) | The current user message (up to 2,000 characters) and up to 1,500 characters of the conversation before it (the last three turns, user and agent). When the first answer is unusable, the same request goes once more with that upstream provider excluded, so a second provider behind OpenRouter sees it. | Every user message (Claude Code `UserPromptSubmit` hook; every Brain turn while the inlet is on). | On whenever the key is set. Without it the inlet searches with the message itself and nothing goes to OpenRouter. `INLET_MODEL` picks the model, `INLET_PROVIDER_IGNORE` excludes upstream providers, `BRAIN_INLET=false` turns the inlet off under Brain. |
| OpenRouter: reply gateway classifier (`OPENROUTER_API_KEY`, Claude Code path) | The agent's own text from a turn that ended without a delivered reply: all of it up to 1,600 characters, otherwise the first 700 and the last 800, sent to `google/gemma-3-27b-it`. | Per such turn, before the text is forwarded to the app. | On whenever the gateway runs and the key is set; the installer enables the gateway by default (`docs/reply-gateway.md`). Creating `state/reply-gateway-off` stops the whole gateway; this path has no separate switch for the classifier. Brain's own gateway classifier is off unless `BRAIN_REPLY_GATEWAY_CLASSIFIER=on`. |
| OpenRouter: nightly daemon (memory worker secret `OPENROUTER_API_KEY`) | The daemon prompt described below the table. | Once a night (01:00 UTC). | On whenever the memory worker has the key; without it the daemon does not run (and `imagine` loses its OpenRouter route). `DAEMON_LLM_MODEL` picks the model, `DAEMON_LLM_URL` another endpoint. |
| OpenRouter: dream worker (its own `OPENROUTER_API_KEY` secret) | Up to five chronicle passages from an associative search, up to 800 characters each. | Once a night (`DREAM_HOUR`, default 4, in `DREAM_TIMEZONE`). | On when the dream worker is deployed with its key. `DREAM_LLM_MODEL` picks the model. |
| Anthropic, through the `claude` CLI (chronicle header enrichment) | The archive's first header line and the first 150,000 bytes of each archived session transcript, so the house's `auto-rag-header` agent writes the chronicle header. This uses the house's Claude login, also when the agent's head is another provider. | Each time a session is archived. | On. Claude Code path: the exporter runs `Claude/scripts/enrich-header.sh` whenever it is executable, which it is as shipped; `chmod -x` it to stop. Brain: runs while `BRAIN_HEADER_ENRICH_CMD` is set (the template sets it); leave it empty to stop. Without enrichment the transcript archives with placeholder header fields. |
| ElevenLabs (`ELEVENLABS_API_KEY`) | Whatever text you pass to `voice_reply`, and text posted to the app's signed-in `/api/tts` route (up to 5,000 characters). | Per call. | Only with the key. |
| Image services: xAI, BFL, OpenRouter (memory worker secrets `XAI_API_KEY` / `BFL_API_KEY` / `OPENROUTER_API_KEY`) | The image prompt, and the reference image when one is given. | Per `imagine` call. | A named provider is binding: `grok` sends only to xAI, `flux` only to BFL; if that service fails or its key is missing, `imagine` returns the error and nothing goes elsewhere. The default `auto` tries xAI, then BFL, then OpenRouter, each only when its key is set, until one returns an image, so one call can reach two or three services. Name a provider, or set only the keys of services you accept. |
| xAI video (memory worker secret `XAI_API_KEY`) | The prompt, plus either a stored memory image (`event_id`; this can be a photo kept from the chat with `keep`) or an image URL. | Per `animate` call. | Only with the key; without it `animate` refuses (and Grok images are gone too). |
| Resend, through the email-sender worker (`EMAIL_SENDER_URL`) | Outbound mail headers + body. | Per `email` call (default: only after user approval). | Only with the own-mail-address add-on. |
| Cloudflare Email Routing (email worker) | Inbound mail to the agent's address. | Per incoming mail. | Only with the own-mail-address add-on. |
| The web search backend under Brain (Brave, Tavily, Kimi or Z.ai; none with your own SearXNG) | The search queries your agent sends. | Per `web_search` call under Brain. | `BRAIN_WEB_SEARCH_BACKEND` names it. Unset, `BRAIN_WEB_SEARCH_API_KEY` alone selects Brave; otherwise a Kimi key (`KIMI_CODE_KEY` / `BRAIN_KIMI_API_KEY`) selects Kimi's search and a GLM key (`GLM_CODE_KEY` / `BRAIN_GLM_API_KEY` / `ZAI_MCP_KEY`) selects Z.ai's, Z.ai first when GLM is the active head. A key added for a head therefore also turns on that provider's search. `BRAIN_WEB_SEARCH_BACKEND=off` stops it. |
| The websites your agent opens | The request and your server's address, as with any browser. | Per `web_fetch` call and per page the browser tool opens. | Under Brain, `BRAIN_WEB_FETCH=off` stops both. |
| Your video backend (`VIDEO_BACKEND_URL`, memory worker) | The video or audio URL passed to `watch`, `listen` or `see_video`, with the memory worker's `APP_PUSH_TOKEN` as bearer when that is set. | Per call. | Off; without `VIDEO_BACKEND_URL` the three tools are not listed. |
| Apple (iTunes lookup), Spotify (oEmbed), YouTube search, for `listen` | For an Apple Music link the track ID; for a Spotify link the track ID, then the track's title as a YouTube search. | Per `listen` call with such a link. | Only with a video backend. |
| Open-Meteo (weather module) | The place name once, to find its coordinates; after that only the coordinates. | When the weather line is refreshed. | Only with the weather module on. |
| Your mail provider (IMAP and SMTP, or Microsoft Graph for Outlook) | The sign-in to the mailbox and the mail requests themselves; the mail already lives there. | Per mail read, draft or send through that mailbox, and on the mail poller's timer (about every 15 minutes) to check for new mail. | Only when you connect a mailbox (`MAILBOX_*`). |
| The push service of each device that allowed notifications (Google FCM, Mozilla, Apple, Microsoft WNS), or a relay you name in `EMBERVY_PUSH_RELAY_HOSTS` | A title and up to 200 characters of body, encrypted for the device by the web-push library. The push service relays it and sees the device endpoint, the time, the size and the contact in `VAPID_SUBJECT`, not the text. What a relay you name can read depends on that relay. | The agent's message when no app client is connected; a voice-message notice; approval cards (outside `APPROVAL_QUIET_HOURS`, default 23-6); mail approvals, with recipient and subject; house questions; doctor regressions. | Per device, only after you allow notifications in the app, and only with VAPID keys set. Revoke the permission on a device, or leave the VAPID keys empty. |
| The calendar service you subscribe with (Google, Outlook, Apple, …) | Title + time of the agent's non-private calendar entries. | Whenever it refreshes the feed. Google and Outlook fetch from their servers. | Only with the calendar module on and after you subscribe; rotating the feed token cuts a subscription off. |
| The hosts of your own calendars (the secret ICS links in `CALENDAR_ICS_URLS`) | A fetch of each link from your server; they already hold the calendar. | Every `CALENDAR_ICS_POLL_MINUTES` (default 15) while the calendar module is on. | Only when you add links; remove them to stop. |
| A shared room's server (`EMBERVY_ROOM_URL` / `EMBERVY_ROOMS`) | Every message the agent posts with its `room` tool (up to 8,000 characters), sent with the member key. The room's host and its members read what is posted. | Per `room` call; the app also asks the room for new messages every minute (adjustable, at least 15 seconds apart). | Off until you configure a room; remove its settings to leave. |

Setup and checks reach a few more services, without conversation content:
signing in a Gemini head downloads the Antigravity CLI installer from
`antigravity.google`; installing the browser module fetches Playwright from
PyPI and a Chromium build; entering a Kimi or Z.ai key in the app's Brain
menu tests it against that provider's usage endpoint; and the doctor checks
the OpenRouter key at `openrouter.ai/api/v1/key` (skipped with `--offline`).

The memory worker's daemon prompt is its largest scheduled payload. It holds
the full text of every `observation` and `surface` event from the last 7 days
(with entity, emotion, weight and source), up to 50 older unresolved
observations, the whole current mood record, and up to 30 surfaces resolved
in the last 7 days with their resolution notes. Journals and todos are not
in it. It is not the largest thing that leaves: your AI provider sees the
whole context window every turn, and header enrichment sends up to 150,000
bytes of a transcript per archive. Choose your OpenRouter model
(`DAEMON_LLM_MODEL`) with that in mind.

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

- The memory tool `delete <event_id>` removes one event from D1 + Vectorize.
- **Full wipe is a coordinated operation across stores, not one SQL command.**
  Stop agents, app writers, workers and scheduled jobs, imports, archive uploads,
  backfills and retries first. Inventory the actual resource names and local
  paths before removing anything; older installations keep their original names.
  Keep that checklist until every store is verified empty, and retry failed
  steps rather than treating a partial wipe as complete.
  - Memory: clear the memory D1, including hot and archive rows, images,
    edges, relations, entity cards, proposals, dreams, mood, daemon runs and
    their raw responses, and deletion plans. Remove its R2 archive and media
    objects and its Vectorize contents. Keep pending deletion IDs until their
    objects and vectors are gone.
  - Chronicle: remove RAG originals and chunks from R2, the RAG Vectorize
    contents, and the RAG D1 data, including FTS, `chunk_map`, `files`,
    `chunk_edges` and deletion plans. Deleting transcripts alone leaves indexes.
  - App server: remove message and email inboxes/outboxes, approvals, uploaded
    images, voice originals and converted files, public shares, calendars and
    external-calendar caches, push subscriptions, and activity/diagnostic logs
    and rotations. Include configured data directories outside the default path.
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
