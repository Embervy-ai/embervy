# Embervy memory worker — episodic memory

The memory worker is the substrate-independent memory layer. It speaks MCP (so any
agent running in any substrate can use it as a tool surface) and is
deployed as a Cloudflare Worker backed by D1 (relational), Vectorize
(embeddings), and R2 (cold archive, generated videos).

Interface version: `0.3.0` (reported by `health`); `product_version` identifies
the product release separately.

## Archive restoration

Authenticated `POST /daemon/restore` may be repeated manually until `remaining` is 0.
Each call is bounded; repeating it brings a large archive back in one day instead of waiting for several nightly runs.
Restoration samples up to twenty object paths spread across eligible rows, excluding pending deletions.
It stops only if every sampled object is missing and at least five were checked; `stopped_reason` and `checked_ids` identify the sample.
Check the R2 bucket binding first. If the objects are known to be permanently lost, authenticated `POST /daemon/restore?force=1` bypasses the stop.
Partial absence restores marked summaries; longer D1 content is a complete fallback.
Incomplete restorations retain their paths and retry in rotating batches, least recently attempted first; edited rows are excluded.
The `health` tool reports `restore_incomplete_count` and `restore_retry_pending_count` separately from pending archive rows.
After a retry confirms a missing object, doctor shows an informational count rather than a permanent warning; later calls can still repair it.

The free plan can restore only a few rows per invocation; use repeated manual `POST /daemon/restore` calls there.
The shared budget covers daemon work and maintenance, but closing a `daemon_runs` record is exempt so budget exhaustion cannot leave a run locked open.

## Tools exposed (MCP)

The worker exposes an opinionated set of 22 tools — enough to live in,
not enough to drown in.

| Tool | Purpose |
|---|---|
| `wake` | Full wake-up snapshot: time, goals, mood, surfaces, tentative edges, open todos, due reminders, unresolved observations, latest dream, daemon status. One call, replaces orient + ground + identity + observation round. |
| `write` | Universal insert — observation, relation, entity, journal, todo, goal. Discriminator is `kind`. Journals and goals are never embedded. Tag `canon:<key>` + entity turns an observation into a canon fact: a new stamp with the same (entity, key) supersedes the old one in the same database write; nothing is deleted. An older entry that carries a second canon key only loses the replaced key and stays current for the other fact. Keys compare without regard to ASCII case. A todo may carry `due_at` (see Due reminders). |
| `edit` / `delete` | Lifecycle on existing events. `edit` patches content, weight, emotion, tags (and `status` for goals); a content change is one database write that also marks the entry for fresh vectors; it re-embeds by default and stamps goals as `checked`. `re_embed: false` stores the text without embedding it and removes the vectors of the old text. `delete` removes the entry and its linked rows in one database batch and clears index and bucket leftovers afterwards. |
| `find` | Hybrid (vector + keyword) search across hot memory and optional archive. Score threshold 0.5, age lowers a score by at most 15% (time scale 21 days, 365 with an entity filter), so a clearly better old match stays ahead; canon tags are exempt from age weighting. Hits count as a touch unless `touch: false`. |
| `scan` | Hot memory + chronicle (RAG) in parallel, sorted chronologically. |
| `recall` | Long-term chronicle lookup (hits the rag worker via service binding or `RAG_URL`). |
| `journal` | Browse the inner space: read own journals in full, chronologically. Deliberately no search — journals are a shelf, not a database. Reading leaves no ranking traces. |
| `engage` | Acknowledge a surface — creates a meta-observation, boosts the source events. |
| `resolve` | Mark an observation/surface as processed; writes a resolution note. |
| `todo` | List / touch / resolve / update todos. Create via `write(kind='todo')`. `resolve` deletes the row. |
| `collide` | Associative spark — throw 2–5 seeds, get resonant events from hot memory. |
| `edge` | Graph layer. Causal edges between events (`led_to`, `caused_by`, `emotional_consequence_of`): add (always tentative), confirm / reject, list. Also maintenance of the static person graph: `rel-list`, `rel-delete`, `entity-delete`. |
| `trace` | Walk confirmed causal edges from an event, back (causes) or forward (consequences), up to 6 hops. `deep: true` attaches the matching chronicle scene per hop, confidence-gated. |
| `imagine` | Image generation. Provider `grok` (Grok Imagine, needs `XAI_API_KEY`; keeps a face when given a reference) or `flux` (BFL Flux Pro / Flux Kontext Pro, needs `BFL_API_KEY`). A named provider is binding: only that service gets the prompt and the reference, and if it fails or its key is missing `imagine` returns the error without asking another. The default `auto` tries the configured services in order: grok, then flux, then OpenRouter with `OPENROUTER_API_KEY` (Flux 3 by default, `OPENROUTER_IMAGE_MODEL`, charged to that key). With no key at all imagine answers that no image service is set up. Stored as `kind=image` and pushed into the app by itself. |
| `animate` | Short video (1–15 s) with Grok Imagine Video (needs `XAI_API_KEY`) from a memory image, an image URL, or text. Async with `request_id`; result stored as `kind=video` in R2 and served via `/videos/<id>`. |
| `keep` / `see` | Store an image the user shares; retrieve stored images. |
| `watch` / `listen` / `see_video` | Video with frames + transcript, audio only, frames only (delegates to `VIDEO_BACKEND_URL`; not listed without it). |
| `health` | Diagnostic snapshot — counts, daemon status, Vectorize size, warnings. |

