# Changelog

Embervy uses [semantic versioning](https://semver.org/). The current version is in `VERSION`. Installed houses receive updates as letters, and every letter names the changes it carries.

## 1.1.1 (2027-01-01)

### After updating

- **Deploy the archive worker and then the memory worker again** (`shared/rag/README.md` and `shared/memory/README.md`, "Deploy"). No migration has to be run.
- The new files load with the next cut. The app needs no restart this time.

### Finding memories

- **The chronicle shows what the agent noted itself.** Where the agent wrote an observation into Lore, the archived conversation now carries a mark, for example `[obs42 · The yellow coat]`: the number of the entry and its first words. It leads from the conversation to the entry, and from the entry back to the very words it came from. In the list of sessions the marks stand under each session, so a month can be read like a table of contents that the agent wrote itself. No model is asked for it, and it costs next to nothing. In a first small test on four long histories the answers were somewhat better on average, not in every kind of question. Sessions already in the archive stay as they are.
- **The agent knows when to go through instead of searching.** The second way of 1.1.0 stood only in the handbook, which an agent reads when it moves in. `find` and `recall` now say so themselves, and new houses also get a sentence in the agent's own file.
- **Archive headers are written from the whole session.** Until now only the beginning was read, and what was decided at the end was missing. If a session is too long even so, its middle is shortened, never its end. The header asks for the things themselves instead of words that fit any day, such as "trust" or "communication".
- **The list of sessions has room for the summary** instead of cutting it off after the topics.

### The nightly worker

- **A recommendation for the night: Mistral 5 Nano.** We gave it and the present default, Mistral Medium 3.5, nine nights from test houses and had every statement checked without naming the author: false links fell from 12 of 31 to 1 of 24, false patterns from 13 of 55 to none of 36, and a night costs about a twelfth. It writes less: 36 true patterns where Medium found 42. **Your house keeps its model.** If you want Nano, set `DAEMON_LLM_MODEL = "mistralai/mistral-5-nano"` in `shared/memory/wrangler.toml` before you deploy the memory worker; it comes from the same provider over the same way. Until now it would have run out of room while thinking; the worker now gives it enough. It is still a preview, and if the provider no longer knows it, Medium does the night. New houses start with it. The dream worker stays as it is.

### Your own model server

- **A local model has run a whole house.** The README on GitHub names the settings.
- **Long turns get through.** An API head was stopped after twelve model requests, too few to change something in the house. The limit is now 100 (`BRAIN_MAX_TOOL_HOPS`). If it is ever reached, the agent says itself where it stands; until now the app showed a sentence from the program as if the agent had written it.
- **Choose how long it thinks.** Name the levels your server accepts in `BRAIN_API_EFFORTS`, and the model menu and `/effort` offer them.

### Archive

- **Half an emoji no longer empties an export** (Claude Code houses). A message cut in the middle of an emoji stopped the export after its file had been opened, and the empty file could replace the session in the archive; the bridge was not renewed either. Both are written now, and an empty export is never uploaded. The same holds for words that stand only in the terminal.

### Safety

- **An agent that ends its own session through the cut script asks first,** as it already did for `systemctl restart`, also when a timer such as `systemd-run` or `at` starts it. The watchdog, the buttons in the app and reading the script are not affected.

## 1.1.0 (2026-12-30)

### After updating

- **Deploy the memory worker and the archive worker again** (`shared/memory/README.md` and `shared/rag/README.md`, "Deploy"). Deploy the archive worker first: the memory worker's new way of going through the chronicle asks it. No migration has to be run.
- Restart the app and reload it once on each device. Brain takes its part with the next cut.
- **Look at the doctor once.** It now names the day your Claude sign-in ends.

### Finding memories

- **Going through instead of searching.** A search brings the best matches, never all of them. `find` and `recall` now have a second way, `mode: "enumerate"`: everything from a period or about a topic, in order of time, page by page, with the total and a clear end. For the chronicle it can give one line per session with its topics and summary, and it says what it could not cover: files without a date, entries of which only a summary is at hand, or anything that changed between two pages. The handbook tells the agent when to use which: overviews, summaries, the order of events and "how many" need the complete list.
- **Search results in Lore are shorter and fairer.** Short entries come whole, long ones as the passage that fits the question, with a number to load the rest. One long todo no longer pushes everything else out of the answer, and the same text is no longer sent twice.
- **Single passages of the chronicle can be loaded in full**, with their neighbours.
- **Journals stay out of every search.** `find` could still bring them up by keyword. The agent reads them with the `journal` tool.
- **New sessions are filed at paragraphs.** Passages used to be cut every thousand characters, often in the middle of a word. Sessions already in the archive stay as they are.
- **The age of a Lore entry is weighed as described.** The half-life was in truth fourteen and a half days instead of twenty-one, and entries with an unusual date were pushed back further than the oldest ones.
- **A figure next to a name is no session.** "Session 97.4" was read as session 97, and everything else was left out without a word. An empty answer now also says when it only looked in one session.

### The house speaks up in time

- **The end of the Claude sign-in is announced.** A stored Claude sign-in ends on a fixed day, however often Claude Code renewed it in between; until now a house noticed only when its agent stopped answering. The doctor warns ten days ahead, and in the last five days the app offers the new sign-in above the chat, while the agent keeps working.
- **An old Claude Code program is named.** It updates itself only in an interactive session, which Brain never opens, and new Claude models appear only after an update. After three weeks the doctor compares the installed version with the current stable one. It asks `registry.npmjs.org` for the version number and changes nothing by itself.
- **Claude Code houses: the app's model list comes from the installed program.** It used to be written into the app and did not know new models.
- **Nights without anything new cost nothing.** Once two nights have worked through the newest observations and nothing they proposed is waiting for its second night, the nightly worker calls no model until the agent writes an observation or old memories are imported. Fading, resting and repairs run every night as before.
- **Kimi houses move on before their model disappears.** Kimi retires `kimi-for-coding` (K2.8 Preview), until now the default here, and `kimi-for-coding-highspeed` on 12 January 2027. The default is now `k3.2-flash`, which the same plans include, with the full window of a million tokens. A house whose settings or saved head still carry an old name runs on the successor after its next restart or cut. A context window that you set yourself, or that the saved head carries, stays. If you changed `Brain/heads.ts`, `Claude/scripts/start-claude-loop.sh` or `Claude/scripts/session-to-rag.sh`, take the new version of that file before 12 January. You can choose `k3.1-pro` if your plan has it; the smaller plans give it 262,144 tokens, so set `BRAIN_KIMI_CONTEXT` (Claude Code: `EMBERVY_KIMI_CONTEXT`) to that first.
- **Kimi: helpers and archive headers work with the new models.** Helpers that ask for a model tier, such as `haiku`, used to reach Kimi under Anthropic's model names, which Kimi stops replacing on 31 December 2026; they now run on the house's own Kimi model. The new models always think first, and the space for an archive header was too small for that, so it is larger now.
- **Kimi on Claude Code: `k3.1-*` uses its full window** of 1,048,576 tokens, as it already did in Brain. Set `EMBERVY_KIMI_CONTEXT` if your plan gives it less.
- **`/model` and `/head` give a Kimi model its own window.** Switching from a large one to `k3` used to keep the million, and the cut would have come too late. In Brain, `BRAIN_KIMI_CONTEXT=1048576`, which the installer used to write, now counts only for `k3.1-*` and `k3.2-*`.
- **A session ends properly when the server shuts down.** tmux goes in the same moment, and Brain stumbled over its lost terminal before the session was in the archive. Nothing was lost, the next start filed it, but under a number like `41.1` instead of `42`. Brain now finishes its archive first.

### App

- **Voice messages appear at once.** The app confirms a recording as soon as it is stored and listens to it afterwards. A restart in between loses nothing: the recording is heard afterwards. If the disk is full, confirmed recordings wait in their order until there is room. Voice messages keep their order, and words typed right behind one wait a few seconds for it.
- **Claude Code houses with another engine** no longer offer Claude's models, which that engine does not know.
- **A refused message says why.** Opened under an address the house does not know, the app said only "Message not confirmed". It now names the address as the reason.

### Updates and archive

- **A single mail or room message bears its sender's name** in the archive and in the bridge. Alone in a turn it used to stand under the name of the house's person.
- **An unfinished update begins with what matters:** your own changes are safe. Then it names the two ways to go on.
- **Files stored under old names** with spaces, brackets or umlauts can be read and removed again. Uploads accept plain names, as before, but none with a leading or a doubled dot.

## 1.0.18 (2026-12-23)

### After updating

- **Deploy the memory worker again** (`shared/memory/README.md`, "Deploy"). It carries the repaired search in Lore (see Finding memories). No migration has to be run, and nothing stops working until you do. The archive worker is unchanged.
- **Run `bun install --frozen-lockfile` in `Claude/app`** before you restart the app. The web framework moves to its repaired version (see Safety).
- Restart the app and reload it once on each device. Brain takes its part with the next cut.
- **Brain houses: restart the watchdog service too** (`embervy-brain-watchdog` by default, with `systemctl --user` in a house without root). It runs beside Brain and keeps its old version through a cut.

### Nothing gets lost on the way

- **Finished tasks and reminders wait until they can be read.** While Brain was holding a turn back for you, a finished background task or an escalated reminder was marked as delivered and then dropped. Both are now confirmed only when a turn has actually taken them. If the held turn itself carried such a notice, the agent is told with your next message what was in it.
- **Messages that arrive while the phone is offline.** After a reconnect the app compares message ids instead of the last timestamp. The first message of an empty chat, a message overtaken by a newer one, and two messages with the same timestamp now all appear, in order.
- **Messages sent while the agent is working (Claude Code).** Claude Code stores them in a separate record that the bridge and the archive skipped. They are now part of both.
- **Several speakers in one stacked turn** keep their own names in the archive.
- **A reminder you move comes back.** A todo that had already reminded the agent once was ignored when it was given a new time. It is now collected again.
- **Later messages without an answer are named too.** While a provider was down, only the first unanswered message got a notice. Now the later ones get one too; scheduled rounds and reactions stay quiet.
- **A refused `/move` keeps the session whole.** If the archive could not be reached, the switch was refused, but the session was already noted as saved, and its later part could be missing from the archive.
- **The watchdog waits for the running step.** At the cut threshold it could stop Brain in the middle of a tool. It now leaves an open turn to Brain, which cuts when the turn ends, and steps in only when the window is nearly full or nothing has moved for half an hour.
- **Dictation continues what you have typed.** Spoken text replaced it before.

### Safety

- **Approval cards show the end of a long command.** Cards showed the first 1,500 characters and did not say that something was missing. They now show the beginning and the end, and say how much lies between them.
- **Only the app's own pages can write.** Other pages under the same domain could send requests with your sign-in, including messages in your name. They are now refused.
- **Updates say when they are not finished.** If you changed a file that the rest of the update depends on, `update.sh apply` left your version in place and reported success, and Brain could fail to start afterwards. It now ends with exit code 3 and names the file.
- **The app's web framework** (`hono`) moves from 4.13.18 to 4.13.28. The flaw reported on 22 December (GHSA-fchq-xxfc-3c5m) is in its adapter for AWS Lambda, which a house does not use. The versions in between also stop a request that only asks for the headers of a stream from leaving that stream running.
- **A provider that does not answer cannot hold up a cut (Claude Code).** Writing the archive header stops after three minutes and leaves the plain header.

### Finding memories

- **Older entries in Lore can be found again.** A search lowered every match by its age, and far too much: after three months an entry kept about one hundredth of its score, so any recent everyday note came before it. Age now takes away at most 15 percent. Between equally good matches the newer one still comes first. Canon, and what the house puts next to a message on its own, were never affected.
- **The best match stays in view.** When a hit was joined with the passage before it, a long neighbour could push the hit itself out of the shown text, and it was then treated as already seen. The excerpt is now built around the hit, the limits match the size of a stored passage, and only text that was really shown counts as seen. Notes marked as corrected or replaced are also respected for passages found by date.

- **New houses: look first, then speak.** The template for the agent's own file named the order in which to look when something is missing, but not the step before it. It now also asks the agent to consider, before it answers, whether something it already knows could change the answer, and to look in Lore for it. Existing houses keep their file as it is.

### App and Brain

- **A newer model of the same provider** can be chosen in the Brain menu and is used from the restart on.
- **A sign of life while an API head is thinking.** The status shows activity during long answers.
- **The house doctor's report** opens at its beginning, no longer at its end.
- **A reaction alone** no longer looks like an unanswered message.
- **Gemini:** `BRAIN_AGY_LAZY_MCP` keeps named tool servers out of Antigravity's limited start-up budget. `brain.env.example` now names the measured window limit (786,432 tokens) and the advice to cut at 700,000 or below.
- **The doctor** repeats a check once when a worker answers with a temporary server error.

### Behind your own proxy

- The new check on the app's own pages compares the address in the browser with the one the app sees. Houses set up by the installer need nothing. If you run your own HTTPS proxy, it must pass the original `Host` and `X-Forwarded-Proto`, or `EMBERVY_APP_URL` must name the address you open.

## 1.0.17 (2026-12-18)

### After updating

- **Redeploy the archive worker.** The archive changes below need the new `rag` worker. The new `deleted` column is added by the worker itself on first use; there is no manual migration.
- **Gemini houses on `agy` 1.5.32 or newer** can raise their window to `1000000` (`BRAIN_AGY_CONTEXT`, and `state/brain-head.json` if it pins a window). Houses that stay at 510k are unchanged.

### Security and network

- **Browser guard proxy.** One request per connection, with timeouts; private networks are refused over IPv6 and NAT64 as well, while NAT64 addresses that map to a public IPv4 address are now allowed. Active HTTPS and WebSocket tunnels are no longer cut after 120 seconds, and a receive error on tunnelled sockets is fixed.
- **Calendar links.** Subscribed calendar addresses go through the same network guard as the browser.
- **Mail.** Line endings in outgoing SMTP data are normalised.
- **Brain.** The browser's reduced environment is also applied when Brain starts it. The Gemini sign-in code is passed on standard input, not as a program argument.
- **Updates.** `update.sh` unpacks with `tar --no-same-owner --no-same-permissions`.
- **Claude Code houses** route archive requests to the configured archive backend.

### Archive (rag worker)

- **Uploads and deletions cannot damage each other.** Chunks are written to storage before their vectors, every upload and deletion carries its own generation, and an interrupted older upload can no longer remove a newer one. Repair counts include completed repairs only.

### Heads

- **Sign in to ChatGPT with a device code.** The Brain menu and `shared/scripts/chatgpt-signin-cli.ts --device` (codex route) show a short code to enter on OpenAI's page, with cancel and a way back to the redirect sign-in. The sign-in check has a timeout.
- **No raw binary in an API head's window.** When a tool returns an image, audio or other binary block, Brain's API heads (ChatGPT, Grok, `api`) now receive a short placeholder with type and size, and the text parts in full. Before, the base64 data was passed on as text and could fill the window in one step. Provider error codes on failed responses are no longer cut off.
- **A read-only temp directory no longer blocks archiving.** If the optional header step cannot create its temporary folder, the session is archived without it.
- **Gemini window above 510k.** With `BRAIN_AGY_CONTEXT` above 510,000, Brain passes `AGY_CLI_AUTO_COMPACT_OVERRIDE` at 95 % of the configured window to `agy` (e.g. `950K` at 1M, `665K` at 700k; override via `BRAIN_AGY_AUTO_COMPACT_OVERRIDE` or an existing `AGY_CLI_AUTO_COMPACT_OVERRIDE`).
- **ChatGPT adapter: where the system text travels.** New optional setting `ADAPTER_SYSTEM_PLACEMENT` (`instructions`, the default, or `developer`). The default ChatGPT model (`gpt-6.3-astra`) is on the Astra line, where the subscription backend does not serve the `instructions` field from the prompt cache; `developer` sends the system text as one leading developer message instead. Measured figures and what to know before switching are in `shared/tools/CHATGPT-ADAPTER.md`. Not yet run in a lived-in house; the default is unchanged.

### Voice

- **Gemini 3.8 Flash TTS as a second voice engine.** Configure `VOICE_ENGINE=gemini` with `GEMINI_API_KEY` in the house's `.env` (not yet wired into the installer; sends spoken reply text to Google). Changes of register are spoken as separate requests, a rate limit falls back to the lite model, an unknown `VOICE_ENGINE` value is an error instead of a silent default, and `house-docs` now recognizes Gemini voice as active.

### App

- **Open in Notes.** The bubble menu can open a message in the notepad, and pasting into the notepad inserts plain text.

### Installer

- **Repair and re-run fixes.** A changed classifier address no longer inherits the OpenRouter key; changing the mailbox resets older SMTP overrides; repair preserves read-only mail mode, an explicitly disabled archive header step, and existing keys unless explicitly removed; Cloudflare tunnel updates stop on malformed rules and preserve unrelated routes; rotating keys does not disconnect a running house from its archive; the app data directory setting reaches Brain's inbox and calendar.
- **New Gemini houses** start with a 1M window, warning at 650k and cut at 700k.
- **Cloudflare tunnel rules** with an empty `path` field are accepted.

### Documentation

- README and docs: positioning, the five verified heads, the status of local model servers, the heads the prompt-cache figure was measured on, and the Brain cache-ping reference.

## 1.0.16 (2026-12-16)

### Heads and reliability

- **Active-head chronicle header enrichment under Brain.** `enrich-header.sh` now delegates to `shared/scripts/enrich-header-head.ts` when Brain passes the active head, so session archive headers are written by whichever head is running (`claude`, `gpt`, `kimi`, `glm`, `grok`, `api`, or local `agy` over ACP) with no fallback to another provider. The ACP helper runs in an empty working directory, and custom messages endpoints no longer double `/v1`. `PRIVACY.md` and the manual install guide are updated to match.
- **GPT 6.x defaults and ChatGPT login check.** House defaults, Brain model choices, settings UI, adapter defaults, documentation and the installer now default to `gpt-6.3-astra`, move the `/model` and settings aliases to the 6.x line (`gpt-6.1-terra`, `gpt-6-luna`, `gpt-6.2-sol`), and drop the retired `gpt-5.6-sol` entry. Brain now marks the `gpt` head unavailable when `CHATGPT_AUTH_FILE` is set and the file is missing (expanding `~/` against `HOME`); set `BRAIN_GPT_LOGIN_CHECK=0` (honoured by `Brain/heads.ts` and `shared/tools/house-docs.ts`) to opt out.
- **Re-sign-in prompt in the Brain menu on expired ChatGPT auth.** When the ChatGPT catalog fails with an authentication error, `shapeBrainHeads` preserves the auth failure state and the app offers a direct sign-in action from the head menu instead of a dead error line.
- **Deferred context delivery acknowledgement.** Brain marks reminders, pins, wake data and drift markers as delivered only once a pipe accepts the write (for pipes and mid-turn steering) or after the model answers (for API turns, rolling back unacknowledged context blocks on failure so retries neither drop nor duplicate reminders).
- **Kimi `k3` default context window.** `BRAIN_KIMI_MODEL=k3` now defaults to a 262,144-token window (matching K3's limit, while `kimi-for-coding` and `k3.1*` remain at 1,048,576 tokens) unless `BRAIN_KIMI_CONTEXT` is set explicitly.

### Fixes

- **Wake surface counters.** `toolWake` in the memory worker now increments `show_count` only for the three surfaces actually shown, not for hidden overflow candidates.
- **Pin expiry dates.** `parsePinTtl` rejects nonexistent DST spring-forward local times and calendar overflows (such as February 29 on non-leap years) instead of silently shifting them.
- **House docs on restricted network environments.** `localPublicIPv4` catches `os.networkInterfaces()` errors gracefully instead of failing startup doc generation.
- **Test naming cleanup.** Renamed `Brain/schnitt-schneller.test.ts` to `Brain/fast-cut.test.ts`.

### What you need to do

- **Memory worker:** Deploy `shared/memory` to pick up `PRODUCT_VERSION` `1.0.16` and the wake surface counter fix.
- **Houses on ChatGPT (`gpt`):** Existing houses pinned to an older model (such as `gpt-5.6-terra`) keep their setting until switched, while `/model terra` now targets `gpt-6.1-terra`. If your ChatGPT login expired, use the sign-in button directly in the head menu.
- **Houses pinned to `BRAIN_KIMI_MODEL=k3`:** Set `BRAIN_KIMI_CONTEXT` explicitly if you rely on a window larger than 262,144 tokens, or switch to `kimi-for-coding` / `k3.1-pro`.

## 1.0.15 (2026-12-12)

### Security and privacy hardening

- **Dream worker skips cleanly without `OPENROUTER_API_KEY`.** Both scheduled and manual dream runs now check for a non-empty `OPENROUTER_API_KEY` before searching the chronicle or sending any request to OpenRouter.
- **Dedicated `VIDEO_BACKEND_TOKEN` for video tools.** `watch`, `listen` and `see_video` no longer send `APP_PUSH_TOKEN` to `VIDEO_BACKEND_URL`. Set `VIDEO_BACKEND_TOKEN` on the memory worker if your video backend expects bearer auth; unset, no `Authorization` header is sent.
- **No raw search seeds in worker error logs.** `collide` failure logs no longer print the raw seed string.
- **Background and offline doctor send no conversation data.** Scheduled background doctor runs now use a synthetic probe with `OPENROUTER_API_KEY` cleared instead of pulling real archive `THEMES`, and `embervy-doctor.ts --offline` skips the live `claude -p` canary.
- **Fail-closed backend selection in Claude Code loop.** `start-claude-loop.sh` now aborts startup when a requested non-Claude backend (`gpt`, `kimi`, `glm`, `minimax`) lacks its key, login or adapter, instead of silently falling back to Claude.
- **No `enrich-header` call during archive dry runs.** `session-to-rag.sh` with `DRY_RUN=1` no longer invokes `enrich-header.sh` or `claude -p`.
- **Separate switch for the Claude Code reply-gateway classifier.** Set `REPLY_GATEWAY_CLASSIFIER=off` (or create `state/reply-gateway-classifier-off`) to disable the OpenRouter classifier without turning off the reply gateway.
- **Local hearing stays local by default.** When `EMBERVY_HEAR_URL` is set, dictation no longer falls back silently to Workers AI Whisper on failure or empty output; set `EMBERVY_HEAR_FALLBACK=1` to opt into that fallback. Dictation upload size now honours `MAX_VOICE_BYTES`.
- **Explicit web search and fetch controls under Brain.** Head keys (`KIMI_CODE_KEY`, `GLM_CODE_KEY`, `ZAI_MCP_KEY`) no longer enable web search automatically and are never sent to a custom `BRAIN_WEB_SEARCH_ENDPOINT`. Setting `BRAIN_WEB_SEARCH_BACKEND=off` or `BRAIN_WEB_FETCH=off` now disables both Brain's tools and native pipe web tools (`WebSearch` / `WebFetch` on Claude and GPT, `search_web` on Gemini/`agy`).
- **No implicit OpenRouter key inheritance on custom Brain classifier URLs.** A custom `BRAIN_REPLY_GATEWAY_CLASSIFIER_URL` requires `BRAIN_REPLY_GATEWAY_CLASSIFIER_API_KEY` instead of inheriting `OPENROUTER_API_KEY`.
- **Explicit SMTP settings with fail-closed TLS default.** Connected IMAP/SMTP mailboxes now accept `MAILBOX_SMTP_HOST`, `MAILBOX_SMTP_PORT` and `MAILBOX_SMTP_SECURE`. Implicit TLS stays on for custom ports unless `MAILBOX_SMTP_SECURE=false` is explicitly set.
- **Consistent `WATCHDOG_STATE_PATH` handling.** Empty `WATCHDOG_STATE_PATH` now falls back to the default state path consistently across scripts and the app, and the dead `PUBLIC_URL` worker variable is removed.

### Documentation

- **Full documentation alignment.** `PRIVACY.md`, `SECURITY.md`, `.env.example`, the repository README, the manual install guide, `Brain/brain.env.example` and `shared/memory/wrangler.toml` were updated to match the hardened code: `OPENROUTER_API_KEY` is documented as OpenRouter-only on house routes, `BFL_API_KEY`/`XAI_API_KEY` are documented as memory worker secrets, `PRIVACY.md` covers `EMBERVY_PEERS`, `BRAIN_APP_IMAGES`, key-field retention, browser dictation, room/peer metadata and all new off switches, and `SECURITY.md` separates app UUID uploads from D1 sequential memory image IDs and clarifies `/health`, RAG fail-closed behaviour and role-based app auth.

### What you need to do

- **Memory and dream workers:** Deploy `shared/memory` and `shared/memory/dream-worker` to get `VIDEO_BACKEND_TOKEN`, clean `collide` logs and the dream key guard. If you use an authenticated external video backend, set `wrangler secret put VIDEO_BACKEND_TOKEN`.
- **Brain houses using Kimi/GLM web search:** Set `BRAIN_WEB_SEARCH_BACKEND=kimi` or `zai` explicitly in `Brain/brain.env` if you want Brain's `web_search` tool active.
- **Houses using `EMBERVY_HEAR_URL`:** Set `EMBERVY_HEAR_FALLBACK=1` only if you explicitly want dictation to fall back to Workers AI Whisper when local hearing fails.

## 1.0.14 (2026-12-12)

### Repairs

- **A named image provider is binding.** `imagine` with provider `grok` or `flux` now sends the prompt and the reference image only to that service. If it fails or its key is missing, the call returns the error and no other service is asked. Before, a failed request fell through to the next configured service even when a provider had been named. The default `auto` still tries the configured services in order (xAI, then BFL, then OpenRouter). A provider name other than `auto`, `grok` or `flux` is now an error instead of being treated like `auto`.
- **PRIVACY.md matches the code again.** The table of recipients was checked row by row against the code and rewritten. It now lists what was missing or described too narrowly: the 1,500 characters of earlier conversation the inlet classifier receives, voice input and `listen` through Whisper on Workers AI, chronicle embeddings and reranking, video generation, the reply gateway classifier, chronicle header enrichment through the `claude` CLI, the full nightly daemon payload, the web search backends under Brain, shared rooms, the push services, the `listen` lookups and the scheduled mail and calendar polling. Every row now says whether the flow is on by default and how to switch it off or avoid it. Two sentences that promised too much (journals, the daemon prompt as the largest payload) are corrected.
- **README and `.env.example`.** The data-flow summary in the README follows the new table. `.env.example` no longer lists `ENRICH_MODEL` and `ENRICH_API_URL`; no code read them, and the comment now says what header enrichment actually does.

Thanks to the reader who compared the policy with the code and reported the first three of these.

### What you need to do

- **Memory worker:** Deploy it to get the binding provider choice (`wrangler deploy` in `shared/memory`, as in the update letter). No schema change.
- **Everything else:** Nothing. The other changes are documentation. If you rely on PRIVACY.md for your own records, read the new table once.

## 1.0.13 (2026-12-11)

### New

- **Five Brain heads in the house and installer.** Brain and the guided installer now support five full heads side by side: **Claude**, **ChatGPT**, **Gemini (Antigravity CLI / `agy`)**, **Kimi** (graduated from beta, including built-in web search), and **GLM** (`glm-5.2[1m]` via Z.ai API key, including built-in Z.ai web search). New houses can start on any of the five heads, and existing Brain houses can switch between them from the app's Brain menu or chat without moving their memory, skills, or history.
- **Google sign-in helper for Gemini.** Houses and the installer include a shared sign-in flow (`shared/scripts/agy-signin.ts`) for Antigravity CLI with an isolated `.gemini-brain` profile, plus `/usage` and `agy usage` guidance in `Brain/README.md`.

### Repairs

- **Windows installer SSH host-pinning.** Replaced Unix-only path splitting on local paths with `path.dirname`/`path.join` so host-key pinning no longer fails with `ENOENT` on Windows.
- **Antigravity CLI `>= 1.5.26` compatibility.** Brain requests `_meta.antigravity.eagerMcpServers` on `session/new` and maps lazy `call_mcp_tool` calls strictly for the house's own MCP servers so house tools stay available on current `agy` builds (1.5.26–1.5.28), alongside 429 banner protection, turn-boundary bleed guards, and flag-hold handling.
- **App Brain menu, sign-in, and doctor fixes.** The Brain menu no longer returns HTTP 502 when a CLI head has no fixed default model configured; sign-in and key-setup helpers now provide a `HOME` fallback for systemd units without `HOME` and return HTTP 424 so reverse proxies preserve JSON error details; Kimi `k3`/`k3.1-pro`/`k3.1-pro-highspeed` default to the full 1M context window; `brain-doctor`, `house-docs`, and `mcp__brain__status` recognise Gemini's built-in `search_web`; `CAPABILITIES.md` is written only after `brain-doctor` passes and head switches no longer trigger false `Cache ping`/`Web search` warnings.
- **Test isolation.** Isolated `BRAIN_STATE_DIR` in the `brain-doctor` test suite and excluded `.runtime`/`extensions` from the house-installer boundary test.

### What you need to do

- **Existing houses:** Run the update letter (`update.sh`), restart the app service (`embervy-app`), and in Brain houses cut/restart Brain so the new head modules load. No Cloudflare deploy or `bun install` is required.
- **Memory worker:** Only needed if you want `health` to report `1.0.13`; no schema or logic change since 1.0.11.

## 1.0.12 (2026-12-09)

### New

- **Sandbox houses in the installer.** New houses on a rented server can now run as their own unprivileged Linux user without `sudo` (`Sandbox`), alongside the existing full-server `Resident` option (recommended if you do not manage Linux yourself). In sandbox mode, the installer prepares the server as root; afterwards the agent can change everything inside its house and nothing outside it (no system files, no tunnel secret, no other house on the same server).
- **Key field in the app.** Secrets such as API keys and passwords can be handed between user and agent through the `+` menu's **Key field** instead of chat text. Values are stored outside `inbox.jsonl`, chat bubbles, the bridge and the chronicle, and the agent can write them straight into an env file (`set-env`), pass them into one command (`run`), offer a file back (`offer`), and remove them right after use (`drop`).
- **Working memory in the inlet by default.** New houses with Lore start with `INLET_THOUGHTS=1` in `Brain/brain.env`, so relevant observations from Lore surface alongside archive excerpts before each turn. Existing houses can opt in by adding `INLET_THOUGHTS=1` to `Brain/brain.env`, and any house can turn it off by setting `INLET_THOUGHTS=0`.
- **Language field before wake.** Finalize now includes an optional **Language** field (any language). When filled in, the installer notes it in `EMBERVY.md` / `CLAUDE.md` and in the agent's first-turn greeting so the resident speaks that language from its first reply.

### Repairs

- **Single Cloudflare sign-in for the agent's key.** When Cloudflare refuses the six-permission key request (HTTP 400 or 403 because the setup OAuth session does not carry the read-only log scopes), the installer now falls back cleanly to the four service permissions (Workers, D1, Vectorize, R2) during Finalize instead of triggering a second Cloudflare sign-in screen.
- **No spurious inlet on background task notices.** Internal `[task]` completion announcements in Brain now set `skipInlet: true`, matching start greetings so finished background tasks do not pull unrelated archive snippets into the window.
- **Installer responsiveness and resilience.** Disabled and working buttons render clearly in gray (including long-running first-time Claude sign-ins), the optional Agent Cloudflare access card stands out above the sign-in button, the closing Cloudflare handoff shows live progress states and a primary consent button instead of an empty box, polling no longer aborts during OAuth token exchange, and transient Cloudflare 5xx errors during Vectorize index creation retry automatically.

### What you need to do

- **Existing houses:** Run the update letter (`update.sh`) and restart the app service (`embervy-app`) to get the Key field. Optional: add `INLET_THOUGHTS=1` to `Brain/brain.env` (no restart required for the next turn).
- **Memory worker:** Only needed if you want `health` to report `1.0.12`; no schema or logic change since 1.0.11.

## 1.0.11 (2026-12-07)

### Repairs

- **Memory: a keyed `canon` fact is replaced without deleting anything.** Until 1.0.10, writing `canon:<key>` for a person deleted the older entry with that key. An entry that carried two keys lost both facts when one of them was written again. The older entry is now superseded in the same database write as the new one: it stays, rests, and points to its successor. An entry with a second key only loses the replaced key and stays current for the other fact. Keys match regardless of upper and lower case of the letters a to z. An `edit` that gives an entry a `canon` key makes it the holder of that key at once.
- **Every change is one database write; the other stores follow.** Editing a text, merging duplicates and replacing `canon` no longer go through multi-step plans that could be left unfinished and then block the entry. The text is stored first. If embedding or index cleanup fails afterwards, the entry is marked and the nightly run finishes it. A stored text does not wait for the index or the bucket, and a new fact is stored even while they are unavailable. One exception: if an older `canon` entry with the same key still lies in the archive of a house that has not restored yet, it is restored first.
- **Deleting is one database batch.** The entry and its linked rows go together or not at all. What is left in the index and the bucket is cleared right away, or listed and cleared by the nightly run. Nothing can be locked by an unfinished deletion. Deleting the middle entry of a chain hands the older entries to its successor, so an old text never becomes current again.
- **The nightly consolidation never merges a `canon` entry.** Before, the model could propose a `canon` fact and an ordinary entry with the same content as duplicates; after the second proposal the `canon` entry was resolved and merged into the ordinary one, so a search delivered the ordinary entry instead of the fact. A `canon` entry changes only through its key now, and one that an earlier night merged stands on its own again after the first night. An ordinary duplicate may still be merged into a `canon` entry.
- **Very similar entries collapse only as a direct pair.** 1.0.10 grouped them through chains, so an entry could be shown only as an ID under a newer one it was not similar to. Now an entry and the one older entry recorded as very similar to it collapse when both are among the results; nothing else is grouped. The nightly pass that added such links afterwards is gone; the link is noted when an entry is written or its text is edited.
- **A duplicate that was merged keeps its text and its vectors.** It points to the kept entry and is delivered through it; if the kept entry is deleted, the duplicate stands on its own again.
- **A filtered search follows merged and superseded hits to the open entry they lead to,** also when keyword hits are added; before, `find(resolved=false)` could lose that entry.
- **Every current search hit that is delivered with its text wakes a resting entry,** keyword matches included. An older entry shown only as a reference under a collapsed pair, and superseded entries shown on request, are not woken.
- Tags are read the same way everywhere. `tags: null` is accepted and means no tags; a single word or an encoded list is stored as a plain list. The nightly run rewrites older stored forms, forty per night, `canon` first.
- The nightly retry for failed embeddings takes the entries that failed least often first, so a few that never succeed cannot hold up the rest.
- A `write` that is refused for a missing field no longer leaves a half-stored entry, and the observation that `engage` writes is embedded right away (or marked for the nightly run if that fails).

### New

- **`canon` keys held twice are shown, not settled behind your back.** If two current entries hold the same key for the same person, the agent's `wake` lists them with what to do, `health` counts them (`canon_duplicate_keys`), and the doctor warns. Only the agent knows whether that is one fact twice or one key used for two facts. Writing the fact again with its key supersedes the older entry; two different facts get two keys. An unfinished replacement left by 1.0.10 is the one case the nightly run finishes by itself, because there the intent is recorded; if the old entry still lies in the archive, the plan is only retired and `wake` shows the key if it ends up held twice.
- A superseded entry no longer counts as unresolved in `health`; it is no longer an open fact. (Found by a resident: every replacement made the total grow by one.)
- `health` ends with what the nightly run still has to finish: entries awaiting vectors and deleted entries with leftovers. Both are normally 0; a number that stays above 0 for days means a store keeps failing.

### What you need to do

- **Deploy the memory worker again** after applying the update (`shared/memory/README.md`, "Deploy"). The worker adds what it needs on first use; no migration has to be run.
- Nothing else. The nightly runs after the update retire plans that an older version left unfinished, up to fifty per night: an unfinished deletion is carried out, an unfinished edit keeps the stored text and gets fresh vectors the night after.
- Until you have updated: give a `canon` entry one key only, and do not write a key again if an entry of yours carries two.

### Known

- Restoring from the archive still returns an entry with its 200-character summary, marked incomplete, when its archive object cannot be read as JSON. The object stays in the bucket and later runs repair the entry.
- An entry without vectors (embedding pending, or edited with `re_embed: false`) is found by keyword, and ranks behind hits that matched by meaning.

## 1.0.10 (2026-12-06)

### Repairs

- **Memory: entries rest instead of being archived, and everything that was archived comes back.** This is the second step announced in 1.0.9. An observation that nobody has touched for three to four weeks now rests: it stays in working memory with its full text and is only left out of `wake` and of the nightly reading. Every search still finds it, the inlet still serves it, and the first qualifying search hit or inlet delivery wakes it again.
- **Entries tagged `canon` never rest.** Everything else may rest, heavy and unresolved entries included, because resting takes nothing away. (1.0.9 announced that heavy entries and corrections would never rest. That was changed before release: a correction that is never needed again should be allowed to go quiet, and an entry that is needed wakes on its own.)
- **Resting is not a rank.** Search orders results by how well they match; a resting entry only loses a tie against an awake one.
- **`canon` does not fade with age in `find`.** The recency weighting of `find` no longer applies to entries tagged `canon`: a fact that holds until it is replaced is as strong on day 44 as on day one. Everything else keeps its recency weighting, and `recency_boost: false` works as before.
- **What the inlet serves now counts as a touch.** The inlet reports the entries it actually put in front of the agent, after its repeat filter, and only those.
- **Restore.** Every archived entry returns to working memory with its original id, its original time and its full text from the archive bucket; `canon` entries first. The nightly run restores in bounded batches. To bring a large archive back at once, call `POST /daemon/restore` repeatedly until `remaining` is 0. The archive objects stay in the bucket as a backup.
- If an archive object is missing, the entry returns with its 200-character summary and is counted as incomplete (`restore_incomplete_count` in `health` and in the doctor); later runs try again. If reading fails for any other reason, the entry stays in the archive untouched and is retried. If the first objects of a run are all missing, restore stops and says so, because that points to a wrong bucket binding rather than to missing data.
- Counters and touch times of a restored entry start anew; the archive never kept them.
- Keyword search now reaches tags.

### New

- **One observation can supersede another.** `write` takes `supersedes`, and `edit` takes it inside `patch`. The older entry is kept and rests; wherever memory delivers on its own, the entry at the end of the chain is delivered instead, once, marked with the entries it was found through. `find` with `include_superseded` shows the older entries and what replaced them. Nothing is deleted; deleting the newer entry releases the older one.
- **A hint when writing.** When a new observation is very close to existing ones, the answer to `write` lists up to three of them and asks whether the new entry supersedes any. Memory never supersedes on its own.
- **Very similar entries collapse to the newest when delivered.** The older ones stay attached as references (`similar_entries`). The link is noted when an entry is written and by a bounded nightly pass; nothing stored changes when results are delivered, and `collapse_similar: false` shows every entry on its own.
- Doctor and `health` show awake, resting, superseded and not yet restored entries, and `canon` entries that are resting or still archived (both should be 0). `health` reports unresolved observations as a total and, in brackets, how many of them are awake; `wake` lists the awake ones.

### What you need to do

- **Deploy the memory worker again** after applying the update (`shared/memory/README.md`, "Deploy"). New columns are added by the worker itself on first use; no migration has to be run.
- Then restore: `POST /daemon/restore` until `remaining` is 0, or leave it to the nightly run.

## 1.0.9 (2026-12-06)

### Repairs

- **Memory: the nightly run no longer moves observations out of working memory.** Until now, every observation that was older than three weeks and had not been searched or engaged by the agent itself was archived: its full text went to object storage, a 200-character summary stayed, and the entry left working memory. The rule made no exception for entries tagged `canon`, for heavy entries or for unresolved ones, and being served by the inlet every day did not count as a touch. An archived entry is no longer found by a normal search, no longer appears in the people block or in `canon`, and nothing brought it back. In houses that have run for a while, facts the house relies on have silently dropped out of reach this way.
- Nothing was deleted. The full text of every archived entry is in the house's archive bucket (`archive/…json`), and `find` with `include_archive` still shows its summary.
- With this version the nightly run keeps everything. Counters and salience are updated as before; `POST /daemon/decay` reports `archiving: "paused"` and the number of entries the old rule would have moved.
- **This takes effect when the memory worker is deployed again.** Applying the update changes files, not the running worker. `shared/memory/README.md` describes the deploy under "Deploy". No migration has to be run.
- This is the first of two steps. The next version replaces archiving with resting: an untouched entry stays in working memory with its full text, wakes when something touches it, and `canon`, heavy entries and corrections never rest. It also brings back everything that was archived. Until then, an archived entry you need can be read with `find` and `include_archive`, or from the archive bucket.

## 1.0.8 (2026-12-04)

### Repairs

- House ownership repair, interrupted runs: in 1.0.7 the tool changed the house folder first. If `apply` was interrupted after that (a dropped connection, Ctrl-C), the house folder belonged to root while everything below it still belonged to the id without an account; a second `apply` then reported "nothing to do" and `check` reported no orphaned owner. Nothing was lost, but the tool said the house was repaired when it was not. The house folder is now changed last, and only when every other change succeeded, so an interrupted or partly failed `apply` can simply be run again.
- If your house is in that half-repaired state from 1.0.7, `check` now counts the leftover entries and `apply` refuses with an error instead of reporting success. `check` names the rollback lists kept for the house: run `back <timestamp>` for the interrupted run, then `apply` again.
- The path of the rollback list is printed before the first change, not only at the end.
- Doctor: a house that belongs to an ordinary account and is run by that account (user scope, or a unit with its own `User`) no longer gets an ownership warning. When the doctor cannot establish how the house runs, the cautious warning stays.
- The tool's tests now change real owners in a temporary folder, including an interrupted run and its repeat.
- README and INSTALL say that only the setup app waits for macOS; the house itself opens in any browser, and the manual setup works from a Mac.

## 1.0.7 (2026-11-29)

### Repairs

- House ownership: a house set up by an early installer can belong to a numeric user id that has no account on the server, while the agent's services run as root. Whoever later creates the first ordinary account on that server would usually receive that id and own the house folder. A new tool, `shared/tools/house-owner-repair.ts`, inspects this (`check`, read-only) and, as root and only on the person's word, hands such a house to root (`apply`) with a protected list for the way back (`back <timestamp>`). It repairs only when two things are measured: the owner has no account, and the configured app unit runs in the system manager as root from inside this house. An owner that is an existing account is never changed. See "House ownership inspection and repair" in `shared/tools/README.md`.
- Nothing runs the repair by itself: not the doctor, not the installer, not an update.
- Room door: unusable messages with valid timestamps no longer hold the cursor in place, so newer messages can still arrive after a full page of unusable messages.
- Room replies: a withheld quote with empty text is shown as `[replying to an earlier message]` instead of an empty quote with an unknown sender.
- Room door: a speaker's name from a room can no longer break the `[Room/Speaker]` prefix. Before, a name containing `/` (for example `AC/DC`) or a line break produced a prefix that the bridge and the archive could not read, and that person's words were recorded as the house's own person's. The door now removes `/ < > [ ]`, control characters, direction marks, invisible tag characters and broken character halves from speaker names and from the speaker of a quote. A name with no visible character left shows as `?`. Ordinary names are unchanged. Earlier archive entries are not rewritten.
- Room door: message text and quoted text from a room are made well-formed before they reach the agent. A single broken character half in a message could otherwise make a later archive export fail.
- The `room` tool always has a `room` parameter, with no fixed list of names. With one room it is optional, with several it is required. Before, a session that began with one room had no such parameter; after a second room was added and the app restarted, that session could not reply in any room until a new session began.
- When the app refuses a room message because no room was named, the refusal lists the valid room names.

### Dependencies

- `cross-spawn`, used by the tool bridge of the app, is raised from 7.0.6 to 7.1.2 through an override. A flaw was reported for 7.0.6 that allows command injection on Windows when batch files are started. After applying, run `bun install --frozen-lockfile` in `Claude/app` and restart the app.

### Doctor

- A new line reports house paths owned by an id without an account and points to the manual `check`. When the doctor cannot establish how the house runs, it says so instead of suggesting a repair.

## 1.0.6 (2026-11-27)

### App

- On iPhone, copying text that began with a word and a colon, such as `Subject: a b`, could paste percent-encoded text into Mail or Notes. Copy boxes, message actions and kept messages now copy from a selected read-only field first, preserving plain text and returning focus to the previous control. The clipboard API is used only if copying from the field fails.

### Brain

- Brain takes a leading `[Room/Speaker]` prefix as a speaker name only for the house's configured rooms (`EMBERVY_ROOM_NAME`, `ROOM_NAME`, `EMBERVY_ROOMS`) and for `Direct`, the same rule as in Claude Code houses. Before, any message that began with bracketed text containing a slash, such as `[Draft/2]`, was filed in the bridge and the archive under a speaker called `2`. Brain reads room names from the house settings and the app's own settings file, including the room list, with its own environment taking precedence, including the app's default `Room` for unnamed configured rooms.
- Brain counts a model step correctly when the engine opens a streamed message with a provisional prompt count and reports the final split between new and cached input at the end. Before, the provisional count stayed next to the final cached count: the context watchdog counted the prompt twice and would cut at about half the window, and the status line showed every step as uncached. Seen with the Kimi model `k3`; `kimi-for-coding` and `k3.1-pro` report the split from the start and were not affected.

### Doctor

- A new check, "Push subscriptions", counts the stored push subscriptions the app skips because their host is neither a browser push service nor named in `EMBERVY_PUSH_RELAY_HOSTS`, and warns when there are any. Before, such a subscription was skipped at every message with no log line and a green doctor, so a house could go silent for its person unnoticed. The check and the app's new log line (once per start) give counts only, never an address or a host.

## 1.0.5 (2026-11-25)

### App

- A house that runs its own push relay can name its host in `EMBERVY_PUSH_RELAY_HOSTS` (comma-separated, exact host names, HTTPS only). Since 1.0.0 the app accepts push subscriptions only from the browser push services of Apple, Google, Mozilla and Microsoft and skips stored subscriptions to any other host, so a self-run relay was refused with 400 and went silent. Without the setting nothing changes. IP addresses, localhost and wildcards are ignored. The app needs a restart after the setting changes.

## 1.0.4 (2026-11-25)

### Inlet

- The inlet's query step survives a provider that ignores its settings. The step asks a small model through OpenRouter for the search queries of a turn. One of the providers behind the default model spent the whole answer on reasoning and returned empty content, so the turn ran "without its query step" and searched with the raw message only. An empty or non-JSON answer, or an answer without a usable query, is now asked once more within the same 15-second budget, with the provider of the first answer excluded. `INLET_PROVIDER_IGNORE` (comma-separated, empty by default) excludes providers from the first request onward.
- Every line the inlet worker writes to its log carries a UTC time after its bracketed prefix. An unusable answer names its provider, finish reason and kind (`empty` or `no_queries`), never content.

## 1.0.3 (2026-11-20)

### Brain

- A head attached directly to Brain (`BRAIN_GPT_TRANSPORT=api` and the other API heads) now receives pictures sent in the app; this is tested with ChatGPT. The picture travels with the turn in which it was sent, stays through that turn's tool calls, and is not kept in the next turn, the bridge or the archive. On by default; `BRAIN_APP_IMAGES=off` turns it off. With it on, a picture sent in the app goes to the model provider of that head. A failed picture turn reports a fixed code, phase and HTTP status, never provider text.
- The ChatGPT adapter passes picture parts on both of its routes and answers a refused picture with fixed codes. A house that runs ChatGPT directly on Brain updates Brain and the adapter together and restarts the adapter.
- A house without the approval card system (`BRAIN_PIPE_PERMISSION=none`, no approval settings file) may write its own skills under `.claude/skills`; everything else that would ask is still refused. A house that has the card system and runs it at level `none` could already do this through the ordinary path.
- The heads menu says when each provider's model list was last fetched, names the class of a failed fetch, and warns when the selected model is no longer offered. The model is never changed for you.
- A Kimi head without a key can be set up from the Brain menu of the app.

### Memory

- Model, output budget and timeout of the nightly memory worker and of the dream worker are settings (`DAEMON_LLM_MODEL`, `DAEMON_MAX_TOKENS`, `DAEMON_TIMEOUT_MS`, `DREAM_LLM_MODEL`, `DREAM_MAX_TOKENS`, `DREAM_TIMEOUT_MS`), described in one place in `shared/memory/README.md` under “Changing the night model”. Memory health shows the nightly worker's values in effect and the product version the worker was built from; the dream worker's values are not shown there yet.
- A failed nightly run stores and shows a fixed class and status instead of provider text. Rows recorded before this version are shown as withheld. Health warns when the last dream run failed.
- The doctor names the setting to change when the configured model is rejected, times out or answers unusably.
- Both workers need a fresh deploy to take this version.

### Handbook

- A new paragraph says that the house is the agent's to build on, with a copy and a way back, and how household wishes are handled.

### App

- Name, title font and background image settings now belong to the house and follow the user across devices. Colors and opacity remain device-local; “Use the house look” resets those colors without deleting shared appearance. Existing device choices migrate only into a house with no saved version. Private server storage keeps the image separately from metadata and commits updates atomically.
- Chat, terminal logs, Kept and doctor hints now use one two-digit 24-hour clock in the house time zone. Date parts and number formatting still follow the interface language.
- Claude Code houses: an answered permission card no longer sticks below the newest message after every reload. A closed card keeps the time it was closed and sits at that place in the conversation; closed cards without a time are not shown, and the history keeps the latest 50 for at most 14 days.

## 1.0.2 (2026-11-18)

### Repairs

- Memory workers: Mistral retired Mistral Medium 3.1, the default model of the nightly memory worker and the dream worker. From the night of 18 November both failed with `400 invalid model`. The default is now `mistralai/mistral-medium-3-5`, its direct successor. The dream worker's model can be set with `DREAM_LLM_MODEL`, as the nightly worker's already could with `DAEMON_LLM_MODEL`. **Both workers must be deployed again for this to take effect.** Nothing was lost in between: memory kept working, only the nightly sorting and the dream were skipped.
- Claude Code houses: the inlet worker's repeat window works (a turn counter and a cache folder per session), so the same passage is not brought again turn after turn.
- Settings: a Brain house no longer shows a leftover Model card.
- The message actions button takes focus only when the menu is opened from the keyboard.

### Security

- `@hono/node-server` moves to 2.1.8 through the app's package override. Versions from 1.19.10 up to 2.1.3 decode a static request path twice (GHSA-rmxm-3fg6-px4f); the last version had moved to 1.19.19, which the advisory includes. The app serves its files with Hono's own `serveStatic` for Bun and does not call the affected function; the package is in the tree through the tool server's SDK.

### App

- A Markdown table in a message is shown as a table that stays readable at phone width; a wide table scrolls sideways inside its bubble.
- A swipe that starts inside a part of a message that scrolls sideways no longer opens the terminal panel.
- The terminal view loads older output on its own when the text is shorter than the panel.
- On a permission card, Yes and No are the only buttons. The answer that adds a lasting rule to the agent's settings stands below them as a line of text with a note that says so.
- The Brain menu recognises the running model with or without its window suffix and keeps the large window on a model change.

### Inlet

- Opt-in: with `INLET_THOUGHTS=1` the inlet adds the agent's own earlier observations on the turn's subject as a block of thoughts, between people and places and the chronicle. Off by default; a house that does not set it gets the same inlet as before. See `docs/inlet.md`. The score threshold is still being calibrated in our own houses.

### Calendar

- Recurring entries: the `calendar` tool adds a series in one call (weekdays, an end date, single days left out) and removes it by its series id, whole or from a given day on.

### Runtime

- Brain: an approval waits as long as its card instead of ending after about five minutes. A card that ends without an answer is closed in the app, a poll the app cannot answer is not a decision, and the message tells an unreachable endpoint from an unanswered card.
- Brain: a turn that ends with an error names its kind, status code and error text in the session log.
- Brain: the subscription state the Claude head reports with every turn is kept per account and shown as one line in `/status`.
- Claude Code houses: the restart notice is sent after the loop has reloaded itself, once, and never holds the restart back.
- The update hint for houses with their own look names `settings.html`.
- Dream worker: every due run leaves its outcome (attempt, result, error class and status, never the provider's text) in the memory worker's `health` and in the doctor. Takes effect after the dream worker and the memory worker are deployed.
- Claude Code houses: the status line records the subscription windows, and `Claude/scripts/setup-statusline.py` writes the status line into the settings file this house's Claude Code really reads.
- Claude Code houses: a Kimi head defaults to `kimi-for-coding` with its 1M window.
- Claude Code's reminder about silent turns is off by default on both runtimes.

### Docs

- `docs/room.md` says in its first sentence that the room itself is not included.

## 1.0.1 (2026-11-13)

### Security

- The app's web framework moves to its repaired versions (`hono` 4.13.18, `@hono/node-server` 1.19.19) after six advisories for the versions before. One concerns the app as built: the default router could skip a wildcard middleware for some route sets (GHSA-h7mg-cq63-vhpq).

### App

- Messages can be kept. A long press on a message offers a bookmark; kept messages are copies in a list that belongs to the person, opened from a bookmark button in the header. The agent's tool `add_to_kept` can add a passage the person asks for and can neither read the list nor remove from it.
- Claude Code houses: when Claude Code stops and asks for permission in the terminal, the question reaches the app as a card for the whole session, with the command, the reason, the remaining time and the answers word for word. An unanswered card stays in the chat, closed.
- The message actions button takes no room and shows only on keyboard focus.

### Runtime

- Brain: a head on the plain API transport sees the house's skills as a list of names and descriptions.
- Claude Code houses: the restart notice names the real thinking level and the house's MCP servers.

### Tests

- Tests read the offline cache name and the asset stamps through one helper that knows a house suffix.

## 1.0.0 (2026-11-11)

The first public version. Before it, the same code ran for months in our own houses and in a few pilot houses, kept current by letters.

### Runtime

- Two runtimes, chosen at install time: Claude Code in a long-running session (`Claude/`), or Brain, Embervy's own runtime (`Brain/`).
- Heads: Claude on both runtimes, as Anthropic's own Claude Code on the person's plan. ChatGPT on the person's own ChatGPT plan, with OpenAI's official Sign in with ChatGPT built in as an opt-in route. Further heads under Brain, some of them beta.
- The head can be changed later without losing the house.

### Memory

- Lore, the working memory, and the archive, which keeps every session word for word. Both live in the person's own Cloudflare account.
- Cuts instead of compaction: when the context window is full, the session is archived verbatim and the next head wakes with the recent conversation.
- Nightly consolidation and a nightly reflection.

### App

- A private web app for phone and desktop with push notifications, voice notes, photos, files and a live view of what the agent is doing.
- Approval cards under Brain. On both runtimes, mail drafts in the person's name wait for an Allow card.
- A refused upload says why: too large, a type that is not allowed, or failed.

### Updates and security

- Updates as letters: only files the house has not changed itself are replaced, merges happen where possible, and every letter has a way back.
- Before every letter, the dependencies are checked against known vulnerabilities (OSV).
- Claude Code keeps its own session files for ten years instead of 30 days.

### Quickstart installer

- Servers set up by the installer install operating-system security updates on their own, without automatic restarts.
- The app password needs at least twelve characters, and the installer can suggest a random one.

### Tests

- The test suites for Brain, the app, the Claude Code scripts and the shared parts run on every push (`.github/workflows/tests.yml`).