### Goals

`goal` — long-horizon goals the agent sets for itself; no decay, no
resolve, reviewed monthly (`edit` with status/content stamps `checked`).
Shown at the top of `wake`.

Status values: `open` (default), `closer`, `fulfilled`, `changed`. The
worker records `since` (last content change) and `checked` (last review)
in the event meta; `wake` prints both so a stale list is visible as a
date, not as a feeling.

### Due reminders

A todo written with `due_at` (local wall time `YYYY-MM-DD HH:MM` in
`TIMEZONE`, or ISO with offset) is a reminder **for the agent itself**,
not a task for the user. The worker stores `due_epoch` and exposes:

- `GET /due?until=<epoch ms>&limit=<n>` — due, unacknowledged todos.
  A short-interval cron in the agent's house polls this and delivers the
  hits into the agent's inbox (or the next prompt).
- `POST /due/ack {ids:[…]}` — marks `reminded_at` so nothing rings twice.

`wake` lists today's and overdue reminders in its own section.

## Architecture

- **`events_hot`** (D1) — every active event in one stream-centric table.
  Discriminator: `kind` (observation, relation, journal, todo, goal,
  surface, image, video, entity_card).
- **`events_archive`** (D1 + R2) — legacy entries awaiting restoration;
  the summary stays in D1 and the body lives in R2 until read back.
  `restored_archive_objects` retains object paths for later explicit deletion.
- **`event_edges`** (D1) — causal edges between events for `edge` /
  `trace` (from_event, to_event, relation, strength, status
  tentative/confirmed/rejected, proposed_by agent/daemon, reason). Only
  confirmed edges are traversed. Also created lazily by the worker.
- **`relations`** (D1) — directed, deduplicated edges between entities
  (the static person graph).
- **`entity_cards`** (D1) — base record per entity (name, type, primary
  context). A card follows its event on `edit`.
- **`dream_notes`** (D1) — nightly meta-cognition output, separate
  lifecycle from observations (written by the dream worker in
  `dream-worker/`).
- **`mood_state`** (D1, singleton) — inner-weather snapshot, updated
  nightly with two-night smoothing.
- **`daemon_runs`** (D1) — audit log and run lock of nightly daemon runs.
- **`dream_runs`** (D1) — bounded-data attempt outcomes for the dream worker,
  separate from successful notes. `health` exposes the last attempt/result/error
  alongside the unchanged `dream_last_run`; the doctor explains overdue failures.
  The dream worker creates the table and index automatically before storing an
  attempt, including in existing houses; no manual migration is required.
  The idempotent `migrations/003_dream_runs.sql` migration remains optional.
  See [the dream worker's attempt trace](dream-worker/README.md#attempt-trace).
  Worker changes take effect only after deploying the workers, and that deploy
  requires the human's explicit approval.
- **`resolution_proposals`** (D1) — resolutions the daemon proposed once;
  applied only when proposed again the next night.
- **`images_data`** (D1) — base64 image storage; videos go to R2 under
  `videos/<event_id>.mp4`.

Vectorize holds embeddings for every chunked event (400-char pieces with
80-char overlap for long texts; chunk ids `event-<id>-<n>`). Failed
embeddings are marked and retried by the nightly run or via
`POST /daemon/retry-embeddings`.

### Salience and touch counters

Every hot event carries counters that feed a nightly salience score:

| Column | Meaning |
|---|---|
| `last_searched_at` | updated on `find` / `scan` / `collide` / `recall` hits with score ≥ 0.5 |
| `last_engaged_at` | updated on `engage` or a substantive resolution |
| `access_count` | +1 per retrieval touch (find/recall/engage/see), damped nightly ×0.97 |
| `used_count` / `last_used_at` | +1 per "used" verdict of a context-injection membrane (`POST /touch source=membrane-used`), damped nightly ×0.99 — a separate counter from access |
| `injected_count` / `last_injected_at` | +1 per injection (`source=membrane-injected`); pure counter, no ranking effect |
| `distracting_count` | +1 per "distracting" verdict (`source=membrane-distracting`); pure counter |
| `salience` | computed nightly: weight × (1+0.3×emotion) × certainty × recency × (1+ln(1+access)) × (1+2·ln(1+used)) |

`wake` orders unresolved observations by salience. Missing columns are
added lazily by the worker (`ensureUsedColumns`), so an older database
keeps working after an upgrade; `schema.sql` carries them for fresh
installs.

## Resting and restoration

Resting is a state, not a move: `resting_since` is null while awake, and full content always remains in `events_hot`. The worker adds the column automatically. Each night, observations older than 21 days rest if never touched or if all search, engagement, use and injection timestamps are older than 28 days. Only `canon` and `canon:<key>` never rest; heavy entries follow the same clock as other observations. Resting takes nothing away (full text, every search, and inlet delivery that wakes the entry), while exempting heavy entries would leave a house that writes many of them without useful ordering. Counter damping and salience calculation continue unchanged. Resting observations are omitted only from wake's unresolved list and the nightly `unresolved_old` reading; lookup, editing, resolution, deletion and graph operations still reach them.

Find ranks by relevance in every mode; resting entries receive only the named `RESTING_SCORE_FACTOR` discount (0.9) on their final score, not a separate rank. Results retain `resting_since`, `[resting]` labels; short entries come whole, long ones as an excerpt with their id (`event_id` loads the full text, `include_json: true` adds the JSON block). Keyword matching includes tags. Hybrid keyword search runs only if resolved vector delivery leaves fewer than the requested number of hits; keyword-only hits do not precede vector evidence just because of their default score. Search wakes every current result it delivers with its text, whether it matched by vector or by keyword (an older entry shown only as a reference under a collapsed pair, and superseded entries shown with `include_superseded`, stay as they are); editing, substantive resolution (not pointer or bookkeeping notes), engaging and `/touch` with `membrane-injected` or `membrane-used` also wake it. `touch: false` neither stamps nor wakes: retrieval alone is not delivery. Health reports awake, resting and pending restoration counts, including canon exceptions; the doctor flags pending restoration and canon entries left resting.

Each nightly mechanical pass restores legacy archive entries in batches of ten, canon first, until 150 entries, a 750-call budget for the paid plan or 20 seconds is reached; authenticated `POST /daemon/restore` runs the same process and returns `restored`, `skipped`, `failed`, `incomplete`, `remaining` and per-entry `errors`. Pending deletions and failed entries do not block later entries within the run. Archived fields and full R2 content are preserved (tags are stored as a plain list of strings), initially resting since `archived_at` (or restoration time if missing) except for canon; an existing hot row wins. Counters and touch timestamps start anew, boost and migration fields start null, and decay weight uses the schema default. Inserted and repaired rows receive the nightly salience calculation before restoration returns, within the shared call budget; a salience update failure does not fail restoration. A missing object or a fully read but invalid payload uses longer D1 text when available, otherwise the summary with `meta.restore_incomplete`; transport failures, including body-stream errors, retain the archive row for retry. Legacy D1 content without an object path is already full content. Hot insertion, retained-object registration and archive deletion are one transaction. Available base or chunk vectors are recognized, and missing vectors enter the existing failed-embedding retry. `include_archive` reads at most five objects per search; remaining summaries carry `content_truncated`, not a restoration flag. Editing a restored entry deliberately retains its old full R2 text as a backup until explicit deletion.

### Supersession and similar observations

Use `write(kind="observation", content=..., supersedes=[IDs])` or `edit(event_id=successor, patch={supersedes:[IDs]})`; a single ID is also accepted. Supersession never deletes anything: `superseded_by` records the successor, and the predecessor rests without being touched or woken while replaced. Only observations may participate, and self-links, cycles, unknown IDs and canon targets are rejected with a reason; canon replacement still uses its existing key. Archived observations are restored before linking. Find and lookup follow chains to their ends once (`found_via` records matched predecessors), and wake and nightly reading omit replaced observations. `find(include_superseded=true)` exposes the old entries and their successor IDs; `recall` remains chronicle search. Deleting a successor releases its predecessors without waking or deleting them; deleting an entry that is itself superseded hands its predecessors to its own successor. Health includes `superseded_count`.

Observation writes reuse the first vector already embedded for a short hint of up to three neighbors scoring at least 0.85 (find accepts 0.5); hints show IDs in `nearby_ids`, never stamp or wake neighbors, and never supersede anything automatically. Keyed canon skips the hint. Failed embeddings or neighbor queries silently omit it. At 0.95, the nearest older observation with the same entity (including two absent entities) is recorded in `similar_to` when the entry is written or its text is edited; canon neither receives nor supplies this link, and nothing recomputes it at night. Delivery follows explicit successors and then consolidation destinations; a merged duplicate keeps its text and vectors and only points to the kept entry, and stands on its own again if that entry is deleted. Only a direct pair collapses: when an observation and the one older observation it names in `similar_to` are both among the results, the newer one is delivered with the older one as an ID/date reference in `similar_entries`. Nothing is grouped through chains, a lone older hit remains itself, and `find(collapse_similar=false)` disables this presentation step. A text change or becoming canon clears the link in both directions.

### One database write, then the other stores

The database is the truth, and every change to it is a single write or batch. Vectors and bucket objects follow afterwards; when that part fails, the entry stays marked (`meta.embedding_failed`, `meta.vector_cleanup_ids`) or the leftovers of a deleted entry are listed in `memory_cleanup`, and the nightly run finishes both, least-tried first. No pending work can block a later write, edit or deletion. Health shows both counts in `vectors_pending_count` and `cleanup_pending_count`; a count that stays above zero for days means a store keeps failing. Plans left in `event_deletions` by versions up to 1.0.10 are retired by the nightly run, up to fifty per night: an unfinished deletion is carried out, an unfinished edit keeps its stored text and gets fresh vectors in the following night's retry. The same run rewrites tags stored in older forms as plain lists, forty per night with canon first. An unfinished canon replacement from such a plan supersedes the old entry toward a holder of its key written after it (an entry with another canon key only loses that key; if there is no later holder, or the entry still lies in the archive, the plan is only retired). Nothing else settles canon at night: `wake` lists keys that more than one current entry holds for the same person, `health` counts them (`canon_duplicate_keys`), the doctor warns, and writing the fact again with its key supersedes the older entry. An `edit` that gives an entry a canon key replaces the other current holders at once; unlike a keyed write it does not restore archived holders first, so after restoration `wake` may list the key as held twice. A merged duplicate that becomes canon stands on its own again.

## Daemon

`src/daemon.ts` runs nightly (cron 01 UTC by default, run lock 30 min).
It reads the last seven days, calls an OpenAI-compatible chat endpoint
(`DAEMON_LLM_URL` / `DAEMON_LLM_MODEL`, default OpenRouter + Mistral
Medium 3.5), validates the JSON, and proposes:

- **Surfaces** — recurring patterns the agent should see in the morning.
  Template-shaped surfaces ("X in various situations") are rejected.
- **Mood updates** — inner-weather snapshot, two-night smoothing.
- **Resolution proposals** — old unresolved observations that newer
  events have visibly closed off. Applied only when proposed on two
  consecutive nights (`resolution_proposals`).
- **Causal edges** (max 5) — `led_to` / `caused_by` /
  `emotional_consequence_of` between events, written as tentative
  `event_edges` after a time-direction check; the agent confirms via
  `edge`.
- **Consolidations** — only true duplicates, never thematic
  summarization. Removes the whole chunk range of the duplicate.
- **Mechanical decay** — weight-dependent decay, counter damping
  (`access_count` ×0.97, `used_count` ×0.99), salience recompute,
  resting, bounded archive restoration, embedding retry.

Without anything new there is nothing to work through. Once two model runs have
seen the newest observation and none of their proposals still waits for its
second night, the scheduled run calls no model (after fourteen runs without news
it stops in any case). A new observation or an import wakes it; the worker's own
notes and a changed text do not. Such a night is recorded with mode `quiet`,
counts as successful, and `health` shows it as `daemon_last_quiet`.
Mechanical decay, restoration and embedding retry run every night regardless.
`POST /daemon/run` always calls the model.

The daemon proposes; the worker code executes. The LLM has no direct DB
access. The prompt names the agent via `AGENT_NAME` (default "the
agent").

## Changing the night model

Worker settings are `[vars]` in `shared/memory/wrangler.toml` for the daemon
and `shared/memory/dream-worker/wrangler.toml` for the dream. For a new dream
worker, copy `wrangler.toml.example` to `wrangler.toml` first, as in step 3b of
the [install guide](https://github.com/Embervy-ai/embervy/blob/main/INSTALL.md);
preserve an existing house's configured file. These are Worker
variables, not the house's root `.env` and not secrets.

| Setting | Default | Allowed values |
|---|---|---|
| `DAEMON_LLM_MODEL` | `mistralai/mistral-medium-3-5` | Model identifier (see below) |
| `DAEMON_MAX_TOKENS` | `8000`, for Mistral 5 `32000` | Integer, 256–32768 |
| `DAEMON_TIMEOUT_MS` | `120000`, for Mistral 5 `300000` | Integer milliseconds, 1000–300000 |
| `DREAM_LLM_MODEL` | `mistralai/mistral-medium-3-5` | Model identifier (see below) |
| `DREAM_MAX_TOKENS` | `2000` | Integer, 256–32768 |
| `DREAM_TIMEOUT_MS` | `60000` | Integer milliseconds, 1000–300000 |

Use quoted decimal strings in TOML. Whitespace is trimmed. Empty, malformed,
or out-of-range settings fall back to the defaults. Model identifiers must
match `[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}` after trimming. A model that thinks
before answering needs more output budget and more waiting time. Mistral 5 is
such a model: its thinking counts as output and is kept short through OpenRouter's
`reasoning` field.

**Recommended: `mistralai/mistral-5-nano`.** In nine nights from test houses it made one
false link in 24 (Medium 3.5: 12 in 31) and no false pattern in 36 (13 in 55), at about a
twelfth of the cost; it writes less. New houses are set up with it. An existing house keeps
its model until you set `DAEMON_LLM_MODEL = "mistralai/mistral-5-nano"` and deploy the memory
worker. It is a preview: if OpenRouter answers 400 or 404 for it, Medium 3.5 does that night. Timeouts
apply per provider request; existing retry statuses and pauses are unchanged.
The highest timeout combined with repeated retries can exceed the scheduled
invocation's lifetime; choose conservative values rather than all maxima.

After editing, redeploy the affected worker with `wrangler deploy` from its
project directory, with the human's explicit approval. Deploy both the memory
and dream workers to receive all changes in this update. Restarting the local
agent alone does not update Worker code or variables.

The authenticated memory `health` tool reports `daemon_llm_model`,
`daemon_max_tokens`, `daemon_timeout_ms`, and `product_version` (the root
`VERSION`, distinct from interface version `0.3.0`). The dream worker's
existing `/health` reports `dream_llm_model`, `dream_max_tokens`, and
`dream_timeout_ms`. No new endpoint is needed.

Failed daemon runs store only a fixed class and optional HTTP status in the
existing `error_message` column. HTTP error bodies (`provider_http`) are never
read or retained. For `provider_response`, model content from a successful HTTP
response remains in the house's own database in `raw_response`: up to 8000
characters for invalid JSON, or 5000 for an invalid proposal. Health and the
doctor never expose this content. Inspect it privately for truncated JSON;
`DAEMON_MAX_TOKENS` may be too small for a model that thinks before answering.
Internal `unexpected` and `write_failed` errors additionally log the original
name and message (at most 500 characters) in the house's Cloudflare Worker log,
not in the database error field or health; provider errors log only their fixed
class and optional status.
Old free-text errors are withheld by health and the doctor; no migration is
needed, and historical database rows are not rewritten. A failed dream attempt
adds a health warning; no attempt means no dream warning. The memory worker
cannot read the house's `.env`: if a previously active dream is disabled,
mirror `EMBERVY_DREAM = "off"` in the memory worker's `[vars]` to suppress its
historical failure warning. This variable only affects reporting; it does not
change the dream schedule. The doctor already reads the local house choice.

## HTTP endpoints

Everything except `/`, `/health` and (optionally) `/images/<id>` requires
`Authorization: Bearer ${EMBERVY_API_KEY}`; `/mcp/<token>` accepts the
token in the path for clients that cannot set headers. Prefer the header:
in the path form the key is part of every request URL. The worker is
deployed with Workers Logs off (they would store those URLs); turn them on
only while debugging, and rotate the key afterwards if a path-form client
was in use.

| Route | Purpose |
|---|---|
| `POST /mcp` | MCP JSON-RPC (tools/list, tools/call). |
| `GET /health` | Public liveness only: `{ok, version}`, without database reads. Counts and nightly diagnostics require the authenticated MCP `health` tool. |
| `GET /lookup?name=` | Entity card + relations + canon facts (`canon` field) for context injection. |
| `GET /events?entity=&kind=&days=&limit=&unresolved=` | Read-only list for nightly jobs — a list, not a search. |
| `GET /graph` | Entities, relations and causal edges in one JSON. |
| `POST /touch {ids, source}` | Report a touch: `membrane-used`, `membrane-injected`, `membrane-distracting`, or any other source (counts as retrieval). |
| `GET /due`, `POST /due/ack` | Due reminders (see above). |
| `GET /images/<id>` | Image bytes (auth-gated unless `PUBLIC_IMAGES=true`). |
| `GET /videos/<id>` | Video bytes from R2. |
| `POST /transcribe?language=<tag>` | Voice input from the app: the recording's bytes (webm/opus or mp4/aac, up to 20 MB) in, `{text}` out. Whisper large-v3-turbo on Workers AI in this account, about $0.0005 per audio minute. `language` is a hint (`de-DE` → `de`). |
| `POST /daemon/run`, `/daemon/decay`, `/daemon/restore`, `/daemon/retry-embeddings`, `/daemon/mode?mode=normal|backlog` | Manual daemon triggers. |
| `POST /migration/import`, `/import-entities`, `/import-relations`, `/import-dreams` | One-time import of an existing memory (`origin` in the body labels the rows). |

## Environment

| Variable | Required | Purpose |
|---|---|---|
| `DB`, `VECTORS`, `AI`, `ARCHIVE` | yes | Bindings: D1, Vectorize, Workers AI, R2. |
| `EMBERVY_API_KEY` | yes | Bearer for every non-public route. |
| `RAG` (service binding) or `RAG_URL` + `RAG_AUTH_TOKEN` | for recall/scan/trace | The rag worker. |
| `OPENROUTER_API_KEY` | for the daemon | Key for the default daemon endpoint. |
| `DAEMON_LLM_URL`, `DAEMON_LLM_MODEL` | no | Any OpenAI-compatible endpoint/model for the daemon. |
| `DREAM_LLM_MODEL` (dream worker) | no | Another OpenRouter model for the dream. Providers retire models; this replaces the default without a code change. The output budgets (dream 2000, daemon 8000 tokens) suit a model that answers directly; a model that reasons first can use them up before it writes. |
| `AGENT_NAME` | no | The agent's name — prompt wording and entity on self-generated media. |
| `TIMEZONE` | no | IANA zone for `wake` display and `due_at` input: the house's zone, the same as `EMBERVY_TIMEZONE` (default `UTC`; the installer sets it). |
| `APP_URL` | no | Base URL for returned image and video links and for app broadcasts. |
| `APP_PUSH_TOKEN` | no | Bearer secret used only for broadcasts to `APP_URL`. |
| `BFL_API_KEY` | no | Flux image provider (BFL). Without it (and without `XAI_API_KEY`) `imagine` paints over OpenRouter. |
| `OPENROUTER_IMAGE_MODEL` | no | Image model for `imagine` over OpenRouter (default `black-forest-labs/flux-3-image`). |
| `XAI_API_KEY` | no | Grok Imagine (images with reference face, `animate`). |
| `VIDEO_BACKEND_URL` | no | Backend for `watch` / `listen` / `see_video`. Empty or unset: the three tools are not listed (a call by name gets a clear error). |
| `VIDEO_BACKEND_TOKEN` | no | Dedicated bearer secret for `VIDEO_BACKEND_URL`. Set it with `wrangler secret put VIDEO_BACKEND_TOKEN` if the backend requires authentication. If unset or blank, no `Authorization` header is sent. There is no fallback to `APP_PUSH_TOKEN`. |
| `PUBLIC_IMAGES` | no | `"true"` opens `/images/<id>` without auth (ids are enumerable — off by default). |

## Deploy

```bash
cd shared/memory
wrangler d1 create embervy-memory
wrangler d1 execute embervy-memory --remote --file=schema.sql
wrangler vectorize create embervy-vectors --dimensions=1024 --metric=cosine
wrangler r2 bucket create embervy-archive
wrangler secret put OPENROUTER_API_KEY
wrangler secret put EMBERVY_API_KEY     # bearer required by /mcp + everything else
wrangler deploy
```

Then point your substrate's MCP config at `https://embervy-memory.<your-account>.workers.dev/mcp`
(the installer registers it as the MCP server `memory`).

Upgrading an existing database: `schema.sql` is idempotent
(`CREATE ... IF NOT EXISTS`), but it does not add columns to an existing
`events_hot`. The worker adds the salience/touch columns lazily on first
use and creates `event_edges` on first access, so a deploy over an older
database needs no manual migration.
